/* ============================================================================
 * js/net.js — 房間存取、同步與大廳清理（嚴格事務隔離與殭屍主機防禦版）
 * ========================================================================== */
(function (root) {
  'use strict';
  const GD = root.GD || (root.GD = {});
  const { U, Engine } = GD;
  const C = GD.CONFIG;
  const FirestoreRetry = GD.FirestoreRetry || null;

  let db = null, auth = null, authApp = null, authReady = Promise.resolve(false), unsub = null;
  let firebaseInitError = '', firebaseAuthError = '';
  let tabAuthAppId = '', tabAuthChannel = null;
  let authStateEpoch = 0;
  let room = null, bgRoom = null, mode = 'solo';
  let chain = Promise.resolve();
  // Each foreground join starts a new local room lifecycle. Results and queued
  // snapshots from an older lifecycle must not replace the new room by roomId alone.
  let roomLifecycleToken = 0;
  // 離開進行中賽局時先完成座位接管交易；重新加入前等待，避免立即回房時讀到舊快照。
  let pendingSeatTakeover = Promise.resolve();
  let spectatorHeartbeatTimer = null;
  const sessionStatusChecks = new Map();
  let lobbyInFlight = null, lobbyCache = null, lobbyCacheAt = 0;
  // A live room client reaps observer sessions after 90s without heartbeat;
  // the 20s sweep bounds the normal stale-presence cleanup delay to ~110s.
  const SPECTATOR_HEARTBEAT_MS = 20 * 1000;
  const SPECTATOR_EXPIRE_MS = 90 * 1000;

  const clone = o => JSON.parse(JSON.stringify(o));
  const docId = code => C.ROOM_PREFIX + code;
  const sleep = ms => new Promise(res => setTimeout(res, ms));

  function cancelPendingRetryTimers() {
    const timerMaps = [
      automaticRoundAdvanceTimers, voteFinalizeRetryTimers, personVoteFinalizeRetryTimers,
      personVoteSealRetryTimers, voteSubscriptionRetryTimers, roomSubscriptionRetryTimers,
      ownVoteMarkerRepairTimers
    ];
    firestoreRetryControllers.forEach(controller => {
      try { controller.abort(); } catch (_) {}
    });
    firestoreRetryControllers.clear();
    timerMaps.forEach(map => {
      if (!map) return;
      map.forEach(timer => { try { clearTimeout(timer); } catch (_) {} });
      map.clear();
    });
    automaticRoundAdvancePermanentFailures.clear();
    automaticRoundAdvanceAttempts.clear();
    voteSubscriptionPermanentFailures.clear();
    voteSubscriptionRetryAttempts.clear();
    voteFinalizePermanentFailures.clear();
    voteFinalizeAttempts.clear();
    personVoteFinalizePermanentFailures.clear();
    personVoteFinalizeAttempts.clear();
    voteSealPermanentFailures.clear();
    voteSealAttempts.clear();
    personVoteSealPermanentFailures.clear();
    personVoteSealAttempts.clear();
    ownVoteMarkerRepairAttempts.clear();
    roomSubscriptionPermanentFailures.clear();
    roomSubscriptionRetryAttempts.clear();
  }

  async function drainPendingRoomActions() {
    // A hard leave removes listeners and room pointers and cancels every
    // scheduled retry before draining already-running transactions.
    cancelPendingRetryTimers();
    while (true) {
      const pending = chain;
      try { await pending; } catch (_) {}
      if (pending === chain) return;
    }
  }
  // v10.11.12: errors that cannot be fixed by sending the same request again.
  // Retrying them only burns Firestore quota (rules-denied and over-quota
  // requests can still be counted) and delays the player's real error message.
  function isFinalFirestoreError(error) {
    if (FirestoreRetry) return !FirestoreRetry.classify(error).retryable;
    const code = String(error && (error.code || error.message) || '').toLowerCase();
    return !['unavailable', 'deadline-exceeded', 'aborted'].some(token => code.includes(token));
  }

  const withTimeout = (promise, ms) => {
    let timer = null;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })
    ]).finally(() => { if (timer) clearTimeout(timer); });
  };

  // Firestore reads are idempotent. Retry one transient timeout/network failure
  // with the same document/query; never convert a failed read into a new room.
  async function readWithRetry(read, timeoutMs, label, attempts = 2) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller) firestoreRetryControllers.add(controller);
    try {
      if (FirestoreRetry && typeof FirestoreRetry.runWithRetry === 'function') {
        return await FirestoreRetry.runWithRetry(
          () => withTimeout(Promise.resolve().then(read), timeoutMs),
          { maxAttempts: attempts, baseMs: 350, maxMs: 1200, signal: controller && controller.signal,
            onRetry: info => console.warn(`[net] ${label}讀取重試（${info.attempt}/${attempts - 1}）：`, info.code) }
        );
      }
      return await withTimeout(Promise.resolve().then(read), timeoutMs);
    } finally {
      if (controller) firestoreRetryControllers.delete(controller);
    }
  }

  // A spectator is deliberately not a player identity. Keep this predicate
  // based on the room's two authoritative lists so it also works after sync.
  function isSpectatorSeat(target, playerId = Net.myId) {
    const id = String(playerId || '');
    if (!target || !id) return false;
    const isPlayer = (target.players || []).some(player =>
      player && String(player.id) === id && player.seatStatus !== 'vacant' && !player.isBot);
    return !isPlayer && (target.spectators || []).some(spectator => spectator && String(spectator.id) === id);
  }

  // One public presence row per authenticated UID. Separate per-tab observer
  // IDs are useful for session fencing, but must not multiply the same person
  // in the shared room roster. Entries without a UID retain ID-based identity.
  function normalizeSpectatorPresence(entries) {
    const latest = new Map();
    (Array.isArray(entries) ? entries : []).forEach((spectator, index) => {
      if (!spectator || typeof spectator !== 'object') return;
      const uid = String(spectator.uid || '').trim();
      const id = String(spectator.id || '').trim();
      const key = uid ? 'uid:' + uid : (id ? 'id:' + id : 'row:' + index);
      const previous = latest.get(key);
      const lastSeen = Number(spectator.lastSeen) || 0;
      if (!previous || lastSeen >= previous.lastSeen) {
        latest.set(key, { spectator, index, lastSeen });
      }
    });
    return [...latest.values()]
      .sort((a, b) => a.index - b.index)
      .map(item => item.spectator);
  }

  function waitForAuth(timeoutMs = 9000) {
    return Promise.resolve(authReady).then(() => {
    if (auth && auth.currentUser) return auth.currentUser;
    if (!auth || typeof auth.onAuthStateChanged !== 'function') return Promise.reject(new Error('Firebase Auth 尚未初始化'));
    return new Promise((resolve, reject) => {
      let done = false, unsubscribe = null;
      const finish = (error, user) => {
        if (done) return;
        done = true; clearTimeout(timer);
        if (unsubscribe) { try { unsubscribe(); } catch (_) {} }
        if (error) reject(error); else resolve(user);
      };
      const timer = setTimeout(() => finish(new Error('等待 Firebase 身分驗證逾時')), timeoutMs);
      unsubscribe = auth.onAuthStateChanged(user => { if (user) finish(null, user); }, error => finish(error));
      if (done && unsubscribe) unsubscribe();
    });
    });
  }

  // Online beast ballots are stored as one immutable receipt per player/round.
  // This removes the eight-player write hotspot on the shared room document.
  let unsubRoundVotes = null, watchedRoundVoteKey = null;
  const roundVoteCache = new Map();
  const roundCommitmentCache = new Map();
  const personVoteCache = new Map();
  const personCommitmentCache = new Map();
  const voteProgressPublicationState = new Map();
  const manualVoteSettlementInFlight = new Set();
  const automaticRoundAdvanceInFlight = new Set();
  const automaticRoundAdvanceTimers = new Map();
  // Each signed-in human restores only their own private receipt after a page
  // reload. Aggregate progress never identifies voters or exposes ballot data.
  const ownVoteRestoreState = new Map();
  const ownVoteRestoreInFlight = new Map();
  const ownVoteMarkerRepairState = new Map();
  const ownVoteMarkerRepairAt = new Map();
  const ownVoteMarkerRepairTimers = new Map();
  const ownVoteMarkerRepairAttempts = new Map();
  const personCommitmentSignatures = new Map();
  const voteFinalizeInFlight = new Set();
  const voteFinalizeAttempts = new Map();
  const voteFinalizePermanentFailures = new Set();
  const voteFinalizeRetryTimers = new Map();
  const voteSealInFlight = new Set();
  const voteSealAttempts = new Map();
  const voteSealPermanentFailures = new Set();
  const personVoteSealInFlight = new Set();
  const personVoteSealAttempts = new Map();
  const personVoteSealPermanentFailures = new Set();
  const personVoteFinalizeInFlight = new Set();
  const personVoteFinalizeAttempts = new Map();
  const personVoteFinalizePermanentFailures = new Set();
  const personVoteFinalizeRetryTimers = new Map();
  const voteSubscriptionRetryAttempts = new Map();
  const voteSubscriptionRetryTimers = new Map();
  const voteSubscriptionPermanentFailures = new Set();
  const personVoteSealRetryTimers = new Map();
  const automaticRoundAdvanceAttempts = new Map();
  const automaticRoundAdvancePermanentFailures = new Set();
  const roomSubscriptionRetryAttempts = new Map();
  const roomSubscriptionRetryTimers = new Map();
  const roomSubscriptionPermanentFailures = new Set();
  const firestoreRetryControllers = new Set();

  function roundVoteKey(target, rd) {
    const game = String(target.gameId || target.roomId || 'game').replace(/[^a-zA-Z0-9_-]/g, '_');
    return `${game}_r${Number(rd.roundNum || 0)}`;
  }

  function roundVoteCollection(target, rd) {
    return db.doc(`${C.ROOM_COLLECTION}/${docId(target.roomId)}`)
      .collection('roundVoteReceipts').doc(roundVoteKey(target, rd)).collection('players');
  }

  // Trusted round seals live under GudongRoomSecurity, not GudongOnlineGame.
  // Keep this reference separate from the public room/receipt collections so
  // transaction reads match FIRESTORE-RULES-v10.11.5-COMPLETE.rules exactly.
  function roundSealRef(target, rd) {
    return db.doc(`GudongRoomSecurity/${docId(target.roomId)}`)
      .collection('roundSeals').doc(roundVoteKey(target, rd));
  }

  // Keep commitment membership as non-persisted host-local metadata for vote progress;
  // it never exposes ballot contents or triggers presence detection.
  function setLocalCommittedIds(target, property, ids) {
    if (!target) return;
    try {
      Object.defineProperty(target, property, {
        configurable: true, enumerable: false, writable: true,
        value: Array.from(ids || []).map(String)
      });
    } catch (_) { /* frozen snapshots are not expected; do not break room sync */ }
  }

  function setLocalCommitmentLoaded(target, property, loaded) {
    if (!target) return;
    try {
      Object.defineProperty(target, property, {
        configurable: true, enumerable: false, writable: true, value: !!loaded
      });
    } catch (_) { /* local metadata must never interrupt room synchronization */ }
  }

  function applyCachedRoundCommitments(target) {
    const rd = target && target.status === 'voting' && target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd) {
      setLocalCommittedIds(target, 'roundVoteCommittedIds', []);
      setLocalCommitmentLoaded(target, 'roundVoteCommitmentsLoaded', mode !== 'online');
      return;
    }
    const key = `${roundVoteKey(target, rd)}|commitment-markers`;
    setLocalCommittedIds(target, 'roundVoteCommittedIds', roundCommitmentCache.get(key) || []);
    // Distinguish an empty-but-loaded marker snapshot from a snapshot that has not arrived yet.
    setLocalCommitmentLoaded(target, 'roundVoteCommitmentsLoaded', mode !== 'online' || roundCommitmentCache.has(key));
  }

  function applyCachedPersonCommitments(target) {
    if (!target || target.status !== 'person_voting') {
      setLocalCommittedIds(target, 'personVoteCommittedIds', []);
      setLocalCommitmentLoaded(target, 'personVoteCommitmentsLoaded', mode !== 'online');
      return;
    }
    const key = `${String(target.gameId || '')}|person|commitment-markers`;
    setLocalCommittedIds(target, 'personVoteCommittedIds', personCommitmentCache.get(key) || []);
    setLocalCommitmentLoaded(target, 'personVoteCommitmentsLoaded', mode !== 'online' || personCommitmentCache.has(key));
  }

  // Commitment markers contain no vote direction or chip count. The host can
  // count submitted players, but cannot read anyone's ballot until the room
  // immutable roundSeal documents publish the trusted sealed state after all human markers are present.
  function roundVoteCommitmentCollection(target, rd) {
    return db.doc(`${C.ROOM_COLLECTION}/${docId(target.roomId)}`)
      .collection('roundVoteCommitments').doc(roundVoteKey(target, rd)).collection('players');
  }

  function personVoteCollection(target) {
    return db.doc(`${C.ROOM_COLLECTION}/${docId(target.roomId)}`)
      .collection('personVoteReceipts').doc(String(target.gameId)).collection('players');
  }

  function personVoteCommitmentCollection(target) {
    return db.doc(`${C.ROOM_COLLECTION}/${docId(target.roomId)}`)
      .collection('personVoteCommitments').doc(String(target.gameId)).collection('players');
  }

  function ownVoteRestoreKey(target, phase, playerId = Net.myId) {
    const pid = String(playerId || '');
    const rd = phase === 'beast' && target && target.rounds
      ? target.rounds[target.currentRoundIdx] : null;
    return [target && target.roomId, target && target.gameId, phase,
      phase === 'beast' ? Number(rd && rd.roundNum || 0) : 'final', pid].join('|');
  }

  function ownVoteStatus(target, phase) {
    if (mode !== 'online' || !target || !['beast', 'person'].includes(phase)) return 'not-required';
    if (isSpectatorSeat(target) || !U.byId(target, Net.myId)) return 'not-applicable';
    const expectedStatus = phase === 'beast' ? 'voting' : 'person_voting';
    if (target.status !== expectedStatus) return 'not-applicable';
    return ownVoteRestoreState.get(ownVoteRestoreKey(target, phase)) || 'none';
  }

  function publishOwnVoteRestoreState(target, phase, status, playerId = Net.myId) {
    const key = ownVoteRestoreKey(target, phase, playerId);
    ownVoteRestoreState.set(key, status);
    const latest = room || bgRoom;
    if (latest && latest.roomId === target.roomId && latest.gameId === target.gameId &&
        latest.status === target.status && ownVoteRestoreKey(latest, phase, playerId) === key && String(Net.myId || '') === String(playerId || '')) {
      Net.persistLocal();
      GD.bus.emit('room', latest);
    }
    return status;
  }

  function scheduleOwnVoteMarkerRepair(target, phase, playerId, error) {
    const key = ownVoteRestoreKey(target, phase, playerId);
    const info = FirestoreRetry ? FirestoreRetry.classify(error) : { retryable: false };
    if (!info.retryable || ownVoteMarkerRepairTimers.has(key)) return;
    const attempts = (ownVoteMarkerRepairAttempts.get(key) || 0) + 1;
    if (attempts > 3) return;
    ownVoteMarkerRepairAttempts.set(key, attempts);
    const delay = FirestoreRetry ? FirestoreRetry.retryDelay(attempts, 800, 5000) : 800 * attempts;
    const timer = setTimeout(() => {
      ownVoteMarkerRepairTimers.delete(key);
      const latest = room || bgRoom;
      const expectedStatus = phase === 'beast' ? 'voting' : 'person_voting';
      if (!latest || latest.roomId !== target.roomId || latest.gameId !== target.gameId ||
          latest.status !== expectedStatus || String(Net.myId || '') !== String(playerId || '')) return;
      void restoreOwnVoteReceipt(latest, phase, true);
    }, delay);
    ownVoteMarkerRepairTimers.set(key, timer);
  }

  // Recover only the current player's missing second-phase marker. The create-only
  // Firestore rule still requires the matching immutable private receipt to exist.
  async function restoreOwnVoteCommitmentMarker(target, phase, receipt, uid) {
    const playerId = String(receipt && receipt.playerId || '');
    const key = ownVoteRestoreKey(target, phase, playerId);
    ownVoteMarkerRepairAt.set(key, Date.now());
    const marker = {
      gameId: String(receipt.gameId), roomId: String(receipt.roomId),
      playerId, receiptId: playerId, authUid: String(uid),
      submittedAt: Number(receipt.submittedAt) || Date.now(), schema: 1
    };
    let ref, matchesExisting;
    if (phase === 'beast') {
      marker.roundNum = Number(receipt.roundNum);
      const rd = target.rounds && target.rounds[target.currentRoundIdx];
      if (!rd || Number(rd.roundNum) !== marker.roundNum) return false;
      ref = roundVoteCommitmentCollection(target, rd).doc(playerId);
      matchesExisting = previous => previous.gameId === marker.gameId &&
        previous.roomId === marker.roomId && Number(previous.roundNum) === marker.roundNum &&
        String(previous.playerId) === playerId && String(previous.receiptId) === playerId &&
        String(previous.authUid || '') === marker.authUid;
    } else {
      ref = personVoteCommitmentCollection(target).doc(playerId);
      matchesExisting = previous => previous.gameId === marker.gameId &&
        previous.roomId === marker.roomId && String(previous.playerId) === playerId &&
        String(previous.receiptId) === playerId && String(previous.authUid || '') === marker.authUid;
    }
    const result = await writeImmutableVoteDoc(ref, marker, matchesExisting,
      phase === 'beast' ? '獸首投票提交確認補登' : '人物指認提交確認補登');
    if (result.ok) {
      ownVoteMarkerRepairState.set(key, 'complete');
      ownVoteMarkerRepairAttempts.delete(key);
      const timer = ownVoteMarkerRepairTimers.get(key);
      if (timer) clearTimeout(timer);
      ownVoteMarkerRepairTimers.delete(key);
      return true;
    }
    ownVoteMarkerRepairState.set(key, 'pending');
    const error = result.error || null;
    console.warn('[vote-restore] own commitment marker repair failed', {
      phase, roomId: target.roomId, gameId: target.gameId,
      code: error && (error.code || error.message) || 'marker-mismatch'
    });
    if (error) scheduleOwnVoteMarkerRepair(target, phase, playerId, error);
    return false;
  }

  // Restore exactly one document: the current authenticated player's own receipt.
  // Firestore Rules permit this owner-only get before sealing; other players'
  // receipts and ballot directions remain unreadable until the trusted seal.
  async function restoreOwnVoteReceipt(target, phase, force = false) {
    if (!target || mode !== 'online' || !db || !['beast', 'person'].includes(phase)) return 'not-required';
    const pid = String(Net.myId || '');
    if (!pid || isSpectatorSeat(target, pid)) return 'not-applicable';
    const expectedStatus = phase === 'beast' ? 'voting' : 'person_voting';
    if (target.status !== expectedStatus) return 'not-applicable';
    const rd = phase === 'beast' && target.rounds ? target.rounds[target.currentRoundIdx] : null;
    if (phase === 'beast' && (!rd || rd.voteResults)) return 'not-applicable';
    const player = U.byId(target, pid);
    if (!player || player.isBot) return 'not-applicable';
    const uid = String(auth && auth.currentUser && auth.currentUser.uid || '');
    const key = ownVoteRestoreKey(target, phase, pid);
    if (!uid || String(player.authUid || '') !== uid) {
      return publishOwnVoteRestoreState(target, phase, 'error', pid);
    }
    const inFlight = ownVoteRestoreInFlight.get(key);
    if (inFlight) return inFlight;
    const previousState = ownVoteRestoreState.get(key);
    if (!force && ['none', 'error'].includes(previousState)) return previousState;
    if (!force && previousState === 'submitted' &&
        ownVoteMarkerRepairState.get(key) === 'complete') return previousState;
    if (!force && previousState === 'submitted' &&
        Date.now() - Number(ownVoteMarkerRepairAt.get(key) || 0) < 5000) return previousState;

    publishOwnVoteRestoreState(target, phase, 'checking', pid);
    const task = (async () => {
      try {
        const receiptRef = phase === 'beast'
          ? roundVoteCollection(target, rd).doc(pid)
          : personVoteCollection(target).doc(pid);
        const snapshot = await receiptRef.get();
        if (!snapshot.exists) return publishOwnVoteRestoreState(target, phase, 'none', pid);

        const receipt = snapshot.data() || {};
        const identityValid = String(receipt.gameId || '') === String(target.gameId || '') &&
          String(receipt.roomId || '') === String(target.roomId || '') &&
          String(receipt.playerId || '') === pid && String(receipt.receiptId || '') === pid &&
          String(receipt.authUid || '') === uid;
        const phaseValid = phase === 'beast'
          ? Number(receipt.roundNum) === Number(rd.roundNum) && receipt.ballot && typeof receipt.ballot === 'object'
          : !!receipt.targetId && String(receipt.targetId) !== pid && !!U.byId(target, String(receipt.targetId));
        if (!identityValid || !phaseValid) {
          console.error('[vote-restore] own receipt identity/phase mismatch', {
            phase, roomId: target.roomId, gameId: target.gameId, playerId: pid
          });
          return publishOwnVoteRestoreState(target, phase, 'error', pid);
        }

        // Only hydrate if the same room/game/phase is still active. A late read
        // from a previous room must never overwrite the current table.
        const latest = room || bgRoom;
        if (!latest || latest.roomId !== target.roomId || latest.gameId !== target.gameId || latest.status !== expectedStatus) {
          return publishOwnVoteRestoreState(target, phase, 'submitted', pid);
        }
        await restoreOwnVoteCommitmentMarker(latest, phase, receipt, uid);
        if (phase === 'beast') {
          const latestRound = latest.rounds && latest.rounds[latest.currentRoundIdx];
          if (!latestRound || Number(latestRound.roundNum) !== Number(receipt.roundNum)) {
            return publishOwnVoteRestoreState(target, phase, 'error', pid);
          }
          const cacheKey = roundVoteKey(latest, latestRound);
          const cache = roundVoteCache.get(cacheKey) || {};
          cache[pid] = clone(receipt);
          roundVoteCache.set(cacheKey, cache);
          publishOwnVoteRestoreState(latest, phase, 'submitted', pid);
          receiveRoundVoteReceipt(latest, receipt);
        } else {
          const cache = personVoteCache.get(String(latest.gameId)) || {};
          cache[pid] = clone(receipt);
          personVoteCache.set(String(latest.gameId), cache);
          publishOwnVoteRestoreState(latest, phase, 'submitted', pid);
          receivePersonVoteReceipt(latest, receipt);
        }
        return 'submitted';
      } catch (error) {
        console.warn('[vote-restore] could not restore own vote receipt', {
          phase, roomId: target.roomId, code: error && error.code, message: error && error.message
        });
        return publishOwnVoteRestoreState(target, phase, 'error', pid);
      }
    })();
    ownVoteRestoreInFlight.set(key, task);
    try {
      return await task;
    } finally {
      if (ownVoteRestoreInFlight.get(key) === task) ownVoteRestoreInFlight.delete(key);
    }
  }

  // Publish only aggregate submission counts. Never expose player IDs, ballot
  // direction, chip counts, or person-vote targets. This field is informational
  // only; the private commitment collection remains the sole source for sealing.
  function buildVoteProgress(target, phase, committedIds) {
    if (!target || !Array.isArray(target.players)) return null;
    const humans = target.players.filter(player => player && !player.isBot);
    const bots = target.players.filter(player => player && player.isBot);
    const committed = committedIds instanceof Set ? committedIds : new Set(committedIds || []);
    let roundNum = null, botSubmittedCount = 0;
    if (phase === 'beast') {
      const rd = target.rounds && target.rounds[target.currentRoundIdx];
      if (!rd) return null;
      roundNum = Number(rd.roundNum) || Number(target.currentRoundIdx || 0) + 1;
      botSubmittedCount = bots.filter(player => rd.votes && rd.votes[player.id] !== undefined).length;
    } else if (phase === 'person') {
      botSubmittedCount = bots.filter(player => target.personVotes && target.personVotes[player.id]).length;
    } else return null;
    const humanSubmittedCount = humans.filter(player => committed.has(String(player.id))).length;
    const totalCount = humans.length + bots.length;
    const submittedCount = Math.min(totalCount, humanSubmittedCount + botSubmittedCount);
    return {
      phase, gameId: String(target.gameId || ''),
      roundNum: phase === 'beast' ? roundNum : null,
      submittedCount, totalCount, pendingCount: Math.max(0, totalCount - submittedCount),
      humanSubmittedCount, humanTotalCount: humans.length,
      botSubmittedCount, botTotalCount: bots.length,
      updatedAt: Date.now()
    };
  }

  function publishVoteProgress(target, phase, committedIds) {
    if (!db || mode !== 'online' || !target || !GD.RoomSecurity ||
        !GD.RoomSecurity.isCoordinator(target)) return false;
    const progress = buildVoteProgress(target, phase, committedIds);
    if (!progress) return false;
    const key = `${target.roomId}|${target.gameId}|${phase}|${progress.roundNum || 'final'}`;
    const signature = [progress.submittedCount, progress.totalCount,
      progress.humanSubmittedCount, progress.botSubmittedCount].join('/');
    const previous = target.voteProgress;
    const targetAlreadyMatches = !!(previous && previous.phase === progress.phase &&
      String(previous.gameId || '') === progress.gameId &&
      Number(previous.roundNum || 0) === Number(progress.roundNum || 0) &&
      Number(previous.submittedCount) === progress.submittedCount &&
      Number(previous.totalCount) === progress.totalCount &&
      Number(previous.pendingCount) === progress.pendingCount);
    // Another participant's room transaction may carry an older public snapshot
    // and overwrite this informational field. Re-publish if the field disappeared,
    // even when this coordinator already published the same count once.
    if (voteProgressPublicationState.get(key) === signature && targetAlreadyMatches) return false;

    // Publish progress at even milestones (2/4/6/8 for an eight-seat table).
    // Always publish the final all-submitted state.
    if (progress.submittedCount === 0 ||
        (progress.submittedCount < progress.totalCount && progress.submittedCount % 2 !== 0)) return false;
    voteProgressPublicationState.set(key, signature);
    // Net.commit after the serialized transaction is the only UI notification.
    const expectedStatus = phase === 'beast' ? 'voting' : 'person_voting';
    console.info('[vote-progress][publish-attempt]', JSON.stringify({
      gameId: progress.gameId, roundNum: progress.roundNum,
      submittedCount: progress.submittedCount, totalCount: progress.totalCount,
      authUid: String(auth && auth.currentUser && auth.currentUser.uid || ''),
      playerId: String(Net.myId || ''), coordinator: !!GD.RoomSecurity.isCoordinator(target),
      targetStatus: String(target.status || ''), expectedStatus
    }));
    Net.actOnRoom(target, draft => {
      if (String(draft.gameId || '') !== progress.gameId || draft.status !== expectedStatus) return false;
      draft.voteProgress = progress;
      return true;
    }, mode, { throwOnFinalError: true, maxOuterAttempts: 1, transactionMaxAttempts: 2 }).then(ok => {
      console.info('[vote-progress][publish-result]', JSON.stringify({
        ok: !!ok, gameId: progress.gameId, roundNum: progress.roundNum,
        localStatus: String((room || bgRoom || {}).status || ''),
        localProgress: (room || bgRoom || {}).voteProgress || null
      }));
      if (!ok && voteProgressPublicationState.get(key) === signature) voteProgressPublicationState.delete(key);
    }).catch(error => {
      if (voteProgressPublicationState.get(key) === signature) voteProgressPublicationState.delete(key);
      console.warn('[vote-progress] queued publication failed', error && (error.code || error.message) || error);
    });
    return true;
  }

  async function runFirestoreWriteWithRetry(operation) {
    if (!FirestoreRetry || typeof FirestoreRetry.runWithRetry !== 'function') return operation();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    if (controller) firestoreRetryControllers.add(controller);
    try {
      return await FirestoreRetry.runWithRetry(operation, {
        maxAttempts: 2, baseMs: 250, maxMs: 1000,
        signal: controller && controller.signal
      });
    } finally {
      if (controller) firestoreRetryControllers.delete(controller);
    }
  }

  async function writeImmutableVoteDoc(ref, payload, matchesExisting, label) {
    try {
      const result = await runFirestoreWriteWithRetry(() => db.runTransaction(async tx => {
        const snap = await tx.get(ref);
        if (snap.exists) {
          const previous = snap.data() || {};
          return matchesExisting(previous)
            ? { ok: true, duplicate: true }
            : { ok: false, reason: `本輪已存在不同的${label}紀錄；請勿重複送出。` };
        }
        tx.set(ref, payload);
        return { ok: true, duplicate: false };
      }, { maxAttempts: 2 }));
      if (!result || !result.ok) return { ok: false, reason: result && result.reason || `伺服器沒有接受${label}。` };
      return { ok: true, duplicate: !!result.duplicate };
    } catch (error) {
      console.error(`[vote-submit] ${label} write failed`, error);
      return { ok: false, error };
    }
  }

  async function writeRoundBallotReceipt(active, rd, receipt, ref) {
    const roomRef = db.doc(`${C.ROOM_COLLECTION}/${docId(active.roomId)}`);
    try {
      const result = await runFirestoreWriteWithRetry(() => db.runTransaction(async tx => {
        // Read the parent seal in the same transaction as the receipt; if the
        // coordinator seals concurrently, Firestore retries and rejects the late ballot.
        const sealRef = roundSealRef(active, rd);
        const [roomSnap, receiptSnap, sealSnap] = await Promise.all([
          tx.get(roomRef), tx.get(ref), tx.get(sealRef)
        ]);
        if (!roomSnap.exists) return { ok: false, reason: '房間已不存在，投票沒有送出。' };
        const serverRoom = unpackRoom(roomSnap.data());
        const serverRound = serverRoom && serverRoom.rounds && serverRoom.rounds[serverRoom.currentRoundIdx];
        if (!serverRoom || serverRoom.gameId !== receipt.gameId || serverRoom.status !== 'voting' ||
            !serverRound || Number(serverRound.roundNum) !== Number(receipt.roundNum) || sealSnap.exists) {
          return { ok: false, reason: '可信封票證明已成立或房間階段已變更，不能再修改投票。' };
        }
        if (receiptSnap.exists) {
          const previous = receiptSnap.data() || {};
          const identityMatches = previous.gameId === receipt.gameId && previous.roomId === receipt.roomId &&
            Number(previous.roundNum) === Number(receipt.roundNum) && String(previous.playerId) === String(receipt.playerId) &&
            String(previous.authUid || '') === String(receipt.authUid || '');
          if (!identityMatches) return { ok: false, reason: '本輪已存在不同身分的票據，拒絕覆蓋。' };
          if (sameBallot(previous.ballot, receipt.ballot)) return { ok: true, duplicate: true };
          if (Number(previous.totalSpent) > 0) return { ok: false, reason: '本輪已有實際籌碼投票，不能再次更改。' };
          tx.set(ref, receipt);
          return { ok: true, duplicate: false, replacedAbstention: true };
        }
        tx.set(ref, receipt);
        return { ok: true, duplicate: false };
      }, { maxAttempts: 2 }));
      if (!result || !result.ok) return { ok: false, reason: result && result.reason || '伺服器沒有接受投票。' };
      return { ok: true, duplicate: !!result.duplicate, replacedAbstention: !!result.replacedAbstention };
    } catch (error) {
      console.error('[vote-submit] receipt write failed', error);
      return { ok: false, error };
    }
  }

  function sameBallot(a, b) {
    const normalize = value => Object.entries(value || {}).filter(([, n]) => Number(n) > 0)
      .map(([name, n]) => [name, Number(n)]).sort((x, y) => x[0].localeCompare(y[0]));
    return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
  }

  function applyCachedRoundVotes(target) {
    if (!target || target.status !== 'voting' || !Array.isArray(target.players)) return;
    const rd = target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd || rd.voteResults) return;
    const cache = roundVoteCache.get(roundVoteKey(target, rd));
    if (!cache) return;
    if (!rd.votes) rd.votes = {};

    target.players.forEach(player => {
      if (!player || player.isBot) return;
      const receipt = cache[player.id];
      if (!receipt || receipt.gameId !== target.gameId || Number(receipt.roundNum) !== Number(rd.roundNum)) return;
      const existingBallot = rd.votes[player.id];
      const existingSpent = existingBallot ? U.sum(Object.values(existingBallot).map(v => Number(v) || 0)) : 0;
      if (existingBallot === undefined || existingSpent === 0) rd.votes[player.id] = clone(receipt.ballot || {});
      const spent = Number(receipt.totalSpent) || 0;
      const available = Engine.availableChips ? Engine.availableChips(target, player.id) : Number(player.voteBank) || 0;
      player.voteBank = Math.max(0, available - spent);
    });
  }

  function stopRoundVoteSubscription() {
    if (unsubRoundVotes) { try { unsubRoundVotes(); } catch (_) {} }
    unsubRoundVotes = null;
    watchedRoundVoteKey = null;
  }

  function receiveRoundVoteReceipt(target, receipt) {
    const rd = target && target.rounds && target.rounds[target.currentRoundIdx];
    if (!target || !rd || !receipt || receipt.gameId !== target.gameId ||
        Number(receipt.roundNum) !== Number(rd.roundNum) || !receipt.playerId) return;
    if (String(receipt.playerId) === String(Net.myId || '')) publishOwnVoteRestoreState(target, 'beast', 'submitted', receipt.playerId);
    const key = roundVoteKey(target, rd);
    const cache = roundVoteCache.get(key) || {};
    cache[receipt.playerId] = clone(receipt);
    roundVoteCache.set(key, cache);
    applyCachedRoundVotes(target);
    Net.persistLocal();
    GD.bus.emit('room', target);
    maybeFinalizeRoundVotes(target, cache);
  }

  function sealRoundVotes(target, committedIds) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!db || mode !== 'online' || !currentUid || !target ||
        (!GD.RoomSecurity || !GD.RoomSecurity.hasAuthority(target)) ||
        target.status !== 'voting' || !Array.isArray(target.players) || target.players.length !== 8) return;
    const rd = target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd || rd.voteResults || GD.RoomSecurity.isBeastSealed(target, rd.roundNum)) return;

    const humanPlayers = target.players.filter(player => player && !player.isBot);
    const ids = committedIds instanceof Set ? committedIds : new Set(Object.keys(committedIds || {}));
    if (!humanPlayers.every(player => ids.has(String(player.id)))) return;
    if (!target.players.filter(player => player && player.isBot)
      .every(player => rd.votes && rd.votes[player.id] !== undefined)) return;

    // The roundSeal document is the immutable, server-validated seal intent.
    // Avoid a separate write to the large Room document (voteSealRound).
    const key = `${target.roomId}|${target.gameId}|${rd.roundNum}`;
    if (voteSealInFlight.has(key) || voteSealPermanentFailures.has(key)) return;
    voteSealInFlight.add(key);
    Promise.resolve(GD.RoomSecurity.ensureTrustedSeals(target))
      .catch(error => console.warn('[vote-seal] trusted round seal deferred', error && (error.code || error.message) || 'unknown'))
      .finally(() => voteSealInFlight.delete(key));
  }

  function maybeFinalizeRoundVotes(target, receipts) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!currentUid || !target || (!GD.RoomSecurity || !GD.RoomSecurity.hasAuthority(target))) return;
    if (target.status !== 'voting' || !Array.isArray(target.players) || target.players.length !== 8) return;
    const rd = target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd || rd.voteResults || !GD.RoomSecurity.isBeastSealed(target, rd.roundNum)) return;
    const cache = receipts || roundVoteCache.get(roundVoteKey(target, rd)) || {};
    const allReady = target.players.every(player => player && (player.isBot
      ? !!(rd.votes && rd.votes[player.id] !== undefined)
      : !!cache[player.id]));
    if (!allReady) return;

    const key = `${target.roomId}|${target.gameId}|${rd.roundNum}`;
    if (voteFinalizeInFlight.has(key) || voteFinalizePermanentFailures.has(key)) return;
    voteFinalizeInFlight.add(key);
    const capturedReceipts = clone(cache);
    const expectedGameId = target.gameId;
    const expectedRoundNum = rd.roundNum;
    let transientFailure = false;

    Net.actOnRoom(target, draft => {
      if (draft.gameId !== expectedGameId || draft.status !== 'voting' ||
          !GD.RoomSecurity.isBeastSealed(draft, expectedRoundNum)) return false;
      const current = draft.rounds && draft.rounds[draft.currentRoundIdx];
      if (!current || Number(current.roundNum) !== Number(expectedRoundNum) || current.voteResults) return false;
      for (const player of draft.players || []) {
        if (current.votes && current.votes[player.id] !== undefined) continue;
        if (player.isBot) return false;
        const receipt = capturedReceipts[player.id];
        if (!receipt || receipt.gameId !== expectedGameId || Number(receipt.roundNum) !== Number(expectedRoundNum)) return false;
        if (!Engine.vote(draft, player.id, receipt.ballot || {})) return false;
      }
      return !!current.voteResults;
    }, undefined, { throwOnFinalError: true, maxOuterAttempts: 1, transactionMaxAttempts: 2 }).then(ok => {
      if (ok) {
        voteFinalizeAttempts.delete(key);
        voteFinalizePermanentFailures.delete(key);
        const timer = voteFinalizeRetryTimers.get(key);
        if (timer) clearTimeout(timer);
        voteFinalizeRetryTimers.delete(key);
      } else {
        voteFinalizePermanentFailures.add(key);
        GD.bus.emit('netwarn', '封票後的票單結算未獲伺服器確認，已停止自動重試；請使用保底結算重新操作。');
      }
    }).catch(error => {
      const info = FirestoreRetry ? FirestoreRetry.classify(error) : { code: 'unknown', retryable: false };
      console.error('[vote-finalize] failed', { code: info.code, retryable: info.retryable, roomId: target.roomId });
      if (!info.retryable) {
        voteFinalizePermanentFailures.add(key);
        GD.bus.emit('netwarn', `投票結算遭 Firestore 拒絕（${info.code}），已停止自動重試；可使用保底結算重新操作。`);
      } else {
        transientFailure = true;
        GD.bus.emit('netwarn', `投票結算暫時遇到（${info.code}），將採有限退避重試。`);
      }
    }).finally(() => {
      voteFinalizeInFlight.delete(key);
      const latest = room || bgRoom;
      const latestRound = latest && latest.rounds && latest.rounds[latest.currentRoundIdx];
      if (!transientFailure || voteFinalizePermanentFailures.has(key) ||
          !latest || latest.gameId !== expectedGameId || latest.status !== 'voting' ||
          !latestRound || Number(latestRound.roundNum) !== Number(expectedRoundNum) || latestRound.voteResults) return;
      const attempts = (voteFinalizeAttempts.get(key) || 0) + 1;
      voteFinalizeAttempts.set(key, attempts);
      if (attempts > 3) {
        GD.bus.emit('netwarn', '投票結算暫時失敗且已達重試上限；請使用保底結算重新操作。');
        return;
      }
      if (voteFinalizeRetryTimers.has(key)) return;
      const delay = FirestoreRetry ? FirestoreRetry.retryDelay(attempts, 800, 5000) : 800 * attempts;
      const timer = setTimeout(() => {
        voteFinalizeRetryTimers.delete(key);
        const current = room || bgRoom;
        const currentRound = current && current.rounds && current.rounds[current.currentRoundIdx];
        if (current && current.gameId === expectedGameId && current.status === 'voting' &&
            currentRound && Number(currentRound.roundNum) === Number(expectedRoundNum) && !currentRound.voteResults) {
          maybeFinalizeRoundVotes(current, roundVoteCache.get(roundVoteKey(current, currentRound)) || capturedReceipts);
        }
      }, delay);
      voteFinalizeRetryTimers.set(key, timer);
    });
  }

  function scheduleVoteSubscriptionRetry(target, phase, error) {
    if (!target || !target.roomId || !target.gameId) return;
    const key = [target.roomId, target.gameId, phase, Number(target.currentRoundIdx) || 0].join('|');
    const info = FirestoreRetry ? FirestoreRetry.classify(error) : { code: 'unknown', retryable: false };
    if (!info.retryable) {
      voteSubscriptionPermanentFailures.add(key);
      const oldTimer = voteSubscriptionRetryTimers.get(key);
      if (oldTimer) clearTimeout(oldTimer);
      voteSubscriptionRetryTimers.delete(key);
      GD.bus.emit('netwarn', `投票資料讀取遭 Firestore 拒絕（${info.code}），已停止自動重試；修正權限／額度後可手動重新同步。`);
      return;
    }
    if (voteSubscriptionRetryTimers.has(key) || voteSubscriptionPermanentFailures.has(key)) return;
    const attempts = (voteSubscriptionRetryAttempts.get(key) || 0) + 1;
    if (attempts > 3) {
      voteSubscriptionPermanentFailures.add(key);
      GD.bus.emit('netwarn', '投票資料同步暫時失敗已達重試上限；可手動重新同步。');
      return;
    }
    voteSubscriptionRetryAttempts.set(key, attempts);
    const delay = FirestoreRetry ? FirestoreRetry.retryDelay(attempts, 600, 5000) : 600 * attempts;
    voteSubscriptionRetryTimers.set(key, setTimeout(() => {
      voteSubscriptionRetryTimers.delete(key);
      const latest = room || bgRoom;
      const expectedStatus = phase === 'person' ? 'person_voting' : 'voting';
      if (!latest || latest.roomId !== target.roomId || latest.gameId !== target.gameId ||
          latest.status !== expectedStatus || Number(latest.currentRoundIdx) !== Number(target.currentRoundIdx)) return;
      if (phase === 'beast') {
        const rd = latest.rounds && latest.rounds[latest.currentRoundIdx];
        if (!rd || rd.voteResults) return;
      }
      const recover = GD.RoomSecurity && typeof GD.RoomSecurity.ensureTrustedSeals === 'function'
        ? GD.RoomSecurity.ensureTrustedSeals(latest) : Promise.resolve(false);
      Promise.resolve(recover).catch(error => console.warn('[vote-retry] trusted seal recovery failed', error && error.message || error))
        .finally(() => syncRoundVoteSubscription(latest));
    }, delay));
  }

  function cancelStaleAutomaticRoundAdvanceTimers(target) {
    const rd = target && target.status === 'voting' && target.rounds &&
      target.rounds[target.currentRoundIdx];
    const activeKey = rd && rd.voteResults
      ? [target.roomId, target.gameId, Number(rd.roundNum)].join('|') : '';
    for (const [key, timer] of automaticRoundAdvanceTimers.entries()) {
      if (key !== activeKey) {
        clearTimeout(timer);
        automaticRoundAdvanceTimers.delete(key);
      }
    }
  }

  function maybeAdvanceSettledRound(target) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!currentUid || mode !== 'online' || !target ||
        !GD.RoomSecurity || !GD.RoomSecurity.hasAuthority(target) || target.status !== 'voting') return;
    const rd = target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd || !rd.voteResults || !GD.RoomSecurity.isBeastSealed(target, rd.roundNum)) return;
    const expectedGameId = String(target.gameId || '');
    const expectedRoundNum = Number(rd.roundNum);
    const key = [target.roomId, expectedGameId, expectedRoundNum].join('|');
    if (automaticRoundAdvanceInFlight.has(key) || automaticRoundAdvanceTimers.has(key) ||
        automaticRoundAdvancePermanentFailures.has(key)) return;

    // Eligible seats use ordered slots. Each room+game+round is attempted once
    // per seat in the first sweep; only a transient error may schedule another
    // bounded sweep after every seat has had a chance to take over.
    const own = (target.players || []).find(player => player && !player.isBot &&
      String(player.id || '') === String(Net.myId || ''));
    if (!own) return;
    const seatOrder = Number.isInteger(Number(own.seatIndex))
      ? Math.max(0, Number(own.seatIndex))
      : Math.max(0, (target.players || []).filter(player => player && !player.isBot)
        .findIndex(player => String(player.id || '') === String(Net.myId || '')));
    automaticRoundAdvanceTimers.set(key, setTimeout(() => {
      automaticRoundAdvanceTimers.delete(key);
      const latest = room || bgRoom;
      const latestRound = latest && latest.rounds && latest.rounds[latest.currentRoundIdx];
      if (!latest || latest.roomId !== target.roomId || latest.gameId !== expectedGameId ||
          latest.status !== 'voting' || !latestRound || Number(latestRound.roundNum) !== expectedRoundNum ||
          !latestRound.voteResults || !GD.RoomSecurity.isBeastSealed(latest, expectedRoundNum) ||
          !GD.RoomSecurity.hasAuthority(latest)) return;
      automaticRoundAdvanceInFlight.add(key);
      let transientFailure = false;
      Promise.resolve(GD.RoomSecurity.hasBeastSeal(latest, expectedRoundNum))
        .then(sealed => {
          if (!sealed) return false;
          return Net.actOnRoom(latest, draft => {
            if (String(draft.gameId || '') !== expectedGameId || draft.status !== 'voting' ||
                Number(draft.currentRoundIdx) !== Number(latest.currentRoundIdx)) return false;
            const current = draft.rounds && draft.rounds[draft.currentRoundIdx];
            if (!current || Number(current.roundNum) !== expectedRoundNum || !current.voteResults ||
                !GD.RoomSecurity.isBeastSealed(draft, expectedRoundNum)) return false;
            return Engine.advance(draft);
          }, undefined, { throwOnFinalError: true, maxOuterAttempts: 1, transactionMaxAttempts: 2 });
        })
        .then(advanced => {
          if (advanced) {
            automaticRoundAdvanceAttempts.delete(key);
            automaticRoundAdvancePermanentFailures.delete(key);
          }
        })
        .catch(error => {
          const info = FirestoreRetry ? FirestoreRetry.classify(error) : { code: 'unknown', retryable: false };
          if (!info.retryable) {
            automaticRoundAdvancePermanentFailures.add(key);
            GD.bus.emit('netwarn', `第 ${expectedRoundNum} 輪自動推進遭 Firestore 拒絕（${info.code}），已停止本回合自動重試；推進鎖已解除，可手動操作。`);
          } else {
            transientFailure = true;
            GD.bus.emit('netwarn', `第 ${expectedRoundNum} 輪自動推進暫時失敗（${info.code}）；其他在線座位依序接手。`);
          }
          console.warn('[round-auto-advance] deferred', info.code);
        })
        .finally(() => {
          automaticRoundAdvanceInFlight.delete(key);
          if (!transientFailure || automaticRoundAdvancePermanentFailures.has(key)) return;
          const attempts = (automaticRoundAdvanceAttempts.get(key) || 0) + 1;
          automaticRoundAdvanceAttempts.set(key, attempts);
          if (attempts > 2) {
            automaticRoundAdvancePermanentFailures.add(key);
            GD.bus.emit('netwarn', '自動推進暫時失敗已達重試上限；推進鎖已解除，可手動操作。');
            return;
          }
          // Wait for the complete eight-seat sweep before retrying. This avoids
          // synchronized cross-client retry bursts while retaining recovery if
          // only one eligible player remains online.
          const sweep = 8 * 1200 + (FirestoreRetry ? FirestoreRetry.retryDelay(attempts, 800, 5000) : 800);
          automaticRoundAdvanceTimers.set(key, setTimeout(() => {
            automaticRoundAdvanceTimers.delete(key);
            const current = room || bgRoom;
            const currentRound = current && current.rounds && current.rounds[current.currentRoundIdx];
            if (current && current.roomId === target.roomId && current.gameId === expectedGameId &&
                current.status === 'voting' && currentRound &&
                Number(currentRound.roundNum) === expectedRoundNum && currentRound.voteResults) {
              maybeAdvanceSettledRound(current);
            }
          }, sweep + seatOrder * 1200));
        });
    }, seatOrder * 1200));
  }

  function syncRoundVoteSubscription(target = room || bgRoom) {
    cancelStaleAutomaticRoundAdvanceTimers(target);
    if (target && target.status === 'voting') maybeAdvanceSettledRound(target);
    if (target && target.status === 'person_voting') {
      // A non-coordinator still restores their own private target after reload;
      // this is a single owner-only get, not a collection query.
      void restoreOwnVoteReceipt(target, 'person');
      syncPersonVoteSubscription(target);
      return;
    }
    if (target && target.status === 'voting') {
      // Restore the current player's own ballot before rendering the vote panel.
      // This prevents a page refresh from presenting an already-submitted player
      // with a fresh ballot form while aggregate progress still counts their marker.
      void restoreOwnVoteReceipt(target, 'beast');
    }
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    // Only the authenticated coordinator reads commitment markers. Other players
    // never query receipts or markers belonging to another seat.
    if (!db || mode !== 'online' || !target || !currentUid || (!GD.RoomSecurity || !GD.RoomSecurity.hasAuthority(target)) || target.status !== 'voting') {
      stopRoundVoteSubscription();
      return;
    }
    const rd = target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd || rd.voteResults) { stopRoundVoteSubscription(); return; }
    const sealed = !!(GD.RoomSecurity && GD.RoomSecurity.isBeastSealed(target, rd.roundNum));
    if (sealed) {
      // If this tab observed the eight immutable markers before its Auth
      // identity changed, preserve that verified count when it re-enters
      // directly through the sealed-receipt path. A fresh tab still rebuilds
      // the same count from the sealed receipt snapshot below.
      const priorMarkerKey = `${roundVoteKey(target, rd)}|commitment-markers`;
      const priorCommittedIds = roundCommitmentCache.get(priorMarkerKey);
      if (priorCommittedIds) publishVoteProgress(target, 'beast', priorCommittedIds);
    }
    const retryKey = [target.roomId, target.gameId, 'beast', Number(target.currentRoundIdx) || 0].join('|');
    if (voteSubscriptionPermanentFailures.has(retryKey)) { stopRoundVoteSubscription(); return; }
    const key = `${roundVoteKey(target, rd)}|${sealed ? 'sealed-receipts' : 'commitment-markers'}`;
    // A shared tab can change Firebase Auth identities (for example, after
    // sign-out/rejoin). Firestore listener authorization is UID-scoped, so a
    // coordinator listener must be rebound when the authenticated UID changes
    // even when room/game/round remain identical.
    const listenerKey = `${key}|uid:${String(currentUid)}|auth:${authStateEpoch}`;
    if (listenerKey === watchedRoundVoteKey) {
      if (sealed) {
        applyCachedRoundVotes(target);
        maybeFinalizeRoundVotes(target);
      } else {
        const committedIds = roundCommitmentCache.get(key) || new Set();
        publishVoteProgress(target, 'beast', committedIds);
        // A bot may finish its ordinary room-document ballot after the last
        // human marker arrived. Re-check sealing on every room commit too.
        sealRoundVotes(target, committedIds);
      }
      return;
    }
    stopRoundVoteSubscription();
    watchedRoundVoteKey = listenerKey;
    const collection = sealed
      ? roundVoteCollection(target, rd).where('roomId', '==', target.roomId).where('gameId', '==', target.gameId).where('roundNum', '==', Number(rd.roundNum))
      : roundVoteCommitmentCollection(target, rd).where('roomId', '==', target.roomId).where('gameId', '==', target.gameId).where('roundNum', '==', Number(rd.roundNum));
    try {
      unsubRoundVotes = collection.onSnapshot(snapshot => {
        const latest = room || bgRoom;
        if (!latest || latest.roomId !== target.roomId || latest.gameId !== target.gameId) return;
        if (sealed) {
          const receipts = {};
          snapshot.forEach(doc => {
            const data = doc.data();
            if (data && data.playerId && data.gameId === target.gameId && Number(data.roundNum) === Number(rd.roundNum)) {
              receipts[data.playerId] = data;
            }
          });
          roundVoteCache.set(roundVoteKey(target, rd), receipts);
          applyCachedRoundVotes(latest);
          // A coordinator may attach after the last marker has already caused
          // the trusted seal. In that case this listener starts directly in
          // sealed-receipts mode and never receives the commitment snapshot
          // that normally publishes aggregate progress. Rebuild the final
          // marker count from the sealed receipt identities before settlement.
          const sealedProgressPublished = publishVoteProgress(latest, 'beast', new Set(Object.keys(receipts)));
          console.info('[net][sealed-round-progress]', JSON.stringify({
            uid: String(currentUid || ''),
            roomId: String(latest.roomId || ''),
            gameId: String(latest.gameId || ''),
            roundNum: Number(rd.roundNum),
            receiptCount: Object.keys(receipts).length,
            localPlayerIds: (latest.players || []).map(player => String(player && player.id || '')),
            coordinator: !!(GD.RoomSecurity && GD.RoomSecurity.isCoordinator(latest)),
            accepted: sealedProgressPublished,
            progress: latest.voteProgress || null
          }));
          Net.persistLocal();
          GD.bus.emit('room', latest);
          maybeFinalizeRoundVotes(latest, receipts);
          return;
        }

        const committedIds = new Set();
        snapshot.forEach(doc => {
          const data = doc.data();
          if (data && data.playerId && data.gameId === target.gameId &&
              Number(data.roundNum) === Number(rd.roundNum) && String(data.receiptId) === String(data.playerId)) {
            committedIds.add(String(data.playerId));
          }
        });
        roundCommitmentCache.set(key, committedIds);
        applyCachedRoundCommitments(latest);
        publishVoteProgress(latest, 'beast', committedIds);
        sealRoundVotes(latest, committedIds);
      }, error => {
        console.warn('[net] round vote subscription failed', error && error.message);
        stopRoundVoteSubscription();
        scheduleVoteSubscriptionRetry(target, 'beast', error);
        GD.bus.emit('netwarn', isFinalFirestoreError(error)
          ? '投票票據讀取遭 Firestore 拒絕，已停止自動重試；修正後可手動重新整理。'
          : '投票票據同步暫時中斷；僅對暫時性網路錯誤進行有限退避重試，票據會保留。');
      });
    } catch (error) {
      watchedRoundVoteKey = null;
      console.error('[net] cannot attach round vote subscription', error);
    }
  }

  function applyCachedPersonVotes(target) {
    if (!target || target.status !== 'person_voting' || !Array.isArray(target.players)) return;
    const cache = personVoteCache.get(String(target.gameId));
    if (!cache) return;
    if (!target.personVotes) target.personVotes = {};
    target.players.forEach(player => {
      if (!player || player.isBot) return;
      const receipt = cache[player.id];
      if (!receipt || receipt.gameId !== target.gameId || !U.byId(target, receipt.targetId) || receipt.targetId === player.id) return;
      target.personVotes[player.id] = receipt.targetId;
    });
  }

  function receivePersonVoteReceipt(target, receipt) {
    if (!target || target.status !== 'person_voting' || !receipt || receipt.gameId !== target.gameId ||
        !receipt.playerId || !receipt.targetId || receipt.playerId === receipt.targetId || !U.byId(target, receipt.targetId)) return;
    if (String(receipt.playerId) === String(Net.myId || '')) publishOwnVoteRestoreState(target, 'person', 'submitted', receipt.playerId);
    const cache = personVoteCache.get(String(target.gameId)) || {};
    cache[receipt.playerId] = clone(receipt);
    personVoteCache.set(String(target.gameId), cache);
    applyCachedPersonVotes(target);
    Net.persistLocal();
    GD.bus.emit('room', target);
    maybeFinalizePersonVotes(target, cache);
  }

  function sealPersonVotes(target, committedIds) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!db || mode !== 'online' || !currentUid || !target || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target)) ||
        target.status !== 'person_voting' || !Array.isArray(target.players) || target.players.length !== 8) return;
    const expectedGameId = String(target.gameId || '');
    if (!expectedGameId || String(target.personVoteSealGameId || '') === expectedGameId) return;
    const humanPlayers = target.players.filter(player => player && !player.isBot);
    const ids = committedIds instanceof Set ? committedIds : new Set(Object.keys(committedIds || {}));
    if (!humanPlayers.every(player => ids.has(String(player.id)))) return;
    if (!target.players.filter(player => player && player.isBot).every(player => target.personVotes && target.personVotes[player.id])) return;
    const key = `${target.roomId}|${expectedGameId}|person`;
    if (personVoteSealInFlight.has(key) || personVoteSealPermanentFailures.has(key) || personVoteSealRetryTimers.has(key)) return;
    personVoteSealInFlight.add(key);
    let transientFailure = false;
    Net.actOnRoom(target, draft => {
      if (draft.gameId !== expectedGameId || draft.status !== 'person_voting' ||
          String(draft.personVoteSealGameId || '') === expectedGameId) return false;
      draft.personVoteSealGameId = expectedGameId;
      return true;
    }, undefined, { throwOnFinalError: true, maxOuterAttempts: 1, transactionMaxAttempts: 2 }).then(ok => {
      if (ok) {
        personVoteSealAttempts.delete(key);
        personVoteSealPermanentFailures.delete(key);
        const timer = personVoteSealRetryTimers.get(key);
        if (timer) clearTimeout(timer);
        personVoteSealRetryTimers.delete(key);
      } else {
        personVoteSealPermanentFailures.add(key);
        GD.bus.emit('netwarn', '人物指認封存未獲伺服器確認，已停止自動重試；請使用保底結算重新操作。');
      }
    }).catch(error => {
      const info = FirestoreRetry ? FirestoreRetry.classify(error) : { code: 'unknown', retryable: false };
      console.error('[person-vote-seal] room phase marker write failed', { code: info.code, retryable: info.retryable, roomId: target.roomId });
      if (!info.retryable) {
        personVoteSealPermanentFailures.add(key);
        GD.bus.emit('netwarn', `Firestore 拒絕人物指認封存（${info.code}），已停止自動重試；指認結果仍未公開。`);
      } else {
        transientFailure = true;
        GD.bus.emit('netwarn', `人物指認封存暫時無法同步（${info.code}）；系統將採退避重試。`);
      }
    }).finally(() => {
      personVoteSealInFlight.delete(key);
      const latest = room || bgRoom;
      if (!transientFailure || !latest || latest.roomId !== target.roomId || latest.gameId !== expectedGameId ||
          latest.status !== 'person_voting' || String(latest.personVoteSealGameId || '') === expectedGameId ||
          personVoteSealPermanentFailures.has(key)) return;
      const attempts = (personVoteSealAttempts.get(key) || 0) + 1;
      personVoteSealAttempts.set(key, attempts);
      if (attempts > 3) {
        personVoteSealPermanentFailures.add(key);
        GD.bus.emit('netwarn', '人物指認封存暫時失敗已達重試上限；操作已解除，可手動重新同步。');
        return;
      }
      const delay = FirestoreRetry ? FirestoreRetry.retryDelay(attempts, 800, 8000) : 800 * attempts;
      personVoteSealRetryTimers.set(key, setTimeout(() => {
        personVoteSealRetryTimers.delete(key);
        const current = room || bgRoom;
        if (current && current.roomId === target.roomId && current.gameId === expectedGameId &&
            current.status === 'person_voting' && !personVoteSealPermanentFailures.has(key)) sealPersonVotes(current, ids);
      }, delay));
    });
  }

  function maybeFinalizePersonVotes(target, receipts) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!currentUid || !target || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target)) ||
        target.status !== 'person_voting' || !Array.isArray(target.players) || target.players.length !== 8 ||
        !GD.RoomSecurity.isPersonSealed(target)) return;
    const cache = receipts || personVoteCache.get(String(target.gameId)) || {};
    const allReady = target.players.every(player => player && (player.isBot
      ? !!(target.personVotes && target.personVotes[player.id])
      : !!(cache[player.id] && cache[player.id].targetId)));
    if (!allReady) return;

    const expectedGameId = String(target.gameId);
    const key = `${target.roomId}|${expectedGameId}|person`;
    if (personVoteFinalizeInFlight.has(key) || personVoteFinalizePermanentFailures.has(key)) return;
    personVoteFinalizeInFlight.add(key);
    const capturedReceipts = clone(cache);
    let transientFailure = false;
    Net.actOnRoom(target, draft => {
      if (draft.gameId !== expectedGameId || draft.status !== 'person_voting' ||
          String(draft.personVoteSealGameId || '') !== expectedGameId) return false;
      for (const player of draft.players || []) {
        if (draft.personVotes && draft.personVotes[player.id]) continue;
        if (player.isBot) return false;
        const receipt = capturedReceipts[player.id];
        if (!receipt || receipt.gameId !== expectedGameId || !receipt.targetId ||
            receipt.targetId === player.id || !U.byId(draft, receipt.targetId)) return false;
        if (!Engine.personVote(draft, player.id, receipt.targetId)) return false;
      }
      return draft.status === 'gameover' && !!draft.gameOver;
    }, undefined, { throwOnFinalError: true, maxOuterAttempts: 1, transactionMaxAttempts: 2 }).then(ok => {
      if (ok) {
        personVoteFinalizeAttempts.delete(key);
        personVoteFinalizePermanentFailures.delete(key);
        const timer = personVoteFinalizeRetryTimers.get(key);
        if (timer) clearTimeout(timer);
        personVoteFinalizeRetryTimers.delete(key);
      } else {
        personVoteFinalizePermanentFailures.add(key);
        GD.bus.emit('netwarn', '人物指認結算未獲伺服器確認，已停止自動重試；請使用保底結算重新操作。');
      }
    }).catch(error => {
      const info = FirestoreRetry ? FirestoreRetry.classify(error) : { code: 'unknown', retryable: false };
      console.error('[person-vote-finalize] failed', { code: info.code, retryable: info.retryable, roomId: target.roomId });
      if (!info.retryable) {
        personVoteFinalizePermanentFailures.add(key);
        GD.bus.emit('netwarn', `人物指認結算遭 Firestore 拒絕（${info.code}），已停止自動重試；可使用保底結算重新操作。`);
      } else {
        transientFailure = true;
        GD.bus.emit('netwarn', `人物指認結算暫時遇到（${info.code}），將採有限退避重試。`);
      }
    }).finally(() => {
      personVoteFinalizeInFlight.delete(key);
      const latest = room || bgRoom;
      if (!transientFailure || personVoteFinalizePermanentFailures.has(key) ||
          !latest || latest.gameId !== expectedGameId || latest.status !== 'person_voting' ||
          String(latest.personVoteSealGameId || '') !== expectedGameId) return;
      const attempts = (personVoteFinalizeAttempts.get(key) || 0) + 1;
      personVoteFinalizeAttempts.set(key, attempts);
      if (attempts > 3) {
        GD.bus.emit('netwarn', '人物指認結算暫時失敗且已達重試上限；請使用保底結算重新操作。');
        return;
      }
      if (personVoteFinalizeRetryTimers.has(key)) return;
      const delay = FirestoreRetry ? FirestoreRetry.retryDelay(attempts, 800, 5000) : 800 * attempts;
      const timer = setTimeout(() => {
        personVoteFinalizeRetryTimers.delete(key);
        const current = room || bgRoom;
        if (current && current.gameId === expectedGameId && current.status === 'person_voting' &&
            String(current.personVoteSealGameId || '') === expectedGameId) {
          maybeFinalizePersonVotes(current, personVoteCache.get(expectedGameId) || capturedReceipts);
        }
      }, delay);
      personVoteFinalizeRetryTimers.set(key, timer);
    });
  }

  function syncPersonVoteSubscription(target) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!db || mode !== 'online' || !target || !currentUid || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target)) || target.status !== 'person_voting') {
      stopRoundVoteSubscription();
      return;
    }
    const gameId = String(target.gameId || '');
    if (!gameId) { stopRoundVoteSubscription(); return; }
    const sealed = !!(GD.RoomSecurity && GD.RoomSecurity.isPersonSealed(target));
    const retryKey = [target.roomId, target.gameId, 'person', Number(target.currentRoundIdx) || 0].join('|');
    if (voteSubscriptionPermanentFailures.has(retryKey)) { stopRoundVoteSubscription(); return; }
    const key = `${gameId}|person|${sealed ? 'sealed-receipts' : 'commitment-markers'}`;
    if (key === watchedRoundVoteKey) {
      if (sealed) {
        applyCachedPersonVotes(target);
        maybeFinalizePersonVotes(target);
      } else {
        const committedIds = personCommitmentCache.get(key) || new Set();
        publishVoteProgress(target, 'person', committedIds);
        sealPersonVotes(target, committedIds);
      }
      return;
    }
    stopRoundVoteSubscription();
    watchedRoundVoteKey = key;
    const collection = sealed
      ? personVoteCollection(target).where('roomId', '==', target.roomId).where('gameId', '==', gameId)
      : personVoteCommitmentCollection(target).where('roomId', '==', target.roomId).where('gameId', '==', gameId);
    try {
      unsubRoundVotes = collection.onSnapshot(snapshot => {
        const latest = room || bgRoom;
        if (!latest || latest.roomId !== target.roomId || latest.gameId !== target.gameId) return;
        if (sealed) {
          const receipts = {};
          snapshot.forEach(doc => {
            const data = doc.data();
            if (data && data.playerId && data.gameId === gameId && data.targetId) receipts[data.playerId] = data;
          });
          personVoteCache.set(gameId, receipts);
          applyCachedPersonVotes(latest);
          Net.persistLocal();
          GD.bus.emit('room', latest);
          maybeFinalizePersonVotes(latest, receipts);
          return;
        }
        const committedIds = new Set();
        const signatureParts = [];
        snapshot.forEach(doc => {
          const data = doc.data() || {};
          signatureParts.push([
            String(doc.id || ''), String(data.playerId || ''), String(data.receiptId || ''),
            String(data.authUid || ''), String(data.gameId || '')
          ].join(':'));
          if (data.playerId && data.gameId === gameId && String(data.receiptId) === String(data.playerId)) {
            committedIds.add(String(data.playerId));
          }
        });
        signatureParts.sort();
        const signature = signatureParts.join('|');
        const previousSignature = personCommitmentSignatures.get(key);
        personCommitmentSignatures.set(key, signature);
        personCommitmentCache.set(key, committedIds);
        applyCachedPersonCommitments(latest);
        if (previousSignature !== signature) {
          const sealKey = `${latest.roomId}|${gameId}|person`;
          personVoteSealPermanentFailures.delete(sealKey);
          personVoteSealAttempts.delete(sealKey);
          if (GD.RoomSecurity && typeof GD.RoomSecurity.retryTrustedSeals === 'function') {
            void GD.RoomSecurity.retryTrustedSeals(latest).catch(error =>
              console.warn('[person-vote-seal] retry after marker update failed', error && error.message || error));
          }
        }
        publishVoteProgress(latest, 'person', committedIds);
        sealPersonVotes(latest, committedIds);
      }, error => {
        console.warn('[net] person-vote subscription failed', error && error.message);
        stopRoundVoteSubscription();
        scheduleVoteSubscriptionRetry(target, 'person', error);
        GD.bus.emit('netwarn', isFinalFirestoreError(error)
          ? '人物指認票讀取遭 Firestore 拒絕，已停止自動重試；修正後可手動重新整理。'
          : '人物指認票同步暫時中斷；僅對暫時性網路錯誤進行有限退避重試，票據會保留。');
      });
    } catch (error) {
      watchedRoundVoteKey = null;
      console.error('[net] cannot attach person-vote subscription', error);
    }
  }

  async function retryVoteSettlement(phase) {
    const target = room;
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    const normalizedPhase = String(phase || '');
    if (!target || mode !== 'online' || !db || !currentUid) return { ok: false, reason: '目前沒有可用的線上房間連線。' };
    if (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target) || !GD.RoomSecurity.hasAuthority(target)) return { ok: false, reason: '只有已取得可信協調權的房主可以執行保底結算。' };
    if (!Array.isArray(target.players) || target.players.length !== 8) return { ok: false, reason: '房間尚未具備完整八個座位，不能結算。' };
    const progress = target.voteProgress || {};
    const round = target.rounds && target.rounds[target.currentRoundIdx];
    const phaseReady = normalizedPhase === 'beast' ? target.status === 'voting' && !!round && Number(progress.roundNum) === Number(round.roundNum) : normalizedPhase === 'person' && target.status === 'person_voting';
    if (!phaseReady || !['beast', 'person'].includes(normalizedPhase)) return { ok: false, reason: '目前遊戲階段與保底結算按鈕不符。' };
    if (String(progress.gameId || '') !== String(target.gameId || '') || progress.phase !== normalizedPhase || Number(progress.submittedCount) !== 8 || Number(progress.totalCount) !== 8 || Number(progress.pendingCount) !== 0) return { ok: false, reason: '尚未收到八位玩家的完整提交確認，不能結算。' };
    if (normalizedPhase === 'beast' && round.voteResults) return { ok: true, alreadyDone: true };
    const guardKey = [target.roomId, target.gameId, normalizedPhase, normalizedPhase === 'beast' ? Number(round.roundNum) : 'final'].join('|');
    if (manualVoteSettlementInFlight.has(guardKey)) return { ok: false, reason: '保底結算已在處理中，請稍候。' };
    manualVoteSettlementInFlight.add(guardKey);
    try {
      if (normalizedPhase === 'beast') {
        const key = [target.roomId, target.gameId, round.roundNum].join('|');
        voteSealPermanentFailures.delete(key); voteSealAttempts.delete(key);
        voteFinalizePermanentFailures.delete(key); voteFinalizeAttempts.delete(key);
        const timer = voteFinalizeRetryTimers.get(key); if (timer) clearTimeout(timer);
        voteFinalizeRetryTimers.delete(key);
        automaticRoundAdvancePermanentFailures.delete(key);
        automaticRoundAdvanceAttempts.delete(key);
        const advanceTimer = automaticRoundAdvanceTimers.get(key);
        if (advanceTimer) clearTimeout(advanceTimer);
        automaticRoundAdvanceTimers.delete(key);
        const subKey = [target.roomId, target.gameId, 'beast', Number(target.currentRoundIdx) || 0].join('|');
        voteSubscriptionPermanentFailures.delete(subKey); voteSubscriptionRetryAttempts.delete(subKey);
        const subTimer = voteSubscriptionRetryTimers.get(subKey); if (subTimer) clearTimeout(subTimer);
        voteSubscriptionRetryTimers.delete(subKey);
      } else {
        const key = [target.roomId, target.gameId, 'person'].join('|');
        personVoteSealPermanentFailures.delete(key); personVoteSealAttempts.delete(key);
        personVoteFinalizePermanentFailures.delete(key); personVoteFinalizeAttempts.delete(key);
        const timer = personVoteFinalizeRetryTimers.get(key); if (timer) clearTimeout(timer);
        personVoteFinalizeRetryTimers.delete(key);
        const subKey = [target.roomId, target.gameId, 'person', Number(target.currentRoundIdx) || 0].join('|');
        voteSubscriptionPermanentFailures.delete(subKey); voteSubscriptionRetryAttempts.delete(subKey);
        const subTimer = voteSubscriptionRetryTimers.get(subKey); if (subTimer) clearTimeout(subTimer);
        voteSubscriptionRetryTimers.delete(subKey);
        const sealTimer = personVoteSealRetryTimers.get(key); if (sealTimer) clearTimeout(sealTimer);
        personVoteSealRetryTimers.delete(key);
      }
      // Retry the existing trusted seal + immutable receipt pipeline only.
      if (typeof GD.RoomSecurity.retryTrustedSeals === 'function') await GD.RoomSecurity.retryTrustedSeals(target);
      stopRoundVoteSubscription();
      syncRoundVoteSubscription(target);
      return { ok: true, queued: true };
    } catch (error) { console.error('[vote-settlement-manual-retry] failed', error); return { ok: false, reason: '保底結算重試失敗：' + String(error && error.message || error) }; }
    finally { manualVoteSettlementInFlight.delete(guardKey); }
  }
  async function submitPersonVote(targetId) {
    const active = room;
    const pid = String(Net.myId || '');
    const target = String(targetId || '');
    if (!active || !pid) return { ok: false, reason: '目前沒有可投票的座位。' };
    if (isSpectatorSeat(active, pid)) return { ok: false, reason: '觀戰者沒有投票權，請以真人座位身分加入等待中的房間。' };
    if (active.status !== 'person_voting' || !target || target === pid || !U.byId(active, target)) {
      return { ok: false, reason: '請選擇一位有效的其他玩家。' };
    }
    if (mode === 'online' && ownVoteStatus(active, 'person') === 'checking') {
      return { ok: false, reason: '正在確認你是否已提交人物指認票，請稍候，不要重複送出。' };
    }
    if (mode === 'online' && ownVoteStatus(active, 'person') === 'error') {
      return { ok: false, reason: '目前無法確認你先前的人物指認票狀態，為避免重複指認已暫時鎖定；請重新確認。' };
    }
    if (mode === 'online' && !db) return { ok: false, reason: '線上連線目前不可用，人物指認票沒有送出；請確認網路後重試。' };
    const authUid = mode === 'online' && auth && auth.currentUser ? String(auth.currentUser.uid || '') : '';
    if (mode === 'online' && !authUid) return { ok: false, reason: 'Firebase 身分驗證尚未完成，人物指認票沒有送出；請稍候再試。' };
    const player = mode === 'online' ? U.byId(active, pid) : null;
    if (mode === 'online' && (!player || player.isBot || String(player.authUid || '') !== authUid)) {
      return { ok: false, reason: '你的座位尚未完成 Firebase 身分綁定。請重新進入房間後再投票。' };
    }
    if (mode === 'online' && (!GD.RoomSecurity || !GD.RoomSecurity.hasAuthority(active))) {
      return { ok: false, reason: '本房房主尚未完成投票協調身分同步；請房主重新進入房間。' };
    }
    if (mode === 'online' && active.hostId === pid && (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(active))) {
      return { ok: false, reason: '房主的 Firebase 身分與房間同步資料不一致。請房主重新進入房間。' };
    }
    let trustedPersonSealed = String(active.personVoteSealGameId || '') === String(active.gameId || '');
    if (mode === 'online' && GD.RoomSecurity && typeof GD.RoomSecurity.hasPersonSeal === 'function') {
      try { trustedPersonSealed = await GD.RoomSecurity.hasPersonSeal(active); }
      catch (_) { return { ok: false, reason: '目前無法確認可信人物指認封票狀態；請檢查連線後重試。' }; }
    }
    if (trustedPersonSealed) {
      return { ok: false, reason: '可信人物指認封票證明已成立，伺服器不再接受新的投票。' };
    }
    const currentVotes = active.personVotes || {};
    if (currentVotes[pid]) {
      const prior = personVoteCache.get(String(active.gameId))?.[pid];
      if (mode === 'online' && prior && String(prior.targetId) === target) return { ok: true, duplicate: true, serverConfirmed: true };
      return { ok: false, reason: '你已經提交過人物指認票，不能再次更改。' };
    }
    if (mode !== 'online') {
      const ok = await Net.act(draft => Engine.personVote(draft, pid, target));
      return ok ? { ok: true, local: true } : { ok: false, reason: '本機遊戲核心未接受這張人物指認票。' };
    }
    const receipt = {
      gameId: active.gameId, roomId: active.roomId, playerId: pid, receiptId: pid,
      authUid, targetId: target, submittedAt: Date.now(), schema: 1
    };
    const marker = {
      gameId: active.gameId, roomId: active.roomId, playerId: pid, receiptId: pid,
      authUid, submittedAt: receipt.submittedAt, schema: 1
    };
    const receiptResult = await writeImmutableVoteDoc(personVoteCollection(active).doc(pid), receipt, previous =>
      previous.gameId === receipt.gameId && String(previous.playerId) === pid &&
      String(previous.authUid || '') === authUid && String(previous.targetId || '') === target, '人物指認票');
    if (!receiptResult.ok) {
      const error = receiptResult.error;
      const code = String(error && (error.code || error.message) || '').toLowerCase();
      const detail = error && (error.message || error.code);
      if (code.includes('permission-denied') || code.includes('missing or insufficient permissions')) {
        return { ok: false, reason: 'Firestore 拒絕存取私人指認票據。請確認已部署 FIRESTORE-RULES-v10.11.5-COMPLETE.rules，並檢查被拒絕的文件路徑；目前選擇已保留。' };
      }
      return { ok: false, reason: `伺服器尚未確認收到人物指認票${detail ? `（${detail}）` : ''}；請檢查連線後重試。` };
    }
    const markerResult = await writeImmutableVoteDoc(personVoteCommitmentCollection(active).doc(pid), marker, previous =>
      previous.gameId === marker.gameId && String(previous.playerId) === pid &&
      String(previous.receiptId) === pid && String(previous.authUid || '') === authUid, '人物指認提交確認');
    if (!markerResult.ok) {
      const error = markerResult.error;
      const code = String(error && (error.code || error.message) || '').toLowerCase();
      const detail = error && (error.message || error.code);
      if (code.includes('permission-denied') || code.includes('missing or insufficient permissions')) {
        return { ok: false, reason: '人物指認票單已安全保存，但提交確認標記尚未成功。部署新版 Firestore 規則後重試即可，不會覆蓋原票。' };
      }
      return { ok: false, reason: `人物指認票單已保存，但提交確認尚未完成${detail ? `（${detail}）` : ''}；請重試，不會重複投票。` };
    }
    ownVoteMarkerRepairState.set(ownVoteRestoreKey(active, 'person', pid), 'complete');
    ownVoteMarkerRepairAttempts.delete(ownVoteRestoreKey(active, 'person', pid));
    receivePersonVoteReceipt(active, receipt);
    return { ok: true, duplicate: receiptResult.duplicate && markerResult.duplicate, serverConfirmed: true };
  }

  async function submitVote(ballot) {
    const active = room;
    const pid = String(Net.myId || '');
    if (!active || !pid) return { ok: false, reason: '目前沒有可投票的座位。' };
    if (isSpectatorSeat(active, pid)) return { ok: false, reason: '觀戰者沒有投票權，不能提交獸首票。' };
    if (mode === 'online' && !db) return { ok: false, reason: '線上連線目前不可用，投票沒有送出；請確認網路後重試。' };
    const authUid = mode === 'online' && auth && auth.currentUser ? String(auth.currentUser.uid || '') : '';
    if (mode === 'online' && !authUid) return { ok: false, reason: 'Firebase 身分驗證尚未完成，投票沒有送出；請稍候再試。' };
    const onlineSeat = mode === 'online' ? U.byId(active, pid) : null;
    if (mode === 'online' && (!onlineSeat || onlineSeat.isBot || String(onlineSeat.authUid || '') !== authUid)) {
      return { ok: false, reason: '你的座位尚未完成 Firebase 身分綁定。請重新進入房間後再投票；目前的籌碼配置會保留。' };
    }
    if (mode === 'online' && ownVoteStatus(active, 'beast') === 'checking') {
      return { ok: false, reason: '正在確認你是否已提交本輪票單，請稍候，不要重複送出。' };
    }
    if (mode === 'online' && ownVoteStatus(active, 'beast') === 'error') {
      return { ok: false, reason: '目前無法確認你先前的票單狀態，為避免重複投票已暫時鎖定；請重新確認票單狀態。' };
    }
    if (mode === 'online' && (!GD.RoomSecurity || !GD.RoomSecurity.hasAuthority(active))) {
      return { ok: false, reason: '本房房主尚未完成新版投票協調身分同步，為避免票據無人結算，請房主重新進入房間後再投票。' };
    }
    if (mode === 'online' && active.hostId === pid && (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(active))) {
      return { ok: false, reason: '房主的 Firebase 身分與房間同步資料不一致。請房主重新進入房間後再投票。' };
    }
    const currentRound = active.rounds && active.rounds[active.currentRoundIdx];
    let trustedRoundSealed = !!(currentRound && GD.RoomSecurity &&
      GD.RoomSecurity.isBeastSealed(active, currentRound.roundNum));
    if (mode === 'online' && currentRound && GD.RoomSecurity && typeof GD.RoomSecurity.hasBeastSeal === 'function') {
      try { trustedRoundSealed = await GD.RoomSecurity.hasBeastSeal(active, currentRound.roundNum); }
      catch (_) { return { ok: false, reason: '目前無法確認可信封票狀態；請檢查連線後重試。你的籌碼配置已保留。' }; }
    }
    const alreadyRecorded = currentRound && currentRound.votes && currentRound.votes[pid] !== undefined;
    const knownReceipt = currentRound && mode === 'online'
      ? (roundVoteCache.get(roundVoteKey(active, currentRound)) || {})[pid] : null;
    if (alreadyRecorded) {
      // Existing positive ballots are final. Preserve the legacy allowance for
      // replacing a zero-chip abstention before the public round seal.
      if (mode === 'online' && knownReceipt && sameBallot(knownReceipt.ballot, ballot)) {
        return { ok: true, duplicate: true, serverConfirmed: true };
      }
      const existingSpent = U.sum(Object.values(currentRound.votes[pid] || {}).map(v => Number(v) || 0));
      const priorSpent = knownReceipt ? Number(knownReceipt.totalSpent) || 0 : existingSpent;
      const isSealed = trustedRoundSealed;
      if (priorSpent > 0 || isSealed) return { ok: false, reason: '本輪已有實際籌碼投票或已封票，不能再次更改。' };
    }
    const prepared = Engine.prepareVote ? Engine.prepareVote(active, pid, ballot) : null;
    if (!prepared || !prepared.ok) return { ok: false, reason: prepared && prepared.reason || '投票內容未通過檢查。' };

    if (mode !== 'online') {
      const ok = await Net.act(draft => Engine.vote(draft, pid, ballot));
      return ok ? { ok: true, local: true } : { ok: false, reason: '本機遊戲核心未接受這次投票。' };
    }

    const rd = active.rounds[active.currentRoundIdx];
    const key = roundVoteKey(active, rd);
    if (trustedRoundSealed) {
      return { ok: false, reason: '可信封票證明已成立，伺服器不再接受新的投票。' };
    }
    const player = U.byId(active, pid) || {};
    const receipt = {
      gameId: active.gameId, roomId: active.roomId, roundNum: rd.roundNum,
      playerId: pid, receiptId: pid, authUid,
      playerName: player.name || '', colorId: player.colorId || null,
      ballot: clone(prepared.ballot), totalSpent: prepared.spend,
      submittedAt: Date.now(), schema: 1
    };
    const receiptRef = roundVoteCollection(active, rd).doc(pid);
    const marker = {
      gameId: active.gameId, roomId: active.roomId, roundNum: rd.roundNum,
      playerId: pid, receiptId: pid, authUid,
      submittedAt: receipt.submittedAt, schema: 1
    };
    const markerRef = roundVoteCommitmentCollection(active, rd).doc(pid);


    // Phase 1: persist the private ballot receipt. A previously submitted zero-chip
    // abstention can still be replaced before seal, matching the legacy Engine.vote
    // behavior; any positive ballot is immutable and the parent seal is read in-transaction.
    const receiptResult = await writeRoundBallotReceipt(active, rd, receipt, receiptRef);
    if (!receiptResult.ok) {
      const error = receiptResult.error;
      const code = String(error && (error.code || error.message) || '').toLowerCase();
      const detail = error && (error.message || error.code);
      if (code.includes('permission-denied') || code.includes('missing or insufficient permissions')) {
        return { ok: false, reason: 'Firestore 拒絕存取本版私人獸首票據或可信封票文件。請確認已部署 FIRESTORE-RULES-v10.11.5-COMPLETE.rules，並檢查被拒絕的文件路徑；你的籌碼配置已保留。' };
      }
      return { ok: false, reason: `伺服器尚未確認收到投票${detail ? `（${detail}）` : ''}。你的籌碼配置已保留，請檢查連線後再按一次送出。` };
    }

    // Phase 2: write a ballot-free commitment marker. The host sees only that
    // this player has submitted; after all human markers arrive it seals the
    // round, and only then may it query the receipt collection.
    const markerResult = await writeImmutableVoteDoc(markerRef, marker, previous =>
      previous.gameId === marker.gameId && Number(previous.roundNum) === Number(marker.roundNum) &&
      String(previous.playerId) === pid && String(previous.receiptId) === pid && String(previous.authUid || '') === authUid, '投票提交確認');
    if (!markerResult.ok) {
      const error = markerResult.error;
      const code = String(error && (error.code || error.message) || '').toLowerCase();
      const detail = error && (error.message || error.code);
      if (code.includes('permission-denied') || code.includes('missing or insufficient permissions')) {
        return { ok: false, reason: '私人票單已安全保存，但 Firestore 尚未允許提交確認標記。請管理者部署新版 Firestore 投票規則；你的籌碼配置已保留，重試只會補上確認標記，不會重複投票。' };
      }
      return { ok: false, reason: `私人票單已保存，但伺服器尚未確認提交標記${detail ? `（${detail}）` : ''}。請檢查連線後重試；不會覆蓋原票。` };
    }

    ownVoteMarkerRepairState.set(ownVoteRestoreKey(active, 'beast', pid), 'complete');
    ownVoteMarkerRepairAttempts.delete(ownVoteRestoreKey(active, 'beast', pid));
    receiveRoundVoteReceipt(active, receipt);
    return { ok: true, duplicate: receiptResult.duplicate && markerResult.duplicate, replacedAbstention: !!receiptResult.replacedAbstention, serverConfirmed: true };
  }

  // Keep one stable primary Firebase identity across a full browser restart so
  // the Worker can resolve the same UID→playerId mapping and restore the seat.
  // A concurrently duplicated tab is still detected and rotated to an isolated,
  // session-only app below; it never takes over the primary account.
  let tabAuthPersistence = 'LOCAL';
  async function resolveTabAuthAppName() {
    let id = '';
    try {
      const primaryId = localStorage.getItem('gudong_v10_primary_auth_app') || U.uid('tab');
      localStorage.setItem('gudong_v10_primary_auth_app', primaryId);
      id = sessionStorage.getItem('gudong_v10_tab_auth_app') || primaryId;
      sessionStorage.setItem('gudong_v10_tab_auth_app', id);
      tabAuthPersistence = id === primaryId ? 'LOCAL' : 'SESSION';
      tabAuthAppId = id;
      if (typeof BroadcastChannel === 'function') {
        if (!tabAuthChannel) {
          tabAuthChannel = new BroadcastChannel('gudong-v10-auth-tab-isolation');
          tabAuthChannel.addEventListener('message', event => {
            const message = event && event.data || {};
            if (message.type === 'probe' && message.appId === tabAuthAppId && message.nonce) {
              tabAuthChannel.postMessage({ type: 'collision', appId: message.appId, nonce: message.nonce });
            }
          });
        }
        const nonce = U.uid('probe');
        let collision = false;
        const onMessage = event => {
          const message = event && event.data || {};
          if (message.type === 'collision' && message.appId === id && message.nonce === nonce) collision = true;
        };
        tabAuthChannel.addEventListener('message', onMessage);
        tabAuthChannel.postMessage({ type: 'probe', appId: id, nonce });
        await sleep(120);
        tabAuthChannel.removeEventListener('message', onMessage);
        if (collision) {
          id = U.uid('tab');
          tabAuthPersistence = 'SESSION';
          sessionStorage.setItem('gudong_v10_tab_auth_app', id);
          // The duplicated tab also inherited the opener's playerId. Rotate both
          // identities together before the tab-scoped Firebase app is created.
          localPlayerId = U.uid('p');
          sessionStorage.setItem('gudong_v10_tab_pid', localPlayerId);
          if (typeof Net !== 'undefined') Net.myId = localPlayerId;
          tabAuthAppId = id;
        }
      }
    } catch (_) {
      id = U.uid('tab');
      tabAuthPersistence = 'SESSION';
      tabAuthAppId = id;
    }
    return 'gudong-tab-' + id;
  }

  // Player identity is scoped to this tab. localStorage is shared by every
  // same-origin window, so using it here makes two independent players overwrite
  // each other's playerId and nickname. Keep a new key to avoid reusing the old
  // cross-tab identity during the staged rollout.
  function persistentPlayerId() {
    try {
      let id = sessionStorage.getItem('gudong_v10_tab_pid');
      if (!id) {
        id = U.uid('p');
        sessionStorage.setItem('gudong_v10_tab_pid', id);
      }
      return id;
    } catch (e) { return U.uid('p'); }
  }

  /* --- 防窺探混淆機制 (Obfuscation) --- */
  function xorCodec(str, key) {
    if (!key || !str) return str;
    let out = '';
    for (let i = 0; i < str.length; i++) {
      out += String.fromCharCode(str.charCodeAt(i) ^ key.charCodeAt(i % key.length));
    }
    return out;
  }

  const PUBLIC_KEYS = [
    'roomId', 'gameId', 'status', 'mode', 'appVersion', 'closed', 'rev',
    'updatedAt', 'lastActivityAt', 'forcedClosed', 'forceClosedAt', 'forceCloseReason',
    'hostId', 'hostAuthUid', 'playerAuth', 'currentRoundIdx', 'personVoteSealGameId', 'playerIds', 'lobbyPlayers',
    'turnStartTime', 'spectators', 'voteProgress'
  ];

  function packRoom(r) {
    if (!r) return r;
    // Rules validates the eight lobby rows by physical seat index. Keep all
    // public identity projections in that canonical order even after
    // Engine.shiftSeat swaps seatIndex values without reordering players[].
    const publicRoster = (Array.isArray(r.players) ? r.players : [])
      .slice().sort((a, b) => Number(a && a.seatIndex) - Number(b && b.seatIndex));
    const pub = {
      roomId: r.roomId, gameId: r.gameId, status: r.status, mode: r.mode, appVersion: String(r.appVersion || C.VERSION || ''),
      closed: !!r.closed, rev: r.rev || 0, updatedAt: r.updatedAt || Date.now(),
      ...(r.lastActivityAt !== undefined && r.lastActivityAt !== null
        ? { lastActivityAt: Number(r.lastActivityAt) || 0 } : {}),
      ...(Object.prototype.hasOwnProperty.call(r, 'forcedClosed')
        ? { forcedClosed: r.forcedClosed === true } : {}),
      ...(r.forceClosedAt !== undefined && r.forceClosedAt !== null
        ? { forceClosedAt: r.forceClosedAt } : {}),
      ...(r.forceCloseReason ? { forceCloseReason: String(r.forceCloseReason) } : {}),
      hostId: r.hostId,
      hostAuthUid: ((r.players || []).find(p => p && p.id === r.hostId && !p.isBot) || {}).authUid || '',
      playerAuth: publicRoster.filter(p => p && !p.isBot && p.authUid).map(p => ({ id: p.id, uid: p.authUid })),
      currentRoundIdx: r.currentRoundIdx || 0,
      personVoteSealGameId: String(r.personVoteSealGameId || ''),
      playerIds: publicRoster.map(p => p && p.id).filter(Boolean),
      turnStartTime: r.turnStartTime || Date.now(),
      spectators: r.spectators || [],
      voteProgress: r.voteProgress || null,
      lobbyPlayers: publicRoster.map(p => ({
        id: p.id, name: p.name, isBot: p.isBot === true,
        seatStatus: p.seatStatus || 'active',
        seatIndex: p.seatIndex !== null && p.seatIndex !== undefined && Number.isInteger(Number(p.seatIndex)) && Number(p.seatIndex) >= 0 && Number(p.seatIndex) < 8 ? Number(p.seatIndex) : null,
        replacedHumanId: p.replacedHumanId || '', reclaimable: p.reclaimable === true
      }))
    };

    const secret = { ...r };
    // Immutable roundSeals are the sole round-seal authority. Never persist
    // the legacy voteSealRound projection, including inside encrypted _sealed.
    delete secret.voteSealRound;
    const roster = Array.isArray(r.players) ? r.players : [];
    const seatIndexes = roster.map(player => Number(player && player.seatIndex));
    if (roster.length === 8 &&
        seatIndexes.every(index => Number.isInteger(index) && index >= 0 && index < 8) &&
        new Set(seatIndexes).size === 8) {
      // Keep the last complete eight-seat snapshot encrypted in _sealed. If a
      // later malformed write drops a player record, the trusted host can
      // restore that exact seat state before releasing it for takeover.
      secret.seatBackup = clone(roster);
    } else if (Array.isArray(r.seatBackup)) {
      secret.seatBackup = clone(r.seatBackup);
    }
    PUBLIC_KEYS.forEach(k => delete secret[k]);
    // Strip legacy presence fields so old rooms stop carrying them forward.
    delete secret.hostBeat;
    delete secret.humanActivityAt;
    delete secret.afkRescue;

    try {
      const jsonStr = JSON.stringify(secret);
      const salt = r.roomId + (r.gameId || 'v9');
      const b64 = btoa(unescape(encodeURIComponent(xorCodec(jsonStr, salt))));
      pub._sealed = b64;
    } catch (e) {
      return r;
    }
    return pub;
  }

  function unpackRoom(d) {
    if (!d) return d;
    if (!d._sealed) return clone(d);
    try {
      const salt = d.roomId + (d.gameId || 'v9');
      const jsonStr = xorCodec(decodeURIComponent(escape(atob(d._sealed))), salt);
      const secret = JSON.parse(jsonStr);
      const full = { ...secret };
      PUBLIC_KEYS.forEach(k => {
        if (d[k] !== undefined) full[k] = d[k];
      });
      if (!full.players && d.lobbyPlayers) full.players = d.lobbyPlayers;
      if (!full.turnStartTime) full.turnStartTime = d.updatedAt || Date.now();
      delete full.hostBeat;
      delete full.humanActivityAt;
      delete full.afkRescue;
      return full;
    } catch (e) {
      return clone(d);
    }
  }

  // A join that has already selected a brand-new room may replace a closed or
  // stale cloud document. Keep this decision inside the transaction: if a
  // concurrent join writes a live room before a retry, use that newer room
  // instead of overwriting it with this tab's empty draft.
  function isClosedOrStaleRoom(target, now = Date.now()) {
    if (target && target.forcedClosed === true) return true;
    const status = String(target && target.status || '');
    const staleEligible = status === 'waiting' || status === 'gameover';
    return !!(target && staleEligible &&
      (target.closed === true || now - (target.updatedAt || 0) > C.ROOM_STALE_MS));
  }

  function getRoomTransactionBase(snapshot, active, activeMode, options = {}) {
    if (!snapshot || !snapshot.exists) return active;
    const latest = unpackRoom(snapshot.data());
    const isPristineReplacement = !!(
      activeMode === 'online' &&
      options && options.replaceClosedOrStale === true &&
      active &&
      String(active.roomId || '') === String(latest && latest.roomId || '') &&
      active.status === 'waiting' &&
      active.closed !== true &&
      Number(active.rev || 0) === 0 &&
      Array.isArray(active.players) && active.players.length === 0 &&
      (!Array.isArray(active.spectators) || active.spectators.length === 0)
    );
    return isPristineReplacement && isClosedOrStaleRoom(latest) ? active : latest;
  }

  function syncHostAuthUid(target) {
    if (!target) return;
    const host = (target.players || []).find(player => player && !player.isBot && String(player.id) === String(target.hostId));
    target.hostAuthUid = host && host.authUid ? String(host.authUid) : '';
  }

  let localPlayerId = persistentPlayerId();

  function summarizeLobbyRoster(data, source) {
    const pList = Array.isArray(data && data.lobbyPlayers)
      ? data.lobbyPlayers
      : (Array.isArray(data && data.players) ? data.players : []);
    const activeSeats = pList.filter(player => player && player.seatStatus !== 'vacant');
    const online = source === 'online';
    const validIndex = player => player && player.seatIndex !== null && player.seatIndex !== undefined &&
      Number.isInteger(Number(player.seatIndex)) && Number(player.seatIndex) >= 0 && Number(player.seatIndex) < 8;
    const seatHolders = activeSeats.filter(player => !player.isBot);
    const hasSeatIndexData = online && pList.some(validIndex);
    const occupiedIndexes = new Set(seatHolders.filter(validIndex).map(player => Number(player.seatIndex)));
    const readyPlayers = seatHolders.filter(player => String(player.seatStatus || 'active') === 'active');
    const readyIndexes = new Set(readyPlayers.filter(validIndex).map(player => Number(player.seatIndex)));
    const humans = online && hasSeatIndexData
      ? [...readyPlayers.reduce((map, player) => map.set(Number(player.seatIndex), player), new Map()).values()].map(player => player.name)
      : readyPlayers.map(player => player.name);
    const awayPlayers = seatHolders.filter(player => player.seatStatus === 'away');
    const away = online && hasSeatIndexData
      ? [...awayPlayers.filter(validIndex).reduce((map, player) => map.set(Number(player.seatIndex), player), new Map()).values()].map(player => player.name)
      : awayPlayers.map(player => player.name);
    const vacancies = online
      ? (hasSeatIndexData ? Math.max(0, 8 - occupiedIndexes.size) : Math.max(0, 8 - activeSeats.length))
      : pList.filter(player => player && player.seatStatus === 'vacant').length;
    const total = online && hasSeatIndexData ? readyIndexes.size : (online ? readyPlayers.length : activeSeats.length);
    const bots = activeSeats.filter(player => player.isBot).length;
    return { humans, away, bots, total, vacancies };
  }

  const Net = {
    myId: localPlayerId,
    localPlayerId: () => localPlayerId,
    firestore: () => db,
    authService: () => auth,
    authUser: () => auth && auth.currentUser || null,
    setMyId(id) { Net.myId = String(id || localPlayerId); return Net.myId; },
    waitForPendingSeatTakeover: () => pendingSeatTakeover,
    room: () => room,
    bgRoom: () => bgRoom,
    mode: () => mode,
    me: () => {
      const player = room ? U.byId(room, Net.myId) : null;
      return player && player.seatStatus !== 'vacant' && !player.isBot ? player : null;
    },
    isSpectator: target => isSpectatorSeat(target || room || bgRoom, Net.myId),
    demoteToSpectator(reason) {
      const active = room || bgRoom;
      if (!active || mode !== 'online' || Net._demotingToSpectator) return false;
      Net._demotingToSpectator = true;
      const code = String(active.roomId || '');
      const player = (active.players || []).find(item => item && String(item.id || '') === String(Net.myId || ''));
      const name = String(player && player.name || '觀戰者');
      const message = String(reason || '此分頁已被同帳號的較新工作階段取代。');
      GD.bus.emit('session-superseded', { roomId: code, playerId: String(Net.myId || ''), message });
      Promise.resolve().then(() => {
        if (!GD.RoomSecurity || typeof GD.RoomSecurity.demoteCurrentSessionToSpectator !== 'function') {
          throw new Error('SPECTATOR_DEMOTION_UNAVAILABLE：目前版本無法安全建立獨立觀戰身分。');
        }
        return GD.RoomSecurity.demoteCurrentSessionToSpectator(active, message);
      }).catch(error => {
        console.error('[net] 被取代分頁轉為觀戰失敗', error && error.message || error);
        GD.bus.emit('session-spectator-failed', {
          roomId: code, diagnosticCode: 'SPECTATOR_DEMOTION_FAILED',
          message: String(error && error.message || error || '觀戰切換失敗')
        });
      }).finally(() => { Net._demotingToSpectator = false; });
      return true;
    },
    onlineAvailable: () => !!db && !!auth && !!auth.currentUser,
    firebaseStatus: () => ({
      available: !!db && !!auth && !!auth.currentUser,
      pending: !firebaseInitError && !firebaseAuthError && (!db || !auth || !auth.currentUser),
      error: firebaseInitError || firebaseAuthError
    }),
    submitVote(ballot) { return submitVote(ballot); },
    submitPersonVote(targetId) { return submitPersonVote(targetId); },
    retryVoteSettlement(phase) { return retryVoteSettlement(phase); },
    ownVoteStatus(target, phase) { return ownVoteStatus(target, phase); },
    restoreOwnVoteReceipt(target, phase, force = false) { return restoreOwnVoteReceipt(target, phase, force); },
    buildVoteProgress(target, phase, committedIds) { return buildVoteProgress(target, phase, committedIds); },
    getRoundCommitmentIds(target, roundNum) {
      const rd = target && target.rounds && target.rounds[target.currentRoundIdx];
      if (!rd || Number(rd.roundNum) !== Number(roundNum)) return null;
      const ids = roundCommitmentCache.get(`${roundVoteKey(target, rd)}|commitment-markers`);
      return ids ? new Set(ids) : null;
    },
    getPersonCommitmentIds(target) {
      const gameId = String(target && target.gameId || '');
      if (!gameId) return null;
      const ids = personCommitmentCache.get(`${gameId}|person|commitment-markers`);
      return ids ? new Set(ids) : null;
    },
    retryPersonVoteSeal(target) {
      if (!target || !target.roomId || !target.gameId) return false;
      const key = `${target.roomId}|${target.gameId}|person`;
      personVoteSealPermanentFailures.delete(key);
      personVoteSealAttempts.delete(key);
      const ids = personCommitmentCache.get(`${target.gameId}|person|commitment-markers`);
      if (ids) sealPersonVotes(target, new Set(ids));
      return true;
    },
    // 個人策略資料庫：每位 Google 使用者只讀寫自己的經驗，避免跨帳號洩漏賽局私有資料。
    memoryAPI() {
      const uid = Net.user && Net.user.uid && auth && auth.currentUser && !auth.currentUser.isAnonymous
        ? String(Net.user.uid) : '';
      if (!db || !uid) return null;
      const rootRef = db.collection('GudongOnlineMemory').doc(uid);
      return {
        async readCards(role, limit = 120) {
          const safeLimit = Math.max(1, Math.min(120, Number(limit) || 120));
          const snap = await rootRef.collection('cards').orderBy('createdAt', 'desc').limit(safeLimit).get();
          return snap.docs.map(doc => ({ ...doc.data(), id: doc.id })).filter(card => !role || card.role === String(role)).slice(0, safeLimit);
        },
        async writeMatch(archive, cards) {
          const gameId = String(archive && archive.gameId || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120);
          if (!gameId) throw new Error('memory archive missing gameId');
          const batch = db.batch();
          batch.set(rootRef.collection('matches').doc(gameId), { ...archive, ownerUid: uid, archivedAt: Date.now() }, { merge: true });
          (cards || []).slice(0, 120).forEach(card => {
            const cardId = String(card.id || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 140);
            if (cardId) batch.set(rootRef.collection('cards').doc(cardId), { ...card, ownerUid: uid }, { merge: true });
          });
          await batch.commit();
          return true;
        }
      };
    },
    user: null,

    init() {
      if (typeof firebase === 'undefined') {
        firebaseInitError = 'Firebase SDK 未載入';
        GD.bus.emit('firebase-state', { available: false, pending: false, error: firebaseInitError });
        return Promise.resolve(false);
      }
      firebaseInitError = '';
      firebaseAuthError = '';
      // A tab gets a named Firebase app and SESSION-only Auth store. sessionStorage
      // survives reloads in this tab; BroadcastChannel detects duplicated tabs
      // whose sessionStorage was copied by window.open/duplicate-tab.
      authReady = (async () => {
        const appName = await resolveTabAuthAppName();
        if (typeof firebase.initializeApp === 'function' && typeof firebase.app === 'function') {
          try { authApp = firebase.app(appName); }
          catch (_) { authApp = firebase.initializeApp(GD.FIREBASE_CONFIG, appName); }
          db = authApp.firestore();
          auth = authApp.auth();
        } else {
          // Lightweight regression harnesses may provide only the legacy compat
          // surface. Production Firebase compat always takes the named-app path.
          db = firebase.firestore();
          auth = firebase.auth();
        }
        if (auth && typeof auth.setPersistence === 'function' &&
            firebase.auth && firebase.auth.Auth && firebase.auth.Auth.Persistence) {
          await auth.setPersistence(firebase.auth.Auth.Persistence[tabAuthPersistence] || firebase.auth.Auth.Persistence.SESSION);
        }
        auth.onAuthStateChanged(u => {
          authStateEpoch += 1;
          // Firestore listeners are authorized as the current Firebase UID.
          // Tear down the previous identity's coordinator query immediately,
          // then re-evaluate it for the new authenticated identity.
          if (room || bgRoom) {
            stopRoundVoteSubscription();
            if (u) syncRoundVoteSubscription(room || bgRoom);
          }
          if (u) {
            firebaseAuthError = '';
            GD.bus.emit('firebase-state', { available: true, pending: false, anonymous: !!u.isAnonymous });
            if (!u.isAnonymous) {
              Net.user = { uid: u.uid, name: String(u.displayName || (u.email || '').split('@')[0] || '').slice(0, 10), email: u.email || '' };
              GD.bus.emit('auth', Net.user);
            }
          } else {
            GD.bus.emit('firebase-state', { available: false, pending: true, anonymous: true });
            auth.signInAnonymously().catch(error => {
              firebaseAuthError = String(error && (error.code || error.message) || error || '匿名登入失敗');
              console.error('[net] Anonymous Firebase sign-in failed', error);
              GD.bus.emit('firebase-state', { available: false, pending: false, error: firebaseAuthError });
            });
          }
        }, error => {
          firebaseAuthError = String(error && (error.code || error.message) || error || 'Firebase Auth 狀態監聽失敗');
          console.error('[net] Firebase Auth state listener failed', error);
          GD.bus.emit('firebase-state', { available: false, pending: false, error: firebaseAuthError });
        });
        return true;
      })().catch(error => {
        firebaseInitError = String(error && (error.code || error.message) || error || 'Firebase 初始化失敗');
        console.warn('[net] 分頁 Firebase 身分初始化失敗：', error);
        db = null; auth = null; authApp = null;
        GD.bus.emit('firebase-state', { available: false, pending: false, error: firebaseInitError });
        return false;
      });
      return authReady;
    },

    async googleLogin() {
      if (!auth) throw new Error('目前環境無法使用 Firebase 登入（需 http/https 網域）');
      const provider = new firebase.auth.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      return auth.signInWithPopup(provider);
    },
    async logout() { Net.user = null; try { if (auth) await auth.signOut(); } catch (e) { /* ignore */ } GD.bus.emit('auth', null); },

    persistLocal() {
      const target = room || bgRoom;
      if (target) GD.store.set(C.STORAGE.room + target.roomId, packRoom(target));
    },

    commit(next) {
      if (!next) return;
      syncHostAuthUid(next);
      // 終局由房間提交層立即截斷語音；不依賴 UI 重繪或 TTS 佇列自行察覺。
      if ((next.status === 'gameover' || next.gameOver) && GD.TTS && typeof GD.TTS.onGameOver === 'function') {
        GD.TTS.onGameOver(next);
      }
      if (room && next.roomId === room.roomId) {
        room = next;
      } else if (bgRoom && next.roomId === bgRoom.roomId) {
        bgRoom = next;
        if (bgRoom.status === 'gameover' && bgRoom.learning) {
          if (mode === 'solo') GD.store.set(C.STORAGE.room + bgRoom.roomId, packRoom(bgRoom));
        }
      }
      // Re-apply independently committed vote receipts after every room-document update;
      // a normal room snapshot must never erase votes that live in the vote subcollection.
      applyCachedRoundVotes(next);
      applyCachedPersonVotes(next);
      applyCachedRoundCommitments(next);
      applyCachedPersonCommitments(next);
      syncRoundVoteSubscription(next);
      maybeFinalizeRoundVotes(next);
      maybeFinalizePersonVotes(next);
      Net.persistLocal();
      GD.bus.emit('room', next);
      // Every connected player's own account archives the completed match; this does
      // not depend on being the room host. The archive is idempotent and never blocks sync.
      if (next.status === 'gameover' && next.gameOver && next.learning && GD.Memory && GD.Memory.archive) {
        GD.Memory.archive(next).catch(error => console.warn('[memory] postgame archive deferred', error && error.message || 'unknown'));
      }
    },

    act(fn, options = {}) {
      const p = chain.then(() => run(fn, null, undefined,
        !!(options && options.throwOnFinalError === true), options));
      chain = p.catch(() => {});
      return p;
    },

    actOnRoom(targetRoom, fn, targetMode = mode, options = {}) {
      const p = chain.then(() => run(fn, targetRoom, targetMode,
        !!(options && options.throwOnFinalError), options || {}));
      chain = p.catch(() => {});
      return p;
    },

    publishVoiceTranscript(text) {
      const clean = String(text || '').trim();
      if (!room || !U.byId(room, Net.myId) || isSpectatorSeat(room, Net.myId) || clean.length < 2 || clean.length > 260) {
        return Promise.resolve(false);
      }
      const messageId = U.uid('vt');
      return Net.act(r => Engine.recordVoiceTranscript && Engine.recordVoiceTranscript(r, Net.myId, clean, messageId));
    },

    async join({ code, name, asMode, fillBots = false, spectatorOnly = false, requireExistingRoom = false, _workerFreshReservation = false }) {
      // 若剛從進行中的賽局離開，必須先確定 AI 接管已寫入；否則快速重入可能讀到舊的人類座位。
      try { await pendingSeatTakeover; } catch (error) { console.warn('[net] 等待座位接管完成時發生錯誤', error); }
      roomLifecycleToken += 1;
      const joinLifecycleToken = roomLifecycleToken;
      Net.leave(true, true);
      await drainPendingRoomActions();
      if (joinLifecycleToken !== roomLifecycleToken) {
        throw new Error('房間加入期間已有更新的加入流程，已取消舊流程。');
      }
      if (asMode === 'online' && !db) throw new Error('Firebase 連線未初始化，線上模式已停止；請確認網路與 Firebase SDK 載入狀態。');
      mode = asMode === 'online' ? 'online' : 'solo';
      const key = docId(code);
      let existing = null;
      const cleanName = String(name || '掌眼人').trim();

      if (mode === 'online') {
        await waitForAuth();
        try {
          const snap = await readWithRetry(() => db.doc(`${C.ROOM_COLLECTION}/${key}`).get(), 15000, '房間');
          existing = snap.exists ? unpackRoom(snap.data()) : null;
        } catch (e) {
          console.error('[net] 線上房間讀取失敗，拒絕降級為單機模式', e);
          const cause = String(e && e.message || e || '未知錯誤');
          throw new Error(`無法讀取雲端房間：${cause}；為避免誤開本機房間，線上加入已取消。請檢查網路後重試。`);
        }
        if (existing && !isClosedOrStaleRoom(existing)) {
          const roomVersion = String(existing.appVersion || '').trim();
          const localVersion = String(C.VERSION || '').trim();
          const signedInUid = String(auth && auth.currentUser && auth.currentUser.uid || '');
          // A release update must not strand a player in a waiting room they
          // already own. Permit only the exact authenticated UID already bound
          // to an active human seat; RoomSecurity/Worker still revalidates the
          // immutable Seat/UID generation before the client becomes a player.
          const uidOwnsExistingHumanSeat = !!signedInUid && (existing.players || []).some(player =>
            player && player.isBot !== true &&
            String(player.seatStatus || 'active') === 'active' &&
            String(player.authUid || '') === signedInUid);
          if (!uidOwnsExistingHumanSeat &&
              (!roomVersion || (localVersion && roomVersion !== localVersion))) {
            throw new Error(`版本不一致：房間版本 ${roomVersion || '未標示'}；你的版本 ${localVersion || '未知'}。請房主更新並建立同版本房間，再重新加入。`);
          }
        }
        if (existing && existing.forcedClosed === true) {
          throw new Error(`房間 ${String(code)} 已被伺服器強制關閉，不能重新加入或恢復。請建立新房間。`);
        }
        if (requireExistingRoom && !existing) {
          throw new Error(`房間 ${String(code)} 尚未取得有效雲端資料；為避免建立錯誤房間，已取消加入。請重新整理大廳後再試。`);
        }
        if (requireExistingRoom && existing && isClosedOrStaleRoom(existing)) {
          throw new Error(`房間 ${String(code)} 已關閉或過期，未建立替代房間。請重新整理大廳。`);
        }
      } else {
        existing = unpackRoom(GD.store.get(C.STORAGE.room + code, null));
      }

      const workerFreshReservation = mode === 'online' && _workerFreshReservation === true;
      const startFreshRoom = !existing || isClosedOrStaleRoom(existing) || workerFreshReservation;
      if (existing && startFreshRoom) existing = null;
      room = existing || Engine.newRoom(code, Net.myId);
      room.mode = mode;

      let joinFailureReason = '';
      let ok = false;
      try {
        ok = await Net.act(r => {
        joinFailureReason = '';
        if (!r.appVersion) r.appVersion = C.VERSION;
        if (!r.spectators) r.spectators = [];
        if (mode === 'online' && Engine.normalizeOnlineSeats) Engine.normalizeOnlineSeats(r);
        // v10.11.65 could mark a quiet active match closed. v10.11.66 prevents
        // new false closures; clear the legacy flag without replacing its game.
        const activeGameRoom = !['waiting', 'gameover'].includes(String(r.status || ''));
        if (mode === 'online' && activeGameRoom && r.closed === true) r.closed = false;

        const byIdPlayer = r.players.find(p => p && p.id === Net.myId &&
          !(mode === 'online' && p.seatStatus === 'vacant'));
        const forceSpectator = mode === 'online' && spectatorOnly === true;
        // 遊戲進行中絕不只憑暱稱冒領真人座位；同名只能在等待大廳協助找回。
        const byNamePlayer = mode === 'solo' && r.status === 'waiting'
          ? r.players.find(p => !p.isBot && String(p.name).trim() === cleanName)
          : null;
        const ownedBotSeat = mode !== 'online' && !byIdPlayer && Engine.reclaimBotSeat
          ? r.players.find(p => p && p.isBot && String(p.replacedHumanId || '') === String(Net.myId))
          : null;
        const mine = byIdPlayer || byNamePlayer;
        const signedInUid = mode === 'online' && auth && auth.currentUser ? String(auth.currentUser.uid || '') : '';
        if (mode === 'online' && signedInUid && !forceSpectator) {
          r.spectators = r.spectators.filter(spec => String(spec && spec.uid || '') !== signedInUid &&
            String(spec && spec.id || '') !== String(Net.myId || ''));
        }

        if (forceSpectator) {
          // A spectator-only join never occupies a player slot. Presence is
          // per-tab and UID-tagged so seat approval can remove every session.
          if (r.closed) { joinFailureReason = '此房間已被關閉，無法加入觀戰。'; return false; }
          const spectatorUid = auth && auth.currentUser ? String(auth.currentUser.uid || '') : '';
          const spec = r.spectators.find(s => String(s.id) === String(Net.myId));
          if (spec) Object.assign(spec, { name: cleanName, uid: spectatorUid, lastSeen: Date.now() });
          else {
            r.spectators.push({ id: Net.myId, name: cleanName, uid: spectatorUid, lastSeen: Date.now() });
            if (r.spectators.length > 20) r.spectators.shift();
          }
        } else if (ownedBotSeat) {
          if (!Engine.reclaimBotSeat(r, Net.myId, cleanName, mode !== 'online')) {
            joinFailureReason = '原電腦託管座位已無法取回，請重新整理後確認座位狀態。';
            return false;
          }
        } else if (mine) {
          if (Engine.reclaimPlayer) {
            Engine.reclaimPlayer(r, mine.id, Net.myId, cleanName, mode !== 'online');
          } else {
            mine.id = Net.myId;
            mine.name = cleanName;
          }
          if (mode === 'online' && mine.seatStatus === 'away') {
            mine.seatStatus = 'active';
            delete mine.seatAwayAt;
            delete mine.seatAwayReason;
          }
        } else if (r.status === 'waiting' && r.players.length < 8) {
          r.spectators = r.spectators.filter(s => s.id !== Net.myId && (mode === 'solo' ? s.name !== cleanName : true));
          if (!Engine.addPlayer(r, { id: Net.myId, name: cleanName, matchByName: mode !== 'online' })) {
            joinFailureReason = '加入失敗：房間沒有可用座位，或名單已被其他玩家更新。';
            return false;
          }
        } else if (r.status === 'waiting' && r.players.length >= 8 && r.players.some(p => p.isBot)) {
          r.spectators = r.spectators.filter(s => s.id !== Net.myId && (mode === 'solo' ? s.name !== cleanName : true));
          if (!Engine.addPlayer(r, { id: Net.myId, name: cleanName, matchByName: mode !== 'online' })) {
            joinFailureReason = '加入失敗：房間沒有可用座位，或名單已被其他玩家更新。';
            return false;
          }
        } else {
          const spec = r.spectators.find(s => s.id === Net.myId) ||
            (mode === 'solo' ? r.spectators.find(s => s.name === cleanName) : null);
          const spectatorUid = auth && auth.currentUser ? String(auth.currentUser.uid || '') : '';
          if (spec) Object.assign(spec, { id: Net.myId, name: cleanName, uid: spectatorUid, lastSeen: Date.now() });
          else {
            r.spectators.push({ id: Net.myId, name: cleanName, uid: spectatorUid, lastSeen: Date.now() });
            if (r.spectators.length > 20) r.spectators.shift();
          }
        }

        const hostValid = r.hostId && (
          r.players.some(p => p.id === r.hostId && !p.isBot) ||
          r.spectators.some(s => s.id === r.hostId)
        );
        if (!hostValid) {
          if (mode === 'online' && requireExistingRoom) {
            joinFailureReason = '房間的可信房主身分尚未同步，已停止加入以避免擅自更換房主。請稍後重新整理大廳再試。';
            return false;
          }
          const nextHost = r.players.find(p => !p.isBot);
          // A read-only spectator must never become the fallback host when a
          // room has no remaining human seat.
          r.hostId = nextHost ? nextHost.id : (forceSpectator ? null : Net.myId);
        }
        const seatedMe = r.players.find(p => p && p.id === Net.myId && !p.isBot &&
          !(mode === 'online' && p.seatStatus === 'vacant'));
        if (seatedMe && signedInUid) seatedMe.authUid = signedInUid;
        r.mode = mode;
        if (fillBots && r.status === 'waiting' && r.players.length < 8) { Engine.fillBots(r); }
        return true;
      }, {
        replaceClosedOrStale: mode === 'online' && startFreshRoom,
        requireFreshRoomReservation: workerFreshReservation,
          throwOnFinalError: true
        });
      } catch (error) {
        room = null;
        throw error;
      }
      if (!ok) {
        room = null;
        throw new Error(joinFailureReason ||
          '加入交易未提交：房間狀態可能已變動、權限遭拒或網路逾時。請重新整理後再試。');
      }
      if (!room || String(room.roomId || '') !== String(code) ||
          !Array.isArray(room.players)) {
        room = null;
        throw new Error('加入交易完成後未取得有效房間資料（roomId/players 缺失），已停止後續連線。請重新整理後再試。');
      }
      if (workerFreshReservation &&
          (!room || String(room.roomId || '') !== String(code) ||
           !(room.players || []).some(player => player && !player.isBot &&
             String(player.id || '') === String(Net.myId)))) {
        console.error('[net][fresh-room] join-postcondition-failed', {
          roomId: String(code),
          playerId: String(Net.myId || ''),
          roomHostId: String(room && room.hostId || ''),
          roomRev: Number(room && room.rev || 0),
          playerIds: Array.isArray(room && room.players) ? room.players.map(player => String(player && player.id || '')) : []
        });
        throw new Error('新房間交易後未確認預約真人座位，已停止啟用授權。請重新加入。');
      }

      if (mode === 'online') {
        const subscriptionReady = subscribe(key);
        if (spectatorOnly) {
          let synced = null;
          try {
            synced = await withTimeout(subscriptionReady, 10000);
          } catch (error) {
            throw new Error('SPECTATOR_SUBSCRIPTION_TIMEOUT：觀戰已寫入，但尚未確認伺服器即時訂閱。請重試。');
          }
          const ownPresence = (synced.spectators || []).some(spec =>
            spec && String(spec.id || '') === String(Net.myId || ''));
          const seatedIdentity = (synced.players || []).some(player =>
            player && !player.isBot && player.seatStatus !== 'vacant' &&
            (String(player.id || '') === String(Net.myId || '') ||
             (auth && auth.currentUser && String(player.authUid || '') === String(auth.currentUser.uid || ''))));
          if (!ownPresence || seatedIdentity) {
            throw new Error('SPECTATOR_REGISTRATION_INVALID：觀戰登記未確認或身分仍占用真人座位。');
          }
        } else {
          void subscriptionReady.catch(error => console.warn('[net] initial room subscription failed', error));
        }
      }
      startSpectatorHeartbeat();
      GD.bus.emit('joined', room);
      return room;
    },

    leave(silent, hardStop = false, markLobbyWander = true) {
      cancelPendingRetryTimers();
      stopSpectatorHeartbeat();
      if (!hardStop && room && isSpectatorSeat(room, Net.myId)) {
        const leavingRoom = room;
        const leavingMode = mode;
        const leavingObserverId = String(Net.myId);
        bgRoom = leavingRoom;
        room = null;
        const task = Net.actOnRoom(leavingRoom, r => {
          const before = (r.spectators || []).length;
          r.spectators = (r.spectators || []).filter(s => String(s.id) !== leavingObserverId);
          return r.spectators.length !== before;
        }, leavingMode);
        pendingSeatTakeover = task.then(ok => {
          if (unsub) { unsub(); unsub = null; }
          stopRoundVoteSubscription();
          if (bgRoom && bgRoom.roomId === leavingRoom.roomId) bgRoom = null;
          GD.Driver && GD.Driver.reset();
          if (!silent) GD.bus.emit('left');
          return ok;
        }).catch(error => {
          console.error('[net] 觀戰者離席清理失敗', error);
          if (unsub) { unsub(); unsub = null; }
          stopRoundVoteSubscription();
              if (bgRoom && bgRoom.roomId === leavingRoom.roomId) bgRoom = null;
          GD.Driver && GD.Driver.reset();
          if (!silent) GD.bus.emit('left');
          return false;
        });
        return pendingSeatTakeover;
      }

      if (!hardStop && room && room.status === 'gameover') {
        const leavingRoom = room;
        const leavingMode = mode;
        const leavingPlayerId = String(Net.myId || '');
        bgRoom = leavingRoom;
        room = null;
        const task = (async () => {
          // Preserve the completed game's roster. A departing host may hand off
          // only to a player whose active binding is present in the trusted Root.
          if (leavingMode === 'online' && GD.RoomSecurity &&
              String(leavingRoom.hostId || '') === leavingPlayerId &&
              typeof GD.RoomSecurity.isTrustedActivePlayer === 'function') {
            const successor = (leavingRoom.players || []).find(player =>
              player && !player.isBot && String(player.id || '') !== leavingPlayerId &&
              GD.RoomSecurity.isTrustedActivePlayer(leavingRoom, player));
            if (successor) {
              const handedOff = await Net.actOnRoom(leavingRoom, draft => {
                if (draft.status !== 'gameover' ||
                    String(draft.hostId || '') !== leavingPlayerId) return false;
                const target = (draft.players || []).find(player =>
                  player && !player.isBot &&
                  String(player.id || '') === String(successor.id || '') &&
                  String(player.authUid || '') === String(successor.authUid || ''));
                if (!target) return false;
                draft.hostId = String(target.id);
                draft.hostAuthUid = String(target.authUid || '');
                return true;
              }, leavingMode);
              if (!handedOff) console.warn('[net] 終局房主移交未完成；保留完整結算名單。');
            }
          }
          if (leavingMode === 'online' && GD.RoomSecurity && GD.RoomSecurity.deactivateOwnSeat) {
            try { await GD.RoomSecurity.deactivateOwnSeat(leavingRoom); }
            catch (error) { console.warn('[net] 終局離席授權停用延後處理', error && error.message || error); }
          }
          if (unsub) { const stop = unsub; unsub = null; try { stop(); } catch (_) {} }
          stopRoundVoteSubscription();
          if (bgRoom && bgRoom.roomId === leavingRoom.roomId) bgRoom = null;
          GD.Driver && GD.Driver.reset();
          if (!silent) GD.bus.emit('left');
          return true;
        })();
        pendingSeatTakeover = task.catch(error => {
          console.error('[net] 終局離席清理失敗；房間結算名單未刪除', error);
          if (unsub) { const stop = unsub; unsub = null; try { stop(); } catch (_) {} }
          stopRoundVoteSubscription();
          if (bgRoom && bgRoom.roomId === leavingRoom.roomId) bgRoom = null;
          GD.Driver && GD.Driver.reset();
          if (!silent) GD.bus.emit('left');
          return false;
        });
        return pendingSeatTakeover;
      }

      if (!hardStop && room && room.status !== 'waiting' && room.status !== 'gameover') {
        const leavingRoom = room;
        const leavingMode = mode;
        const leavingPlayerId = Net.myId;
        if (leavingMode === 'online' && GD.RoomSecurity && GD.RoomSecurity.prepareOwnSeatLeave) {
          GD.RoomSecurity.prepareOwnSeatLeave(leavingRoom);
        }
        bgRoom = leavingRoom;
        room = null;
        if (leavingMode === 'online') {
          // 暫離不是空位：保留原 playerId、UID 授權與完整座位狀態。
          // 只有房主之後主動踢除此座位，才會進入空位接手流程。
          const task = Net.actOnRoom(leavingRoom, r => {
            const meInSeat = (r.players || []).find(p =>
              p && String(p.id) === String(leavingPlayerId) && !p.isBot);
            if (!meInSeat || meInSeat.seatStatus === 'vacant') return false;
            meInSeat.seatStatus = 'away';
            meInSeat.seatAwayAt = Date.now();
            meInSeat.seatAwayReason = 'manual';
            return true;
          }, leavingMode);
          pendingSeatTakeover = task.catch(error => {
            console.error('[net] 線上玩家暫離狀態寫入失敗', error);
            GD.bus.emit('netwarn', '手動暫離狀態同步失敗，伺服器仍保留原座位狀態。診斷碼：AWAY_WRITE_FAILED');
            return false;
          });
        } else if (Engine.replaceWithBot) {
          // Offline mode retains its existing Bot handoff behavior.
          const task = Net.actOnRoom(leavingRoom, r => {
            const meInSeat = r.players.find(p => p.id === leavingPlayerId && !p.isBot);
            if (!meInSeat) return false;
            Engine.replaceWithBot(r, leavingPlayerId, 'self-leave');
            return true;
          }, leavingMode);
          pendingSeatTakeover = task.then(ok => {
            if (!ok) console.warn('[net] 真人離席後的離線 AI 座位接管未完成');
            if (GD.Driver && GD.Driver.schedule) GD.Driver.schedule();
            return ok;
          }).catch(error => {
            console.error('[net] 真人離席後的離線 AI 座位接管失敗', error);
            return false;
          });
        }
        if (!silent) GD.bus.emit('left');
        return pendingSeatTakeover;
      }

      if (!hardStop && room && room.status === 'waiting') {
        const leavingRoom = room;
        const leavingMode = mode;
        const leavingPlayerId = Net.myId;
        if (leavingMode === 'online' && GD.RoomSecurity && GD.RoomSecurity.prepareOwnSeatLeave) {
          GD.RoomSecurity.prepareOwnSeatLeave(leavingRoom);
        }
        bgRoom = leavingRoom;
        room = null;
        const task = Net.actOnRoom(leavingRoom, r => {
          const index = r.players.findIndex(p => p && p.id === leavingPlayerId && !p.isBot);
          if (index < 0) return false;
          const leavingPlayer = r.players[index];
          const wasHost = String(r.hostId || '') === String(leavingPlayerId);
          if (r.status === 'waiting' && Number.isInteger(Number(leavingPlayer.seatIndex)) &&
              Number(leavingPlayer.seatIndex) >= 0 && Number(leavingPlayer.seatIndex) < 8) {
            if (!r.seatReservations || typeof r.seatReservations !== 'object' || Array.isArray(r.seatReservations)) {
              r.seatReservations = {};
            }
            r.seatReservations[String(leavingPlayerId)] = {
              seatIndex: Number(leavingPlayer.seatIndex),
              updatedAt: Date.now()
            };
          }
          r.players.splice(index, 1);
          if (!Array.isArray(r.spectators)) r.spectators = [];
          r.spectators = r.spectators.filter(s => String(s.id) !== String(leavingPlayerId));
          // A pre-start departure releases its waiting seat completely.
          // It must not create a spectator/lobby-wanderer row that can survive
          // into the started match and contradict the seven/eight seat count.
          if (leavingMode === 'online') {
            r.spectators = r.spectators.filter(spec =>
              String(spec && spec.id || '') !== String(leavingPlayerId) &&
              String(spec && spec.uid || '') !== String(auth && auth.currentUser && auth.currentUser.uid || ''));
          }
          if (wasHost) {
            const nextHost = r.players.find(p => p && !p.isBot);
            r.hostId = nextHost ? nextHost.id : null;
            r.hostAuthUid = nextHost && nextHost.authUid ? nextHost.authUid : '';
          }
          if (!r.players.some(p => p && !p.isBot)) {
            r.closed = true;
            r.seatReservations = {};
          }
          return true;
        }, leavingMode);
        pendingSeatTakeover = task.then(async ok => {
          if (ok && leavingMode === 'online' && GD.RoomSecurity && GD.RoomSecurity.deactivateOwnSeat) {
            try { await GD.RoomSecurity.deactivateOwnSeat(leavingRoom); }
            catch (error) { console.warn('[net] 等待大廳座位停用延後處理', error && error.message || error); }
          }
          if (bgRoom && bgRoom.roomId === leavingRoom.roomId) {
            if (unsub) { unsub(); unsub = null; }
            stopRoundVoteSubscription();
            bgRoom = null;
            GD.Driver && GD.Driver.reset();
          }
          if (!silent) GD.bus.emit('left');
          return ok;
        }).catch(error => {
          console.error('[net] 等待大廳離席失敗', error);
          return false;
        });
        return pendingSeatTakeover;
      }

      if (unsub) { unsub(); unsub = null; }
      stopRoundVoteSubscription();
      if (room && mode === 'solo' && room.status === 'gameover') GD.store.remove(C.STORAGE.room + room.roomId);
      room = null;
      bgRoom = null;
      GD.Driver && GD.Driver.reset();
      if (!silent) GD.bus.emit('left');
      return Promise.resolve(true);
    },

    adoptInBackground(data, srcMode) {
      if (room || !data || !data.roomId) return;
      if (data.status === 'waiting' || (data.status === 'gameover' && data.learning)) return;

      const unpackedData = unpackRoom(data);

      if (bgRoom && bgRoom.roomId === unpackedData.roomId) {
        if ((unpackedData.rev || 0) > (bgRoom.rev || 0)) bgRoom = unpackedData;
        if (GD.Driver && GD.Driver.schedule) GD.Driver.schedule();
        return;
      }
      if (!bgRoom || bgRoom.status === 'gameover') {
        if (unsub) { unsub(); unsub = null; }
        mode = (srcMode === 'online' && db) ? 'online' : 'solo';
        bgRoom = clone(unpackedData);
        if (mode === 'online') subscribe(docId(bgRoom.roomId));
        syncRoundVoteSubscription(bgRoom);
        // No elapsed-time takeover: a seated human must explicitly claim the coordinator role.
        if (GD.Driver && GD.Driver.schedule) GD.Driver.schedule();
      }
    },

    lobby() {
      if (lobbyInFlight) return lobbyInFlight;
      if (lobbyCache && Date.now() - lobbyCacheAt < 4000) {
        Net.lobbyError = '';
        return Promise.resolve(lobbyCache.map(item => ({ ...item, humans: [...item.humans], away: [...item.away] })));
      }
      const task = Net._readLobby();
      lobbyInFlight = task.finally(() => {
        if (lobbyInFlight === wrapped) lobbyInFlight = null;
      });
      const wrapped = lobbyInFlight;
      return wrapped;
    },

    async _readLobby() {
      const now = Date.now(), out = [];
      let candidateToAdopt = null;
      Net.lobbyError = '';

      const consider = (data, source) => {
        if (!data || !data.roomId || data.forcedClosed === true) return;
        // A room is listed only while a verified human has refreshed its
        // server-owned activity clock within the ten-minute window. This applies
        // to every status, including live games and legacy rooms without a clock.
        const lastActivityAt = source === 'online'
          ? (Number(data.lastActivityAt) || 0)
          : (Number(data.lastActivityAt || data.updatedAt) || 0);
        const stale = !lastActivityAt || now - lastActivityAt > C.ROOM_STALE_MS;
        const staleEligible = ['waiting', 'gameover'].includes(String(data.status || ''));
        if (stale || (data.closed && staleEligible)) return;

        const { humans, away, bots, total, vacancies } = summarizeLobbyRoster(data, source);

        out.push({
          code: data.roomId, source, status: data.status, round: (data.currentRoundIdx || 0) + 1,
          humans, away, bots, total, vacancies,
          updatedAt: lastActivityAt, mode: data.mode || source
        });

        if (!room && data.status !== 'waiting' && data.status !== 'gameover') {
          const sameBackgroundRoom = bgRoom && bgRoom.roomId === data.roomId;
          if (humans.length === 0 || sameBackgroundRoom) {
            if (!candidateToAdopt) candidateToAdopt = { data, source };
          }
        }
      };

      // Track every cloud room returned by the lobby query, including closed rooms.
      const cloudRoomDocIds = new Set();

      if (db) {
        try {
          if (!auth) {
            throw new Error('Firebase Auth is not initialized');
          }

          // Wait for the existing Firebase Auth flow to finish sign-in.
          // Do not start another anonymous sign-in here.
          if (!auth.currentUser) {
            await new Promise((resolve, reject) => {
              let unsubscribe = null;
              let settled = false;

              const finish = (error, user) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (unsubscribe) unsubscribe();

                if (error) reject(error);
                else resolve(user);
              };

              const timer = setTimeout(() => {
                finish(new Error('Timed out waiting for Firebase Auth'));
              }, 9000);

              unsubscribe = auth.onAuthStateChanged(
                user => {
                  if (user) finish(null, user);
                },
                error => finish(error)
              );

              // Defensive cleanup in case the callback fires immediately.
              if (settled && unsubscribe) unsubscribe();
            });
          }

          if (!auth.currentUser) {
            throw new Error('Firebase Auth has no current user');
          }

          const snap = await readWithRetry(() => db.collection(C.ROOM_COLLECTION).orderBy('updatedAt', 'desc').limit(30).get(), 15000, '大廳');
          snap.forEach(d => {
            if (!d.id.startsWith(C.ROOM_PREFIX)) return;
            cloudRoomDocIds.add(d.id);
            const data = d.data();
            consider(data, 'online');
          });
        } catch (e) {
          Net.lobbyError = String(e && e.message || e || '未知錯誤');
          console.warn('[net] 大廳讀取失敗', Net.lobbyError);
        }
      }
      const localCandidates = [];
      GD.store.keys(C.STORAGE.room).forEach(k => {
        const data = unpackRoom(GD.store.get(k, null));
        if (!data) return;
        const localActivityAt = Number(data.lastActivityAt || data.updatedAt) || 0;
        if (!localActivityAt || now - localActivityAt > C.ROOM_STALE_MS) {
          data.closed = true;
          GD.store.set(k, packRoom(data));
          return;
        }
        localCandidates.push(data);
      });

      for (const data of localCandidates) {
        // Only explicitly local rooms may be listed without a cloud document.
        // A room previously cached from online mode must never be re-labelled Solo.
        if (String(data.mode || '') !== 'solo') continue;

        if (db) {
          const key = docId(data.roomId);
          if (cloudRoomDocIds.has(key)) continue;
          try {
            // The top-40 lobby query is not exhaustive. Check older cached IDs
            // directly so an existing closed cloud room cannot reappear locally.
            const cloudSnap = await withTimeout(
              db.doc(C.ROOM_COLLECTION + '/' + key).get(),
              4000
            );
            if (cloudSnap.exists) continue;
          } catch (error) {
            // Fail closed: without verifying the source, do not advertise a cache
            // as a local room. Users can still start a fresh Solo room explicitly.
            console.warn('[net] 無法驗證本機房間來源，已略過快取房間：', error && error.message);
            continue;
          }
        }

        consider(data, 'solo');
      }
      if (!room && candidateToAdopt) {
        Net.adoptInBackground(candidateToAdopt.data, candidateToAdopt.source);
      }

      const sorted = out.sort((a, b) => b.updatedAt - a.updatedAt);
      if (!Net.lobbyError) {
        lobbyCache = sorted.map(item => ({ ...item, humans: [...item.humans], away: [...item.away] }));
        lobbyCacheAt = Date.now();
      }
      return sorted;
    }
  };

  async function run(fn, activeOverride = null, modeOverride = mode, throwFinalError = false, options = {}) {
    const lifecycleToken = roomLifecycleToken;
    const active = activeOverride || room || bgRoom;
    const activeWasForeground = !!active && room === active;
    const activeWasBackground = !!active && bgRoom === active;
    const activeMode = modeOverride || mode;
    if (!active) return false;
    const freshReservationRequired = activeMode === 'online' &&
      !!(options && options.requireFreshRoomReservation === true);
    if (activeMode === 'online' && options &&
        options.requireTrustedSeatAuthorization === true && !db) {
      GD.bus.emit('netwarn', '開局失敗：Firebase 尚未連線，無法完成可信座位授權交易。');
      return false;
    }
    const logFreshRoom = (stage, details = {}) => {
      if (!freshReservationRequired) return;
      console.info('[net][fresh-room]', stage, {
        roomId: String(active.roomId || ''),
        playerId: String(Net.myId || ''),
        ...details
      });
    };
    logFreshRoom('transaction-start', {
      activeRev: Number(active.rev || 0),
      activeStatus: String(active.status || ''),
      activePlayerCount: Array.isArray(active.players) ? active.players.length : -1,
      activeContainsPlayer: Array.isArray(active.players) &&
        active.players.some(player => String(player && player.id || '') === String(Net.myId))
    });
    if (activeMode === 'online' && db) {
      const ref = db.doc(`${C.ROOM_COLLECTION}/${docId(active.roomId)}`);
      // Firestore already retries optimistic transaction conflicts internally. Do not wrap
      // it in Promise.race: a timeout does not cancel the underlying transaction and can
      // create overlapping retries from the same client.
      // Firestore SDK already retries transaction conflicts internally. Keep only one
      // outer retry for a transient transport failure; nested 3x3 retries multiply
      // Commit/GetDocument traffic under the shared-room write contention.
      let lastTransactionError = null;
      const maxOuterAttempts = Math.max(1, Math.min(2, Number(options && options.maxOuterAttempts) || 2));
      const transactionMaxAttempts = Math.max(1, Math.min(2, Number(options && options.transactionMaxAttempts) || 2));
      for (let attempt = 0; attempt < maxOuterAttempts; attempt++) {
        if (lifecycleToken !== roomLifecycleToken) return false;
        try {
          const result = await db.runTransaction(async tx => {
            const snap = await tx.get(ref);
            let verifiedFreshReservation = false;
            if (options && options.requireFreshRoomReservation === true) {
              // The Worker may have rotated the trusted Root after deciding the old
              // public room was closed/stale. A stale tab can refresh updatedAt before
              // this transaction starts, so the public timestamp alone is not enough
              // to decide whether this is still the old lifecycle.
              const rootRef = db.doc(`GudongRoomSecurity/${docId(active.roomId)}`);
              const rootSnap = await tx.get(rootRef);
              const rootData = rootSnap && rootSnap.exists ? (rootSnap.data() || {}) : {};
              const uid = auth && auth.currentUser ? String(auth.currentUser.uid || '') : '';
              const activePristine = String(active.hostId || '') === String(Net.myId || '') &&
                active.status === 'waiting' && active.closed !== true &&
                Number(active.rev || 0) === 0 &&
                Array.isArray(active.players) && active.players.length === 0 &&
                (!Array.isArray(active.spectators) || active.spectators.length === 0);
              const freshChecks = {
                activePristine,
                rootExists: !!(rootSnap && rootSnap.exists),
                schemaV2: Number(rootData.schema) === 2,
                roomMatches: String(rootData.roomId || '') === String(active.roomId),
                generationPresent: String(rootData.generation || '') !== '',
                hostPlayerMatches: String(rootData.hostPlayerId || '') === String(Net.myId),
                reservationPlayerMatches: String(rootData.reservationPlayerId || '') === String(Net.myId),
                signedIn: !!uid,
                hostUidMatches: !!uid && String(rootData.hostUid || '') === uid,
                reservationUidMatches: !!uid && String(rootData.reservationUid || '') === uid,
                noActiveSeats: Number(rootData.activeSeats || 0) === 0,
                activePlayerIdsEmpty: Array.isArray(rootData.activePlayerIds) &&
                  rootData.activePlayerIds.length === 0,
                pendingSeatExists: Number(rootData.pendingSeats || 0) >= 1,
                reservationNotExpired: Number(rootData.reservationExpiresAt || 0) > Date.now()
              };
              verifiedFreshReservation = Object.values(freshChecks).every(Boolean);
              logFreshRoom('root-verification', {
                verified: verifiedFreshReservation,
                checks: freshChecks,
                rootGenerationPresent: !!String(rootData.generation || ''),
                rootActiveCount: Number(rootData.activeSeats || 0),
                rootPendingSeats: Number(rootData.pendingSeats || 0),
                activePristine,
                activeRev: Number(active.rev || 0),
                activePlayerCount: Array.isArray(active.players) ? active.players.length : -1,
                activeHostMatchesPlayer: String(active.hostId || '') === String(Net.myId || '')
              });
              if (!verifiedFreshReservation) {
                logFreshRoom('transaction-aborted', {
                  reason: activePristine ? 'root-verification-failed' : 'active-room-not-pristine'
                });
                return { aborted: true, latest: snap && snap.exists ? unpackRoom(snap.data()) : active };
              }
            }
            const base = verifiedFreshReservation ? active : getRoomTransactionBase(snap, active, activeMode, options);

            // For game-start operations, read the trusted authorization Root in
            // the same Firestore transaction as the public room. This makes a
            // concurrent seat revocation or identity change invalidate/retry the
            // start transaction instead of relying only on a prior client read.
            if (activeMode === 'online' && options && options.requireTrustedSeatAuthorization === true) {
              const security = GD.RoomSecurity;
              const trustedRootRef = db.doc(`GudongRoomSecurity/${docId(active.roomId)}`);
              const trustedRootSnap = await tx.get(trustedRootRef);
              const authority = trustedRootSnap && trustedRootSnap.exists
                ? (trustedRootSnap.data() || {})
                : null;
              const audit = security && typeof security.auditSeatAuthorization === 'function'
                ? security.auditSeatAuthorization(base, authority)
                : { ok: false, message: '可信座位授權檢查器尚未載入。' };
              const samePreflightRoster = security &&
                typeof security.isPreflightCurrent === 'function' &&
                security.isPreflightCurrent(base, options.seatAuthorizationPreflight);
              const players = Array.isArray(base && base.players) ? base.players : [];
              // Worker startRosterProjection stores object records. Reuse the
              // production canonical projection so arrays have identical shapes.
              const startProjection = security && typeof security.startPermitRosterProjection === 'function'
                ? security.startPermitRosterProjection(base) : null;
              const playerIds = startProjection ? startProjection.playerIds : [];
              const playerAuth = startProjection ? startProjection.playerAuth : [];
              const lobbyPlayers = startProjection ? startProjection.lobbyPlayers : [];
              const bindings = authority && authority.activeBindings && typeof authority.activeBindings === 'object'
                ? authority.activeBindings : {};
              const activeIds = Array.isArray(authority && authority.activePlayerIds)
                ? authority.activePlayerIds.map(String) : [];
              const uid = String(auth && auth.currentUser && auth.currentUser.uid || '');
              const permit = authority && authority.startPermit || null;
              const permitExpiry = permit && permit.expiresAt && typeof permit.expiresAt.toMillis === 'function'
                ? permit.expiresAt.toMillis()
                : (Date.parse(String(permit && permit.expiresAt || '')) || Number(permit && permit.expiresAt) || 0);
              const permitRosterMatches = !!(security &&
                typeof security.isStartPermitRosterMatch === 'function' &&
                security.isStartPermitRosterMatch(base, permit));
              const seatIndexes = players.map(player => Number(player && player.seatIndex));
              const exactlyEightHumans = players.length === 8 &&
                players.every(player => player && player.isBot !== true &&
                  String(player.seatStatus || 'active') === 'active' &&
                  Number.isInteger(Number(player.seatIndex)) &&
                  Number(player.seatIndex) >= 0 && Number(player.seatIndex) < 8 &&
                  String(player.authUid || '') !== '') &&
                new Set(playerIds).size === 8 &&
                new Set(playerAuth.map(item => item.uid)).size === 8 &&
                new Set(seatIndexes).size === 8;
              const activeSeatSetValid = Number(authority && authority.activeSeats || 0) === 8 &&
                Number(authority && authority.pendingSeats || 0) === 0 &&
                activeIds.length === 8 && new Set(activeIds).size === 8 &&
                Object.keys(bindings).length === 8 &&
                playerIds.every(id => activeIds.includes(id)) &&
                players.every(player => String(bindings[String(player.id)] || '') === String(player.authUid || ''));
              const trustedHost = !!(uid && String(authority && authority.hostUid || '') === uid &&
                String(authority && authority.hostPlayerId || '') === String(base.hostId || '') &&
                String(base.hostId || '') === String(Net.myId || '') &&
                String(permit && permit.hostUid || '') === uid &&
                String(permit && permit.hostPlayerId || '') === String(base.hostId || '') &&
                String(permit && permit.roomId || '') === String(base.roomId || ''));
              // The permit seals the actual eight-seat roster, not the entire
              // room document revision. Presence/observer heartbeats may advance
              // rev without changing any player identity or seat authorization.
              const permitMatchesRoster = !!(permit &&
                Number(permit.schema) === 1 &&
                permitExpiry > Date.now() &&
                permitRosterMatches);
              if (!trustedRootSnap || !trustedRootSnap.exists || !audit.ok || !samePreflightRoster ||
                  !exactlyEightHumans || !activeSeatSetValid || !trustedHost ||
                  !permitMatchesRoster || String(base.status || '') !== 'waiting' ||
                  authority.forcedClosed === true) {
                const startFailures = [];
                let failureCode = 'START_AUTHORIZATION_REJECTED';
                if (!trustedRootSnap || !trustedRootSnap.exists) {
                  failureCode = 'START_ROOT_MISSING';
                  startFailures.push('可信授權 Root 不存在');
                }
                if (!audit.ok) {
                  failureCode = 'START_SEAT_AUDIT_FAILED';
                  startFailures.push(String(audit && audit.message || '八位真人授權檢查未通過'));
                }
                if (!samePreflightRoster) {
                  failureCode = 'START_PREFLIGHT_ROSTER_CHANGED';
                  startFailures.push('預檢名單與交易快照不同');
                }
                if (!exactlyEightHumans) {
                  failureCode = 'START_HUMAN_SEATS_INVALID';
                  startFailures.push('交易快照不是八位有效真人、零電腦');
                }
                if (!activeSeatSetValid) {
                  failureCode = 'START_ROOT_SEAT_SET_INVALID';
                  startFailures.push('可信 Root 的啟用座位集合不完整');
                }
                if (!trustedHost) {
                  failureCode = 'START_HOST_MISMATCH';
                  startFailures.push('目前操作帳號不是可信房主');
                }
                if (!permitMatchesRoster) {
                  failureCode = 'START_PERMIT_ROSTER_MISMATCH';
                  startFailures.push('Worker 開局許可與交易快照的名單或座位授權不一致');
                }
                if (String(base.status || '') !== 'waiting') {
                  failureCode = 'START_ROOM_NOT_WAITING';
                  startFailures.push('房間已不在等待開局狀態');
                }
                if (authority && authority.forcedClosed === true) {
                  failureCode = 'START_ROOM_FORCE_CLOSED';
                  startFailures.push('房間已被安全清理關閉');
                }
                const failure = {
                  code: failureCode,
                  message: startFailures.join('；'),
                  roomId: String(base.roomId || ''),
                  roomRev: Number(base.rev || 0),
                  retryable: false
                };
                // Structured diagnostics are separate from the human-readable toast.
                // Do not auto-retry a changed roster: the host must review the new seats.
                GD.bus.emit('startfailure', failure);
                GD.bus.emit('netwarn', '開局授權檢查未通過：' + failure.message + '。請重新確認房間狀態後再試。');
                logFreshRoom('start-seat-authorization-blocked', {
                  ...failure,
                  trustedRootExists: !!(trustedRootSnap && trustedRootSnap.exists),
                  auditPassed: !!audit.ok,
                  rosterUnchanged: !!samePreflightRoster,
                  exactlyEightHumans,
                  activeSeatSetValid,
                  trustedHost,
                  permitMatchesRoster,
                  humanCount: playerAuth.length,
                  reason: String(audit && audit.message || 'eight-human Worker permit or current roster check failed')
                });
                return { aborted: true, latest: base };
              }
            }

            const draft = clone(base);
            let ok = false;
            try { ok = fn(draft); } catch (e) {
              if (throwFinalError && !e.code) throw e;
              console.error('[act]', e);
              logFreshRoom('join-callback-threw', {
                errorName: String(e && e.name || 'Error'),
                errorMessage: String(e && e.message || e || '').slice(0, 240)
              });
            }
            if (!ok) {
              if (activeMode === 'online' && options && options.requireTrustedSeatAuthorization === true) {
                const failure = {
                  code: 'START_TRANSACTION_CONDITION_FAILED',
                  message: '交易中的八人座位條件或遊戲狀態不符合開局要求。',
                  roomId: String(base.roomId || ''),
                  roomRev: Number(base.rev || 0),
                  retryable: false
                };
                GD.bus.emit('startfailure', failure);
                GD.bus.emit('netwarn', '開局未完成：' + failure.message);
              }
              logFreshRoom('transaction-aborted', {
                reason: 'join-callback-returned-false',
                baseRev: Number(base.rev || 0),
                basePlayerCount: Array.isArray(base.players) ? base.players.length : -1,
                draftPlayerCount: Array.isArray(draft.players) ? draft.players.length : -1,
                draftContainsPlayer: Array.isArray(draft.players) &&
                  draft.players.some(player => String(player && player.id || '') === String(Net.myId))
              });
              return { aborted: true, latest: base };
            }
            logFreshRoom('join-callback-complete', {
              baseRev: Number(base.rev || 0),
              draftPlayerCount: Array.isArray(draft.players) ? draft.players.length : -1,
              draftContainsPlayer: Array.isArray(draft.players) &&
                draft.players.some(player => String(player && player.id || '') === String(Net.myId)),
              draftHostMatchesPlayer: String(draft.hostId || '') === String(Net.myId)
            });
            if (activeMode === 'online' && Array.isArray(draft.spectators)) {
              draft.spectators = normalizeSpectatorPresence(draft.spectators);
            }
            draft.rev = (base.rev || 0) + 1;
            draft.updatedAt = Date.now();
            const clean = clone(draft);
            const packed = packRoom(clean);
            if (snap && snap.exists) {
              // Worker owns lastActivityAt and refreshes it independently in
              // /v1/room/presence. A full-document client set can replay the
              // transaction's older timestamp after that server write and be
              // rejected by roomServerFieldsUnchanged() (Rules line 703).
              // Preserve the live server value by excluding it from updates.
              delete packed.lastActivityAt;
              tx.update(ref, packed);
            } else {
              tx.set(ref, packed);
            }
            return { aborted: false, clean };
          // Keep SDK-level retries bounded. A 429/resource-exhausted response is not
          // a useful conflict retry; ten internal attempts can amplify quota pressure.
          }, { maxAttempts: transactionMaxAttempts });

          if (!result || result.aborted) {
            logFreshRoom('transaction-result', {
              committed: false,
              reason: 'transaction-aborted',
              latestRev: Number(result && result.latest && result.latest.rev || 0)
            });
            if (lifecycleToken === roomLifecycleToken &&
                ((activeWasForeground && room === active) || (activeWasBackground && bgRoom === active)) &&
                result && result.latest && (result.latest.rev || 0) > (active.rev || 0)) {
              Net.commit(result.latest);
            } else if (lifecycleToken !== roomLifecycleToken) {
              logFreshRoom('local-result-discarded', { reason: 'room-lifecycle-changed' });
            }
            return false;
          }
          logFreshRoom('transaction-result', {
            committed: true,
            rev: Number(result.clean && result.clean.rev || 0),
            playerCount: Array.isArray(result.clean && result.clean.players) ? result.clean.players.length : -1,
            containsPlayer: Array.isArray(result.clean && result.clean.players) &&
              result.clean.players.some(player => String(player && player.id || '') === String(Net.myId)),
            hostMatchesPlayer: String(result.clean && result.clean.hostId || '') === String(Net.myId)
          });
          const mayPublishResult = lifecycleToken === roomLifecycleToken &&
            (freshReservationRequired ||
              (activeWasForeground && room === active) ||
              (activeWasBackground && bgRoom === active));
          if (mayPublishResult) {
            Net.commit(result.clean);
          } else {
            logFreshRoom('local-result-discarded', {
              reason: lifecycleToken !== roomLifecycleToken
                ? 'room-lifecycle-changed'
                : 'active-room-replaced',
              activeWasForeground,
              activeWasBackground
            });
          }
          return true;
        } catch (e) {
          lastTransactionError = e;
          logFreshRoom('transaction-error', {
            code: String(e && e.code || ''),
            message: String(e && e.message || e || '').slice(0, 240),
            finalFirestoreError: isFinalFirestoreError(e)
          });
          if (isFinalFirestoreError(e)) {
            const info = FirestoreRetry ? FirestoreRetry.classify(e) : {
              code: String(e && (e.code || e.message) || 'unknown'), retryable: false
            };
            console.warn('[net] 遠端交易遇到不可重試錯誤：', info.code);
            const message = info.code === 'permission-denied'
              ? 'Firestore 權限遭拒（permission-denied）；已停止自動重試並解除本次操作鎖，請修正 Rules／座位授權後手動重試。'
              : info.code === 'resource-exhausted'
                ? 'Firestore 額度或頻率限制（resource-exhausted）；已停止自動重試並解除本次操作鎖，請待額度恢復後手動重試。'
                : `Firestore 操作不可重試（${info.code}）；已停止自動重試並解除本次操作鎖，請檢查狀態後手動重試。`;
            if (room) GD.bus.emit('netwarn', message);
            if (throwFinalError) throw e;
            return false;
          }
          if (lifecycleToken !== roomLifecycleToken) {
            console.info('[net] transaction retry cancelled after room lifecycle changed');
            break;
          }
          console.warn(`[net] 遠端交易重試 (${attempt + 1}/${maxOuterAttempts})：`, e && e.message);
          if (attempt < maxOuterAttempts - 1) await sleep(300 * (attempt + 1) + Math.random() * 250);
        }
      }
      if (lifecycleToken !== roomLifecycleToken) return false;
      if (room) GD.bus.emit('netwarn', '網路延遲過高，請再點擊一次確認動作');
      if (throwFinalError && lastTransactionError) throw lastTransactionError;
      return false;
    }

    const draft = clone(active);
    let ok = false;
    try { ok = fn(draft); } catch (e) {
      if (throwFinalError) throw e;
      console.error('[act]', e);
    }
    if (!ok) return false;
    draft.rev = (active.rev || 0) + 1;
    draft.updatedAt = Date.now();
    if (lifecycleToken === roomLifecycleToken &&
        ((activeWasForeground && room === active) || (activeWasBackground && bgRoom === active))) {
      Net.commit(draft);
    } else {
      logFreshRoom('local-result-discarded', {
        reason: lifecycleToken !== roomLifecycleToken ? 'room-lifecycle-changed' : 'active-room-replaced',
        activeWasForeground,
        activeWasBackground
      });
    }
    return true;
  }

  function stopSpectatorHeartbeat() {
    if (spectatorHeartbeatTimer) clearInterval(spectatorHeartbeatTimer);
    spectatorHeartbeatTimer = null;
  }

  function startSpectatorHeartbeat() {
    stopSpectatorHeartbeat();
    const active = room;
    if (!active || mode !== 'online') return;
    const observerId = isSpectatorSeat(active, Net.myId) ? String(Net.myId || '') : '';
    const uid = auth && auth.currentUser ? String(auth.currentUser.uid || '') : '';
    spectatorHeartbeatTimer = setInterval(() => {
      const current = room;
      if (!current || String(current.roomId) !== String(active.roomId)) { stopSpectatorHeartbeat(); return; }
      Net.act(draft => {
        const now = Date.now();
        const before = Array.isArray(draft.spectators) ? draft.spectators : [];
        const seenObserverIds = new Set();
        draft.spectators = before.filter(spec => {
          if (!spec) return false;
          // Lobby wanderers are not live observer sessions and have their own
          // lifecycle: they disappear when that identity rejoins the room.
          if (spec.lobbyWander === true) return true;
          const id = String(spec.id || '');
          if (!id || seenObserverIds.has(id)) return false;
          seenObserverIds.add(id);
          const seen = Number(spec.lastSeen || 0);
          // Legacy observer rows without a heartbeat are stale, not immortal.
          return (seen > 0 && now - seen <= SPECTATOR_EXPIRE_MS) || id === observerId;
        });
        const own = observerId ? draft.spectators.find(spec => String(spec.id || '') === observerId) : null;
        if (own) { own.uid = uid; own.lastSeen = now; }
        return draft.spectators.length !== before.length || !!own;
      }).catch(error => console.warn('[net] 觀戰 presence 回收/心跳失敗', error && error.message || error));
    }, SPECTATOR_HEARTBEAT_MS);
  }

  function subscribe(key) {
    stopRoundVoteSubscription();
    const roomListenerKey = String(key);
    const priorTimer = roomSubscriptionRetryTimers.get(roomListenerKey);
    if (priorTimer) clearTimeout(priorTimer);
    roomSubscriptionRetryTimers.delete(roomListenerKey);
    roomSubscriptionRetryAttempts.delete(roomListenerKey);
    roomSubscriptionPermanentFailures.delete(roomListenerKey);
    if (unsub) { try { unsub(); } catch (_) {} unsub = null; }
    const subscriptionLifecycleToken = roomLifecycleToken;
    let resolveInitial, rejectInitial, initialSettled = false;
    const initialSnapshot = new Promise((resolve, reject) => {
      resolveInitial = resolve;
      rejectInitial = reject;
    });
    const attachRoomListener = () => {
      if (subscriptionLifecycleToken !== roomLifecycleToken || roomSubscriptionPermanentFailures.has(roomListenerKey)) return;
      let listener = null;
      listener = db.doc(`${C.ROOM_COLLECTION}/${key}`).onSnapshot(snap => {
      if (subscriptionLifecycleToken !== roomLifecycleToken) return;
      const active = room || bgRoom;
      if (!snap.exists || !active) return;
      const raw = snap.data();
      
      const remote = unpackRoom(raw);
      if (!initialSettled && (!snap.metadata || snap.metadata.fromCache !== true)) {
        initialSettled = true;
        resolveInitial(remote);
      }
      // A public room snapshot is only a trigger, never authority. If our own
      // seat disappears/becomes vacant, ask the Worker to verify the trusted
      // Seat/UID/Root binding before changing this client to spectator.
      if (mode === 'online' && active && !isSpectatorSeat(active, Net.myId) &&
          GD.RoomSecurity && typeof GD.RoomSecurity.checkClientSession === 'function') {
        const own = (active.players || []).find(player => player && !player.isBot &&
          String(player.id || '') === String(Net.myId || '') && player.seatStatus !== 'vacant');
        const uid = auth && auth.currentUser ? String(auth.currentUser.uid || '') : '';
        const sameUidRemote = uid && (remote.players || []).some(player =>
          player && !player.isBot && player.seatStatus !== 'vacant' && String(player.authUid || '') === uid);
        const remoteOwn = (remote.players || []).find(player => player &&
          String(player.id || '') === String(Net.myId || ''));
        const explicitlyVacated = !!(remoteOwn && String(remoteOwn.seatStatus || '') === 'vacant');
        const seatChanged = !!(own && (
          explicitlyVacated ||
          (!sameUidRemote && (!remoteOwn ||
            (remoteOwn.authUid && uid && String(remoteOwn.authUid) !== uid)))
        ));
        if (seatChanged && !sessionStatusChecks.has(String(active.roomId))) {
          const roomId = String(active.roomId);
          const check = GD.RoomSecurity.checkClientSession(active).then(status => {
            if (String((room || bgRoom) && (room || bgRoom).roomId || '') !== roomId) return;
            if (status && (status.state === 'revoked' || status.state === 'superseded')) {
              Net.demoteToSpectator(status.state === 'superseded'
                ? '此分頁已被同帳號的較新工作階段取代。'
                : '原座位已被房主撤銷或接手，已切換為唯讀觀戰。');
            }
          }).catch(error => {
            // Fail closed: never demote on a timeout, permission error or stale snapshot.
            GD.bus.emit('netwarn', '座位狀態正在重新確認，暫不降級觀戰。診斷碼：SESSION_STATUS_CHECK_FAILED');
            console.warn('[net] session status check failed', error && (error.code || error.message) || error);
          }).finally(() => sessionStatusChecks.delete(roomId));
          sessionStatusChecks.set(roomId, check);
        }
      }
      const remoteStatus = String(remote.status || '');
      const remoteIsActiveGame = !['waiting', 'gameover'].includes(remoteStatus);
      if (remote.closed === true && remoteIsActiveGame) {
        // Legacy clients could leave a stale closed flag on an active game.
        // Never discard an in-progress match or its local state because of it.
        remote.closed = false;
        if (Number(remote.rev || 0) > Number(active.rev || 0)) Net.commit(remote);
        void Net.actOnRoom(active, draft => {
          if (['waiting', 'gameover'].includes(String(draft.status || '')) || draft.closed !== true) return false;
          draft.closed = false;
          return true;
        }, mode).catch(error => console.warn('[net] active-room closed flag repair failed', error));
        return;
      }
      if (remote.closed === true && isClosedOrStaleRoom(remote)) {
        const closedRoomId = String(remote.roomId || active.roomId);
        const wasForeground = !!(room && String(room.roomId) === closedRoomId);

        // A cloud-closed room is authoritative: discard its local cache and
        // both foreground/background runtime copies before notifying the UI.
        GD.store.remove(C.STORAGE.room + closedRoomId);
        if (room && String(room.roomId) === closedRoomId) room = null;
        if (bgRoom && String(bgRoom.roomId) === closedRoomId) bgRoom = null;
        if (unsub) {
          const stop = unsub;
          unsub = null;
          try { stop(); } catch (_) {}
        }
        stopRoundVoteSubscription();
        if (GD.Driver && GD.Driver.reset) GD.Driver.reset();

        if (wasForeground) GD.bus.emit('closed');
        return;
      }
      const progressChanged = JSON.stringify(remote.voteProgress || null) !== JSON.stringify(active.voteProgress || null);
      if ((remote.rev || 0) > (active.rev || 0) || remote.gameId !== active.gameId || progressChanged) {
        Net.commit(remote);
      } else {
        applyCachedRoundVotes(active);
        syncRoundVoteSubscription(active);
      }
      }, err => {
        if (unsub === listener) unsub = null;
        const info = FirestoreRetry ? FirestoreRetry.classify(err) : {
          code: String(err && (err.code || err.message) || 'unknown'), retryable: false
        };
        if (!info.retryable) {
          roomSubscriptionPermanentFailures.add(roomListenerKey);
          if (!initialSettled) { initialSettled = true; rejectInitial(err); }
          GD.bus.emit('netwarn', `房間即時同步遭 Firestore 拒絕（${info.code}），已停止重試；房間資料保留，可重新加入後手動再試。`);
          return;
        }
        if (roomSubscriptionRetryTimers.has(roomListenerKey)) return;
        const attempts = (roomSubscriptionRetryAttempts.get(roomListenerKey) || 0) + 1;
        if (attempts > 3) {
          roomSubscriptionPermanentFailures.add(roomListenerKey);
          if (!initialSettled) { initialSettled = true; rejectInitial(err); }
          GD.bus.emit('netwarn', '房間即時同步暫時失敗已達重試上限；房間資料保留，可重新加入後手動再試。');
          return;
        }
        roomSubscriptionRetryAttempts.set(roomListenerKey, attempts);
        const delay = FirestoreRetry ? FirestoreRetry.retryDelay(attempts, 700, 5000) : 700 * attempts;
        roomSubscriptionRetryTimers.set(roomListenerKey, setTimeout(() => {
          roomSubscriptionRetryTimers.delete(roomListenerKey);
          const latest = room || bgRoom;
          if (subscriptionLifecycleToken === roomLifecycleToken && latest &&
              String(latest.roomId || '') === String(key).replace(C.ROOM_PREFIX, '') &&
              !roomSubscriptionPermanentFailures.has(roomListenerKey)) attachRoomListener();
        }, delay));
        if (initialSettled) GD.bus.emit('netwarn', `房間即時同步暫時中斷（${info.code}），將有限退避重連。`);
      });
      unsub = listener;
    };
    attachRoomListener();
    syncRoundVoteSubscription(room || bgRoom);
    return initialSnapshot;
  }

  if (typeof root.addEventListener === 'function') {
    root.addEventListener('pagehide', () => {
      const active = room;
      if (active && isSpectatorSeat(active, Net.myId)) {
        // Best effort only; heartbeat expiry is the reliable fallback.
        Net.leave(true).catch(error => console.warn('[net] pagehide spectator cleanup failed', error));
      }
    });
  }

  GD.Net = Net;

  if (typeof module !== 'undefined' && module.exports) module.exports = GD.Net;
})(typeof window !== 'undefined' ? window : global);
