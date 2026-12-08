/* ============================================================================
 * bot/driver.js — 電腦玩家自動行動驅動器（絕對時間戳記防飄移版）
 * ========================================================================== */
(function (GD) {
  'use strict';
  const { U, Engine, Mind, Strategy, Speech, Gemini } = GD;
  const D = GD.CONFIG.BOT_DELAY_MS;
  const MAX_SPEECH_GENERATIONS = Math.max(1, Number(GD.CONFIG.GEMINI_SPEECH_MAX_GENERATIONS) || 3);
  const MAX_SPEECH_HTTP_ATTEMPTS = Math.max(1, Number(GD.CONFIG.GEMINI_SPEECH_MAX_HTTP_ATTEMPTS) || 3);
  const MAX_LOCAL_FAILURE_CYCLES = 3; // Prompt/parser exceptions must not create an unbounded no-HTTP retry loop.

  let timer = null;
  let pendingTaskKey = null;
  const inflight = new Set();
  const taskRuntime = new Map(); // 本機任務進度監測；不包含提示詞、私密推理或 API 回應。
  const speakerRepairInflight = new Map();
  const attempts = new Map();
  // AI 發言採 Gemini-only：失敗時保留 currentSpeakerId，退避重試，不送出本地罐頭句。
  const speechRetries = new Map();
  const turnRetries = new Map();
  const voteRetries = new Map();
  const voteCommitRetries = new Map();
  const personVoteRetries = new Map();
  // Each Bot's sealed vote decision remains in the current coordinator's memory until all Bot decisions exist.
  // No partial Bot ballot is written to the shared room document before the single commit.
  const voteDecisionCache = new Map();
  const personVoteDecisionCache = new Map();
  const DECISION_CACHE_PREFIX = 'gudong_gemini_decisions_v107:';
  function decisionCacheStorageKey(phaseKey) { return DECISION_CACHE_PREFIX + encodeURIComponent(String(phaseKey)); }
  function getDecisionMap(cache, phaseKey) {
    if (cache.has(phaseKey)) return cache.get(phaseKey) || {};
    let saved = null;
    try { saved = GD.store && GD.store.get ? GD.store.get(decisionCacheStorageKey(phaseKey), null) : null; } catch (_) {}
    const value = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    cache.set(phaseKey, value);
    return value;
  }
  function setDecisionMap(cache, phaseKey, value) {
    cache.set(phaseKey, value || {});
    try { if (GD.store && GD.store.set) GD.store.set(decisionCacheStorageKey(phaseKey), value || {}); } catch (_) {}
    return value || {};
  }
  function clearDecisionMap(cache, phaseKey) {
    cache.delete(phaseKey);
    try { if (GD.store && GD.store.remove) GD.store.remove(decisionCacheStorageKey(phaseKey)); } catch (_) {}
  }
  const MAX_MANUAL_RESTARTS = 1;
  // 每個階段最多三次自動生成；最多允許一次人工明確重開，但總 HTTP 請求上限為四次。
  // 不論失敗型態如何，都不會無限重試或自動改用罐頭句。
  const MAX_LIFETIME_ATTEMPTS_PER_TASK = 4;
  const RETRY_STORAGE_PREFIX = 'gudong_gemini_retry_v109:';

  function noteLocalFailure(prior) {
    prior.localFailureCycles = (Number(prior.localFailureCycles) || 0) + 1;
    if (prior.localFailureCycles >= MAX_LOCAL_FAILURE_CYCLES) prior.exhausted = true;
  }
  function isBudgetBlocked(gameId) {
    try { return !!(Gemini && Gemini.budgetSnapshot && Gemini.budgetSnapshot(gameId).blocked); }
    catch (_) { return false; }
  }
  function isRequestTooLarge(reason) {
    return /\b413\b|request entity too large|payload too large|content too large/i.test(String(reason && (reason.message || reason) || ''));
  }
  const RETRY_PERSIST_TTL_MS = 14 * 24 * 60 * 60 * 1000;
  const RETRY_PERSIST_MAX = 120;

  function retryStorageKey(purpose, taskKey) {
    return RETRY_STORAGE_PREFIX + purpose + ':' + encodeURIComponent(String(taskKey));
  }
  function publicTaskContextSnapshot(context) {
    if (!context || typeof context !== 'object') return null;
    return {
      roomId: String(context.roomId || ''), gameId: String(context.gameId || ''),
      roundIdx: Number(context.roundIdx) || 0, status: String(context.status || ''),
      taskType: String(context.taskType || ''), botId: String(context.botId || ''),
      turnPlayerId: String(context.turnPlayerId || ''), passOrderLength: Number(context.passOrderLength) || 0,
      currentSpeakerId: String(context.currentSpeakerId || ''), speechIndex: Number(context.speechIndex) || 0,
      expectedSpeakerId: String(context.expectedSpeakerId || ''), speechCount: Number(context.speechCount) || 0,
      roundNum: Number(context.roundNum) || 0, actorVoteBank: Number(context.actorVoteBank) || 0,
      rosterFingerprint: String(context.rosterFingerprint || ''), beastsFingerprint: String(context.beastsFingerprint || ''),
      passOrderFingerprint: String(context.passOrderFingerprint || ''), speechOrderFingerprint: String(context.speechOrderFingerprint || ''),
      publicSpeechFingerprint: String(context.publicSpeechFingerprint || '')
    };
  }
  function retrySnapshot(value) {
    return {
      generationCycles: Number(value.generationCycles) || 0, totalApiAttempts: Number(value.totalApiAttempts) || 0,
      lifetimeApiAttempts: Number(value.lifetimeApiAttempts) || 0, localFailureCycles: Number(value.localFailureCycles) || 0, manualRetryCount: Number(value.manualRetryCount) || 0,
      modelCursor: Number(value.modelCursor) || 0, retryModel: value.retryModel || null,
      elapsedMs: Number(value.elapsedMs) || 0, models: Array.isArray(value.models) ? value.models.slice(-8) : [],
      lastFailure: String(value.lastFailure || '').slice(0, 700), nextAt: Number(value.nextAt) || 0,
      usageTotals: value.usageTotals && typeof value.usageTotals === 'object' ? JSON.parse(JSON.stringify(value.usageTotals)) : null,
      attemptHistory: Array.isArray(value.attemptHistory) ? value.attemptHistory.slice(-12).map(item => ({
        taskType: String(item.taskType || 'unknown'), generation: Number(item.generation) || 0,
        httpAttempts: Number(item.httpAttempts) || 0, model: String(item.model || 'unknown').slice(0, 80),
        status: item.status === 'accepted' ? 'accepted' : 'rejected', reason: String(item.reason || '').slice(0, 700),
        rawResponse: String(item.rawResponse || '').slice(0, 1800), usage: item.usage && typeof item.usage === 'object' ? item.usage : null,
        at: Number(item.at) || Date.now()
      })) : [],
      // Context is intentionally limited to public room/task coordinates. It is
      // not a prompt, model thought, private observation, or API response.
      taskContext: publicTaskContextSnapshot(value.taskContext),
      exhausted: !!value.exhausted, automaticRestartCount: Number(value.automaticRestartCount) || 0, updatedAt: Date.now()
    };
  }
  function getRetry(map, purpose, taskKey) {
    if (map.has(taskKey)) return map.get(taskKey);
    let saved = null;
    try { saved = GD.store && GD.store.get ? GD.store.get(retryStorageKey(purpose, taskKey), null) : null; } catch (_) {}
    if (!saved || typeof saved !== 'object') return null;
    const restored = { ...saved, pending: null, plan: null, A: null, mind: null, packet: null };
    map.set(taskKey, restored);
    return restored;
  }
  function setRetry(map, purpose, taskKey, value) {
    const next = { ...value };
    map.set(taskKey, next);
    try {
      if (GD.store && GD.store.set) {
        GD.store.set(retryStorageKey(purpose, taskKey), retrySnapshot(next));
        const keys = GD.store.keys ? GD.store.keys(RETRY_STORAGE_PREFIX) : [];
        if (keys.length > RETRY_PERSIST_MAX) {
          const rows = keys.map(key => ({ key, at: Number((GD.store.get(key, {}) || {}).updatedAt) || 0 }));
          rows.sort((a, b) => a.at - b.at);
          rows.slice(0, Math.max(0, rows.length - RETRY_PERSIST_MAX)).forEach(row => GD.store.remove(row.key));
        }
        // 清除兩週以前的殘留 task，避免 localStorage 無限增長。
        const cutoff = Date.now() - RETRY_PERSIST_TTL_MS;
        if (keys.length <= RETRY_PERSIST_MAX) keys.forEach(key => {
          const row = GD.store.get(key, {});
          if (Number(row && row.updatedAt) && Number(row.updatedAt) < cutoff) GD.store.remove(key);
        });
      }
    } catch (_) {}
    return next;
  }
  function deleteRetry(map, purpose, taskKey) {
    map.delete(taskKey);
    try { if (GD.store && GD.store.remove) GD.store.remove(retryStorageKey(purpose, taskKey)); } catch (_) {}
  }

  // Player-facing thinking events are an explicit allowlist. Internal failure reasons,
  // prompts, raw model output and API diagnostics must never be broadcast to room UI.
  function publicThinkingPayload(state) {
    if (!state) return null;
    const allowedTaskTypes = new Set(['turn', 'speech', 'vote', 'person_vote']);
    const taskType = allowedTaskTypes.has(String(state.taskType || '')) ? String(state.taskType) : 'speech';
    return {
      botId: String(state.botId || ''),
      taskType,
      via: 'gemini',
      waiting: !!state.waiting,
      retryAt: Number(state.retryAt) || 0,
      exhausted: !!state.exhausted,
      retryAvailable: !!state.retryAvailable,
      failureCode: state.failureCode === 'REQUEST_TOO_LARGE' ? 'REQUEST_TOO_LARGE' : '',
      progress: state.progress && Number.isFinite(Number(state.progress.completed)) && Number.isFinite(Number(state.progress.total))
        ? { completed: Math.max(0, Number(state.progress.completed)), total: Math.max(0, Number(state.progress.total)) } : null
    };
  }
  function emitThinking(state) {
    GD.bus.emit('thinking', publicThinkingPayload(state));
  }

  function setTaskStage(taskKey, taskType, botId, stage, resetClock = false) {
    const now = Date.now();
    const key = String(taskKey);
    const nextStage = String(stage || 'running');
    const row = taskRuntime.get(key) || { taskKey: key, taskType, botId, startedAt: now, stageDurations: {} };
    if (resetClock || !row.startedAt) {
      row.startedAt = now; row.warned = false; row.stageDurations = {};
      row.stageStartedAt = now; row.stage = nextStage;
    } else if (row.stage !== nextStage) {
      const previousStage = String(row.stage || 'unknown');
      const duration = Math.max(0, now - Number(row.stageStartedAt || row.updatedAt || now));
      row.stageDurations = row.stageDurations || {};
      row.stageDurations[previousStage] = (Number(row.stageDurations[previousStage]) || 0) + duration;
      row.stage = nextStage;
      row.stageStartedAt = now;
    } else if (!row.stageStartedAt) row.stageStartedAt = now;
    row.updatedAt = now;
    taskRuntime.set(key, row);
    return row;
  }

  function classifyTaskError(reason) {
    const value = String(reason || '').toLowerCase();
    if (/429|rate.?limit|too many requests|quota|resource_exhausted/.test(value)) return 'rate_limit_or_quota';
    if (/timeout|timed out|abort|deadline/.test(value)) return 'timeout';
    if (/network|fetch|offline|connection|firestore|transaction|提交/.test(value)) return 'network_or_commit';
    if (/json|parse|格式|schema/.test(value)) return 'json_or_schema';
    if (/揭露|private|資訊|洩漏|隱私/.test(value)) return 'information_disclosure';
    if (/查驗|真偽|主張|事實|evidence|claim/.test(value)) return 'evidence_or_fact';
    if (/合法|規則|驗收|validation|一致/.test(value)) return 'validation';
    return 'unknown';
  }

  // Stable, machine-readable failure contract. Keep classifyTaskError() for
  // legacy reports, while new audit rows use codes that separate Gemini,
  // parsing, evidence, policy and Firestore commit failures.
  function classifyTaskFailure(reason, stage = '') {
    const value = String(reason && (reason.message || reason.reason || reason) || '').toLowerCase();
    const where = String(stage || '').toLowerCase();
    if (/\b413\b|request entity too large|payload too large|content too large/.test(value))
      return { failureCode: 'REQUEST_TOO_LARGE', category: 'transport', retryable: false };
    if (/429|rate.?limit|too many requests|quota|resource_exhausted/.test(value))
      return { failureCode: 'GEMINI_RATE_LIMIT', category: 'provider', retryable: true };
    if (/api.?key|unauthori[sz]ed|forbidden|permission_denied|invalid.?credential/.test(value))
      return { failureCode: 'GEMINI_AUTH_FAILED', category: 'provider', retryable: false };
    if (/safety|blocked by.*policy|prompt.?blocked|finish.?reason.*safety/.test(value))
      return { failureCode: 'MODEL_SAFETY_REFUSAL', category: 'provider', retryable: false };
    if (/firestore|transaction|commit|提交/.test(value) || /commit/.test(where))
      return { failureCode: 'ROOM_COMMIT_FAILED', category: 'persistence', retryable: true };
    if (/timeout|timed out|abort|deadline/.test(value))
      return { failureCode: 'NETWORK_TIMEOUT', category: 'transport', retryable: true };
    if (/network|fetch|offline|connection|unavailable|failed to fetch/.test(value))
      return { failureCode: 'NETWORK_UNAVAILABLE', category: 'transport', retryable: true };
    if (/json|parse|schema|格式/.test(value))
      return { failureCode: 'RESPONSE_SCHEMA_INVALID', category: 'response', retryable: true };
    if (/揭露|private|資訊|洩漏|隱私/.test(value))
      return { failureCode: 'INFO_DISCLOSURE_BLOCKED', category: 'information_safety', retryable: true };
    if (/evidence|claim|查驗|真偽|主張|事實|證據/.test(value))
      return { failureCode: 'EVIDENCE_UNGROUNDED', category: 'information_integrity', retryable: true };
    if (/合法|規則|驗收|validation|一致|矛盾/.test(value))
      return { failureCode: 'DECISION_VALIDATION_FAILED', category: 'validation', retryable: true };
    if (/stale|context.*changed|任務上下文/.test(value))
      return { failureCode: 'STALE_TASK_CONTEXT', category: 'concurrency', retryable: false };
    return { failureCode: 'INTERNAL_UNKNOWN', category: 'internal', retryable: false };
  }

  // 只將階段與錯誤分類寫入當輪公開診斷；絕不寫入提示詞、原始回應或具體私有理由。
  async function updateRoundTaskAudit(botId, taskType, taskKey, status, fields = {}) {
    try {
      if (!GD.Net || !GD.Net.act) return false;
      return await GD.Net.act(room => {
        if (!room || room.gameId !== String(taskKey).split('|')[0]) return false;
        const targetRoundIdx = Number(String(taskKey).split('|')[1]);
        if (Number.isInteger(targetRoundIdx) && Number(room.currentRoundIdx) !== targetRoundIdx) return false;
        const rd = U.curRound(room);
        if (!rd) return false;
        rd.botTaskAudit = rd.botTaskAudit && typeof rd.botTaskAudit === 'object' ? rd.botTaskAudit : {};
        const previous = rd.botTaskAudit[botId] || {};
        const now = Date.now();
        const eventAt = Number(fields.eventAt) || now;
        const runtime = taskRuntime.get(String(taskKey)) || null;
        const stageDurations = { ...(previous.stageDurations || {}), ...((runtime && runtime.stageDurations) || {}) };
        const currentStageElapsedMs = runtime
          ? Math.max(0, eventAt - Number(runtime.stageStartedAt || eventAt)) : Number(previous.currentStageElapsedMs) || 0;
        // A delayed queued write must never overwrite a newer running/committed stage.
        if (Number(previous.updatedAt) > eventAt) return false;
        rd.botTaskAudit[botId] = {
          taskType: String(taskType || 'unknown'),
          status: String(status || 'running'),
          stage: String(fields.stage || previous.stage || 'queued'),
          taskId: String(taskKey).slice(-120),
          startedAt: Number(previous.startedAt) || Number(fields.startedAt) || eventAt,
          updatedAt: eventAt,
          elapsedMs: Math.max(0, Number(fields.elapsedMs ?? previous.elapsedMs) || 0),
          currentStageElapsedMs,
          stageDurations,
          generations: Math.max(0, Number(fields.generations ?? previous.generations) || 0),
          apiAttempts: Math.max(0, Number(fields.apiAttempts ?? previous.apiAttempts) || 0),
          rejectedAttempts: Math.max(0, Number(fields.rejectedAttempts ?? previous.rejectedAttempts) || 0),
          model: String(fields.model ?? previous.model ?? '').slice(0, 80),
          errorClass: String(fields.errorClass ?? previous.errorClass ?? '').slice(0, 48),
          failureCode: String(fields.failureCode ?? previous.failureCode ?? '').slice(0, 48),
          recoveredFromSavedResponse: !!(fields.recoveredFromSavedResponse ?? previous.recoveredFromSavedResponse),
          retryAt: Math.max(0, Number(fields.retryAt ?? previous.retryAt) || 0)
        };
        return true;
      });
    } catch (_) { return false; }
  }

  function automaticRepairAllowed(prior, failure, budgetBlocked) {
    if (budgetBlocked || Number(prior.automaticRestartCount || 0) >= 1) return false;
    if (Number(prior.lifetimeApiAttempts || 0) >= MAX_LIFETIME_ATTEMPTS_PER_TASK) return false;
    // Reserve at most one final request for repairable model/schema/validation failures;
    // transport errors and billing limits must wait for cooldown/manual intervention.
    const value = String(failure || '').toLowerCase();
    if (/\b413\b|request entity too large|payload too large|content too large|429|rate.?limit|quota|timeout|timed out|network|fetch|offline|connection/.test(value)) return false;
    return /json|格式|未通過|驗收|揭露|主張|查驗|合法|不一致|矛盾/.test(value);
  }

  function chooseThinkingLevel(taskType, room) {
    const fallback = GD.CONFIG.GEMINI_DEFAULT_THINKING_LEVEL || 'medium';
    if (taskType === 'person_vote') return 'high';
    // Only escalate for genuinely contradictory public evidence, never based on player role/color/seat.
    try {
      const deps = Speech && Speech.buildPublicClaimDependencies ? Speech.buildPublicClaimDependencies(room) : [];
      const seen = new Map();
      for (const row of deps) {
        if (!row || !row.beast) continue;
        if (!seen.has(row.beast)) seen.set(row.beast, new Set());
        seen.get(row.beast).add(row.claim);
      }
      const contradictions = [...seen.values()].filter(set => set.has('real') && set.has('fake')).length;
      if (contradictions >= 2) return 'high';
    } catch (_) {}
    return fallback;
  }

  function runWatchdog() {
    const cutoff = Math.max(30000, Number(GD.CONFIG.GEMINI_TASK_WATCHDOG_MS) || 85000);
    const now = Date.now();
    for (const [key, row] of taskRuntime) {
      if (!row || !inflight.has(key) || row.warned || now - Number(row.startedAt || now) < cutoff) continue;
      row.warned = true;
      row.updatedAt = now;
      // 不解除 inflight、不重送交易：Firestore transaction 無法靠 Promise.race 安全取消。
      // Gemini.generate 本身有 AbortController timeout；此處留下可供本機診斷的 stale heartbeat。
      updateRoundTaskAudit(row.botId, row.taskType, key, 'watchdog_stale', {
        stage: row.stage || 'unknown', elapsedMs: now - row.startedAt,
        errorClass: row.stage === 'committing' ? 'commit_still_pending' : 'task_no_progress'
      });
    }
    for (const [key, row] of taskRuntime) if (!inflight.has(key) && now - Number(row.updatedAt || row.startedAt || now) > 10 * 60 * 1000) taskRuntime.delete(key);
  }

  function mergeUsageTotals(prior, usage) {
    if (!usage || typeof usage !== 'object') return prior;
    const totals = prior.usageTotals || { inputTokens: 0, outputTokens: 0, thoughtsTokens: 0,
      cachedInputTokens: 0, totalTokens: 0, estimatedCostUSD: 0, calls: 0, byModel: {} };
    const model = String(usage.model || 'unknown');
    for (const field of ['inputTokens','outputTokens','thoughtsTokens','cachedInputTokens','totalTokens']) {
      totals[field] = (Number(totals[field]) || 0) + Math.max(0, Number(usage[field]) || 0);
    }
    totals.estimatedCostUSD = (Number(totals.estimatedCostUSD) || 0) + Math.max(0, Number(usage.estimatedCostUSD) || 0);
    totals.calls = (Number(totals.calls) || 0) + 1;
    totals.byModel = totals.byModel || {};
    const row = totals.byModel[model] || { inputTokens: 0, outputTokens: 0, thoughtsTokens: 0,
      cachedInputTokens: 0, totalTokens: 0, estimatedCostUSD: 0, calls: 0 };
    for (const field of ['inputTokens','outputTokens','thoughtsTokens','cachedInputTokens','totalTokens']) {
      row[field] = (Number(row[field]) || 0) + Math.max(0, Number(usage[field]) || 0);
    }
    row.estimatedCostUSD = (Number(row.estimatedCostUSD) || 0) + Math.max(0, Number(usage.estimatedCostUSD) || 0);
    row.calls = (Number(row.calls) || 0) + 1;
    totals.byModel[model] = row;
    prior.usageTotals = totals;
    return prior;
  }

  function quarantineUncommittedClaims(mind) {
    if (!mind || typeof mind !== 'object') return mind;
    // Strategy.plan is a proposal, not an utterance. Never persist its draft claims as
    // the Bot's public position; they have not been spoken and may not be readable facts.
    // The public ledger stays empty until an accepted Gemini statement is committed.
    mind.claims = [];
    mind.publicClaims = [];
    mind.publicClaimsPending = true;
    if (mind.geminiCognition && Object.prototype.hasOwnProperty.call(mind.geminiCognition, 'approvedClaims')) {
      mind.geminiCognition = { ...mind.geminiCognition };
      delete mind.geminiCognition.approvedClaims;
    }
    return mind;
  }

  function generationAttemptCount(prior) {
    const historyCount = Array.isArray(prior && prior.attemptHistory)
      ? prior.attemptHistory.filter(item => item && item.taskType === 'speech').length : 0;
    return Math.max(Number(prior && prior.generationCycles) || 0, historyCount);
  }

  function recordAttempt(prior, details = {}) {
    const history = Array.isArray(prior.attemptHistory) ? prior.attemptHistory.slice() : [];
    history.push({
      taskType: String(details.taskType || 'unknown'),
      generation: Number(details.generation) || Number(prior.generationCycles) || 0,
      httpAttempts: Number(details.httpAttempts) || 0,
      model: String(details.model || 'unknown').slice(0, 80),
      status: details.status === 'accepted' ? 'accepted' : 'rejected',
      reason: String(details.reason || '').slice(0, 700),
      // Raw rejected text is retained only in this driver's local retry storage, never in the shared room document or UI.
      rawResponse: String(details.rawResponse || '').slice(0, 1800),
      usage: details.usage && typeof details.usage === 'object' ? { ...details.usage } : null,
      at: Date.now()
    });
    prior.attemptHistory = history.slice(-12);
    return prior;
  }

  // Re-validate locally saved paid Gemini speech responses before spending another
  // request. This path uses the same parser, strategy checks and disclosure gates;
  // it never turns a rejected response into a canned/local speech.
  function recoverSavedSpeechCandidate(prior, bot, snap) {
    if (!prior || !Array.isArray(prior.attemptHistory) || !bot || !snap || !Speech) return null;
    const attempts = prior.attemptHistory.slice().reverse()
      .filter(item => item && item.taskType === 'speech' && item.status !== 'accepted' && String(item.rawResponse || '').trim());
    if (!attempts.length) return null;
    let plan, A, mind;
    try {
      const planned = Strategy.plan(bot, snap);
      plan = planned && planned.plan;
      A = planned && planned.A;
      if (!plan || !A) return null;
      const rd = U.curRound(snap);
      mind = quarantineUncommittedClaims((rd.mind && rd.mind[bot.id]) || {});
    } catch (_) { return null; }
    for (const attempt of attempts) {
      try {
        const parsed = Speech.parseAutonomyResponse(attempt.rawResponse, bot, snap, plan, A);
        if (!parsed || !parsed.ok) continue;
        const packet = parsed.value;
        const text = Speech.simplifyDialogue ? Speech.simplifyDialogue(packet.speech) : packet.speech;
        if (!text) continue;
        if (Speech.similarBotSpeech && Speech.similarBotSpeech(text, bot, snap, 0.52)) continue;
        const repeated = Speech.repeatedArgumentPattern && Speech.repeatedArgumentPattern(text, bot, snap, packet.speechAct, 2, 0.8);
        if (repeated && repeated.duplicate) continue;
        const teammateAudit = Speech.auditKnownTeammateConflict
          ? Speech.auditKnownTeammateConflict(packet, bot, snap) : { ok: true };
        if (!teammateAudit.ok) continue;

        const autonomousMode = packet.strategyMode;
        if (autonomousMode === 'confess' && GD.isGood(bot.role)) continue;
        const ownObservedClaims = ((A && A.ctx && A.ctx.myIns) || [])
          .filter(item => item && item.beastName && typeof (GD.Mind && GD.Mind.inspectionTruth ? GD.Mind.inspectionTruth(item) : item.displayedReal) === 'boolean')
          .map(item => ({ beast: String(item.beastName), real: !!(GD.Mind && GD.Mind.inspectionTruth ? GD.Mind.inspectionTruth(item) : item.displayedReal) }));
        const deceptionAllowed = !GD.isGood(bot.role) && ['lie', 'misdirect'].includes(packet.strategyMode);
        const publicClaimKeys = new Set((packet.publicClaims || []).map(item => `${item.beast}|${item.real}`));
        const publicClaimBeasts = new Set((packet.publicClaims || []).map(item => String(item.beast)));
        const withheldByAutonomy = ownObservedClaims.filter(item => deceptionAllowed
          ? !publicClaimBeasts.has(item.beast)
          : !publicClaimKeys.has(`${item.beast}|${item.real}`));
        const effectivePlan = {
          ...plan, autonomous: true, enforceClaimAllowlist: true, allowClaimContradictions: deceptionAllowed,
          beast: packet.selfPlan.targetBeast || null, claims: packet.publicClaims,
          allowXuFullDisclosure: bot.role === '許願' && packet.publicClaims.length === 2 && packet.selfPlan.risk === 'high',
          withheldClaims: withheldByAutonomy, withholdInfo: withheldByAutonomy.length > 0,
          publicSuspectBrief: null, askId: null, askKind: null, trueRoleSignal: null, xuYuanLine: null,
          roleDiscussionEvent: null, dialogueFocus: { type: 'autonomous', targetId: packet.selfPlan.targetPlayerId || null },
          confess: autonomousMode === 'confess' && !GD.isGood(bot.role), evilRolePerformance: false,
          bluff: false, hideBlind: false, revealBlind: false, roleAbilityCover: null,
          roleBluff: autonomousMode === 'role_bluff'
            ? { role: packet.roleClaim, kind: 'false_claim', explicitClaim: true, persist: false, origin: 'gemini-autonomy' } : null,
          fakeFangClaim: null, skillCoverStory: null
        };
        const validation = Speech.validate(text, bot, snap, effectivePlan, A);
        if (!validation || !validation.ok) continue;
        const disclosure = Speech.auditInformationDisclosure
          ? Speech.auditInformationDisclosure(text, bot, snap, effectivePlan) : { ok: true };
        if (!disclosure.ok) continue;
        const parsedFinal = GD.Claims && GD.Claims.parse ? GD.Claims.parse(text, snap, U.curRound(snap), bot.id) : {};
        const finalClaims = (parsedFinal.speakerClaims || parsedFinal.claims || []).map(item => ({ beast: item.beast, real: !!item.real }));
        const approvedKeys = new Set((packet.publicClaims || []).map(item => `${item.beast}|${!!item.real}`));
        if (finalClaims.some(item => !approvedKeys.has(`${item.beast}|${item.real}`))) continue;

        mind.source = 'gemini';
        mind.claims = finalClaims;
        mind.publicClaims = finalClaims;
        mind.publicClaimsPending = false;
        mind.geminiCognition = {
          round: Number(snap.currentRoundIdx) || 0, strategyMode: packet.strategyMode, selfPlan: packet.selfPlan,
          speechAct: packet.speechAct || 'direct-stance', tone: packet.tone || 'plain',
          structure: packet.structure || 'one-point', alternativesBrief: packet.alternativesBrief || [],
          opponentModels: packet.opponentModels, generatedAt: Date.now(),
          basis: 'own-private-observations-plus-public-game-records', approvedClaims: finalClaims,
          plannedApprovedClaims: (packet.publicClaims || []).map(item => ({ beast: item.beast, real: !!item.real }))
        };
        mind.gemini = {
          elapsedMs: Number(prior.elapsedMs) || 0,
          attempts: Number(prior.lifetimeApiAttempts) || 0,
          generations: generationAttemptCount(prior),
          models: [...new Set([...(prior.models || []), String(attempt.model || '')].filter(Boolean))],
          usedModel: String(attempt.model || ''),
          usage: prior.usageTotals || attempt.usage || null,
          lastUsage: attempt.usage || null
        };
        mind.geminiNote = '使用本機已保存的 Gemini 回覆重新驗收通過，未新增 API 呼叫。';
        mind.geminiGenerationAudit = {
          status: 'accepted', generations: generationAttemptCount(prior),
          httpAttempts: Number(prior.lifetimeApiAttempts) || 0,
          rejectedAttemptCount: attempts.length,
          totalUsage: prior.usageTotals || attempt.usage || null,
          recoveredFromSavedResponse: true
        };
        mind.speechActionAudit = {
          ok: true, why: null, focus: packet.selfPlan.stance || packet.strategyMode,
          focusTargetId: packet.selfPlan.targetPlayerId || null, downgraded: false,
          safeFallback: false, disclosureAudit: true, publicClaims: finalClaims,
          publicCalls: [...new Set([...(parsedFinal.speakerCalls || parsedFinal.callBeasts || []), parsedFinal.callBeast].filter(Boolean))],
          roleClaim: parsedFinal.selfRole || null,
          autonomy: { strategyMode: packet.strategyMode, speechAct: packet.speechAct, tone: packet.tone, structure: packet.structure, opponentModels: packet.opponentModels.length },
          recoveredFromSavedResponse: true
        };
        return { text, packet, plan: effectivePlan, A, mind, model: String(attempt.model || '') };
      } catch (_) {
        // A malformed/truncated local response is simply not recoverable.
      }
    }
    return null;
  }

  const Driver = { thinking: null, publicThinkingPayload, mergeUsageTotals, quarantineUncommittedClaims, getDecisionMap, setDecisionMap, clearDecisionMap, classifyTaskError, classifyTaskFailure, retryContextCompatible, automaticRepairAllowed, chooseThinkingLevel, setTaskStage, updateRoundTaskAudit, preflightVoteCommit, firstSchedulableVoteBot, recoverSavedVotePacket, recoverSavedSpeechCandidate, captureTaskContext, publicTaskContextSnapshot, sameTaskContext, taskContextMatches };

  /** 找出當前要驅動的房間 */
  function activeRoom() {
    if (!GD.Net) return null;
    return (GD.Net.room && GD.Net.room()) || (GD.Net.bgRoom && GD.Net.bgRoom()) || null;
  }

  // Every async Gemini task is bound to the exact room/game/phase/player
  // snapshot from which its prompt was built. currentSpeakerId alone is not a
  // sufficient commit guard: a delayed answer can otherwise land in a new room
  // that happens to have the same speaker ID.
  function taskDataFingerprint(value) {
    let source = '';
    try { source = JSON.stringify(value == null ? null : value); } catch (_) { source = String(value); }
    let hash = 2166136261;
    for (let index = 0; index < source.length; index++) hash = Math.imul(hash ^ source.charCodeAt(index), 16777619) >>> 0;
    return `${hash.toString(16)}:${source.length}`;
  }

  function captureTaskContext(room, taskType, botId) {
    if (!room) return null;
    const rd = U.curRound(room) || {};
    const actor = U.byId(room, botId) || {};
    const context = {
      roomId: String(room.roomId || ''), gameId: String(room.gameId || ''),
      roundIdx: Number(room.currentRoundIdx) || 0, roundNum: Number(rd.roundNum) || (Number(room.currentRoundIdx) + 1),
      status: String(room.status || ''), taskType: String(taskType || ''), botId: String(botId || ''),
      actorVoteBank: Number(actor.voteBank) || 0,
      // Only publicly observable roster coordinates are fingerprinted. Hidden role
      // assignments must never be put into a reversible low-entropy digest.
      rosterFingerprint: taskDataFingerprint((room.players || []).map(player => [String(player && player.id || ''), !!(player && player.isBot), Number(player && player.seatIndex) || 0])),
      beastsFingerprint: taskDataFingerprint((rd.beasts || []).map(item => String(item && item.name || ''))),
      passOrderFingerprint: taskDataFingerprint(Array.isArray(rd.passOrder) ? rd.passOrder.map(String) : []),
      speechOrderFingerprint: taskDataFingerprint(Array.isArray(rd.speechOrder) ? rd.speechOrder.map(String) : []),
      publicSpeechFingerprint: taskDataFingerprint((rd.speeches || []).map(sp => [String(sp && sp.id || ''), String(sp && sp.playerId || ''), String(sp && sp.text || '')])),
      // Hidden role assignments are compared in memory only, never converted to a persisted digest.
      _runtimeRoleSnapshot: JSON.stringify((room.players || []).map(player => [String(player && player.id || ''), String(player && player.role || '')]))
    };
    if (taskType === 'turn') {
      // Read-only snapshot: do not call Engine.log() here because it may activate
      // a delayed skill or repair pass-order state as a side effect.
      const playerLog = rd.turnLogs && rd.turnLogs[botId] || {};
      context.turnPlayerId = String(room.currentTurnPlayerId || '');
      context.passOrderLength = Array.isArray(rd.passOrder) ? rd.passOrder.length : 0;
      context.turnStep = String(playerLog && playerLog.step || '');
      // Raw private log snapshot is ephemeral in page memory only; do not hash or persist it.
      context._runtimeTurnLogSnapshot = JSON.stringify(playerLog || {});
    } else if (taskType === 'speech') {
      const index = Math.max(0, Number(rd.speechIndex) || 0);
      context.currentSpeakerId = String(room.currentSpeakerId || '');
      context.speechIndex = index;
      context.expectedSpeakerId = String(Array.isArray(rd.speechOrder) ? rd.speechOrder[index] || '' : '');
      context.speechCount = Array.isArray(rd.speeches) ? rd.speeches.length : 0;
    }
    if (taskType !== 'turn') {
      // Keep the exact private state only in this live JS object. FNV-style hashes
      // of low-entropy inspections can be guessed; therefore no private digest is persisted.
      context._runtimeOwnLogSnapshot = JSON.stringify(rd.turnLogs && rd.turnLogs[botId] || null);
    }
    return context;
  }

  function sameTaskContext(a, b) {
    if (!a || !b) return false;
    const keys = ['roomId', 'gameId', 'roundIdx', 'roundNum', 'status', 'taskType', 'botId',
      'turnPlayerId', 'passOrderLength', 'turnStep', 'currentSpeakerId', 'speechIndex', 'expectedSpeakerId', 'speechCount',
      'actorVoteBank', 'rosterFingerprint', 'beastsFingerprint', 'passOrderFingerprint',
      'speechOrderFingerprint', 'publicSpeechFingerprint'];
    if (!keys.every(key => String(a[key] ?? '') === String(b[key] ?? ''))) return false;
    // Reloaded retry records intentionally lack these memory-only snapshots and
    // cannot be reused as if their private prompt context were still identical.
    if (typeof a._runtimeRoleSnapshot !== 'string' || typeof b._runtimeRoleSnapshot !== 'string' ||
        a._runtimeRoleSnapshot !== b._runtimeRoleSnapshot) return false;
    if (a.taskType === 'turn') return typeof a._runtimeTurnLogSnapshot === 'string' &&
      typeof b._runtimeTurnLogSnapshot === 'string' && a._runtimeTurnLogSnapshot === b._runtimeTurnLogSnapshot;
    return typeof a._runtimeOwnLogSnapshot === 'string' && typeof b._runtimeOwnLogSnapshot === 'string' &&
      a._runtimeOwnLogSnapshot === b._runtimeOwnLogSnapshot;
  }

  function taskContextMatches(room, context) {
    if (!room || !context) return false;
    const live = captureTaskContext(room, context.taskType, context.botId);
    if (!live || !sameTaskContext(live, context)) return false;
    const player = U.byId(room, context.botId);
    if (!player || !player.isBot) return false;
    if (context.taskType === 'turn') return room.status === 'playing' && String(room.currentTurnPlayerId || '') === context.botId;
    if (context.taskType === 'speech') return room.status === 'discussion' &&
      String(room.currentSpeakerId || '') === context.botId && context.expectedSpeakerId === context.botId;
    if (context.taskType === 'vote') {
      const rd = U.curRound(room);
      return room.status === 'voting' && (!rd.votes || rd.votes[context.botId] === undefined);
    }
    if (context.taskType === 'person_vote') return room.status === 'person_voting' && !(room.personVotes || {})[context.botId];
    return false;
  }

  function retryContextCompatible(prior, context) {
    // A previous-version cache has no room identity or prompt-state fingerprint,
    // so it cannot be proven to belong to this exact task. Preserve safety over
    // reusing an unscoped paid response; new entries are recoverable by full context.
    return !prior || (!!prior.taskContext && sameTaskContext(prior.taskContext, context));
  }

  function isDriver(room) {
    if (!room || room.closed) return false;
    // A spectator may read and follow the room but must never run the Bot
    // scheduler, even when all human seats have left or this room is adopted
    // into the local background view.
    if (GD.Net && typeof GD.Net.isSpectator === 'function' && GD.Net.isSpectator(room)) return false;
    if (GD.Net.mode && GD.Net.mode() === 'solo') return true;

    // Online Bot execution requires the server-verified coordinator lease.
    // A public hostId change alone is never sufficient, and no heartbeat
    // timeout silently promotes another browser.
    return !!(GD.RoomSecurity && typeof GD.RoomSecurity.isCoordinator === 'function' &&
      GD.RoomSecurity.isCoordinator(room));
  }

  function mayBotAct(room, player) {
    if (!room || !player || player.isBot !== true) return false;
    // Ordinary pre-filled Bots keep their existing behavior. A Bot that occupies
    // a departed human's reclaimable seat must wait for the trusted host grant.
    if (player.reclaimable !== true || !String(player.replacedHumanId || '')) return true;
    if (GD.Net && typeof GD.Net.mode === 'function' && GD.Net.mode() === 'solo') return true;
    return !!(GD.RoomSecurity && typeof GD.RoomSecurity.isBotTakeoverApproved === 'function' &&
      GD.RoomSecurity.isBotTakeoverApproved(room, player));
  }

  /** 找出當前輪到哪個電腦玩家、要做什麼；沒有則回傳 null */
  function nextTask(room) {
    const key = (...a) => [room.gameId, room.currentRoundIdx, room.status, ...a].join('|');
    const bot = id => { const p = U.byId(room, id); return p && p.isBot && mayBotAct(room, p) ? p : null; };

    switch (room.status) {
      case 'playing': {
        const b = bot(room.currentTurnPlayerId);
        if (!b) return null;
        const taskKey = key(b.id, U.curRound(room).passOrder.length);
        const retry = getRetry(turnRetries, 'turn', taskKey);
        if (retry && retry.exhausted && !retry.pending) return null;
        const waitMs = retry ? Math.max(0, Number(retry.nextAt || 0) - Date.now()) : 0;
        return { type: 'turn', bot: b, key: taskKey, delay: Math.max(D.turn, waitMs) };
      }
      case 'discussion': {
        const b = bot(room.currentSpeakerId);
        if (!b) return null;
        const taskKey = key(b.id);
        const retry = getRetry(speechRetries, 'speech', taskKey);
        if (retry && retry.exhausted && !retry.pending) return null;
        const waitMs = retry ? Math.max(0, Number(retry.nextAt || 0) - Date.now()) : 0;
        return { type: 'speech', bot: b, key: taskKey, delay: Math.max(D.speech, waitMs) };
      }
      case 'voting': {
        const rd = U.curRound(room);
        if (rd.voteResults) return { type: 'advance', key: key('adv'), delay: 2000 };
        const missing = room.players.filter(p => p.isBot && (!rd.votes || rd.votes[p.id] === undefined));
        if (!missing.length) return null;
        const phaseKey = [room.gameId, room.currentRoundIdx, 'beast-vote'].join('|');
        const cache = getDecisionMap(voteDecisionCache, phaseKey);
        const bot = firstSchedulableVoteBot(missing.filter(player => mayBotAct(room, player)), cache, player => {
          const taskKey = key('vote-ai', player.id);
          const retry = getRetry(voteRetries, 'vote', taskKey);
          // After a code update, re-parse the locally retained Gemini output before
          // declaring the Bot permanently exhausted. This path makes zero API calls.
          return retry && retry.exhausted && !retry.pending
            ? { ...retry, savedResponseRecoverable: !!recoverSavedVotePacket(retry, player, room, 'beast') }
            : retry;
        });
        if (!bot) {
          // If uncached Bots remain but all are exhausted, leave the phase open for
          // manual Gemini retry. Commit only when every missing Bot has a decision.
          const unresolved = missing.some(player => !cache[player.id]);
          if (unresolved) return null;
          const commitRetry = voteCommitRetries.get(phaseKey) || null;
          if (commitRetry && commitRetry.exhausted) return null;
          const waitMs = commitRetry ? Math.max(0, Number(commitRetry.nextAt || 0) - Date.now()) : 0;
          return { type: 'vote-commit', key: key('vote-commit'), delay: Math.max(D.vote, waitMs) };
        }
        const taskKey = key('vote-ai', bot.id);
        const retry = getRetry(voteRetries, 'vote', taskKey);
        const waitMs = retry ? Math.max(0, Number(retry.nextAt || 0) - Date.now()) : 0;
        return { type: 'vote-ai', bot, key: taskKey, delay: Math.max(D.vote, waitMs), taskType: 'vote' };
      }
      case 'person_voting': {
        const missing = room.players.filter(p => p.isBot && !(room.personVotes || {})[p.id]);
        if (!missing.length) return null;
        const phaseKey = [room.gameId, 'person-vote'].join('|');
        const cache = getDecisionMap(personVoteDecisionCache, phaseKey);
        const bot = missing.filter(player => mayBotAct(room, player)).find(player => !cache[player.id]);
        if (!bot) {
          // An unapproved reclaimable Bot is still a missing voter. Never commit
          // a partial final-vote set while its host decision is pending.
          if (missing.some(player => !cache[player.id])) return null;
          return { type: 'person-vote-commit', key: key('person-vote-commit'), delay: D.vote };
        }
        const taskKey = key('person-vote-ai', bot.id);
        const retry = getRetry(personVoteRetries, 'person-vote', taskKey);
        if (retry && retry.exhausted && !retry.pending) return null;
        const waitMs = retry ? Math.max(0, Number(retry.nextAt || 0) - Date.now()) : 0;
        return { type: 'person-vote-ai', bot, key: taskKey, delay: Math.max(D.vote, waitMs), taskType: 'person_vote' };
      }
      case 'gameover':
        if (room.gameOver && !room.learning) return { type: 'learn', key: key('learn'), delay: 400 };
        if (room.gameOver && room.learning && GD.Memory && !GD.Memory.isArchived(room.gameId))
          return { type: 'archive', key: key('archive'), delay: 700 };
        return null;
      default: return null;
    }
  }

  /* ----------------------------------------------------------------- 各類動作 */

  function withPublicVoiceContext(room, callback) {
    const restore = GD.Conversation && GD.Conversation.injectTemporary ? GD.Conversation.injectTemporary(room) : () => {};
    try { return callback(); } finally { restore(); }
  }

  async function doTurn(botId, taskKey) {
    const liveRoom = activeRoom();
    if (!liveRoom) return false;
    const snap = JSON.parse(JSON.stringify(liveRoom));
    const bot = U.byId(snap, botId);
    if (!bot || snap.status !== 'playing' || snap.currentTurnPlayerId !== botId) {
      deleteRetry(turnRetries, 'turn', taskKey);
      return true; // 已換人／換階段，舊任務自然失效。
    }
    const taskContext = captureTaskContext(snap, 'turn', botId);
    const restoreConversation = GD.Conversation && GD.Conversation.injectTemporary ? GD.Conversation.injectTemporary(snap) : () => {};
    let prior = getRetry(turnRetries, 'turn', taskKey);
    if (!retryContextCompatible(prior, taskContext)) { deleteRetry(turnRetries, 'turn', taskKey); prior = null; }
    prior = prior || {
      generationCycles: 0, totalApiAttempts: 0, lifetimeApiAttempts: 0, localFailureCycles: 0, manualRetryCount: 0,
      modelCursor: 0, retryModel: null, elapsedMs: 0, models: [], lastFailure: '', nextAt: 0, pending: null, usageTotals: null, attemptHistory: []
    };
    prior.taskContext = taskContext;
    let packet = prior.pending && prior.pending.packet || null;
    let mind = prior.pending && prior.pending.mind || null;
    let plan = prior.pending && prior.pending.plan || null;
    let A = prior.pending && prior.pending.A || null;
    let metrics = { elapsedMs: 0, attempts: 0, models: [], usedModel: null, usage: null };
    let failure = '';
    let generatedRaw = '';

    try {
      // Engine.log 只在本地快照建立當前行動視角；真正修改必須在下方 Net.act 交易內重做。
      Engine.log(snap, botId);
      if (!plan || !A) {
        const planned = Strategy.plan(bot, snap);
        plan = planned.plan; A = planned.A;
        mind = quarantineUncommittedClaims(U.curRound(snap).mind[botId] || {});
        U.curRound(snap).mind[botId] = mind;
      }

      if (!packet) {
        if (!Gemini || !Gemini.enabled || !Gemini.enabled()) { failure = 'Gemini 雲端行動決策未啟用；保留目前玩家與傳牌順位。'; noteLocalFailure(prior); }
        else if (!Speech || !Speech.buildTurnAutonomyPrompt || !Speech.parseTurnAutonomyResponse) { failure = 'Gemini 自主行動模組尚未載入。'; noteLocalFailure(prior); }
        else if (prior.totalApiAttempts >= MAX_SPEECH_HTTP_ATTEMPTS || prior.generationCycles >= MAX_SPEECH_GENERATIONS || prior.lifetimeApiAttempts >= MAX_LIFETIME_ATTEMPTS_PER_TASK || prior.localFailureCycles >= MAX_LOCAL_FAILURE_CYCLES) {
          failure = '本次行動已達 Gemini 呼叫預算上限，等待手動重試。';
          prior.exhausted = true;
        } else {
          const configuredModels = Array.isArray(GD.CONFIG.GEMINI_MODELS) ? GD.CONFIG.GEMINI_MODELS.filter(Boolean) : [];
          const selectedModel = prior.retryModel || configuredModels[Math.min(Number(prior.modelCursor) || 0, Math.max(0, configuredModels.length - 1))];
          if (!selectedModel) throw new Error('沒有可用的 Gemini 行動模型');
          let prompt = Speech.buildTurnAutonomyPrompt(bot, snap, plan, A, { compact: !!prior.compactPrompt });
          if (prior.lastFailure && !isRequestTooLarge(prior.lastFailure)) {
            prompt += `\n\n【上一份行動決策未通過驗收】\n${String(prior.lastFailure).slice(0, 700)}\n請保留策略自主性，修正 JSON 的查驗數量、技能合法性或傳牌對象。`;
          }
          Gemini.setUsageContext && Gemini.setUsageContext({ gameId: snap.gameId, purpose: 'turn-decision', botId });
          generatedRaw = await Gemini.generate(prompt, {
            temperature: Number(GD.CONFIG.GEMINI_DECISION_TEMPERATURE) || 1.0, thinkingLevel: chooseThinkingLevel('turn', snap), maxTokens: Number(GD.CONFIG.GEMINI_TURN_MAX_OUTPUT_TOKENS) || 1800, responseMimeType: 'application/json',
            models: [selectedModel], maxAttempts: 1
          });
          const raw = generatedRaw;
          metrics = {
            elapsedMs: Number(Gemini.state.lastCallMs) || 0,
            attempts: Number(Gemini.state.lastAttempts) || 0,
            models: Array.isArray(Gemini.state.lastAttemptModels) ? Gemini.state.lastAttemptModels.slice() : [],
            usedModel: Gemini.state.lastModel || selectedModel,
            usage: Gemini.state.lastUsage ? { ...Gemini.state.lastUsage } : null
          };
          mergeUsageTotals(prior, metrics.usage);
          prior.models = [...new Set([...(prior.models || []), ...(metrics.models || [])])];
          prior.elapsedMs = (Number(prior.elapsedMs) || 0) + metrics.elapsedMs;
          if (metrics.attempts > 0) {
            prior.totalApiAttempts += metrics.attempts;
            prior.lifetimeApiAttempts += metrics.attempts;
            prior.generationCycles += 1;
          }
          if (raw && Gemini.state.lastModel) prior.retryModel = Gemini.state.lastModel;
          else if (metrics.attempts > 0) {
            // 失敗模型移至下一個已支援模型；429 仍依 Retry-After 冷卻，不在同一輪追加請求。
            prior.modelCursor = configuredModels.length ? ((Number(prior.modelCursor) || 0) + 1) % configuredModels.length : 0;
            prior.retryModel = null;
          }
          Gemini.setUsageContext && Gemini.setUsageContext(null);
          if (!raw) failure = Gemini.state.lastError || 'Gemini 沒有產生行動決策。';
          else {
            const parsed = Speech.parseTurnAutonomyResponse(raw, bot, snap, plan, A);
            if (!parsed.ok) failure = parsed.why || 'Gemini 行動決策未通過規則驗收。';
            else packet = parsed.value;
          }
        }
      }
    } catch (error) {
      failure = String(error && error.message || error || 'Gemini 行動決策發生未知錯誤');
      if (!(Number(metrics.attempts) > 0)) noteLocalFailure(prior);
    } finally {
      Gemini && Gemini.setUsageContext && Gemini.setUsageContext(null);
      restoreConversation();
    }

    // A room switch, round transition, or another actor advancing the turn while
    // Gemini was generating invalidates the answer. Do not persist it as a retry
    // for whichever room happens to be active now.
    if (!taskContextMatches(activeRoom(), taskContext)) return false;

    if (!packet) {
      const now = Date.now();
      const cooldown = Math.max(Number(Gemini && Gemini.state && Gemini.state.cooldownUntil) || 0,
        Number(Gemini && Gemini.state && Gemini.state.circuitUntil) || 0);
      const nextAt = cooldown > now ? cooldown : now + Math.min(30000, 1200 * Math.pow(2, Math.min(5, prior.generationCycles || 0)));
      const budgetBlocked = isBudgetBlocked(snap.gameId);
      const requestTooLarge = isRequestTooLarge(failure);
      const wasCompactPrompt = !!prior.compactPrompt;
      // One 413 triggers one compact turn-prompt retry. A second 413 stops safely.
      if (requestTooLarge && !wasCompactPrompt) prior.compactPrompt = true;
      const exhausted = (requestTooLarge && wasCompactPrompt) || budgetBlocked || prior.totalApiAttempts >= MAX_SPEECH_HTTP_ATTEMPTS || prior.generationCycles >= MAX_SPEECH_GENERATIONS || prior.lifetimeApiAttempts >= MAX_LIFETIME_ATTEMPTS_PER_TASK || prior.localFailureCycles >= MAX_LOCAL_FAILURE_CYCLES;
      recordAttempt(prior, { taskType: 'turn', generation: prior.generationCycles, httpAttempts: metrics.attempts,
        model: metrics.usedModel, reason: failure, rawResponse: generatedRaw, usage: metrics.usage });
      setRetry(turnRetries, 'turn', taskKey, { ...prior, plan, A, mind, lastFailure: failure || 'Gemini 尚未回傳合法行動決策。', nextAt: exhausted ? 0 : nextAt, exhausted, budgetBlocked, pending: null });
      await updateRoundTaskAudit(botId, 'turn', taskKey, exhausted ? 'exhausted' : 'retry_wait', {
        stage: 'generation_or_validation', elapsedMs: Number(prior.elapsedMs) || 0,
        generations: Number(prior.generationCycles) || 0, apiAttempts: Number(prior.lifetimeApiAttempts) || 0,
        rejectedAttempts: Array.isArray(prior.attemptHistory) ? prior.attemptHistory.filter(item => item && item.status !== 'accepted').length : 0,
        model: metrics.usedModel || '', errorClass: classifyTaskError(failure),
        failureCode: classifyTaskFailure(failure, 'generation_or_validation').failureCode, retryAt: exhausted ? 0 : nextAt
      });
      Driver.thinking = {
        botId, name: bot.name, taskType: 'turn', via: 'gemini', waiting: true,
        attempt: Number(prior.generationCycles) || 0,
        totalApiAttempts: Number(prior.lifetimeApiAttempts) || 0,
        reason: failure || 'Gemini 尚未回傳合法行動決策。', retryAt: exhausted ? 0 : nextAt,
        exhausted, failureCode: requestTooLarge ? 'REQUEST_TOO_LARGE' : '',
        retryAvailable: exhausted && !budgetBlocked && prior.manualRetryCount < MAX_MANUAL_RESTARTS && prior.lifetimeApiAttempts < MAX_LIFETIME_ATTEMPTS_PER_TASK
      };
      emitThinking(Driver.thinking);
      return false;
    }

    // 記錄已驗收的成功生成；原始 JSON 只留本機 retry debug，不寫進共用房間。
    if (metrics.attempts > 0) recordAttempt(prior, { taskType: 'turn', generation: prior.generationCycles,
      httpAttempts: metrics.attempts, model: metrics.usedModel, status: 'accepted', usage: metrics.usage });
    // 把已驗收決策暫存；Firestore 暫時失敗時只重送同一份決策，不再次付費呼叫 Gemini。
    const cognition = {
      ...(mind && mind.geminiCognition || {}),
      round: Number(snap.currentRoundIdx) || 0,
      opponentModels: packet.opponentModels,
      turnDecision: { inspectBeasts: packet.inspectBeasts, skillAction: packet.skillAction, skillFormatSource: packet.skillFormatSource || 'canonical', nextPlayerId: packet.nextPlayerId, selfPlan: packet.selfPlan },
      generatedAt: Date.now(), basis: 'gemini-autonomous-own-view-and-public-game-records'
    };
    mind = { ...(mind || {}), source: 'gemini', geminiCognition: cognition,
      gemini: { elapsedMs: Number(prior.elapsedMs) || 0, attempts: Number(prior.lifetimeApiAttempts) || 0,
        generations: Number(prior.generationCycles) || 0, models: [...new Set([...(prior.models || []), ...metrics.models])],
        usedModel: metrics.usedModel, usage: prior.usageTotals || metrics.usage, lastUsage: metrics.usage || null },
      geminiGenerationAudit: { status: 'accepted', generations: Number(prior.generationCycles) || 1,
        httpAttempts: Number(prior.lifetimeApiAttempts) || 0,
        rejectedAttemptCount: (Array.isArray(prior.attemptHistory) ? prior.attemptHistory : []).filter(item => item.status !== 'accepted').length,
        totalUsage: prior.usageTotals || metrics.usage || null } };
    const pending = { packet, mind, plan, A };
    setRetry(turnRetries, 'turn', taskKey, { ...prior, packet, mind, plan, A, pending, exhausted: false, nextAt: 0 });

    const committed = await GD.Net.act(room => {
      if (!taskContextMatches(room, taskContext)) return false;
      const actualBot = U.byId(room, botId);
      if (!actualBot || !actualBot.isBot) return false;
      const rd = U.curRound(room);
      const log = Engine.log(room, botId);
      if (log.step === 'a') {
        for (const beast of packet.inspectBeasts) {
          const result = Engine.inspect(room, botId, beast);
          if (!result) return false;
        }
      }
      const refreshed = Engine.log(room, botId);
      if (refreshed.step === 'b') {
        if (!Engine.skill(room, botId, packet.skillAction)) return false;
      }
      const afterSkill = Engine.log(room, botId);
      if (afterSkill.step === 'c') {
        if (!Engine.pass(room, botId, packet.nextPlayerId)) return false;
      }
      const latestRound = U.curRound(room);
      latestRound.mind[botId] = mind;
      latestRound.turnDecisionAudit = latestRound.turnDecisionAudit || {};
      latestRound.turnDecisionAudit[botId] = { source: 'gemini', inspectBeasts: packet.inspectBeasts.slice(), skillAction: { ...packet.skillAction }, skillFormatSource: packet.skillFormatSource || 'canonical', nextPlayerId: packet.nextPlayerId, committedAt: Date.now() };
      return true;
    });

    if (committed) {
      deleteRetry(turnRetries, 'turn', taskKey);
      Driver.thinking = null;
      emitThinking(null);
      return true;
    }

    const current = getRetry(turnRetries, 'turn', taskKey) || prior;
    current.pending = pending;
    current.nextAt = Date.now() + 2500;
    current.exhausted = false;
    setRetry(turnRetries, 'turn', taskKey, current);
    await updateRoundTaskAudit(botId, 'turn', taskKey, 'commit_retry_wait', {
      stage: 'commit_pending', elapsedMs: Number(prior.elapsedMs) || 0,
      generations: Number(prior.generationCycles) || 0, apiAttempts: Number(prior.lifetimeApiAttempts) || 0,
      model: metrics.usedModel || '', errorClass: 'network_or_commit',
      failureCode: classifyTaskFailure('Firestore transaction commit failed', 'commit').failureCode, retryAt: current.nextAt
    });
    Driver.thinking = { botId, name: bot.name, taskType: 'turn', via: 'gemini', waiting: true, reason: '行動決策已生成，但房間狀態尚未確認提交；將重送同一決策，不再次呼叫 Gemini。', retryAt: current.nextAt, exhausted: false };
    emitThinking(Driver.thinking);
    return false;
  }

  async function doSpeech(botId, taskKey) {
    const cur = activeRoom();
    if (!cur) return false;
    const snap = JSON.parse(JSON.stringify(cur));
    const bot = U.byId(snap, botId);
    if (!bot || snap.currentSpeakerId !== botId) return false;
    const taskContext = captureTaskContext(snap, 'speech', botId);
    const restoreConversation = GD.Conversation && GD.Conversation.injectTemporary ? GD.Conversation.injectTemporary(snap) : () => {};

    let plan = null, A = null, mind = null, text = null, packet = null;
    let failure = '';
    let generatedRaw = '';
    let geminiMetrics = { elapsedMs: 0, attempts: 0, models: [], usedModel: null, usage: null };
    let prior = getRetry(speechRetries, 'speech', taskKey);
    if (!retryContextCompatible(prior, taskContext)) { deleteRetry(speechRetries, 'speech', taskKey); prior = null; }
    prior = prior || {
      generationCycles: 0, totalApiAttempts: 0, lifetimeApiAttempts: 0, localFailureCycles: 0, manualRetryCount: 0,
      automaticRestartCount: 0, modelCursor: 0, retryModel: null, elapsedMs: 0, models: [], lastFailure: '', nextAt: 0, pending: null
    };
    prior.taskContext = taskContext;
    const taskStartedAt = Date.now();
    let recoveredFromSavedResponse = false;
    if (!prior.pending && Array.isArray(prior.attemptHistory) && prior.attemptHistory.some(item =>
      item && item.taskType === 'speech' && item.status !== 'accepted' && String(item.rawResponse || '').trim())) {
      const recovered = recoverSavedSpeechCandidate(prior, bot, snap);
      if (recovered) {
        text = recovered.text; packet = recovered.packet; plan = recovered.plan; A = recovered.A; mind = recovered.mind;
        geminiMetrics = { elapsedMs: 0, attempts: 0, models: recovered.model ? [recovered.model] : [],
          usedModel: recovered.model || null, usage: null };
        recoveredFromSavedResponse = true;
        prior.recoveredFromSavedResponse = true;
      }
    }
    setTaskStage(taskKey, 'speech', botId, prior.pending || recoveredFromSavedResponse ? 'commit_pending' : 'generating');
    if (!prior.pending) await updateRoundTaskAudit(botId, 'speech', taskKey, 'running', {
      stage: recoveredFromSavedResponse ? 'commit_pending' : 'generating', startedAt: taskStartedAt, elapsedMs: Number(prior.elapsedMs) || 0,
      generations: Number(prior.generationCycles) || 0, apiAttempts: Number(prior.totalApiAttempts) || 0
    });

    // 已經通過驗收、但 Firestore 暫時沒有提交成功時，重送同一份已生成台詞；不可為重試提交再次燒 Gemini。
    if (prior.pending && prior.pending.text) {
      text = prior.pending.text;
      mind = prior.pending.mind || null;
      plan = prior.pending.plan || null;
      A = prior.pending.A || null;
      packet = prior.pending.packet || null;
    }

    if (!text) {
      Driver.thinking = { botId, name: bot.name, via: 'gemini', waiting: false };
      emitThinking(Driver.thinking);
      try {
        if (!Gemini || !Gemini.enabled || !Gemini.enabled()) {
          failure = 'Gemini 雲端發言目前未啟用；本輪 AI 發言暫停。'; noteLocalFailure(prior);
        } else if (!Speech || !Speech.buildAutonomyPrompt || !Speech.parseAutonomyResponse || !Speech.validate) {
          failure = '自主決策發言模組未載入，不能安全產生 AI 發言。'; noteLocalFailure(prior);
        } else if (prior.totalApiAttempts >= MAX_SPEECH_HTTP_ATTEMPTS || prior.generationCycles >= MAX_SPEECH_GENERATIONS || prior.lifetimeApiAttempts >= MAX_LIFETIME_ATTEMPTS_PER_TASK || prior.localFailureCycles >= MAX_LOCAL_FAILURE_CYCLES) {
          failure = '本段發言已達 Gemini 呼叫預算上限，等待玩家手動重試。';
          prior.exhausted = true;
        } else {
          // 同一段發言最多三次實際 HTTP 請求。內容驗收失敗時沿用同一模型修正；服務錯誤才循序切換模型。
          if (prior.plan && prior.A) {
            plan = prior.plan;
            A = prior.A;
            snap.rounds[snap.currentRoundIdx].mind[botId] = prior.mind || snap.rounds[snap.currentRoundIdx].mind[botId];
          } else {
            const res = Strategy.plan(bot, snap);
            plan = res.plan;
            A = res.A;
            prior.plan = plan;
            prior.A = A;
            mind = quarantineUncommittedClaims(snap.rounds[snap.currentRoundIdx].mind[botId] || {});
            snap.rounds[snap.currentRoundIdx].mind[botId] = mind;
            prior.mind = mind;
          }
          mind = mind || snap.rounds[snap.currentRoundIdx].mind[botId];
          if (!prior.pending) {
            mind = quarantineUncommittedClaims(mind || {});
            snap.rounds[snap.currentRoundIdx].mind[botId] = mind;
          }

          const configuredModels = Array.isArray(GD.CONFIG.GEMINI_MODELS) ? GD.CONFIG.GEMINI_MODELS.filter(Boolean) : [];
          const selectedModel = prior.retryModel || configuredModels[Math.min(Number(prior.modelCursor) || 0, Math.max(0, configuredModels.length - 1))];
          if (!selectedModel) throw new Error('沒有可用的 Gemini 模型');
          let prompt = Speech.buildAutonomyPrompt(bot, snap, plan, A);
          if (GD.Memory && GD.Memory.promptContext) prompt += await GD.Memory.promptContext(bot, snap, 'speech');
          if (prior.lastFailure) {
            prompt += `\n\n【上一份輸出未通過程式驗收：最小修補】\n分類：${classifyTaskError(prior.lastFailure)}\n問題摘要：${String(prior.lastFailure).slice(0, 420)}\n只修正這個違規點；保留已合法的策略、目標與可公開資訊，不要重做整份推理，也不要照抄上一位的論證骨架。重新檢查所有事實與公開資訊來源。`;
          }
          Gemini.setUsageContext && Gemini.setUsageContext({ gameId: snap.gameId, purpose: 'speech', botId });
          generatedRaw = await Gemini.generate(prompt, {
            temperature: Number(GD.CONFIG.GEMINI_SPEECH_TEMPERATURE) || 1.0,
            thinkingLevel: chooseThinkingLevel('speech', snap),
            maxTokens: Number(GD.CONFIG.GEMINI_SPEECH_MAX_OUTPUT_TOKENS) || 2400,
            responseMimeType: 'application/json',
            models: [selectedModel],
            maxAttempts: 1
          });
          const raw = generatedRaw;
          geminiMetrics = {
            elapsedMs: Number(Gemini.state.lastCallMs) || 0,
            attempts: Number(Gemini.state.lastAttempts) || 0,
            models: Array.isArray(Gemini.state.lastAttemptModels) ? Gemini.state.lastAttemptModels.slice() : [],
            usedModel: Gemini.state.lastModel || selectedModel,
            usage: Gemini.state.lastUsage ? { ...Gemini.state.lastUsage } : null
          };
          mergeUsageTotals(prior, geminiMetrics.usage);
          prior.models = [...new Set([...(prior.models || []), ...(geminiMetrics.models || [])])];
          prior.elapsedMs = (Number(prior.elapsedMs) || 0) + geminiMetrics.elapsedMs;
          if (geminiMetrics.attempts > 0) {
            prior.totalApiAttempts = (Number(prior.totalApiAttempts) || 0) + geminiMetrics.attempts;
            prior.lifetimeApiAttempts = (Number(prior.lifetimeApiAttempts) || 0) + geminiMetrics.attempts;
            prior.generationCycles = (Number(prior.generationCycles) || 0) + 1;
          }
          Gemini.setUsageContext && Gemini.setUsageContext(null);
          if (raw && Gemini.state.lastModel) prior.retryModel = Gemini.state.lastModel;
          else if (geminiMetrics.attempts > 0) {
            // 失敗模型移至下一個已支援模型；429 不在同一輪重複消耗請求。
            prior.modelCursor = configuredModels.length ? ((Number(prior.modelCursor) || 0) + 1) % configuredModels.length : 0;
            prior.retryModel = null;
          }

          if (!raw) {
            failure = Gemini.state.lastError || 'Gemini 沒有回傳可用內容。';
          } else {
            const parsedPacket = Speech.parseAutonomyResponse(raw, bot, snap, plan, A);
            if (!parsedPacket.ok) {
              failure = parsedPacket.why || 'Gemini 自主決策格式未通過驗收';
            } else {
              packet = parsedPacket.value;
              const teammateAudit = Speech.auditKnownTeammateConflict
                ? Speech.auditKnownTeammateConflict(packet, bot, snap) : { ok: true };
              if (!teammateAudit.ok) failure = teammateAudit.why || '公開主張與固定隊友當輪立場不一致，需重新考慮協作策略。';
              text = Speech.simplifyDialogue ? Speech.simplifyDialogue(packet.speech) : packet.speech;
              const nearDuplicate = Speech.similarBotSpeech && Speech.similarBotSpeech(text, bot, snap, 0.52);
              if (!failure && nearDuplicate) failure = '台詞文字與前面電腦玩家過度相似，請改寫句子與論述方式。';
              const repeatedPattern = Speech.repeatedArgumentPattern && Speech.repeatedArgumentPattern(text, bot, snap, packet.speechAct, 2, 0.8);
              if (!failure && repeatedPattern && repeatedPattern.duplicate) {
                failure = `論證骨架重複：已有 ${repeatedPattern.similarCount} 位電腦玩家使用相近的論點組合（${repeatedPattern.tags.join('、')}），請換一種言語行動；不得為了多樣性捏造新資訊。`;
              }
              // 模型可自行選擇公開主張子集合、討論目標與策略姿態；硬性資訊安全仍由程式把關。
              const autonomousMode = packet.strategyMode;
              if (autonomousMode === 'confess' && GD.isGood(bot.role)) {
                failure = '好人角色不能選擇認壞策略。';
              }
              const ownObservedClaims = ((A && A.ctx && A.ctx.myIns) || [])
                .filter(item => item && item.beastName && typeof (GD.Mind && GD.Mind.inspectionTruth ? GD.Mind.inspectionTruth(item) : item.displayedReal) === 'boolean')
                .map(item => ({ beast: String(item.beastName), real: !!(GD.Mind && GD.Mind.inspectionTruth ? GD.Mind.inspectionTruth(item) : item.displayedReal) }));
              const deceptionAllowed = !GD.isGood(bot.role) && ['lie', 'misdirect'].includes(packet.strategyMode);
              const publicClaimKeys = new Set((packet.publicClaims || []).map(item => `${item.beast}|${item.real}`));
              const publicClaimBeasts = new Set((packet.publicClaims || []).map(item => String(item.beast)));
              // A deliberate false claim may replace the public version of that one beast,
              // but it must not unlock every other private inspection held by the deceiver.
              const withheldByAutonomy = ownObservedClaims.filter(item => deceptionAllowed
                ? !publicClaimBeasts.has(item.beast)
                : !publicClaimKeys.has(`${item.beast}|${item.real}`));
              const effectivePlan = {
                ...plan,
                autonomous: true,
                enforceClaimAllowlist: true,
                allowClaimContradictions: deceptionAllowed,
                beast: packet.selfPlan.targetBeast || null,
                claims: packet.publicClaims,
                allowXuFullDisclosure: bot.role === '許願' && packet.publicClaims.length === 2 && packet.selfPlan.risk === 'high',
                withheldClaims: withheldByAutonomy,
                withholdInfo: withheldByAutonomy.length > 0,
                publicSuspectBrief: null,
                askId: null,
                askKind: null,
                trueRoleSignal: null,
                xuYuanLine: null,
                roleDiscussionEvent: null,
                dialogueFocus: { type: 'autonomous', targetId: packet.selfPlan.targetPlayerId || null },
                confess: autonomousMode === 'confess' && !GD.isGood(bot.role),
                evilRolePerformance: false,
                bluff: false,
                hideBlind: false,
                revealBlind: false,
                roleAbilityCover: null,
                // The model may autonomously choose a legal non-Fang good-role bluff; Engine/Speech still enforce hard role safety.
                roleBluff: autonomousMode === 'role_bluff' ? { role: packet.roleClaim, kind: 'false_claim', explicitClaim: true, persist: false, origin: 'gemini-autonomy' } : null,
                fakeFangClaim: null,
                skillCoverStory: null
              };
              const validation = failure ? { ok: false, why: failure } : Speech.validate(text, bot, snap, effectivePlan, A);
              if (!validation.ok) {
                failure = `Gemini 自主台詞未通過安全／事實驗收：${validation.why || 'unknown'}`;
              } else {
                const disclosureAudit = Speech.auditInformationDisclosure
                  ? Speech.auditInformationDisclosure(text, bot, snap, effectivePlan)
                  : { ok: true };
                if (!disclosureAudit.ok) {
                  failure = `Gemini 自主台詞違反資訊揭露規則：${disclosureAudit.why || 'unknown'}`;
                } else {
                  plan = effectivePlan;
                  mind = mind || {};
                  mind.source = 'gemini';
                  mind.geminiCognition = {
                    round: Number(snap.currentRoundIdx) || 0,
                    strategyMode: packet.strategyMode,
                    selfPlan: packet.selfPlan,
                    speechAct: packet.speechAct || 'direct-stance',
                    tone: packet.tone || 'plain',
                    structure: packet.structure || 'one-point',
                    alternativesBrief: packet.alternativesBrief || [],
                    opponentModels: packet.opponentModels,
                    generatedAt: Date.now(),
                    basis: 'own-private-observations-plus-public-game-records',
                    approvedClaims: packet.publicClaims
                  };
                  mind.gemini = {
                    elapsedMs: Number(prior.elapsedMs) || 0,
                    attempts: (Number(prior.lifetimeApiAttempts) || Number(prior.totalApiAttempts) || 0),
                    generations: generationAttemptCount(prior),
                    models: [...new Set([...(prior.models || []), ...geminiMetrics.models])],
                    usedModel: geminiMetrics.usedModel,
                    usage: prior.usageTotals || geminiMetrics.usage,
                    lastUsage: geminiMetrics.usage || null
                  };
                  mind.geminiNote = generationAttemptCount(prior) > 1 ? `Gemini 經 ${generationAttemptCount(prior)} 次生成後通過驗收` : null;
                  const parsedFinal = GD.Claims && GD.Claims.parse ? GD.Claims.parse(text, snap, U.curRound(snap), botId) : {};
                  const finalClaims = (parsedFinal.speakerClaims || parsedFinal.claims || []).map(item => ({ beast: item.beast, real: !!item.real }));
                  const approvedKeys = new Set((packet.publicClaims || []).map(item => `${item.beast}|${!!item.real}`));
                  if (finalClaims.some(item => !approvedKeys.has(`${item.beast}|${item.real}`))) {
                    failure = '最終台詞的本人真偽主張與核准公開清單不一致。';
                  } else {
                    // The canonical mind record must reflect the generated speech, not the pre-Gemini local shadow plan.
                    mind.claims = finalClaims;
                    mind.publicClaims = finalClaims;
                    mind.publicClaimsPending = false;
                    mind.geminiCognition = { ...mind.geminiCognition, approvedClaims: finalClaims,
                      plannedApprovedClaims: (packet.publicClaims || []).map(item => ({ beast: item.beast, real: !!item.real })) };
                    if (geminiMetrics.attempts > 0) recordAttempt(prior, { taskType: 'speech', generation: prior.generationCycles,
                    httpAttempts: geminiMetrics.attempts, model: geminiMetrics.usedModel, status: 'accepted', usage: geminiMetrics.usage });
                  mind.geminiGenerationAudit = { status: 'accepted', generations: generationAttemptCount(prior) || 1,
                      httpAttempts: Number(prior.lifetimeApiAttempts) || Number(prior.totalApiAttempts) || 0,
                      rejectedAttemptCount: Array.isArray(prior.attemptHistory) ? prior.attemptHistory.filter(item => item && item.status !== 'accepted').length : 0,
                      totalUsage: prior.usageTotals || geminiMetrics.usage || null };
                    mind.speechActionAudit = {
                      ok: true, why: null, focus: packet.selfPlan.stance || packet.strategyMode,
                      focusTargetId: packet.selfPlan.targetPlayerId || null, downgraded: false,
                      safeFallback: false, disclosureAudit: true, publicClaims: finalClaims,
                      publicCalls: [...new Set([...(parsedFinal.speakerCalls || parsedFinal.callBeasts || []), parsedFinal.callBeast].filter(Boolean))],
                      roleClaim: parsedFinal.selfRole || null,
                      autonomy: { strategyMode: packet.strategyMode, speechAct: packet.speechAct, tone: packet.tone, structure: packet.structure, opponentModels: packet.opponentModels.length }
                    };
                  }
                }
              }
            }
          }
        }
      } catch (err) {
        console.error('[driver Gemini autonomous speech]', bot.name, err);
        failure = err && err.message ? err.message : 'Gemini 自主決策發言流程發生未知錯誤。';
        if (!(Number(geminiMetrics.attempts) > 0)) prior.localFailureCycles = (Number(prior.localFailureCycles) || 0) + 1;
      } finally {
        Gemini && Gemini.setUsageContext && Gemini.setUsageContext(null);
        restoreConversation();
        // Keep the neutral public thinking state through validation. The accepted/retry
        // branch below will emit the single authoritative state transition.
      }

      // Do not let a late reply survive a room/game/turn change. This check is
      // deliberately before retry persistence and before the final transaction.
      if (!taskContextMatches(activeRoom(), taskContext)) return false;

      // Fail closed：任何 JSON、角色、事實、資訊或文字驗收錯誤，都不得提交已有的文字。
      if (failure) text = null;
      if (!text) {
        const now = Date.now();
        const apiRetryAt = Math.max(Number(Gemini && Gemini.state && Gemini.state.cooldownUntil) || 0,
          Number(Gemini && Gemini.state && Gemini.state.circuitUntil) || 0);
        const nextAt = apiRetryAt > now ? apiRetryAt : now + Math.min(30000, 1200 * Math.pow(2, Math.min(5, prior.generationCycles || 0)));
        const budgetBlocked = isBudgetBlocked(snap.gameId);
        const requestTooLarge = isRequestTooLarge(failure);
        let exhausted = requestTooLarge || budgetBlocked || prior.totalApiAttempts >= MAX_SPEECH_HTTP_ATTEMPTS || prior.generationCycles >= MAX_SPEECH_GENERATIONS || prior.lifetimeApiAttempts >= MAX_LIFETIME_ATTEMPTS_PER_TASK || prior.localFailureCycles >= MAX_LOCAL_FAILURE_CYCLES;
        recordAttempt(prior, { taskType: 'speech', generation: prior.generationCycles, httpAttempts: geminiMetrics.attempts,
          model: geminiMetrics.usedModel, reason: failure, rawResponse: generatedRaw, usage: geminiMetrics.usage });
        let scheduledRepair = false;
        if (exhausted && automaticRepairAllowed(prior, failure, budgetBlocked)) {
          prior.automaticRestartCount = (Number(prior.automaticRestartCount) || 0) + 1;
          prior.generationCycles = 0;
          prior.totalApiAttempts = 0;
          prior.nextAt = now + 1400;
          exhausted = false;
          scheduledRepair = true;
        }
        setRetry(speechRetries, 'speech', taskKey, {
          ...prior,
          elapsedMs: Number(prior.elapsedMs) || 0,
          models: [...new Set([...(prior.models || []), ...geminiMetrics.models])],
          lastFailure: failure || 'Gemini 尚未產生通過驗收的自主台詞。',
          nextAt: exhausted ? 0 : (scheduledRepair ? prior.nextAt : nextAt),
          exhausted,
          pending: null
        });
        await updateRoundTaskAudit(botId, 'speech', taskKey, exhausted ? 'exhausted' : scheduledRepair ? 'auto_repair_queued' : 'retry_wait', {
          stage: 'validation_or_generation', elapsedMs: (Number(prior.elapsedMs) || 0),
          generations: generationAttemptCount(prior), apiAttempts: Number(prior.lifetimeApiAttempts) || 0,
          rejectedAttempts: Array.isArray(prior.attemptHistory) ? prior.attemptHistory.filter(item => item && item.status !== 'accepted').length : 0,
          model: geminiMetrics.usedModel || '', errorClass: classifyTaskError(failure),
          failureCode: classifyTaskFailure(failure, 'generation_or_validation').failureCode,
          retryAt: exhausted ? 0 : (scheduledRepair ? prior.nextAt : nextAt)
        });
        Driver.thinking = {
          botId, name: bot.name, via: 'gemini', waiting: true,
          attempt: generationAttemptCount(prior),
          totalApiAttempts: Number(prior.lifetimeApiAttempts) || 0,
          reason: failure || 'Gemini 尚未產生通過驗收的自主台詞。',
          retryAt: exhausted ? 0 : (scheduledRepair ? prior.nextAt : nextAt),
          exhausted,
          failureCode: requestTooLarge ? 'REQUEST_TOO_LARGE' : '',
          retryAvailable: exhausted && !requestTooLarge && !budgetBlocked && prior.manualRetryCount < MAX_MANUAL_RESTARTS && prior.lifetimeApiAttempts < MAX_LIFETIME_ATTEMPTS_PER_TASK
        };
        emitThinking(Driver.thinking);
        return false;
      }

      // 保存已通過驗收的 Gemini 台詞與決策，網路寫入失敗時只重送提交，不重新呼叫付費 API。
      prior.pending = { text, mind, plan, A, packet };
      setRetry(speechRetries, 'speech', taskKey, prior);
    }

    const voicePerformance = GD.TTS && typeof GD.TTS.performanceForBot === 'function'
      ? GD.TTS.performanceForBot(bot, text, { plan, mind, audit: { ok: true } }) : null;

    setTaskStage(taskKey, 'speech', botId, 'committing');
    const committed = await GD.Net.act(room => {
      if (!taskContextMatches(room, taskContext)) return false;
      const rd = U.curRound(room);
      if (mind) rd.mind[botId] = mind;
      const ok = Engine.speak(room, botId, { text, source: 'gemini', performance: voicePerformance });
      if (ok) {
        rd.botTaskAudit = rd.botTaskAudit && typeof rd.botTaskAudit === 'object' ? rd.botTaskAudit : {};
        const previousAudit = rd.botTaskAudit[botId] || {};
        rd.botTaskAudit[botId] = {
          taskType: 'speech', status: 'committed', stage: 'complete', taskId: String(taskKey).slice(-120),
          startedAt: Number(previousAudit.startedAt) || taskStartedAt, updatedAt: Date.now(),
          elapsedMs: Number(prior.elapsedMs) || 0, generations: generationAttemptCount(prior),
          apiAttempts: Number(prior.lifetimeApiAttempts) || 0,
          rejectedAttempts: Array.isArray(prior.attemptHistory) ? prior.attemptHistory.filter(item => item && item.status !== 'accepted').length : 0,
          model: String(geminiMetrics.usedModel || ''), errorClass: '',
          failureCode: '', recoveredFromSavedResponse: !!recoveredFromSavedResponse, retryAt: 0
        };
      }
      return ok;
    });

    if (committed) {
      deleteRetry(speechRetries, 'speech', taskKey);
      Driver.thinking = null;
      emitThinking(null);
    } else {
      const pending = getRetry(speechRetries, 'speech', taskKey) || prior;
      pending.pending = { text, mind, plan, A, packet };
      pending.nextAt = Date.now() + 2500;
      pending.exhausted = false;
      setRetry(speechRetries, 'speech', taskKey, pending);
      await updateRoundTaskAudit(botId, 'speech', taskKey, 'commit_retry_wait', {
        stage: 'commit_pending', elapsedMs: Number(prior.elapsedMs) || 0,
        generations: generationAttemptCount(prior), apiAttempts: Number(prior.lifetimeApiAttempts) || 0,
        rejectedAttempts: Array.isArray(prior.attemptHistory) ? prior.attemptHistory.filter(item => item && item.status !== 'accepted').length : 0,
        model: geminiMetrics.usedModel || '', errorClass: 'network_or_commit',
        failureCode: classifyTaskFailure('Firestore transaction commit failed', 'commit').failureCode, retryAt: pending.nextAt
      });
      Driver.thinking = { botId, name: bot.name, taskType: 'speech', via: 'gemini', waiting: true,
        retryAt: pending.nextAt, exhausted: false, retryAvailable: false };
      emitThinking(Driver.thinking);
    }

    if (committed && GD.TTS && GD.TTS.settings && GD.TTS.settings().syncPlayback && GD.TTS.waitForSpeech) {
      const latestRoom = activeRoom();
      const latestRound = latestRoom && U.curRound(latestRoom);
      const posted = latestRound && [...(latestRound.speeches || [])].reverse().find(item => item.playerId === botId);
      if (posted && posted.id) Promise.resolve(GD.TTS.waitForSpeech(posted.id, 35000)).catch(error => {
        console.warn('[driver TTS playback]', error && error.message || error);
      });
    }
    return committed;
  }

  async function updateVotePhaseAudit(status, fields = {}) {
    try {
      if (!GD.Net || !GD.Net.act) return false;
      return await GD.Net.act(room => {
        if (!room || room.status !== 'voting') return false;
        if (fields.gameId && String(room.gameId || '') !== String(fields.gameId)) return false;
        const rd = U.curRound(room);
        if (!rd) return false;
        const previous = rd.votePhaseAudit || {};
        rd.votePhaseAudit = {
          ...previous,
          phase: 'beast-vote', status: String(status || previous.status || 'running'),
          startedAt: Number(previous.startedAt) || Number(fields.startedAt) || Date.now(),
          updatedAt: Date.now(),
          expectedPlayers: (room.players || []).length,
          submittedPlayers: Object.keys(rd.votes || {}).length,
          missingPlayers: (room.players || []).filter(player => !rd.votes || rd.votes[player.id] === undefined).length,
          botDecisionCount: Number(fields.botDecisionCount ?? previous.botDecisionCount) || 0,
          commitAttempts: Number(fields.commitAttempts ?? previous.commitAttempts) || 0,
          stage: String(fields.stage ?? previous.stage ?? status ?? 'running').slice(0, 48),
          errorClass: String(fields.errorClass ?? previous.errorClass ?? '').slice(0, 48),
          failureCode: String(fields.failureCode ?? previous.failureCode ?? '').slice(0, 48),
          lastError: String(fields.lastError ?? previous.lastError ?? '').slice(0, 180)
        };
        return true;
      });
    } catch (_) { return false; }
  }

  function voteDecisionProgress(room, phaseKey) {
    const rd = room ? U.curRound(room) : null;
    const expected = (room && room.players || []).filter(player => player && player.isBot && (!rd || !rd.votes || rd.votes[player.id] === undefined)).length;
    const decisions = getDecisionMap(voteDecisionCache, phaseKey);
    return { completed: Math.min(expected, Object.keys(decisions).length), total: expected };
  }

  // A failed Bot must never block the queue for every later Bot in the same vote phase.
  // Exhausted tasks are skipped, but remain visible for a user-triggered retry.
  function firstSchedulableVoteBot(missingBots, cachedDecisions, retryForBot) {
    for (const player of Array.isArray(missingBots) ? missingBots : []) {
      if (!player || !player.id || (cachedDecisions && cachedDecisions[player.id])) continue;
      const retry = typeof retryForBot === 'function' ? retryForBot(player) : null;
      if (retry && retry.exhausted && !retry.pending && !retry.savedResponseRecoverable) continue;
      return player;
    }
    return null;
  }

  function showExhaustedVoteRetry(room) {
    if (!room || room.status !== 'voting') return false;
    const rd = U.curRound(room);
    if (!rd) return false;
    const phaseKey = [room.gameId, room.currentRoundIdx, 'beast-vote'].join('|');
    const decisions = getDecisionMap(voteDecisionCache, phaseKey);
    const exhaustedBot = (room.players || []).find(player => {
      if (!player || !player.isBot || !mayBotAct(room, player) ||
          (rd.votes && rd.votes[player.id] !== undefined) || decisions[player.id]) return false;
      const taskKey = [room.gameId, room.currentRoundIdx, room.status, 'vote-ai', player.id].join('|');
      const retry = getRetry(voteRetries, 'vote', taskKey);
      return !!(retry && retry.exhausted && !retry.pending);
    });
    if (!exhaustedBot) return false;
    const taskKey = [room.gameId, room.currentRoundIdx, room.status, 'vote-ai', exhaustedBot.id].join('|');
    const retry = getRetry(voteRetries, 'vote', taskKey) || {};
    const budgetBlocked = isBudgetBlocked(room.gameId);
    Driver.thinking = {
      botId: exhaustedBot.id, name: exhaustedBot.name, taskType: 'vote', via: 'gemini', waiting: true,
      progress: voteDecisionProgress(room, phaseKey), exhausted: true,
      retryAvailable: !budgetBlocked && Number(retry.manualRetryCount || 0) < MAX_MANUAL_RESTARTS &&
        Number(retry.lifetimeApiAttempts || 0) < MAX_LIFETIME_ATTEMPTS_PER_TASK
    };
    emitThinking(Driver.thinking);
    return true;
  }

  function preflightVoteCommit(room) {
    if (!room || room.status !== 'voting') return { ok: false, reason: 'phase_changed' };
    const rd = U.curRound(room);
    if (!rd || rd.voteResults) return { ok: true, alreadyTallied: true };
    const phaseKey = [room.gameId, room.currentRoundIdx, 'beast-vote'].join('|');
    const decisions = getDecisionMap(voteDecisionCache, phaseKey);
    const bots = (room.players || []).filter(player => player.isBot && (!rd.votes || rd.votes[player.id] === undefined));
    for (const bot of bots) {
      const decision = decisions[bot.id];
      if (!decision) return { ok: false, missingBotId: bot.id, reason: 'decision_missing' };
      const prepared = Engine.prepareVote(room, bot.id, decision.ballot);
      if (!prepared || !prepared.ok) return { ok: false, invalidBotId: bot.id, reason: prepared && prepared.reason || 'ballot_invalid' };
    }
    return { ok: true, botCount: bots.length };
  }

  async function recoverInvalidVoteDecision(room, botId, reason) {
    if (!room || !botId) return false;
    const phaseKey = [room.gameId, room.currentRoundIdx, 'beast-vote'].join('|');
    const decisions = getDecisionMap(voteDecisionCache, phaseKey);
    delete decisions[botId];
    setDecisionMap(voteDecisionCache, phaseKey, decisions);
    const taskKey = [room.gameId, room.currentRoundIdx, 'voting', 'vote-ai', botId].join('|');
    const prior = getRetry(voteRetries, 'vote', taskKey) || phaseDecisionDefaults();
    prior.lastFailure = String(reason || '投票提交前驗證失敗，需重新取得合法 Gemini 票單。').slice(0, 700);
    prior.nextAt = 0;
    prior.exhausted = false;
    setRetry(voteRetries, 'vote', taskKey, prior);
    await updateRoundTaskAudit(botId, 'vote', taskKey, 'decision_invalidated', {
      stage: 'precommit_validation', errorClass: 'validation', failureCode: 'DECISION_VALIDATION_FAILED', elapsedMs: Number(prior.elapsedMs) || 0,
      generations: Number(prior.generationCycles) || 0, apiAttempts: Number(prior.lifetimeApiAttempts) || 0
    });
    return true;
  }

  // Re-validate a previously stored Gemini response locally after a parser upgrade.
  // The response is scoped to this exact game/round/Bot task and is never published.
  // A recovered decision is still Gemini-authored; this is not a local vote fallback.
  function recoverSavedVotePacket(prior, bot, room, phase) {
    if (!prior || !Array.isArray(prior.attemptHistory) || !bot || !room || !Speech || !Speech.parseVoteAutonomyResponse) return null;
    for (const attempt of prior.attemptHistory.slice().reverse()) {
      if (!attempt || attempt.status === 'accepted' || !String(attempt.rawResponse || '').trim()) continue;
      const parsed = Speech.parseVoteAutonomyResponse(attempt.rawResponse, bot, room, phase);
      if (parsed && parsed.ok) return { packet: parsed.value, model: String(attempt.model || ''), recoveredAt: Date.now() };
    }
    return null;
  }

  function phaseDecisionDefaults() {
    return { generationCycles: 0, totalApiAttempts: 0, lifetimeApiAttempts: 0, localFailureCycles: 0, manualRetryCount: 0,
      modelCursor: 0, retryModel: null, elapsedMs: 0, models: [], lastFailure: '', nextAt: 0, exhausted: false, usageTotals: null, attemptHistory: [] };
  }

  async function generateVoteDecision(botId, taskKey, phase) {
    const live = activeRoom();
    if (!live) return false;
    const snap = JSON.parse(JSON.stringify(live));
    const bot = U.byId(snap, botId);
    const isPerson = phase === 'person';
    const expectedStatus = isPerson ? 'person_voting' : 'voting';
    if (!bot || !bot.isBot || snap.status !== expectedStatus) {
      deleteRetry(isPerson ? personVoteRetries : voteRetries, isPerson ? 'person-vote' : 'vote', taskKey);
      return true;
    }
    const taskContext = captureTaskContext(snap, isPerson ? 'person_vote' : 'vote', botId);
    const phaseKey = isPerson ? [snap.gameId, 'person-vote'].join('|') : [snap.gameId, snap.currentRoundIdx, 'beast-vote'].join('|');
    const cache = isPerson ? personVoteDecisionCache : voteDecisionCache;
    const existing = cache.get(phaseKey) || {};
    if (existing[botId]) return true;

    const store = isPerson ? personVoteRetries : voteRetries;
    const purpose = isPerson ? 'person-vote' : 'vote';
    let prior = getRetry(store, purpose, taskKey);
    if (!retryContextCompatible(prior, taskContext)) { deleteRetry(store, purpose, taskKey); prior = null; }
    prior = prior || phaseDecisionDefaults();
    prior.taskContext = taskContext;
    let failure = '';
    let generatedRaw = '';
    let packet = null;
    let recoveredWithoutGemini = false;
    let metrics = { elapsedMs: 0, attempts: 0, models: [], usedModel: null, usage: null };
    const savedRecovery = recoverSavedVotePacket(prior, bot, snap, phase);
    if (savedRecovery) {
      packet = savedRecovery.packet;
      recoveredWithoutGemini = true;
      metrics.usedModel = savedRecovery.model || null;
      setTaskStage(taskKey, isPerson ? 'person_vote' : 'vote', botId, 'saved_response_recovery');
    }

    try {
      if (packet) { /* Recovered from this task's previously paid Gemini response; no new request. */ }
      else if (isBudgetBlocked(snap.gameId)) { failure = '本局 Gemini 預算已達上限，保留投票階段等待預算解除。'; prior.exhausted = true; }
      else if (!Gemini || !Gemini.enabled || !Gemini.enabled()) { failure = 'Gemini 雲端投票決策未啟用；保留目前投票階段。'; noteLocalFailure(prior); }
      else if (!Speech || !Speech.buildVoteAutonomyPrompt || !Speech.parseVoteAutonomyResponse) { failure = 'Gemini 自主投票模組尚未載入。'; noteLocalFailure(prior); }
      else if (prior.totalApiAttempts >= MAX_SPEECH_HTTP_ATTEMPTS || prior.generationCycles >= MAX_SPEECH_GENERATIONS || prior.lifetimeApiAttempts >= MAX_LIFETIME_ATTEMPTS_PER_TASK || prior.localFailureCycles >= MAX_LOCAL_FAILURE_CYCLES) {
        failure = '本位玩家的 Gemini 投票決策已達呼叫預算上限，等待手動重試。';
        prior.exhausted = true;
      } else {
        const configuredModels = Array.isArray(GD.CONFIG.GEMINI_MODELS) ? GD.CONFIG.GEMINI_MODELS.filter(Boolean) : [];
        const selectedModel = prior.retryModel || configuredModels[Math.min(Number(prior.modelCursor) || 0, Math.max(0, configuredModels.length - 1))];
        if (!selectedModel) throw new Error('沒有可用的 Gemini 投票模型');
        setTaskStage(taskKey, isPerson ? 'person_vote' : 'vote', botId, 'prompt_build');
        let prompt = Speech.buildVoteAutonomyPrompt(bot, snap, null, phase);
        if (GD.Memory && GD.Memory.promptContext) prompt += await GD.Memory.promptContext(bot, snap, isPerson ? 'person_vote' : 'vote');
        setTaskStage(taskKey, isPerson ? 'person_vote' : 'vote', botId, 'gemini_generation');
        Gemini.setUsageContext && Gemini.setUsageContext({ gameId: snap.gameId, purpose: purpose === 'vote' ? 'beast-vote-decision' : 'person-vote-decision', botId });
        generatedRaw = await Gemini.generate(prompt, {
          temperature: Number(GD.CONFIG.GEMINI_VOTE_TEMPERATURE) || 1.0, thinkingLevel: chooseThinkingLevel(isPerson ? 'person_vote' : 'vote', snap), maxTokens: Number(GD.CONFIG.GEMINI_VOTE_MAX_OUTPUT_TOKENS) || 1500,
          responseMimeType: 'application/json', models: [selectedModel], maxAttempts: 1
        });
        const raw = generatedRaw;
        metrics = {
          elapsedMs: Number(Gemini.state.lastCallMs) || 0,
          attempts: Number(Gemini.state.lastAttempts) || 0,
          models: Array.isArray(Gemini.state.lastAttemptModels) ? Gemini.state.lastAttemptModels.slice() : [],
          usedModel: Gemini.state.lastModel || selectedModel,
          usage: Gemini.state.lastUsage ? { ...Gemini.state.lastUsage } : null
        };
        mergeUsageTotals(prior, metrics.usage);
        prior.models = [...new Set([...(prior.models || []), ...(metrics.models || [])])];
        prior.elapsedMs = (Number(prior.elapsedMs) || 0) + metrics.elapsedMs;
        if (metrics.attempts > 0) {
          prior.totalApiAttempts = (Number(prior.totalApiAttempts) || 0) + metrics.attempts;
          prior.lifetimeApiAttempts = (Number(prior.lifetimeApiAttempts) || 0) + metrics.attempts;
          prior.generationCycles = (Number(prior.generationCycles) || 0) + 1;
        }
        if (raw && Gemini.state.lastModel) prior.retryModel = Gemini.state.lastModel;
        else if (metrics.attempts > 0) {
          prior.modelCursor = configuredModels.length ? ((Number(prior.modelCursor) || 0) + 1) % configuredModels.length : 0;
          prior.retryModel = null;
        }
        if (!raw) failure = Gemini.state.lastError || 'Gemini 沒有產生投票決策。';
        else {
          setTaskStage(taskKey, isPerson ? 'person_vote' : 'vote', botId, 'validation');
          const parsed = Speech.parseVoteAutonomyResponse(raw, bot, snap, phase);
          if (!parsed.ok) {
            failure = parsed.why || 'Gemini 投票決策未通過合法性驗收。';
            // A formatting/validation rejection should rotate to the next configured model,
            // not repeatedly ask the same model for the same schema. This consumes no extra
            // call by itself; the existing per-task HTTP/lifetime caps still apply.
            const usedIndex = configuredModels.indexOf(metrics.usedModel || Gemini.state.lastModel || selectedModel);
            prior.modelCursor = configuredModels.length ? ((usedIndex >= 0 ? usedIndex : Number(prior.modelCursor) || 0) + 1) % configuredModels.length : 0;
            prior.retryModel = null;
          } else packet = parsed.value;
        }
      }
    } catch (error) {
      failure = String(error && error.message || error || 'Gemini 自主投票決策發生未知錯誤');
      if (!(Number(metrics.attempts) > 0)) prior.localFailureCycles = (Number(prior.localFailureCycles) || 0) + 1;
    } finally {
      Gemini && Gemini.setUsageContext && Gemini.setUsageContext(null);
    }

    if (!taskContextMatches(activeRoom(), taskContext)) return false;

    if (!packet) {
      const now = Date.now();
      const cooldown = Math.max(Number(Gemini && Gemini.state && Gemini.state.cooldownUntil) || 0,
        Number(Gemini && Gemini.state && Gemini.state.circuitUntil) || 0);
      let nextAt = cooldown > now ? cooldown : now + Math.min(30000, 1400 * Math.pow(2, Math.min(5, prior.generationCycles || 0)));
      const budgetBlocked = isBudgetBlocked(snap.gameId);
      const requestTooLarge = isRequestTooLarge(failure);
      let exhausted = requestTooLarge || budgetBlocked || prior.totalApiAttempts >= MAX_SPEECH_HTTP_ATTEMPTS || prior.generationCycles >= MAX_SPEECH_GENERATIONS || prior.lifetimeApiAttempts >= MAX_LIFETIME_ATTEMPTS_PER_TASK || prior.localFailureCycles >= MAX_LOCAL_FAILURE_CYCLES;
      let scheduledRepair = false;
      if (!exhausted && !budgetBlocked && Number(prior.automaticRestartCount || 0) < 1 &&
          Number(prior.lifetimeApiAttempts || 0) < MAX_LIFETIME_ATTEMPTS_PER_TASK && automaticRepairAllowed(prior, failure, false)) {
        prior.automaticRestartCount = (Number(prior.automaticRestartCount) || 0) + 1;
        prior.generationCycles = 0; prior.totalApiAttempts = 0; prior.localFailureCycles = 0;
        // Keep the rotated model cursor after a schema repair; resetting to index zero
        // caused the same rejected model to be called again.
        prior.retryModel = null;
        nextAt = now + 900; exhausted = false; scheduledRepair = true;
      }
      recordAttempt(prior, { taskType: purpose, generation: prior.generationCycles, httpAttempts: metrics.attempts,
        model: metrics.usedModel, reason: failure, rawResponse: generatedRaw, usage: metrics.usage });
      setRetry(store, purpose, taskKey, { ...prior, elapsedMs: Number(prior.elapsedMs) || 0,
        models: [...new Set([...(prior.models || []), ...metrics.models])], lastFailure: failure || 'Gemini 尚未產生合法投票決策。',
        nextAt: exhausted ? 0 : nextAt, exhausted, pending: null });
      if (exhausted) await updateRoundTaskAudit(botId, isPerson ? 'person_vote' : 'vote', taskKey, 'exhausted', {
        stage: 'generation_or_validation', elapsedMs: Number(prior.elapsedMs) || 0,
        generations: generationAttemptCount(prior), apiAttempts: Number(prior.lifetimeApiAttempts) || 0,
        rejectedAttempts: Array.isArray(prior.attemptHistory) ? prior.attemptHistory.filter(item => item && item.status !== 'accepted').length : 0,
        model: metrics.usedModel || '', errorClass: classifyTaskError(failure),
        failureCode: classifyTaskFailure(failure, 'generation_or_validation').failureCode, retryAt: 0
      });
      if (!isPerson) await updateVotePhaseAudit(exhausted ? 'bot_decision_exhausted' : 'bot_retry_wait', {
        gameId: snap.gameId,
        botDecisionCount: Object.keys(getDecisionMap(voteDecisionCache, phaseKey)).length,
        stage: exhausted ? 'gemini_decision_exhausted' : 'gemini_retry_wait',
        errorClass: classifyTaskError(failure),
        failureCode: classifyTaskFailure(failure, 'generation_or_validation').failureCode,
        lastError: exhausted ? '至少一位 AI 的 Gemini 投票決策已耗盡自動重試，等待手動重試。' : 'Gemini 投票決策尚未完成，將依退避時間重試。'
      });
      const progress = isPerson ? null : voteDecisionProgress(snap, phaseKey);
      Driver.thinking = { botId, name: bot.name, taskType: isPerson ? 'person_vote' : 'vote', via: 'gemini', waiting: true, progress,
        attempt: Number(prior.generationCycles) || 0, totalApiAttempts: Number(prior.lifetimeApiAttempts) || 0,
        reason: failure || 'Gemini 尚未產生合法投票決策。', retryAt: exhausted ? 0 : nextAt,
        exhausted, failureCode: requestTooLarge ? 'REQUEST_TOO_LARGE' : '',
        retryAvailable: exhausted && !requestTooLarge && !budgetBlocked && prior.manualRetryCount < MAX_MANUAL_RESTARTS && prior.lifetimeApiAttempts < MAX_LIFETIME_ATTEMPTS_PER_TASK };
      emitThinking(Driver.thinking);
      return false;
    }

    if (metrics.attempts > 0) recordAttempt(prior, { taskType: purpose, generation: prior.generationCycles,
      httpAttempts: metrics.attempts, model: metrics.usedModel, status: 'accepted', usage: metrics.usage });
    if (recoveredWithoutGemini) recordAttempt(prior, { taskType: purpose, generation: prior.generationCycles,
      httpAttempts: 0, model: metrics.usedModel, status: 'accepted', reason: 'reparsed previously stored Gemini response without a new API call' });
    const current = getDecisionMap(cache, phaseKey);
    current[botId] = { ...packet, taskContext, generatedAt: Date.now(), recoveredWithoutGemini, elapsedMs: Number(prior.elapsedMs) || 0,
      attemptHistory: Array.isArray(prior.attemptHistory) ? prior.attemptHistory.slice(-12) : [], models: [...(prior.models || [])], model: metrics.usedModel,
      usage: prior.usageTotals || metrics.usage || null, lastUsage: metrics.usage || null, attempts: Number(prior.totalApiAttempts) || 0, generations: Number(prior.generationCycles) || 0 };
    setTaskStage(taskKey, isPerson ? 'person_vote' : 'vote', botId, 'decision_ready');
    const runtime = taskRuntime.get(String(taskKey)) || {};
    setDecisionMap(cache, phaseKey, {
      ...current,
      [botId]: { ...current[botId], stageDurations: { ...(runtime.stageDurations || {}) },
        currentStageElapsedMs: Math.max(0, Date.now() - Number(runtime.stageStartedAt || Date.now())) }
    });
    deleteRetry(store, purpose, taskKey);
    const progress = isPerson ? null : voteDecisionProgress(snap, phaseKey);
    Driver.thinking = { botId, name: bot.name, taskType: isPerson ? 'person_vote' : 'vote', via: 'gemini', waiting: false, progress };
    emitThinking(Driver.thinking);
    return true;
  }

  const doVoteCommit = room => {
    if (!room || room.status !== 'voting') return false;
    const rd = U.curRound(room);
    if (!rd || rd.voteResults) return !!(rd && rd.voteResults);
    const phaseKey = [room.gameId, room.currentRoundIdx, 'beast-vote'].join('|');
    const decisions = getDecisionMap(voteDecisionCache, phaseKey);
    const bots = room.players.filter(player => player.isBot && (!rd.votes || rd.votes[player.id] === undefined));
    if (bots.some(bot => !decisions[bot.id])) return false;
    // Validate every Bot ballot before mutating any ballot; one invalid entry cancels the whole commit.
    for (const bot of bots) {
      const decisionContext = decisions[bot.id] && decisions[bot.id].taskContext;
      if (decisionContext && !taskContextMatches(room, decisionContext)) return false;
      const prepared = Engine.prepareVote(room, bot.id, decisions[bot.id].ballot);
      if (!prepared || !prepared.ok) return false;
    }
    for (const bot of bots) {
      const decision = decisions[bot.id];
      const currentMind = (rd.mind || {})[bot.id] || {};
      rd.mind[bot.id] = { ...currentMind, source: 'gemini', geminiCognition: {
        ...(currentMind.geminiCognition || {}), opponentModels: decision.opponentModels,
        ballot: decision.ballot, voteDecision: decision.decisionRationale,
        voteDecisionAt: decision.generatedAt, voteDecisionModel: decision.model
      } };
      if (!Engine.vote(room, bot.id, decision.ballot)) return false;
      rd.voteDecisionAudit = rd.voteDecisionAudit || {};
      rd.voteDecisionAudit[bot.id] = { source: 'gemini', rationale: decision.decisionRationale,
        opponentModelCount: decision.opponentModels.length, recoveredWithoutGemini: !!decision.recoveredWithoutGemini,
        ballot: { ...decision.ballot }, committedAt: Date.now() };
      rd.botTaskAudit = rd.botTaskAudit && typeof rd.botTaskAudit === 'object' ? rd.botTaskAudit : {};
      rd.botTaskAudit[bot.id] = {
        taskType: 'vote', status: 'committed', stage: 'complete',
        taskId: `${String(room.gameId)}|${Number(room.currentRoundIdx)}|voting|vote-ai|${String(bot.id)}`.slice(-120),
        startedAt: Number(decision.generatedAt) - (Number(decision.elapsedMs) || 0), updatedAt: Date.now(),
        elapsedMs: Math.max(0, Number(decision.elapsedMs) || 0),
        currentStageElapsedMs: Math.max(0, Number(decision.currentStageElapsedMs) || 0),
        stageDurations: { ...(decision.stageDurations || {}) },
        generations: Math.max(0, Number(decision.generations) || 0),
        apiAttempts: Math.max(0, Number(decision.attempts) || 0),
        rejectedAttempts: Math.max(0, Number(decision.attemptHistory && decision.attemptHistory.filter(item => item && item.status !== 'accepted').length) || 0),
        model: String(decision.model || '').slice(0, 80), errorClass: '', retryAt: 0
      };
    }
    rd.votePhaseAudit = { ...(rd.votePhaseAudit || {}), phase: 'beast-vote',
      status: rd.voteResults ? 'tallied' : 'bot_ballots_committed', stage: rd.voteResults ? 'complete' : 'awaiting_human_or_receipts',
      updatedAt: Date.now(), expectedPlayers: (room.players || []).length,
      submittedPlayers: Object.keys(rd.votes || {}).length,
      missingPlayers: (room.players || []).filter(player => !rd.votes || rd.votes[player.id] === undefined).length,
      botDecisionCount: bots.length, commitAttempts: (Number((rd.votePhaseAudit || {}).commitAttempts) || 0) + 1,
      errorClass: '', lastError: '' };
    return true;
  };

  const doPersonVoteCommit = room => {
    if (!room || room.status !== 'person_voting') return false;
    const phaseKey = [room.gameId, 'person-vote'].join('|');
    const decisions = getDecisionMap(personVoteDecisionCache, phaseKey);
    const bots = room.players.filter(player => player.isBot && !(room.personVotes || {})[player.id]);
    if (bots.some(bot => !decisions[bot.id])) return false;
    for (const bot of bots) {
      const target = decisions[bot.id].personVoteTargetId;
      const decisionContext = decisions[bot.id] && decisions[bot.id].taskContext;
      if (decisionContext && !taskContextMatches(room, decisionContext)) return false;
      if (!target || target === bot.id || !U.byId(room, target)) return false;
    }
    for (const bot of bots) {
      const decision = decisions[bot.id];
      bot.final = { why: decision.decisionRationale, followId: null, top: null, deduction: null, source: 'gemini' };
      if (!Engine.personVote(room, bot.id, decision.personVoteTargetId)) return false;
      room.personVoteDecisionAudit = room.personVoteDecisionAudit || {};
      room.personVoteDecisionAudit[bot.id] = { source: 'gemini', rationale: decision.decisionRationale,
        opponentModelCount: decision.opponentModels.length, targetId: decision.personVoteTargetId, committedAt: Date.now() };
    }
    return true;
  };


  /* ----------------------------------------------------------------- 排程 */

  // speechIndex / speechOrder are the canonical order; currentSpeakerId is only their pointer.
  // Repair a missing/stale pointer only when the expected speaker has not already spoken.
  function reconcileDiscussionSpeaker(room) {
    if (!room || room.status !== 'discussion') return null;
    const rd = U.curRound(room);
    if (!rd || !Array.isArray(rd.speechOrder)) return null;
    const index = Math.max(0, Number(rd.speechIndex) || 0);
    const expectedId = rd.speechOrder[index];
    if (!expectedId || String(room.currentSpeakerId || '') === String(expectedId)) return null;
    if (!U.byId(room, expectedId) || (rd.speeches || []).some(item => item && String(item.playerId) === String(expectedId))) return null;
    const key = [room.gameId, room.currentRoundIdx, index, String(room.currentSpeakerId || ''), expectedId].join('|');
    if (speakerRepairInflight.has(key)) return speakerRepairInflight.get(key);
    const promise = Promise.resolve(GD.Net.act(draft => {
      if (!draft || draft.gameId !== room.gameId || draft.status !== 'discussion' ||
          Number(draft.currentRoundIdx) !== Number(room.currentRoundIdx)) return false;
      const current = U.curRound(draft);
      if (!current || Number(current.speechIndex) !== index || !Array.isArray(current.speechOrder) ||
          String(current.speechOrder[index] || '') !== String(expectedId) ||
          String(draft.currentSpeakerId || '') !== String(room.currentSpeakerId || '') ||
          (current.speeches || []).some(item => item && String(item.playerId) === String(expectedId))) return false;
      draft.currentSpeakerId = expectedId;
      current.speechPointerRepair = {
        speechIndex: index, restoredPlayerId: expectedId,
        previousPointer: String(room.currentSpeakerId || ''), repairedAt: Date.now(),
        basis: 'canonical-speechOrder-and-speechIndex'
      };
      return true;
    })).catch(error => {
      console.warn('[driver] speech pointer repair failed', error && error.message || error);
      return false;
    }).finally(() => speakerRepairInflight.delete(key));
    speakerRepairInflight.set(key, promise);
    return promise;
  }

  function schedule() {
    const room = activeRoom();
    if (!room || room.closed || !isDriver(room)) {
      clearTimeout(timer);
      pendingTaskKey = null;
      if (Driver.thinking) { Driver.thinking = null; emitThinking(null); }
      return;
    }
    if (reconcileDiscussionSpeaker(room)) return;
    const task = nextTask(room);
    if (!task || inflight.has(task.key)) {
      if (!task) {
        clearTimeout(timer);
        pendingTaskKey = null;
        const exhaustedVoteShown = room.status === 'voting' && showExhaustedVoteRetry(room);
        if (!exhaustedVoteShown && !(Driver.thinking && Driver.thinking.waiting && Driver.thinking.exhausted)) {
          if (Driver.thinking) { Driver.thinking = null; emitThinking(null); }
        }
      }
      return;
    }
    if (Driver.thinking && Driver.thinking.botId && ['speech','turn','vote-ai','person-vote-ai'].includes(task.type) && Driver.thinking.botId !== task.bot.id) {
      Driver.thinking = null;
      emitThinking(null);
    }

    if (pendingTaskKey === task.key) return;

    clearTimeout(timer);
    pendingTaskKey = task.key;
    if (['turn', 'speech', 'vote-ai', 'person-vote-ai'].includes(task.type)) {
      const taskBotId = task.bot && task.bot.id || '';
      setTaskStage(task.key, task.type, taskBotId, 'queued');
      if (task.type === 'speech') {
        updateRoundTaskAudit(taskBotId, 'speech', task.key, 'queued', { stage: 'queued', eventAt: Date.now() }).catch(() => {});
      }
    }
    timer = setTimeout(() => {
      pendingTaskKey = null;
      run(task);
    }, task.delay);
  }

  async function run(task) {
    const room = activeRoom();
    if (!room || inflight.has(task.key)) return;
    if (task && task.bot && ['turn', 'speech', 'vote-ai', 'person-vote-ai'].includes(task.type)) {
      const currentBot = U.byId(room, task.bot.id);
      if (!currentBot || !mayBotAct(room, currentBot)) return;
    }
    inflight.add(task.key);
    setTaskStage(task.key, task.type, task.bot && task.bot.id || task.targetId || '', 'started', true);
    if (task.type === 'vote-ai' || task.type === 'person-vote-ai') {
      const isBeastVote = task.type === 'vote-ai';
      const phaseKey = isBeastVote ? [room.gameId, room.currentRoundIdx, 'beast-vote'].join('|') : [room.gameId, 'person-vote'].join('|');
      const progress = isBeastVote ? voteDecisionProgress(room, phaseKey) : null;
      Driver.thinking = { botId: task.bot.id, name: task.bot.name, taskType: isBeastVote ? 'vote' : 'person_vote', via: 'gemini', waiting: false, progress };
      emitThinking(Driver.thinking);
    }
    let ok = false;
    try {
      switch (task.type) {
        case 'turn':   ok = await doTurn(task.bot.id, task.key); break;
        case 'speech': ok = await doSpeech(task.bot.id, task.key); break;
        case 'vote-ai': ok = await generateVoteDecision(task.bot.id, task.key, 'beast'); break;
        case 'vote-commit': {
          const phaseKey = [room.gameId, room.currentRoundIdx, 'beast-vote'].join('|');
          const latest = activeRoom() || room;
          const preflight = preflightVoteCommit(latest);
          if (!preflight.ok && preflight.invalidBotId) {
            await recoverInvalidVoteDecision(latest, preflight.invalidBotId, preflight.reason);
            ok = true; // Re-enter the Gemini decision path for the one invalid Bot only.
          } else if (!preflight.ok && preflight.missingBotId) {
            await updateVotePhaseAudit('awaiting_decision', { gameId: latest.gameId,
              botDecisionCount: Object.keys(getDecisionMap(voteDecisionCache, phaseKey)).length,
              stage: 'decision_missing', errorClass: 'decision_missing', lastError: preflight.reason });
            ok = true;
          } else {
            const commitOk = await GD.Net.act(doVoteCommit);
            if (commitOk) {
              clearDecisionMap(voteDecisionCache, phaseKey);
              voteCommitRetries.delete(phaseKey);
              ok = true;
            } else {
              const previous = voteCommitRetries.get(phaseKey) || { count: 0, exhausted: false, nextAt: 0 };
              const count = previous.count + 1;
              const exhausted = count >= 4;
              const nextAt = exhausted ? 0 : Date.now() + Math.min(12000, 1000 * Math.pow(2, count - 1));
              voteCommitRetries.set(phaseKey, { count, exhausted, nextAt, lastError: '批次提交未成功，保留全部 Gemini 決策並重試提交。' });
              await updateVotePhaseAudit(exhausted ? 'commit_exhausted' : 'commit_retry_wait', {
                gameId: latest.gameId,
                botDecisionCount: Object.keys(getDecisionMap(voteDecisionCache, phaseKey)).length, commitAttempts: count,
                stage: 'atomic_commit', errorClass: 'network_or_commit', failureCode: 'ROOM_COMMIT_FAILED', lastError: '批次提交未成功；原 Gemini 票單仍保留，未改用本地票單。'
              });
              if (exhausted) {
                const firstBot = (latest.players || []).find(player => player.isBot && (!U.curRound(latest).votes || U.curRound(latest).votes[player.id] === undefined));
                Driver.thinking = { botId: firstBot && firstBot.id || '', name: firstBot && firstBot.name || '電腦玩家', taskType: 'vote', via: 'gemini', waiting: true, exhausted: true, retryAvailable: true };
                emitThinking(Driver.thinking);
              }
              ok = true; // Backoff state owns the retry; do not spin the generic task loop.
            }
          }
          break;
        }
        case 'advance': ok = await GD.Net.act(r => Engine.advance(r)); break;
        case 'person-vote-ai': ok = await generateVoteDecision(task.bot.id, task.key, 'person'); break;
        case 'person-vote-commit': { const phaseKey = [room.gameId, 'person-vote'].join('|'); ok = await GD.Net.act(doPersonVoteCommit); if (ok) clearDecisionMap(personVoteDecisionCache, phaseKey); break; }
        case 'learn':
          ok = await GD.Net.act(r => GD.Learning.finalize(r));
          if (ok && GD.Memory && GD.Memory.archive) await GD.Memory.archive(activeRoom());
          break;
        case 'archive':
          if (GD.Memory && GD.Memory.archive) {
            const result = await GD.Memory.archive(activeRoom());
            ok = !!(result && result.ok);
          }
          break;
      }
    } catch (e) {
      console.error('[driver]', task.type, e);
    }
    // Gemini 發言失敗時不消耗發言序號，也不以任何本地句子代替；保留同一位發言者並按退避時間重試。
    if (['speech', 'turn', 'vote-ai', 'person-vote-ai'].includes(task.type) && !ok) {
      inflight.delete(task.key);
      const runtime = taskRuntime.get(task.key);
      if (runtime) { runtime.updatedAt = Date.now(); runtime.stage = 'retry_or_exhausted'; }
      schedule();
      return;
    }

    const n = (attempts.get(task.key) || 0) + 1;
    attempts.set(task.key, n);
    if (!ok && n < 4) inflight.delete(task.key);       // 失敗且未達上限：允許重試
    else if (!ok) {                                    // 多次失敗：保底動作，標明 source: 'bot'
      inflight.delete(task.key);
      attempts.delete(task.key);
    }
    inflight.delete(task.key);
    taskRuntime.delete(task.key);
    schedule();
  }

  Driver.schedule = schedule;
  Driver.reconcileDiscussionSpeaker = reconcileDiscussionSpeaker;
  Driver.isDriver = isDriver;
  Driver.mayBotAct = mayBotAct;
  Driver.retryCurrentGemini = function () {
    const room = activeRoom();
    if (!room || !isDriver(room)) return false;
    if (room.status === 'voting') {
      const phaseKey = [room.gameId, room.currentRoundIdx, 'beast-vote'].join('|');
      const commitRetry = voteCommitRetries.get(phaseKey);
      if (commitRetry && commitRetry.exhausted) {
        voteCommitRetries.set(phaseKey, { count: 0, exhausted: false, nextAt: 0, lastError: '' });
        Driver.thinking = null; emitThinking(null); schedule(); return true;
      }
    }
    if (isBudgetBlocked(room.gameId)) return false;
    let purpose = '', store = null, taskKey = '', bot = null;
    if (room.status === 'playing' && room.currentTurnPlayerId) {
      bot = U.byId(room, room.currentTurnPlayerId); purpose = 'turn'; store = turnRetries;
      taskKey = [room.gameId, room.currentRoundIdx, room.status, bot && bot.id, U.curRound(room).passOrder.length].join('|');
    } else if (room.status === 'discussion' && room.currentSpeakerId) {
      bot = U.byId(room, room.currentSpeakerId); purpose = 'speech'; store = speechRetries;
      taskKey = [room.gameId, room.currentRoundIdx, room.status, bot && bot.id].join('|');
    } else if (room.status === 'voting') {
      const rd = U.curRound(room);
      bot = (room.players || []).find(player => player.isBot && (!rd.votes || rd.votes[player.id] === undefined) && (() => {
        const key = [room.gameId, room.currentRoundIdx, room.status, 'vote-ai', player.id].join('|');
        const old = getRetry(voteRetries, 'vote', key); return old && old.exhausted;
      })());
      if (bot) { purpose = 'vote'; store = voteRetries; taskKey = [room.gameId, room.currentRoundIdx, room.status, 'vote-ai', bot.id].join('|'); }
    } else if (room.status === 'person_voting') {
      bot = (room.players || []).find(player => player.isBot && !(room.personVotes || {})[player.id] && (() => {
        const key = [room.gameId, room.currentRoundIdx, room.status, 'person-vote-ai', player.id].join('|');
        const old = getRetry(personVoteRetries, 'person-vote', key); return old && old.exhausted;
      })());
      if (bot) { purpose = 'person-vote'; store = personVoteRetries; taskKey = [room.gameId, room.currentRoundIdx, room.status, 'person-vote-ai', bot.id].join('|'); }
    }
    if (!bot || !bot.isBot || !store) return false;
    const old = getRetry(store, purpose, taskKey);
    if (!old || !old.exhausted || Number(old.manualRetryCount || 0) >= MAX_MANUAL_RESTARTS || Number(old.lifetimeApiAttempts || 0) >= MAX_LIFETIME_ATTEMPTS_PER_TASK) return false;
    setRetry(store, purpose, taskKey, { ...old, generationCycles: 0, totalApiAttempts: 0, localFailureCycles: 0, retryModel: null,
      // Preserve the rotated model cursor; a manual retry must not return to a model that just failed schema validation.
      manualRetryCount: (Number(old.manualRetryCount) || 0) + 1, exhausted: false, pending: old.pending || null, nextAt: 0,
      lastFailure: '玩家手動要求重新嘗試；保留原玩家、局面與可見資訊。' });
    Driver.thinking = null;
    emitThinking(null);
    schedule();
    return true;
  };
  Driver.retrySpeech = Driver.retryCurrentGemini;
  Driver.isDriver = isDriver;
  Driver.reset = () => { clearTimeout(timer); pendingTaskKey = null; inflight.clear(); taskRuntime.clear(); speakerRepairInflight.clear(); attempts.clear(); speechRetries.clear(); turnRetries.clear(); voteRetries.clear(); voteCommitRetries.clear(); personVoteRetries.clear(); voteDecisionCache.clear(); personVoteDecisionCache.clear(); Driver.thinking = null; emitThinking(null); };

  GD.bus.on('room', schedule);
  setInterval(() => { runWatchdog(); schedule(); }, 1000);
  GD.Driver = Driver;
})(window.GD);