/* ============================================================================
 * bot/gemini.js — Gemini 代理串接（Cloudflare Worker Proxy）
 *
 * 代理位址：CONFIG.PROXY_URL。因為不同 Worker 的路由寫法不一，採「自動偵測 + 記憶」：
 *   模式 A  POST {proxy}/v1beta/models/{model}:generateContent   （Gemini 原生路徑，舊版 Worker 同此格式）
 *   模式 B  POST {proxy}/                                        （根路徑，body 為 {model, contents, generationConfig}）
 * 先試 A，遇到 404/405 再試 B，成功的模式會記住。任何失敗都回傳 null。v10.10.3 起，公開發言呼叫端不再退回本地台詞，而是保留當前發言順位並等待重試。
 * ========================================================================== */
(function (GD) {
  'use strict';
  const C = GD.CONFIG;

  const USAGE_STORAGE_KEY = 'gudong_gemini_usage_v2';
  const emptyUsage = () => ({ inputTokens: 0, outputTokens: 0, candidateOutputTokens: 0, thoughtsTokens: 0, cachedInputTokens: 0, billableOutputTokens: 0, totalTokens: 0, estimatedCostUSD: 0, requests: 0, successfulResponses: 0, unpricedSuccessfulResponses: 0, generationCalls: 0, httpAttempts: 0, failedRequests: 0, rateLimitedResponses: 0, budgetBlocked: 0, byModel: {}, byPurpose: {}, byGame: {}, updatedAt: 0 });
  const persistedUsage = GD.store && GD.store.get ? GD.store.get(USAGE_STORAGE_KEY, null) : null;
  function normalizeUsageRow(row, withPurpose = false) {
    const target = row && typeof row === 'object' ? row : {};
    ['inputTokens','outputTokens','candidateOutputTokens','thoughtsTokens','cachedInputTokens','billableOutputTokens','totalTokens','estimatedCostUSD','requests','successfulResponses','unpricedSuccessfulResponses','generationCalls','httpAttempts','failedRequests','rateLimitedResponses','budgetBlocked'].forEach(key => {
      target[key] = Number.isFinite(Number(target[key])) ? Number(target[key]) : 0;
    });
    if (withPurpose && (!target.byPurpose || typeof target.byPurpose !== 'object')) target.byPurpose = {};
    if (withPurpose && (!target.byBot || typeof target.byBot !== 'object')) target.byBot = {};
    return target;
  }
  const restoredUsage = persistedUsage && typeof persistedUsage === 'object' ? { ...emptyUsage(), ...persistedUsage } : emptyUsage();
  normalizeUsageRow(restoredUsage);
  for (const key of ['byModel','byPurpose','byGame']) if (!restoredUsage[key] || typeof restoredUsage[key] !== 'object') restoredUsage[key] = {};
  Object.keys(restoredUsage.byModel).forEach(key => { restoredUsage.byModel[key] = normalizeUsageRow(restoredUsage.byModel[key]); });
  Object.keys(restoredUsage.byPurpose).forEach(key => { restoredUsage.byPurpose[key] = normalizeUsageRow(restoredUsage.byPurpose[key]); });
  Object.keys(restoredUsage.byGame).forEach(key => {
    restoredUsage.byGame[key] = normalizeUsageRow(restoredUsage.byGame[key], true);
    Object.keys(restoredUsage.byGame[key].byPurpose).forEach(purpose => {
      restoredUsage.byGame[key].byPurpose[purpose] = normalizeUsageRow(restoredUsage.byGame[key].byPurpose[purpose]);
    });
    Object.keys(restoredUsage.byGame[key].byBot || {}).forEach(botId => {
      restoredUsage.byGame[key].byBot[botId] = normalizeUsageRow(restoredUsage.byGame[key].byBot[botId]);
    });
  });
  const state = { mode: null, cooldownUntil: 0, circuitUntil: 0, timeoutStreak: 0, lastError: '', calls: 0, httpAttempts: 0, ok: 0, lastModel: '', fallbackCount: 0, lastCallMs: 0, lastAttempts: 0, lastAttemptModels: [], totalCallMs: 0, lastUsage: null, usageContext: null, lastRequestBytes: 0, usageTotals: restoredUsage };

  const enabled = () => GD.store.get(C.STORAGE.useGemini, true) !== false;

  function bodyFor(prompt, opts = {}) {
    const generationConfig = { temperature: opts.temperature ?? 0.7 };
    // Gemini 3.x 原生使用 thinkingLevel；禁止以 thinkingBudget:0 關掉推理。
    // 未指定時保留模型 dynamic thinking；遊戲任務由 Driver 依設定採 medium 為預設。
    const thinkingLevel = String(opts.thinkingLevel || '').trim().toLowerCase();
    if (['low', 'medium', 'high'].includes(thinkingLevel)) generationConfig.thinkingConfig = { thinkingLevel };
    // 只有呼叫端明確要求時才設定 token 上限；一般遊戲發言不設固定輸出長度。
    // 單次請求仍受 GEMINI_TIMEOUT_MS／GEMINI_TOTAL_TIMEOUT_MS 約束，避免無限等待。
    const requestedMaxTokens = Number(opts.maxTokens);
    if (Number.isFinite(requestedMaxTokens) && requestedMaxTokens > 0) {
      generationConfig.maxOutputTokens = Math.floor(requestedMaxTokens);
    }
    if (opts.responseMimeType) generationConfig.responseMimeType = String(opts.responseMimeType);
    return {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig
    };
  }

  function extract(data) {
    const parts = data?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      const t = parts.filter(p => !p.thought).map(p => p.text || '').join('').trim();
      if (t) return t;
    }
    // 兼容代理已把回應展平的格式
    if (typeof data?.text === 'string' && data.text.trim()) return data.text.trim();
    if (typeof data?.output === 'string' && data.output.trim()) return data.output.trim();
    return '';
  }

  async function post(url, payload, timeoutMs = C.GEMINI_TIMEOUT_MS) {
    const ctl = new AbortController();
    const requestBody = JSON.stringify(payload);
    const requestBytes = typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(requestBody).byteLength
      : unescape(encodeURIComponent(requestBody)).length;
    const timer = setTimeout(() => ctl.abort(), Math.max(1, timeoutMs));
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody,
        signal: ctl.signal
      });
      // Keep the abort timer alive until the response body is parsed. Fetch may
      // resolve when headers arrive while response.json() is still stalled.
      let data = null;
      let errorText = '';
      if (response.status === 413) {
        try { errorText = String(await response.text() || '').replace(/\s+/g, ' ').slice(0, 320); } catch (_) {}
      } else if (response.status === 429 || response.ok) {
        try { data = await response.json(); } catch (error) { throw error; }
      }
      return { status: response.status, ok: response.ok, headers: response.headers, data, errorText, requestBytes };
    } finally { clearTimeout(timer); }
  }

  function retryDelayFrom429(resp, details) {
    const error = details && details.error && typeof details.error === 'object' ? details.error : {};
    const message = typeof details?.error === 'string' ? details.error
      : String(error.message || details?.message || '');
    const retryHeader = resp && resp.headers && resp.headers.get ? resp.headers.get('Retry-After') : null;
    const headerSeconds = Number(retryHeader) || 0;
    const headerDateMs = retryHeader && !headerSeconds ? Math.max(0, Date.parse(retryHeader) - Date.now()) : 0;
    const retryInfo = [...(Array.isArray(error.details) ? error.details : []), ...(Array.isArray(details?.details) ? details.details : [])]
      .find(item => item && (item.retryDelay || item.retry_after));
    const bodyRetry = Math.max(Number(details?.retryAfter) || 0, Number(details?.retry_after) || 0);
    let retryMs = Math.max(headerSeconds * 1000, headerDateMs, bodyRetry * 1000);
    const retryText = String(details?.retryDelay || error.retryDelay || (retryInfo && (retryInfo.retryDelay || retryInfo.retry_after)) || '');
    const retryMatch = retryText.match(/(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(\d+(?:\.\d+)?)s/i);
    if (retryMatch) retryMs = Math.max(retryMs,
      (Number(retryMatch[1] || 0) * 3600 + Number(retryMatch[2] || 0) * 60 + Number(retryMatch[3] || 0)) * 1000);
    const match = message.match(/retry in\s+(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s/i);
    if (match) retryMs = Math.max(retryMs,
      (Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0)) * 1000);
    return {
      retryMs: Math.max(retryMs, Number(C.GEMINI_COOLDOWN_MS) || 0, 60_000),
      message,
      source: String(details?.source || error.status || error.code || 'HTTP 429')
    };
  }

  function recordUsage(data, model) {
    const usage = data && (data.usageMetadata || data.usage_metadata || data.usage) || null;
    if (!usage) return null;
    const input = Math.max(0, Number(usage.promptTokenCount ?? usage.inputTokenCount ?? usage.prompt_tokens) || 0);
    const candidates = Math.max(0, Number(usage.candidatesTokenCount ?? usage.outputTokenCount ?? usage.completion_tokens) || 0);
    const thoughts = Math.max(0, Number(usage.thoughtsTokenCount) || 0);
    const billableOutput = candidates + thoughts;
    const cached = Math.min(input, Math.max(0, Number(usage.cachedContentTokenCount) || 0));
    const total = Math.max(0, Number(usage.totalTokenCount ?? usage.total_tokens) || input + billableOutput);
    const now = new Date();
    const afterIncrease = now >= new Date('2027-01-01T00:00:00Z');
    const rates = afterIncrease
      ? (C.GEMINI_PRICING_USD_PER_MILLION_AFTER_2027_01_01 || C.GEMINI_PRICING_USD_PER_MILLION || {})
      : (C.GEMINI_PRICING_USD_PER_MILLION || {});
    const price = rates[model] || rates['gemini-3.8-flash'] || { input: 0, output: 0, cachedInput: 0 };
    const ordinaryInput = Math.max(0, input - cached);
    const cost = (ordinaryInput * Number(price.input || 0) + cached * Number(price.cachedInput ?? price.input ?? 0) + billableOutput * Number(price.output || 0)) / 1_000_000;
    const ctx = state.usageContext || {};
    state.lastUsage = { model, inputTokens: input, outputTokens: billableOutput, candidateOutputTokens: candidates,
      thoughtsTokens: thoughts, cachedInputTokens: cached, totalTokens: total, estimatedCostUSD: cost,
      purpose: String(ctx.purpose || 'other'), gameId: String(ctx.gameId || ''), botId: String(ctx.botId || ''),
      pricingVersion: afterIncrease ? '2027-01-01+' : '2026-12-31-or-earlier', recordedAt: Date.now() };
    state.usageTotals.inputTokens += input;
    state.usageTotals.outputTokens += billableOutput;
    state.usageTotals.candidateOutputTokens = (Number(state.usageTotals.candidateOutputTokens) || 0) + candidates;
    state.usageTotals.thoughtsTokens = (Number(state.usageTotals.thoughtsTokens) || 0) + thoughts;
    state.usageTotals.cachedInputTokens = (Number(state.usageTotals.cachedInputTokens) || 0) + cached;
    state.usageTotals.billableOutputTokens = (Number(state.usageTotals.billableOutputTokens) || 0) + billableOutput;
    state.usageTotals.totalTokens += total;
    state.usageTotals.estimatedCostUSD += cost;
    state.usageTotals.requests += 1;
    state.usageTotals.successfulResponses = (Number(state.usageTotals.successfulResponses) || 0) + 1;
    const row = normalizeUsageRow(state.usageTotals.byModel[model] || (state.usageTotals.byModel[model] = {}));
    row.inputTokens += input; row.outputTokens += billableOutput; row.candidateOutputTokens += candidates; row.thoughtsTokens += thoughts; row.cachedInputTokens += cached; row.totalTokens += total; row.estimatedCostUSD += cost; row.requests++; row.successfulResponses++;
    const purpose = String(ctx.purpose || 'other');
    const purposeRow = normalizeUsageRow(state.usageTotals.byPurpose[purpose] || (state.usageTotals.byPurpose[purpose] = {}));
    purposeRow.inputTokens += input; purposeRow.outputTokens += billableOutput; purposeRow.candidateOutputTokens += candidates; purposeRow.thoughtsTokens += thoughts; purposeRow.cachedInputTokens += cached; purposeRow.totalTokens += total; purposeRow.estimatedCostUSD += cost; purposeRow.requests++; purposeRow.successfulResponses++;
    if (ctx.gameId) {
      const gameRow = normalizeUsageRow(state.usageTotals.byGame[ctx.gameId] || (state.usageTotals.byGame[ctx.gameId] = {}), true);
      gameRow.inputTokens += input; gameRow.outputTokens += billableOutput; gameRow.candidateOutputTokens += candidates; gameRow.thoughtsTokens += thoughts; gameRow.cachedInputTokens += cached; gameRow.totalTokens += total; gameRow.estimatedCostUSD += cost; gameRow.requests++; gameRow.successfulResponses++;
      const gamePurpose = normalizeUsageRow(gameRow.byPurpose[purpose] || (gameRow.byPurpose[purpose] = {}));
      gamePurpose.inputTokens += input; gamePurpose.outputTokens += billableOutput; gamePurpose.candidateOutputTokens += candidates; gamePurpose.thoughtsTokens += thoughts; gamePurpose.cachedInputTokens += cached; gamePurpose.totalTokens += total; gamePurpose.estimatedCostUSD += cost; gamePurpose.requests++; gamePurpose.successfulResponses++;
      if (ctx.botId) {
        const botRow = normalizeUsageRow(gameRow.byBot[String(ctx.botId)] || (gameRow.byBot[String(ctx.botId)] = {}));
        botRow.inputTokens += input; botRow.outputTokens += billableOutput; botRow.candidateOutputTokens += candidates; botRow.thoughtsTokens += thoughts; botRow.cachedInputTokens += cached; botRow.totalTokens += total; botRow.estimatedCostUSD += cost; botRow.requests++; botRow.successfulResponses++;
      }
    }
    state.usageTotals.updatedAt = Date.now();
    if (GD.store && GD.store.set) GD.store.set(USAGE_STORAGE_KEY, state.usageTotals);
    if (GD.bus && GD.bus.emit) GD.bus.emit('geminiusage', state.lastUsage);
    return state.lastUsage;
  }

  function persistUsage() {
    state.usageTotals.updatedAt = Date.now();
    if (GD.store && GD.store.set) GD.store.set(USAGE_STORAGE_KEY, state.usageTotals);
  }
  function recordHttpAttempt() {
    state.usageTotals.httpAttempts = (Number(state.usageTotals.httpAttempts) || 0) + 1;
    const ctx = state.usageContext || {};
    const gameId = String(ctx.gameId || '');
    if (gameId) {
      const gameRow = normalizeUsageRow(state.usageTotals.byGame[gameId] || (state.usageTotals.byGame[gameId] = {}), true);
      gameRow.httpAttempts = (Number(gameRow.httpAttempts) || 0) + 1;
      const purpose = String(ctx.purpose || 'other');
      const purposeRow = normalizeUsageRow(gameRow.byPurpose[purpose] || (gameRow.byPurpose[purpose] = {}));
      purposeRow.httpAttempts = (Number(purposeRow.httpAttempts) || 0) + 1;
    }
    persistUsage();
  }

  function budgetSnapshot(gameId = '') {
    const fx = Math.max(1, Number(C.GEMINI_ESTIMATED_USD_TWD) || 32.5);
    const globalCostTWD = Math.max(0, Number(state.usageTotals.estimatedCostUSD) || 0) * fx;
    const game = gameId ? normalizeUsageRow(state.usageTotals.byGame[String(gameId)] || {}, true) : null;
    const gameCostTWD = game ? Math.max(0, Number(game.estimatedCostUSD) || 0) * fx : 0;
    const gameAttempts = game ? Math.max(0, Number(game.httpAttempts) || 0) : 0;
    const lifetimeCap = Math.max(0, Number(C.GEMINI_MAX_LIFETIME_COST_TWD) || 0);
    const gameCap = Math.max(0, Number(C.GEMINI_MAX_COST_PER_GAME_TWD) || 0);
    const attemptCap = Math.max(0, Number(C.GEMINI_MAX_HTTP_ATTEMPTS_PER_GAME) || 0);
    const lifetimeAttemptCap = Math.max(0, Number(C.GEMINI_MAX_LIFETIME_HTTP_ATTEMPTS) || 0);
    const lifetimeAttempts = Math.max(0, Number(state.usageTotals.httpAttempts) || 0);
    let blockedReason = '';
    if (lifetimeCap && globalCostTWD >= lifetimeCap) blockedReason = `本瀏覽器累計估算費用已達 NT$${lifetimeCap} 預算上限`;
    else if (lifetimeAttemptCap && lifetimeAttempts >= lifetimeAttemptCap) blockedReason = `本瀏覽器累計 Gemini HTTP 嘗試已達 ${lifetimeAttemptCap} 次安全上限`;
    else if (gameId && gameCap && gameCostTWD >= gameCap) blockedReason = `本場估算費用已達 NT$${gameCap} 上限`;
    else if (gameId && attemptCap && gameAttempts >= attemptCap) blockedReason = `本場 Gemini HTTP 嘗試已達 ${attemptCap} 次安全上限`;
    return { gameId: String(gameId || ''), globalCostTWD, gameCostTWD, gameAttempts, lifetimeAttempts,
      lifetimeCapTWD: lifetimeCap, gameCapTWD: gameCap, gameAttemptCap: attemptCap, lifetimeAttemptCap,
      blocked: !!blockedReason, blockedReason };
  }

  function recordBudgetBlocked(gameId) {
    state.usageTotals.budgetBlocked = (Number(state.usageTotals.budgetBlocked) || 0) + 1;
    if (gameId) {
      const gameRow = normalizeUsageRow(state.usageTotals.byGame[String(gameId)] || (state.usageTotals.byGame[String(gameId)] = {}), true);
      gameRow.budgetBlocked = (Number(gameRow.budgetBlocked) || 0) + 1;
    }
    persistUsage();
  }
  function recordHttpFailure(status = 0) {
    state.usageTotals.failedRequests = (Number(state.usageTotals.failedRequests) || 0) + 1;
    if (Number(status) === 429) state.usageTotals.rateLimitedResponses = (Number(state.usageTotals.rateLimitedResponses) || 0) + 1;
    persistUsage();
  }

  function recordUnpricedSuccess(model) {
    const ctx = state.usageContext || {};
    const purpose = String(ctx.purpose || 'other');
    const gameId = String(ctx.gameId || '');
    const now = Date.now();
    state.lastUsage = { model, usageMissing: true, purpose, gameId, botId: String(ctx.botId || ''), estimatedCostUSD: null, recordedAt: now };
    state.usageTotals.successfulResponses = (Number(state.usageTotals.successfulResponses) || 0) + 1;
    state.usageTotals.unpricedSuccessfulResponses = (Number(state.usageTotals.unpricedSuccessfulResponses) || 0) + 1;
    state.usageTotals.requests = (Number(state.usageTotals.requests) || 0) + 1;
    const row = normalizeUsageRow(state.usageTotals.byPurpose[purpose] || (state.usageTotals.byPurpose[purpose] = {}));
    row.requests++; row.successfulResponses++; row.unpricedSuccessfulResponses++;
    if (gameId) {
      const game = normalizeUsageRow(state.usageTotals.byGame[gameId] || (state.usageTotals.byGame[gameId] = {}), true);
      game.requests++; game.successfulResponses++; game.unpricedSuccessfulResponses++;
      const gamePurpose = normalizeUsageRow(game.byPurpose[purpose] || (game.byPurpose[purpose] = {}));
      gamePurpose.requests++; gamePurpose.successfulResponses++; gamePurpose.unpricedSuccessfulResponses++;
      if (ctx.botId) {
        const botRow = normalizeUsageRow(game.byBot[String(ctx.botId)] || (game.byBot[String(ctx.botId)] = {}));
        botRow.requests++; botRow.successfulResponses++; botRow.unpricedSuccessfulResponses++;
      }
    }
    persistUsage();
    if (GD.bus && GD.bus.emit) GD.bus.emit('geminiusage', state.lastUsage);
    return state.lastUsage;
  }

  /**
   * 傳入完整 Prompt，回傳文字。呼叫端可指定本輪模型清單與 HTTP 嘗試上限；發言流程以跨重試總預算限制請求數。
   */
  async function generate(prompt, opts = {}) {
    const budget = budgetSnapshot(state.usageContext && state.usageContext.gameId);
    if (budget.blocked) {
      recordBudgetBlocked(budget.gameId);
      state.lastError = `${budget.blockedReason}；為保護 API 餘額，這次不再發送請求`;
      state.lastCallMs = 0; state.lastAttempts = 0; state.lastAttemptModels = []; state.lastModel = ''; state.lastUsage = null;
      return null;
    }
    if (!enabled()) { state.lastError = '已在設定中關閉雲端大腦'; state.lastCallMs = 0; state.lastAttempts = 0; state.lastAttemptModels = []; state.lastModel = ''; return null; }
    if (Date.now() < state.cooldownUntil) { state.lastError = '雲端大腦冷卻中（429）'; state.lastCallMs = 0; state.lastAttempts = 0; state.lastAttemptModels = []; state.lastModel = ''; return null; }
    if (Date.now() < state.circuitUntil) { state.lastError = 'Gemini 逾時熔斷中，等待冷卻後重試'; state.lastCallMs = 0; state.lastAttempts = 0; state.lastAttemptModels = []; state.lastModel = ''; return null; }
    const base = C.PROXY_URL.replace(/\/+$/, '');
    const selectedModels = Array.isArray(opts.models) && opts.models.length ? opts.models : C.GEMINI_MODELS;
    const models = [...new Set((Array.isArray(selectedModels) ? selectedModels : []).filter(Boolean))];
    if (!models.length) { state.lastError = '沒有設定可用的 Gemini 模型'; state.lastCallMs = 0; state.lastAttempts = 0; return null; }

    const startedAt = Date.now();
    const totalBudget = Math.max(1, Number(C.GEMINI_TOTAL_TIMEOUT_MS) || 20000);
    const deadline = startedAt + totalBudget;
    const requestedAttempts = Number(opts.maxAttempts);
    const maxAttempts = Math.max(1, Math.min(models.length, Number.isFinite(requestedAttempts) && requestedAttempts > 0 ? Math.floor(requestedAttempts) : (Number(C.GEMINI_MAX_ATTEMPTS) || models.length)));
    state.lastUsage = null;
    const perModelTimeout = Math.max(1, Number(C.GEMINI_TIMEOUT_MS) || 10000);
    const attemptModels = [];
    const finish = result => {
      state.lastCallMs = Math.max(0, Date.now() - startedAt);
      state.lastAttempts = attemptModels.length;
      state.lastAttemptModels = attemptModels.slice();
      state.totalCallMs = (Number(state.totalCallMs) || 0) + state.lastCallMs;
      return result;
    };

    state.calls++;
    state.usageTotals.generationCalls = (Number(state.usageTotals.generationCalls) || 0) + 1;
    persistUsage();
    state.fallbackCount = 0;
    state.lastModel = '';
    let maxRetryMs = 0;
    let last429 = '';
    let lastFailure = '';

    for (let modelIndex = 0; modelIndex < models.length && attemptModels.length < maxAttempts; modelIndex++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        lastFailure = `Gemini 單次等待已達 ${totalBudget}ms 上限，等待 Driver 排程重試`;
        break;
      }
      const liveBudget = budgetSnapshot(state.usageContext && state.usageContext.gameId);
      if (liveBudget.blocked) {
        recordBudgetBlocked(liveBudget.gameId);
        lastFailure = `${liveBudget.blockedReason}；為保護 API 餘額，停止後續模型請求`;
        state.lastError = lastFailure;
        break;
      }
      const model = models[modelIndex];
      const timeoutMs = Math.max(1, Math.min(perModelTimeout, remaining));
      attemptModels.push(model);
      state.httpAttempts = (Number(state.httpAttempts) || 0) + 1;
      recordHttpAttempt();
      const url = `${base}/v1beta/models/${model}:generateContent`;
      // Every fallback receives the same full conversation prompt and generation options.
      const payload = bodyFor(prompt, opts);
      try {
        const resp = await post(url, payload, timeoutMs);
        state.lastRequestBytes = Number(resp.requestBytes) || 0;
        if (resp.status === 413) {
          recordHttpFailure(413);
          const detail = String(resp.errorText || '').trim();
          lastFailure = `HTTP 413：Gemini 代理拒絕過大的請求（JSON 約 ${state.lastRequestBytes} bytes）${detail ? `；代理回應：${detail}` : ''}`;
          state.lastError = lastFailure;
          break; // Request size is model-independent; do not retry the same oversized body against another model.
        }
        if (resp.status === 429) {
          recordHttpFailure(429);
          const details = resp.data && typeof resp.data === 'object' ? resp.data : {};
          const retry = retryDelayFrom429(resp, details);
          maxRetryMs = Math.max(maxRetryMs, retry.retryMs);
          last429 = `[${retry.source}] ${retry.message || '請求頻率或配額限制'}（模型 ${model}）`;
          state.lastError = last429;
          if (modelIndex < models.length - 1 && attemptModels.length < maxAttempts && Date.now() < deadline) { state.fallbackCount++; continue; }
          break;
        }
        if (resp.status === 404 || resp.status === 405 || resp.status === 400 || resp.status === 403) {
          recordHttpFailure(resp.status);
          lastFailure = `模型 ${model} 不可用（HTTP ${resp.status}）`;
          state.lastError = lastFailure;
          if (modelIndex < models.length - 1 && attemptModels.length < maxAttempts && Date.now() < deadline) { state.fallbackCount++; continue; }
          break;
        }
        if (!resp.ok) {
          recordHttpFailure(resp.status);
          lastFailure = `模型 ${model} HTTP ${resp.status}`;
          state.lastError = lastFailure;
          if (modelIndex < models.length - 1 && attemptModels.length < maxAttempts && Date.now() < deadline && (resp.status >= 500 || resp.status === 408)) {
            state.fallbackCount++;
            continue;
          }
          break;
        }
        const usageRecord = recordUsage(resp.data, model);
        if (!usageRecord) recordUnpricedSuccess(model);
        const text = extract(resp.data);
        if (text) {
          state.mode = 'A';
          state.lastModel = model;
          state.ok++;
          state.lastError = '';
          state.cooldownUntil = 0;
          state.timeoutStreak = 0;
          state.circuitUntil = 0;
          return finish(text);
        }
        lastFailure = `模型 ${model} 回應沒有文字`;
        state.lastError = lastFailure;
        if (modelIndex < models.length - 1 && attemptModels.length < maxAttempts && Date.now() < deadline) { state.fallbackCount++; continue; }
      } catch (e) {
        recordHttpFailure(0);
        lastFailure = e && e.name === 'AbortError' ? `模型 ${model} 逾時（${timeoutMs}ms）` : `模型 ${model}：${(e && e.message) || '連線失敗'}`;
        state.lastError = lastFailure;
        if (modelIndex < models.length - 1 && attemptModels.length < maxAttempts && Date.now() < deadline) { state.fallbackCount++; continue; }
      }
    }

    if (maxRetryMs > 0) {
      state.cooldownUntil = Date.now() + maxRetryMs;
      state.lastError = last429 || lastFailure || '所有 Gemini 備援模型均達配額限制';
    } else if (lastFailure) {
      state.lastError = lastFailure;
    }
    if (!lastFailure && !last429) state.lastError = 'Gemini 單次等待預算已用完';
    const timedOut = /逾時|單次等待已達|等待預算已用完/.test(String(lastFailure || state.lastError));
    if (timedOut && maxRetryMs <= 0) {
      state.timeoutStreak = (Number(state.timeoutStreak) || 0) + 1;
      const threshold = Math.max(1, Number(C.GEMINI_CIRCUIT_FAILURES) || 1);
      if (state.timeoutStreak >= threshold) {
        state.circuitUntil = Date.now() + Math.max(1000, Number(C.GEMINI_CIRCUIT_OPEN_MS) || 90000);
        state.lastError = `Gemini 連續逾時，熔斷 ${Math.round((state.circuitUntil - Date.now()) / 1000)} 秒，等待 Driver 排程重試`;
      }
    } else if (maxRetryMs > 0) {
      // 配額冷卻獨立於網路逾時熔斷；不把 429 當成逾時樣本。
      state.timeoutStreak = 0;
    }
    return finish(null);
  }

  /** 清掉引號 / 角色名前綴 / 說明性前言，只留台詞 */
  function clean(text) {
    return String(text || '')
      .replace(/^```[a-z]*\n?|```$/g, '')
      .replace(/^\s*(?:台詞|發言|回答)[：:]\s*/, '')
      .replace(/^[「『"“]|[」』"”]$/g, '')
      .trim();
  }

  GD.Gemini = { generate, clean, state, enabled, recordUsage, recordUnpricedSuccess, recordHttpAttempt, recordHttpFailure, setUsageContext: value => { state.usageContext = value && typeof value === 'object' ? { ...value } : null; }, usageSnapshot: gameId => { const snapshot = JSON.parse(JSON.stringify(state.usageTotals)); return gameId ? (snapshot.byGame[String(gameId)] || null) : snapshot; }, budgetSnapshot, resetUsage: () => { state.usageTotals = emptyUsage(); GD.store && GD.store.set && GD.store.set(USAGE_STORAGE_KEY, state.usageTotals); return true; }, setEnabled: v => GD.store.set(C.STORAGE.useGemini, !!v) };
})(window.GD);
