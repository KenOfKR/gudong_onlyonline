/* ============================================================================
 * bot/memory.js — 對局經驗庫：賽後封存、策略卡片檢索、額度友善提示
 * - 不保存原始 Prompt、Gemini 原始輸出、私有推理或其他 Bot 的私有心智
 * - 精確台詞只放在本人帳號的賽後封存；提示詞只取少量摘要與公開台詞片段
 * - 不取代 Gemini 決策，不生成本地台詞／本地票單
 * ========================================================================== */
(function (root) {
  'use strict';
  const GD = root.GD || (root.GD = {});
  const FirestoreRetry = GD.FirestoreRetry || null;
  const KEY_PREFIX = 'gudong_v10_strategy_memory_v1:';
  const MAX_LOCAL_MATCHES = 30;
  const MAX_LOCAL_CARDS = 1800;
  // Remote retrieval is a candidate pool, not the local archive limit. Prompt
  // assembly uses at most 2 same-role and 3 cross-role cards, so cap each
  // account's one-time cloud read to reduce per-client document reads.
  const MAX_REMOTE_CARDS = 120;
  const MAX_PROMPT_CARDS = 2;
  const MAX_CROSS_ROLE_CARDS = 3;
  const MAX_EXCERPT = 120;
  const MAX_FORENSIC_EXCERPT = 150;
  const clean = (value, max = 180) => String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const safeId = value => String(value || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120);
  const emptyStore = () => ({ matches: [], cards: [], archived: [], cloudSynced: [] });
  let cacheNamespace = '';
  const currentNamespace = () => { const uid = GD.Net && GD.Net.user && GD.Net.user.uid; return uid ? `user_${safeId(uid)}` : 'local'; };
  const readLocal = (namespace = cacheNamespace || 'local') => GD.store ? GD.store.get(KEY_PREFIX + namespace, emptyStore()) : emptyStore();
  const writeLocal = (data, namespace = cacheNamespace || 'local') => { if (GD.store) GD.store.set(KEY_PREFIX + namespace, data); };
  let cache = null;
  const loadedRoles = new Set();
  const pendingArchives = new Map();
  const cloudSyncRetryState = new Map();
  const remoteLoadFailureState = new Map();
  let remoteLoadPromise = null;

  function ensureCache() {
    const namespace = currentNamespace();
    if (namespace !== cacheNamespace) {
      cacheNamespace = namespace;
      cache = readLocal(namespace);
      loadedRoles.clear();
      remoteLoadPromise = null;
    }
    if (!cache) cache = readLocal(cacheNamespace || 'local');
    return cache;
  }

  function roundRows(room) {
    return (room && Array.isArray(room.rounds) ? room.rounds : []).filter(Boolean);
  }

  function makeArchive(room) {
    const players = (room.players || []).map(p => ({ id: clean(p.id, 100), name: clean(p.name, 40), role: clean(p.role, 30), camp: GD.isGood && GD.isGood(p.role) ? 'good' : 'evil', isBot: !!p.isBot }));
    const rounds = roundRows(room).map((rd, index) => ({
      round: Number(rd.roundNum) || index + 1,
      speeches: (rd.speeches || []).map(sp => {
        const audit = rd.mind && rd.mind[sp.playerId] && rd.mind[sp.playerId].speechActionAudit || {};
        const autonomy = audit.autonomy || {};
        return { playerId: clean(sp.playerId, 100), text: clean(sp.text || sp.speech || sp.content, 2400),
          speechAct: clean(autonomy.speechAct, 40), tone: clean(autonomy.tone, 40),
          structure: clean(autonomy.structure, 40), strategyMode: clean(autonomy.strategyMode, 60) };
      }).filter(sp => sp.text),
      ballots: Object.entries(rd.votes || {}).map(([playerId, ballot]) => ({ playerId: clean(playerId, 100), ballot: Object.fromEntries(Object.entries(ballot || {}).map(([beast, chips]) => [clean(beast, 30), Math.max(0, Number(chips) || 0)]).filter(([, chips]) => chips > 0)) })),
      result: rd.voteResults ? { rank1: clean(rd.voteResults.rank1 && rd.voteResults.rank1.name, 30), rank2: clean(rd.voteResults.rank2 && rd.voteResults.rank2.name, 30) } : null
    }));
    return {
      schema: 1, gameId: clean(room.gameId || room.roomId, 120), roomId: clean(room.roomId, 40),
      endedAt: Date.now(), version: GD.CONFIG && GD.CONFIG.VERSION || '',
      winner: room.gameOver && room.gameOver.xuWon ? 'good' : 'evil',
      score: Number(room.gameOver && room.gameOver.totalScore) || 0,
      players, rounds,
      personVotes: Object.fromEntries(Object.entries(room.personVotes || {}).map(([playerId, targetId]) => [clean(playerId, 100), clean(targetId, 100)]))
    };
  }

  function scrubPlayerNames(text, room) {
    let value = String(text || '');
    const players = (room && room.players || []).slice().sort((a, b) => String(b && b.name || '').length - String(a && a.name || '').length);
    players.forEach(player => {
      const name = String(player && player.name || '').trim();
      if (name.length < 2) return;
      value = value.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '某玩家');
    });
    return clean(value.replace(/(?:黑|紅|橙|黃|綠|藍|紫|白)色?【[^】]+】/g, '某玩家'), MAX_FORENSIC_EXCERPT);
  }

  function parsePublicSpeech(speech, room, rd) {
    try {
      if (GD.Claims && typeof GD.Claims.parseRecord === 'function') return GD.Claims.parseRecord(speech, room, rd) || {};
      if (GD.Claims && typeof GD.Claims.parse === 'function') return GD.Claims.parse(String(speech && speech.text || ''), room, rd) || {};
    } catch (_) {}
    return {};
  }

  // Completed-game examples are deliberately derived from public speech/ballots only.
  // The final role label is safe to use here because the match has already ended;
  // private turnLogs, hidden inspections, minds and reasoning are never consulted.
  function makeForensicCards(room) {
    const cards = [];
    const players = new Map((room.players || []).map(player => [String(player.id), player]));
    roundRows(room).forEach((rd, index) => {
      const round = Number(rd.roundNum) || index + 1;
      const beasts = new Map((rd.beasts || []).filter(item => item && item.name).map(item => [String(item.name), item]));
      const earlierClaims = [];
      (rd.speeches || []).forEach((speech, speechIndex) => {
        if (!speech || !speech.playerId) return;
        const player = players.get(String(speech.playerId));
        if (!player || !player.role) return;
        const parsed = parsePublicSpeech(speech, room, rd);
        const directClaims = (Array.isArray(parsed.speakerClaims) ? parsed.speakerClaims : (Array.isArray(parsed.claims) ? parsed.claims : []))
          .filter(item => item && item.beast && typeof item.real === 'boolean');
        const quotedClaims = Array.isArray(parsed.quotedClaims) ? parsed.quotedClaims : [];
        const ballot = rd.votes && rd.votes[player.id] || {};
        const positiveVotes = Object.entries(ballot).filter(([, amount]) => Number(amount) > 0);
        const voteAudit = rd.voteAudit && rd.voteAudit[player.id] || {};
        const signals = new Set();
        const text = String(speech.text || speech.speech || speech.content || '');
        if (directClaims.length) signals.add('direct-truth-claim');
        if (/(?:我(?:親自|自己|親眼|手上|實際).{0,12}(?:查|驗|看|確認)|我查到|我驗到|我過手看過)/.test(text)) signals.add('self-reported-inspection');
        if (quotedClaims.length || /(?:前面說得沒錯|我也認為|跟前面一樣|同意前面|照前面說的)/.test(text)) signals.add('echo-or-attribution');
        if ((parsed.roleClaims || []).length || parsed.selfRole) signals.add('role-claim');
        if ((parsed.accuse || []).length || (parsed.playerStances || []).length) signals.add('direct-player-pressure');
        if ((parsed.voteCommitments || []).length || (parsed.voteIntents || []).length || (parsed.callBeasts || []).length || parsed.callBeast) signals.add('public-vote-commitment');
        if (directClaims.length && text.length <= 45) signals.add('short-definitive-claim');
        if (/(?:可能|也許|暫列待驗|還不能確定|保留判斷|不排除)/.test(text)) signals.add('hedged-position');
        if (/(?:絕對|肯定|一定|毫無疑問|百分之百|確定是假|確定是真)/.test(text)) signals.add('high-certainty-language');

        let conflictCount = 0, echoCount = 0, accurateClaims = 0, checkedClaims = 0;
        directClaims.forEach(claim => {
          const prior = earlierClaims.filter(item => item.beast === claim.beast && item.playerId !== String(speech.playerId));
          if (prior.some(item => item.real === claim.real)) echoCount++;
          if (prior.some(item => item.real !== claim.real)) { conflictCount++; signals.add('public-claim-conflict'); }
          const beast = beasts.get(String(claim.beast));
          if (beast && typeof beast.isReal === 'boolean') {
            checkedClaims++;
            if (beast.isReal === claim.real) accurateClaims++;
          }
          earlierClaims.push({ beast: String(claim.beast), real: claim.real, playerId: String(speech.playerId) });
        });
        if (echoCount) signals.add('repeated-public-claim');
        if (conflictCount) signals.add('contradicts-earlier-claim');
        if (checkedClaims && accurateClaims === 0) signals.add('public-claim-was-wrong');
        else if (checkedClaims && accurateClaims === checkedClaims) signals.add('public-claim-was-accurate');
        else if (checkedClaims && accurateClaims > 0) signals.add('mixed-claim-accuracy');
        if (positiveVotes.length > 1) signals.add('split-ballot');
        else if (positiveVotes.length === 1) signals.add('focused-ballot');
        const missedCommitments = (voteAudit.commitmentResults || []).filter(item => item && item.honored === false);
        if (missedCommitments.length) signals.add('public-commitment-ballot-mismatch');
        const ballotTruths = positiveVotes.map(([name]) => beasts.get(String(name))).filter(Boolean);
        if (ballotTruths.some(item => item.isReal === false)) signals.add('voted-counterfeit');
        if (ballotTruths.some(item => item.isReal === true)) signals.add('voted-real');
        if (!signals.size) signals.add('low-information-speech');

        cards.push({
          id: safeId(`${room.gameId}_forensic_${round}_${speechIndex}`),
          role: clean(player.role, 30), camp: GD.isGood(player.role) ? 'good' : 'evil',
          phase: 'forensic', round, signals: [...signals].slice(0, 12),
          claimCount: directClaims.length, contradictionCount: conflictCount, echoCount,
          claimAccuracy: checkedClaims ? Number((accurateClaims / checkedClaims).toFixed(2)) : null,
          ballotShape: positiveVotes.length > 1 ? 'split' : positiveVotes.length === 1 ? 'focused' : 'abstain',
          ballotTruths: [...new Set(ballotTruths.map(item => item.isReal ? 'real' : 'fake'))],
          campWon: room.gameOver ? (GD.isGood(player.role) === !!room.gameOver.xuWon) : null,
          excerpt: scrubPlayerNames(text, room), createdAt: Number(speech.createdAt) || Date.now()
        });
      });
    });
    return cards;
  }

  function currentForensicSignals(room) {
    const rd = room && room.rounds && room.rounds[room.currentRoundIdx];
    if (!rd) return [];
    const signals = new Set();
    const seenClaims = new Map();
    (rd.speeches || []).forEach(speech => {
      const parsed = parsePublicSpeech(speech, room, rd);
      const claims = (Array.isArray(parsed.speakerClaims) ? parsed.speakerClaims : (parsed.claims || []))
        .filter(item => item && item.beast && typeof item.real === 'boolean');
      if (claims.length) signals.add('direct-truth-claim');
      if ((parsed.quotedClaims || []).length || /(?:前面說得沒錯|我也認為|跟前面一樣|同意前面)/.test(String(speech.text || ''))) signals.add('echo-or-attribution');
      if (/(?:我(?:親自|自己|親眼|手上|實際).{0,12}(?:查|驗|看|確認)|我查到|我驗到|我過手看過)/.test(String(speech.text || ''))) signals.add('self-reported-inspection');
      if ((parsed.roleClaims || []).length || parsed.selfRole) signals.add('role-claim');
      if ((parsed.accuse || []).length || (parsed.playerStances || []).length) signals.add('direct-player-pressure');
      if ((parsed.voteCommitments || []).length || (parsed.voteIntents || []).length || (parsed.callBeasts || []).length || parsed.callBeast) signals.add('public-vote-commitment');
      let repeatedClaim = false;
      claims.forEach(claim => {
        const old = seenClaims.get(String(claim.beast)) || new Set();
        if (old.size) repeatedClaim = true;
        if (old.size && !old.has(claim.real)) signals.add('public-claim-conflict');
        old.add(claim.real); seenClaims.set(String(claim.beast), old);
      });
      const text = String(speech.text || '');
      if (claims.length && text.length <= 45) signals.add('short-definitive-claim');
      if (repeatedClaim) signals.add('repeated-public-claim');
      if (/(?:可能|也許|暫列待驗|還不能確定|保留判斷|不排除)/.test(text)) signals.add('hedged-position');
      if (/(?:絕對|肯定|一定|毫無疑問|百分之百|確定是假|確定是真)/.test(text)) signals.add('high-certainty-language');
    });
    return [...signals];
  }

  function makeCards(room) {
    const cards = [];
    const bots = (room.players || []).filter(p => p && p.isBot && p.role);
    roundRows(room).forEach((rd, index) => {
      const round = Number(rd.roundNum) || index + 1;
      bots.forEach(bot => {
        const speech = (rd.speeches || []).find(sp => sp && String(sp.playerId) === String(bot.id));
        const mind = rd.mind && rd.mind[bot.id] || {};
        const ballot = rd.votes && rd.votes[bot.id] || {};
        const result = rd.voteResults || {};
        const topTwo = [result.rank1 && result.rank1.name, result.rank2 && result.rank2.name].filter(Boolean);
        if (speech) {
          const audit = mind.speechActionAudit || {};
          const autonomy = audit.autonomy || {};
          cards.push({
            id: safeId(`${room.gameId}_${bot.id}_${round}_speech`), role: clean(bot.role, 30), camp: GD.isGood(bot.role) ? 'good' : 'evil',
            phase: 'speech', round, tactic: clean(autonomy.strategyMode || 'direct', 60),
            tone: clean(autonomy.tone, 30), speechAct: clean(autonomy.speechAct, 40), excerpt: clean(speech.text || speech.speech || speech.content, MAX_EXCERPT),
            won: !!(room.gameOver && (GD.isGood(bot.role) === !!room.gameOver.xuWon)),
            outcome: 'public-speech-recorded', createdAt: Date.now()
          });
        }
        if (Object.keys(ballot).length) {
          const social = mind.socialTactic || {};
          const tactical = mind.tacticalPlan || {};
          const ballotTactic = mind.ballotTactic || {};
          const target = clean(social.ballotBeast || social.targetBeast || tactical.targetBeast || ballotTactic.targetBeast, 30);
          cards.push({
            id: safeId(`${room.gameId}_${bot.id}_${round}_vote`), role: clean(bot.role, 30), camp: GD.isGood(bot.role) ? 'good' : 'evil',
            phase: 'vote', round, tactic: clean(social.mode || tactical.chosenTactic || ballotTactic.mode || 'independent', 60),
            targetType: target ? (topTwo.includes(target) ? 'reached-top-two' : 'missed-top-two') : 'no-declared-target',
            ballotShape: Object.values(ballot).filter(n => Number(n) > 0).length <= 1 ? 'focused' : 'split',
            won: !!(room.gameOver && (GD.isGood(bot.role) === !!room.gameOver.xuWon)),
            createdAt: Date.now()
          });
        }
      });
    });
    const playerById = new Map((room.players || []).map(player => [String(player.id), player]));
    bots.forEach(bot => {
      const targetId = room.personVotes && room.personVotes[bot.id];
      if (!targetId) return;
      const target = playerById.get(String(targetId));
      cards.push({
        id: safeId(`${room.gameId}_${bot.id}_person_vote`), role: clean(bot.role, 30), camp: GD.isGood(bot.role) ? 'good' : 'evil',
        phase: 'person_vote', round: roundRows(room).length, tactic: 'identity-assessment',
        targetRole: clean(target && target.role || '', 30),
        won: !!(room.gameOver && (GD.isGood(bot.role) === !!room.gameOver.xuWon)),
        createdAt: Date.now()
      });
    });
    return cards.concat(makeForensicCards(room));
  }

  function mergeLocal(archive, cards) {
    const data = ensureCache();
    if (!Array.isArray(data.cloudSynced)) data.cloudSynced = [];
    if (!Array.isArray(data.archived)) data.archived = [];
    if (!data.archived.includes(archive.gameId)) {
      data.matches = [archive, ...(data.matches || []).filter(x => x.gameId !== archive.gameId)].slice(0, MAX_LOCAL_MATCHES);
      data.archived = [archive.gameId, ...(data.archived || []).filter(x => x !== archive.gameId)].slice(0, MAX_LOCAL_MATCHES * 2);
    }
    const byId = new Map((data.cards || []).map(card => [card.id, card]));
    cards.forEach(card => byId.set(card.id, card));
    data.cards = [...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, MAX_LOCAL_CARDS);
    cache = data;
    writeLocal(data);
  }

  async function syncPending(api, force = false) {
    ensureCache();
    if (!api) return false;
    const namespace = cacheNamespace;
    const retryState = cloudSyncRetryState.get(namespace) || { attempts: 0, nextAt: 0, terminal: false };
    if (force) {
      retryState.attempts = 0;
      retryState.nextAt = 0;
      retryState.terminal = false;
    }
    if (retryState.terminal || Date.now() < retryState.nextAt) {
      cloudSyncRetryState.set(namespace, retryState);
      return false;
    }
    const targetCache = cache;
    const synced = new Set(targetCache.cloudSynced || []);
    let complete = true;
    for (const match of (targetCache.matches || []).slice(0, MAX_LOCAL_MATCHES)) {
      if (!match || !match.gameId || synced.has(match.gameId)) continue;
      const prefix = safeId(match.gameId) + '_';
      const cards = (targetCache.cards || []).filter(card => String(card.id || '').startsWith(prefix));
      try {
        await api.writeMatch(match, cards);
        synced.add(match.gameId);
        retryState.attempts = 0;
        retryState.nextAt = 0;
        targetCache.cloudSynced = [...synced].slice(-MAX_LOCAL_MATCHES * 2);
        writeLocal(targetCache, namespace);
      } catch (error) {
        complete = false;
        const info = FirestoreRetry ? FirestoreRetry.classify(error) : { code: 'unknown', retryable: false };
        if (!info.retryable) {
          retryState.terminal = true;
          retryState.nextAt = 0;
          console.warn('[memory] cloud sync stopped after permanent Firestore error', info.code);
        } else {
          retryState.attempts += 1;
          retryState.terminal = retryState.attempts >= 3;
          retryState.nextAt = retryState.terminal ? 0 : Date.now() +
            (FirestoreRetry ? FirestoreRetry.retryDelay(retryState.attempts, 1000, 30000) : 1000);
          console.warn('[memory] transient cloud sync failure; bounded backoff applies', info.code, retryState.attempts);
        }
        cloudSyncRetryState.set(namespace, retryState);
        break;
      }
    }
    cloudSyncRetryState.set(namespace, retryState);
    return complete;
  }

  async function retryPendingCloudSync() {
    ensureCache();
    const api = GD.Net && GD.Net.memoryAPI ? GD.Net.memoryAPI() : null;
    remoteLoadFailureState.delete(cacheNamespace);
    loadedRoles.clear();
    remoteLoadPromise = null;
    return syncPending(api, true);
  }

  async function loadRole(role) {
    ensureCache();
    if (loadedRoles.has(role)) return;
    const api = GD.Net && GD.Net.memoryAPI ? GD.Net.memoryAPI() : null;
    if (!api) return;
    const loadFailure = remoteLoadFailureState.get(cacheNamespace);
    const syncFailure = cloudSyncRetryState.get(cacheNamespace);
    if (loadFailure && loadFailure.terminal) { loadedRoles.add(role); return; }
    if (loadFailure && Date.now() < loadFailure.nextAt) return;
    if (syncFailure && syncFailure.terminal) { loadedRoles.add(role); return; }
    if (syncFailure && Date.now() < syncFailure.nextAt) return;
    loadedRoles.add(role);
    if (!remoteLoadPromise) {
      const namespace = cacheNamespace;
      const targetCache = cache;
      remoteLoadPromise = (async () => {
        const syncReady = await syncPending(api);
        if (!syncReady) {
          const state = cloudSyncRetryState.get(namespace);
          if (cacheNamespace === namespace && state && !state.terminal) {
            loadedRoles.delete(role);
            remoteLoadPromise = null;
          } else if (cacheNamespace === namespace) loadedRoles.add(role);
          return false;
        }
        if (cacheNamespace !== namespace) return false;
        const remote = await api.readCards('', MAX_REMOTE_CARDS);
        if (cacheNamespace !== namespace) return false;
        if (Array.isArray(remote) && remote.length) {
          const byId = new Map((targetCache.cards || []).map(card => [card.id, card]));
          remote.forEach(card => { if (card && card.id) byId.set(card.id, card); });
          targetCache.cards = [...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, MAX_LOCAL_CARDS);
          writeLocal(targetCache, namespace);
        }
        remoteLoadFailureState.delete(namespace);
        return true;
      })().catch(error => {
        const info = FirestoreRetry ? FirestoreRetry.classify(error) : { code: 'unknown', retryable: false };
        if (cacheNamespace === namespace) {
          const previous = remoteLoadFailureState.get(namespace) || { attempts: 0, nextAt: 0, terminal: false };
          if (!info.retryable) {
            previous.terminal = true;
            previous.nextAt = 0;
            loadedRoles.add(role);
          } else {
            previous.attempts += 1;
            previous.terminal = previous.attempts >= 3;
            previous.nextAt = previous.terminal ? 0 : Date.now() +
              (FirestoreRetry ? FirestoreRetry.retryDelay(previous.attempts, 1000, 30000) : 1000);
            if (!previous.terminal) loadedRoles.delete(role);
            else loadedRoles.add(role);
          }
          remoteLoadFailureState.set(namespace, previous);
          remoteLoadPromise = null;
        }
        console.warn('[memory] remote memory unavailable; local cache retained; retry policy', info.code, info.retryable);
        return false;
      });
    }
    // One shared cloud load for all roles; never stall a live Gemini turn on Firestore.
    await Promise.race([remoteLoadPromise, new Promise(resolve => setTimeout(resolve, 900))]);
  }

  async function promptContext(bot, room, phase) {
    if (!bot || !bot.role || !['speech', 'vote', 'person_vote'].includes(phase)) return '';
    await loadRole(bot.role);
    const allCards = cache && Array.isArray(cache.cards) ? cache.cards : [];
    const personalCards = allCards.filter(card => card.phase === phase && card.role === bot.role);
    const currentRound = Number(room && room.currentRoundIdx) + 1;
    const ranked = personalCards.map(card => ({ card, score: (card.round === currentRound ? 3 : 0) + (card.won ? 1 : 0) + (card.targetType === 'reached-top-two' ? 1 : 0) }))
      .sort((a, b) => b.score - a.score || (b.card.createdAt || 0) - (a.card.createdAt || 0));
    const selected = ranked.slice(0, MAX_PROMPT_CARDS).map(x => x.card);
    const sections = [];
    if (personalCards.length) {
      const wins = personalCards.filter(card => card.won).length;
      const ratio = Math.round(wins / personalCards.length * 100);
      const lines = selected.map((card, i) => {
        const details = [card.tactic && `策略=${card.tactic}`, card.tone && `語氣=${card.tone}`, card.speechAct && `發言方式=${card.speechAct}`, card.targetType && `目標結果=${card.targetType}`, card.ballotShape && `票型=${card.ballotShape}`, card.excerpt && `公開台詞片段=${card.excerpt}`].filter(Boolean).join('；');
        return `${i + 1}. ${details}`;
      });
      sections.push(`【同角色歷史策略｜僅供參考】\n同角色同階段累積 ${personalCards.length} 筆；該角色所屬陣營勝局比例 ${ratio}%（樣本可能偏少）。\n${lines.join('\n')}\n請依本局即時證據重新判斷；不要照抄舊台詞、舊目標或舊票型。`);
    }

    // Cross-role forensic memory is intentionally role-agnostic. It contains only
    // public speech/ballot patterns plus role labels revealed after old matches ended.
    // It never carries historical private inspections, teammate identities or hidden minds.
    const forensic = allCards.filter(card => card.phase === 'forensic' && Array.isArray(card.signals));
    if (forensic.length) {
      const currentSignals = new Set(currentForensicSignals(room));
      const pool = forensic.map(card => {
        const overlap = (card.signals || []).reduce((score, signal) => score + (currentSignals.has(signal) ? 3 : 0), 0);
        const usefulOutcome = card.claimAccuracy == null ? 0 : (card.claimAccuracy < 0.5 ? 1 : 0.5);
        return { card, score: overlap + usefulOutcome + Math.min(0.5, (Number(card.contradictionCount) || 0) * 0.15) };
      }).sort((a, b) => b.score - a.score || (b.card.createdAt || 0) - (a.card.createdAt || 0));
      const picked = [];
      const roleCounts = new Map();
      // Avoid polluting a prompt with unrelated anecdotes; retrieval must match at least one
      // visible behavioral signal from the current round.
      for (const row of pool) {
        if (row.score < 3) continue;
        if (picked.length >= MAX_CROSS_ROLE_CARDS) break;
        const role = String(row.card.role || '未知');
        const count = roleCounts.get(role) || 0;
        if (count >= 1 && picked.length < 2) continue;
        picked.push(row.card); roleCounts.set(role, count + 1);
      }
      if (picked.length) {
        const lines = picked.map((card, index) => {
          const signals = (card.signals || []).slice(0, 6).join('、');
          const accuracy = card.claimAccuracy == null ? '未形成可核對主張' : `公開真偽主張正確率 ${Math.round(card.claimAccuracy * 100)}%`;
          const ballotNature = (card.ballotTruths || []).length ? `實際票單涉及${card.ballotTruths.map(value => value === 'real' ? '真首' : '贗品').join('與')}` : '票單未形成可核對結果';
          const matchOutcome = card.campWon == null ? '賽果未知' : card.campWon ? '該角色陣營獲勝' : '該角色陣營落敗';
          const excerpt = card.excerpt ? `；公開說法片段：「${card.excerpt}」` : '';
          return `${index + 1}. 歷史角色=${card.role}（${card.camp === 'good' ? '好人' : '壞人'}）；行為訊號=${signals}；${accuracy}；票型=${card.ballotShape || '未知'}；${ballotNature}；同局結果=${matchOutcome}${excerpt}`;
        });
        sections.push(`【跨角色鑑人經驗｜已結束對局的公開行為樣本】\n資料庫累積 ${forensic.length} 筆跨角色公開行為樣本；以下按本局可見發言特徵挑選。歷史角色標籤只在舊局結束後才加入，這些是弱參考，不是當局身分證據；同局勝負只是結果關聯，不能直接推論某句話或某張票造成勝敗。\n${lines.join('\n')}\n使用原則：比對說話者是否重複前人主張、是否有獨立查驗來源、是否前後矛盾、公開承諾是否與實際票型相符。不要單憑語氣或一句話定罪；至少結合兩項互相獨立的當局證據，並保留其他合理解釋。`);
      }
    }
    return sections.length ? `\n\n${sections.join('\n\n')}` : '';
  }

  async function archive(room) {
    if (!room || !room.gameOver || !room.gameId) return { ok: false, reason: 'game-not-finished' };
    ensureCache();
    if ((cache.archived || []).includes(String(room.gameId))) return { ok: true, duplicate: true, localOnly: true };
    const archiveKey = `${cacheNamespace}|${room.gameId}`;
    if (pendingArchives.has(archiveKey)) return pendingArchives.get(archiveKey);
    const task = (async () => {
      const archiveNamespace = cacheNamespace;
      const archiveCache = cache;
      const archiveData = makeArchive(room);
      const cards = makeCards(room);
      mergeLocal(archiveData, cards);
      const api = GD.Net && GD.Net.memoryAPI ? GD.Net.memoryAPI() : null;
      if (!api) return { ok: true, localOnly: true, cards: cards.length };
      try {
        await api.writeMatch(archiveData, cards);
        const synced = new Set(archiveCache.cloudSynced || []); synced.add(archiveData.gameId);
        archiveCache.cloudSynced = [...synced].slice(-MAX_LOCAL_MATCHES * 2); writeLocal(archiveCache, archiveNamespace);
        return { ok: true, localOnly: false, cards: cards.length };
      } catch (error) {
        console.warn('[memory] cloud archive failed; local archive retained', error && error.code || error && error.message || 'unknown');
        return { ok: true, localOnly: true, syncPending: true, cards: cards.length };
      }
    })();
    pendingArchives.set(archiveKey, task);
    const result = await task;
    pendingArchives.delete(archiveKey);
    return result;
  }

  function isArchived(gameId) {
    ensureCache();
    return (cache.archived || []).includes(String(gameId || ''));
  }

  GD.Memory = { promptContext, archive, isArchived, syncPending, retryPendingCloudSync, _test: { makeArchive, makeCards, readLocal, mergeLocal, ensureCache, currentNamespace, MAX_LOCAL_MATCHES, MAX_LOCAL_CARDS, MAX_REMOTE_CARDS, MAX_CROSS_ROLE_CARDS, makeForensicCards, currentForensicSignals } };
  if (typeof module !== 'undefined' && module.exports) module.exports = GD.Memory;
})(typeof window !== 'undefined' ? window : global);
