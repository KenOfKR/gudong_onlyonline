/* ============================================================================
 * js/net.js — 房間存取、同步與大廳清理（嚴格事務隔離與殭屍主機防禦版）
 * ========================================================================== */
(function (root) {
  'use strict';
  const GD = root.GD || (root.GD = {});
  const { U, Engine } = GD;
  const C = GD.CONFIG;
  const FirestoreRetry = GD.FirestoreRetry || null;

  let db = null, auth = null, unsub = null;
  let room = null, bgRoom = null, mode = 'solo';
  let chain = Promise.resolve();
  // 離開進行中賽局時先完成座位接管交易；重新加入前等待，避免立即回房時讀到舊快照。
  let pendingSeatTakeover = Promise.resolve();

  const clone = o => JSON.parse(JSON.stringify(o));
  const docId = code => C.ROOM_PREFIX + code;
  const sleep = ms => new Promise(res => setTimeout(res, ms));
  // v10.11.12: errors that cannot be fixed by sending the same request again.
  // Retrying them only burns Firestore quota (rules-denied and over-quota
  // requests can still be counted) and delays the player's real error message.
  function isFinalFirestoreError(error) {
    if (FirestoreRetry) return !FirestoreRetry.classify(error).retryable;
    const code = String(error && (error.code || error.message) || '').toLowerCase();
    return ['permission-denied','missing or insufficient permissions','resource-exhausted','quota',
      'unauthenticated','invalid-argument','not-found','failed-precondition','already-exists'].some(token => code.includes(token));
  }

  const withTimeout = (promise, ms) => {
    let timer = null;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })
    ]).finally(() => { if (timer) clearTimeout(timer); });
  };

  // A spectator is deliberately not a player identity. Keep this predicate
  // based on the room's two authoritative lists so it also works after sync.
  function isSpectatorSeat(target, playerId = Net.myId) {
    const id = String(playerId || '');
    if (!target || !id) return false;
    const isPlayer = (target.players || []).some(player => player && String(player.id) === id);
    return !isPlayer && (target.spectators || []).some(spectator => spectator && String(spectator.id) === id);
  }

  function waitForAuth(timeoutMs = 9000) {
    if (auth && auth.currentUser) return Promise.resolve(auth.currentUser);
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
  }

  // Online beast ballots are stored as one immutable receipt per player/round.
  // This removes the eight-player write hotspot on the shared room document.
  let unsubRoundVotes = null, watchedRoundVoteKey = null;
  const roundVoteCache = new Map();
  const roundCommitmentCache = new Map();
  const personVoteCache = new Map();
  const personCommitmentCache = new Map();
  const voteProgressPublicationState = new Map();
  // Each signed-in human restores only their own private receipt after a page
  // reload. Aggregate progress never identifies voters or exposes ballot data.
  const ownVoteRestoreState = new Map();
  const ownVoteRestoreInFlight = new Map();
  const voteFinalizeInFlight = new Set();
  const voteFinalizeAttempts = new Map();
  const voteSealInFlight = new Set();
  const voteSealAttempts = new Map();
  const voteSealPermanentFailures = new Set();
  const personVoteSealInFlight = new Set();
  const personVoteSealAttempts = new Map();
  const personVoteSealPermanentFailures = new Set();
  const personVoteFinalizeInFlight = new Set();
  const personVoteFinalizeAttempts = new Map();
  const voteSubscriptionRetryAttempts = new Map();
  const voteSubscriptionRetryTimers = new Map();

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
  // document publishes voteSealRound after all human markers are present.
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
    if (!force && ['submitted', 'none', 'error'].includes(previousState)) return previousState;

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

    voteProgressPublicationState.set(key, signature);
    target.voteProgress = progress;
    // Re-render the coordinator immediately; other clients receive the same
    // count-only field through the normal room snapshot listener.
    Net.persistLocal();
    GD.bus.emit('room', target);
    db.doc(`${C.ROOM_COLLECTION}/${docId(target.roomId)}`).update({ voteProgress: progress }).catch(error => {
      if (voteProgressPublicationState.get(key) === signature) voteProgressPublicationState.delete(key);
      console.warn('[vote-progress] aggregate publication failed', error && (error.code || error.message) || error);
    });
    return true;
  }

  async function writeImmutableVoteDoc(ref, payload, matchesExisting, label) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await db.runTransaction(async tx => {
          const snap = await tx.get(ref);
          if (snap.exists) {
            const previous = snap.data() || {};
            return matchesExisting(previous)
              ? { ok: true, duplicate: true }
              : { ok: false, reason: `本輪已存在不同的${label}紀錄；請勿重複送出。` };
          }
          tx.set(ref, payload);
          return { ok: true, duplicate: false };
        }, { maxAttempts: 8 });
        if (!result || !result.ok) return { ok: false, reason: result && result.reason || `伺服器沒有接受${label}。` };
        return { ok: true, duplicate: !!result.duplicate };
      } catch (error) {
        lastError = error;
        const code = String(error && (error.code || error.message) || '').toLowerCase();
        const retryable = ['aborted', 'unavailable', 'deadline-exceeded', 'internal', 'unknown', 'timeout'].some(token => code.includes(token));
        if (!retryable || attempt >= 2) break;
        await sleep(250 * (attempt + 1) + Math.floor(Math.random() * 200));
      }
    }
    console.error(`[vote-submit] ${label} write failed`, lastError);
    return { ok: false, error: lastError };
  }

  async function writeRoundBallotReceipt(active, rd, receipt, ref) {
    const roomRef = db.doc(`${C.ROOM_COLLECTION}/${docId(active.roomId)}`);
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await db.runTransaction(async tx => {
          // Read the parent seal in the same transaction as the receipt. If the
          // coordinator seals concurrently, Firestore retries and this update
          // is rejected after observing the seal.
          const sealRef = roundSealRef(active, rd);
          const [roomSnap, receiptSnap, sealSnap] = await Promise.all([tx.get(roomRef), tx.get(ref), tx.get(sealRef)]);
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
            // Preserve legacy behavior: an initial zero-chip abstention can be
            // replaced until the round seal commits; a positive ballot is final.
            tx.set(ref, receipt);
            return { ok: true, duplicate: false, replacedAbstention: true };
          }
          tx.set(ref, receipt);
          return { ok: true, duplicate: false };
        }, { maxAttempts: 8 });
        if (!result || !result.ok) return { ok: false, reason: result && result.reason || '伺服器沒有接受投票。' };
        return { ok: true, duplicate: !!result.duplicate, replacedAbstention: !!result.replacedAbstention };
      } catch (error) {
        lastError = error;
        const code = String(error && (error.code || error.message) || '').toLowerCase();
        const retryable = ['aborted', 'unavailable', 'deadline-exceeded', 'internal', 'unknown', 'timeout'].some(token => code.includes(token));
        if (!retryable || attempt >= 2) break;
        await sleep(250 * (attempt + 1) + Math.floor(Math.random() * 200));
      }
    }
    console.error('[vote-submit] receipt write failed', lastError);
    return { ok: false, error: lastError };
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

/* ============================================================================
 * js/net.js — 房間存取、同步與大廳清理（嚴格事務隔離與殭屍主機防禦版）
 * ========================================================================== */
(function (root) {
  'use strict';
  const GD = root.GD || (root.GD = {});
  const { U, Engine } = GD;
  const C = GD.CONFIG;
  const FirestoreRetry = GD.FirestoreRetry || null;

  let db = null, auth = null, unsub = null;
  let room = null, bgRoom = null, mode = 'solo';
  let chain = Promise.resolve();
  // 離開進行中賽局時先完成座位接管交易；重新加入前等待，避免立即回房時讀到舊快照。
  let pendingSeatTakeover = Promise.resolve();

  const clone = o => JSON.parse(JSON.stringify(o));
  const docId = code => C.ROOM_PREFIX + code;
  const sleep = ms => new Promise(res => setTimeout(res, ms));
  // v10.11.12: errors that cannot be fixed by sending the same request again.
  // Retrying them only burns Firestore quota (rules-denied and over-quota
  // requests can still be counted) and delays the player's real error message.
  function isFinalFirestoreError(error) {
    if (FirestoreRetry) return !FirestoreRetry.classify(error).retryable;
    const code = String(error && (error.code || error.message) || '').toLowerCase();
    return ['permission-denied','missing or insufficient permissions','resource-exhausted','quota',
      'unauthenticated','invalid-argument','not-found','failed-precondition','already-exists'].some(token => code.includes(token));
  }

  const withTimeout = (promise, ms) => {
    let timer = null;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })
    ]).finally(() => { if (timer) clearTimeout(timer); });
  };

  // A spectator is deliberately not a player identity. Keep this predicate
  // based on the room's two authoritative lists so it also works after sync.
  function isSpectatorSeat(target, playerId = Net.myId) {
    const id = String(playerId || '');
    if (!target || !id) return false;
    const isPlayer = (target.players || []).some(player => player && String(player.id) === id);
    return !isPlayer && (target.spectators || []).some(spectator => spectator && String(spectator.id) === id);
  }

  function waitForAuth(timeoutMs = 9000) {
    if (auth && auth.currentUser) return Promise.resolve(auth.currentUser);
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
  }

  // Online beast ballots are stored as one immutable receipt per player/round.
  // This removes the eight-player write hotspot on the shared room document.
  let unsubRoundVotes = null, watchedRoundVoteKey = null;
  const roundVoteCache = new Map();
  const roundCommitmentCache = new Map();
  const personVoteCache = new Map();
  const personCommitmentCache = new Map();
  const voteProgressPublicationState = new Map();
  // Each signed-in human restores only their own private receipt after a page
  // reload. Aggregate progress never identifies voters or exposes ballot data.
  const ownVoteRestoreState = new Map();
  const ownVoteRestoreInFlight = new Map();
  const voteFinalizeInFlight = new Set();
  const voteFinalizeAttempts = new Map();
  const voteSealInFlight = new Set();
  const voteSealAttempts = new Map();
  const voteSealPermanentFailures = new Set();
  const personVoteSealInFlight = new Set();
  const personVoteSealAttempts = new Map();
  const personVoteSealPermanentFailures = new Set();
  const personVoteFinalizeInFlight = new Set();
  const personVoteFinalizeAttempts = new Map();
  const voteSubscriptionRetryAttempts = new Map();
  const voteSubscriptionRetryTimers = new Map();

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
  // document publishes voteSealRound after all human markers are present.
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
    if (!force && ['submitted', 'none', 'error'].includes(previousState)) return previousState;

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

    voteProgressPublicationState.set(key, signature);
    target.voteProgress = progress;
    // Re-render the coordinator immediately; other clients receive the same
    // count-only field through the normal room snapshot listener.
    Net.persistLocal();
    GD.bus.emit('room', target);
    db.doc(`${C.ROOM_COLLECTION}/${docId(target.roomId)}`).update({ voteProgress: progress }).catch(error => {
      if (voteProgressPublicationState.get(key) === signature) voteProgressPublicationState.delete(key);
      console.warn('[vote-progress] aggregate publication failed', error && (error.code || error.message) || error);
    });
    return true;
  }

  async function writeImmutableVoteDoc(ref, payload, matchesExisting, label) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await db.runTransaction(async tx => {
          const snap = await tx.get(ref);
          if (snap.exists) {
            const previous = snap.data() || {};
            return matchesExisting(previous)
              ? { ok: true, duplicate: true }
              : { ok: false, reason: `本輪已存在不同的${label}紀錄；請勿重複送出。` };
          }
          tx.set(ref, payload);
          return { ok: true, duplicate: false };
        }, { maxAttempts: 8 });
        if (!result || !result.ok) return { ok: false, reason: result && result.reason || `伺服器沒有接受${label}。` };
        return { ok: true, duplicate: !!result.duplicate };
      } catch (error) {
        lastError = error;
        const code = String(error && (error.code || error.message) || '').toLowerCase();
        const retryable = ['aborted', 'unavailable', 'deadline-exceeded', 'internal', 'unknown', 'timeout'].some(token => code.includes(token));
        if (!retryable || attempt >= 2) break;
        await sleep(250 * (attempt + 1) + Math.floor(Math.random() * 200));
      }
    }
    console.error(`[vote-submit] ${label} write failed`, lastError);
    return { ok: false, error: lastError };
  }

  async function writeRoundBallotReceipt(active, rd, receipt, ref) {
    const roomRef = db.doc(`${C.ROOM_COLLECTION}/${docId(active.roomId)}`);
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await db.runTransaction(async tx => {
          // Read the parent seal in the same transaction as the receipt. If the
          // coordinator seals concurrently, Firestore retries and this update
          // is rejected after observing the seal.
          const sealRef = roundSealRef(active, rd);
          const [roomSnap, receiptSnap, sealSnap] = await Promise.all([tx.get(roomRef), tx.get(ref), tx.get(sealRef)]);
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
            // Preserve legacy behavior: an initial zero-chip abstention can be
            // replaced until the round seal commits; a positive ballot is final.
            tx.set(ref, receipt);
            return { ok: true, duplicate: false, replacedAbstention: true };
          }
          tx.set(ref, receipt);
          return { ok: true, duplicate: false };
        }, { maxAttempts: 8 });
        if (!result || !result.ok) return { ok: false, reason: result && result.reason || '伺服器沒有接受投票。' };
        return { ok: true, duplicate: !!result.duplicate, replacedAbstention: !!result.replacedAbstention };
      } catch (error) {
        lastError = error;
        const code = String(error && (error.code || error.message) || '').toLowerCase();
        const retryable = ['aborted', 'unavailable', 'deadline-exceeded', 'internal', 'unknown', 'timeout'].some(token => code.includes(token));
        if (!retryable || attempt >= 2) break;
        await sleep(250 * (attempt + 1) + Math.floor(Math.random() * 200));
      }
    }
    console.error('[vote-submit] receipt write failed', lastError);
    return { ok: false, error: lastError };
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

  function sealRoundVotes(

  function maybeFinalizeRoundVotes(target, receipts) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!currentUid || !target || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target))) return;
    if (!target || target.status !== 'voting' || !Array.isArray(target.players) || target.players.length !== 8) return;
    const rd = target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd || rd.voteResults || !GD.RoomSecurity || !GD.RoomSecurity.isBeastSealed(target, rd.roundNum)) return;
    const cache = receipts || roundVoteCache.get(roundVoteKey(target, rd)) || {};
    // Every human ballot must have been fetched from the sealed receipt query.
    // Bot ballots remain in the regular room transaction, as before.
    const allReady = target.players.every(player => player && (player.isBot
      ? !!(rd.votes && rd.votes[player.id] !== undefined)
      : !!cache[player.id]));
    if (!allReady) return;

    const key = `${target.roomId}|${target.gameId}|${rd.roundNum}`;
    if (voteFinalizeInFlight.has(key)) return;
    voteFinalizeInFlight.add(key);
    const capturedReceipts = clone(cache);
    const expectedGameId = target.gameId;
    const expectedRoundNum = rd.roundNum;

    Net.actOnRoom(target, draft => {
      if (draft.gameId !== expectedGameId || draft.status !== 'voting' || Number(draft.voteSealRound) !== Number(expectedRoundNum)) return false;
      const current = draft.rounds && draft.rounds[draft.currentRoundIdx];
      if (!current || Number(current.roundNum) !== Number(expectedRoundNum) || current.voteResults) return false;
      for (const player of draft.players || []) {
        if (current.votes && current.votes[player.id] !== undefined) continue;
        if (player.isBot) return false;
        const receipt = capturedReceipts[player.id];
        if (!receipt || receipt.gameId !== expectedGameId || Number(receipt.roundNum) !== Number(expectedRoundNum)) return false;
        if (!Engine.vote(draft, player.id, receipt.ballot || {})) {
          console.error('[vote-finalize] receipt rejected', { playerId: player.id, roundNum: expectedRoundNum });
          return false;
        }
      }
      return !!current.voteResults;
    }).then(ok => {
      if (ok) voteFinalizeAttempts.delete(key);
      else {
        const latest = room || bgRoom;
        const latestRound = latest && latest.rounds && latest.rounds[latest.currentRoundIdx];
        if (latest && latest.gameId === expectedGameId && latestRound && Number(latestRound.roundNum) === Number(expectedRoundNum) && !latestRound.voteResults) {
          GD.bus.emit('netwarn', '封票後仍在確認八份票單；請不要重複投票。');
        }
      }
    }).catch(error => {
      console.error('[vote-finalize] failed', error);
      GD.bus.emit('netwarn', '投票已封存，但開票同步遇到網路問題，系統會保留票據並重試。');
    }).finally(() => {
      voteFinalizeInFlight.delete(key);
      const latest = room || bgRoom;
      const latestRound = latest && latest.rounds && latest.rounds[latest.currentRoundIdx];
      if (latest && latest.gameId === expectedGameId && latest.status === 'voting' && latestRound &&
          Number(latestRound.roundNum) === Number(expectedRoundNum) && !latestRound.voteResults) {
        const attempts = (voteFinalizeAttempts.get(key) || 0) + 1;
        voteFinalizeAttempts.set(key, attempts);
        if (attempts <= 5) setTimeout(() => maybeFinalizeRoundVotes(latest, roundVoteCache.get(roundVoteKey(latest, latestRound)) || capturedReceipts), 800 * attempts);
      }
    });
  }

  function scheduleVoteSubscriptionRetry(target, phase, error) {
    if (!target || !target.roomId || !target.gameId) return;
    if (error && isFinalFirestoreError(error)) {
      GD.bus.emit('netwarn', '投票資料讀取被 Firestore 拒絕（權限或額度），已停止自動重試；請稍後重新整理頁面。');
      return;
    }
    const key = [target.roomId, target.gameId, phase, Number(target.currentRoundIdx) || 0].join('|');
    if (voteSubscriptionRetryTimers.has(key)) return;
    const attempts = (voteSubscriptionRetryAttempts.get(key) || 0) + 1;
    if (attempts > 8) {
      GD.bus.emit('netwarn', '投票資料同步連續失敗，已停止自動重試；請重新整理頁面。');
      return;
    }
    voteSubscriptionRetryAttempts.set(key, attempts);
    const delay = Math.min(15000, 500 * Math.pow(2, Math.min(attempts - 1, 5)));
    const timer = setTimeout(() => {
      voteSubscriptionRetryTimers.delete(key);
      const latest = room || bgRoom;
      const expectedStatus = phase === 'person' ? 'person_voting' : 'voting';
      if (!latest || latest.roomId !== target.roomId || latest.gameId !== target.gameId || latest.status !== expectedStatus || Number(latest.currentRoundIdx) !== Number(target.currentRoundIdx)) return;
      if (phase === 'beast') {
        const rd = latest.rounds && latest.rounds[latest.currentRoundIdx];
        if (!rd || rd.voteResults) return;
      }
      const recover = GD.RoomSecurity && typeof GD.RoomSecurity.ensureTrustedSeals === 'function'
        ? GD.RoomSecurity.ensureTrustedSeals(latest) : Promise.resolve(false);
      Promise.resolve(recover).catch(error => console.warn('[vote-retry] trusted seal recovery failed', error && error.message || error))
        .finally(() => syncRoundVoteSubscription(latest));
    }, delay);
    voteSubscriptionRetryTimers.set(key, timer);
  }

  function syncRoundVoteSubscription(target = room || bgRoom) {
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
    if (!db || mode !== 'online' || !target || !currentUid || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target)) || target.status !== 'voting') {
      stopRoundVoteSubscription();
      return;
    }
    const rd = target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd || rd.voteResults) { stopRoundVoteSubscription(); return; }
    const sealed = !!(GD.RoomSecurity && GD.RoomSecurity.isBeastSealed(target, rd.roundNum));
    const key = `${roundVoteKey(target, rd)}|${sealed ? 'sealed-receipts' : 'commitment-markers'}`;
    if (key === watchedRoundVoteKey) {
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
    watchedRoundVoteKey = key;
    const collection = sealed
      ? roundVoteCollection(target, rd).where('gameId', '==', target.gameId).where('roundNum', '==', Number(rd.roundNum))
      : roundVoteCommitmentCollection(target, rd).where('gameId', '==', target.gameId).where('roundNum', '==', Number(rd.roundNum));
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
        GD.bus.emit('netwarn', '投票票據同步暫時中斷；系統會自動重試，票據會保留。');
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

/* ============================================================================
 * js/net.js — 房間存取、同步與大廳清理（嚴格事務隔離與殭屍主機防禦版）
 * ========================================================================== */
(function (root) {
  'use strict';
  const GD = root.GD || (root.GD = {});
  const { U, Engine } = GD;
  const C = GD.CONFIG;
  const FirestoreRetry = GD.FirestoreRetry || null;

  let db = null, auth = null, unsub = null;
  let room = null, bgRoom = null, mode = 'solo';
  let chain = Promise.resolve();
  // 離開進行中賽局時先完成座位接管交易；重新加入前等待，避免立即回房時讀到舊快照。
  let pendingSeatTakeover = Promise.resolve();

  const clone = o => JSON.parse(JSON.stringify(o));
  const docId = code => C.ROOM_PREFIX + code;
  const sleep = ms => new Promise(res => setTimeout(res, ms));
  // v10.11.12: errors that cannot be fixed by sending the same request again.
  // Retrying them only burns Firestore quota (rules-denied and over-quota
  // requests can still be counted) and delays the player's real error message.
  function isFinalFirestoreError(error) {
    if (FirestoreRetry) return !FirestoreRetry.classify(error).retryable;
    const code = String(error && (error.code || error.message) || '').toLowerCase();
    return ['permission-denied','missing or insufficient permissions','resource-exhausted','quota',
      'unauthenticated','invalid-argument','not-found','failed-precondition','already-exists'].some(token => code.includes(token));
  }

  const withTimeout = (promise, ms) => {
    let timer = null;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })
    ]).finally(() => { if (timer) clearTimeout(timer); });
  };

  // A spectator is deliberately not a player identity. Keep this predicate
  // based on the room's two authoritative lists so it also works after sync.
  function isSpectatorSeat(target, playerId = Net.myId) {
    const id = String(playerId || '');
    if (!target || !id) return false;
    const isPlayer = (target.players || []).some(player => player && String(player.id) === id);
    return !isPlayer && (target.spectators || []).some(spectator => spectator && String(spectator.id) === id);
  }

  function waitForAuth(timeoutMs = 9000) {
    if (auth && auth.currentUser) return Promise.resolve(auth.currentUser);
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
  }

  // Online beast ballots are stored as one immutable receipt per player/round.
  // This removes the eight-player write hotspot on the shared room document.
  let unsubRoundVotes = null, watchedRoundVoteKey = null;
  const roundVoteCache = new Map();
  const roundCommitmentCache = new Map();
  const personVoteCache = new Map();
  const personCommitmentCache = new Map();
  const voteProgressPublicationState = new Map();
  // Each signed-in human restores only their own private receipt after a page
  // reload. Aggregate progress never identifies voters or exposes ballot data.
  const ownVoteRestoreState = new Map();
  const ownVoteRestoreInFlight = new Map();
  const voteFinalizeInFlight = new Set();
  const voteFinalizeAttempts = new Map();
  const voteSealInFlight = new Set();
  const voteSealAttempts = new Map();
  const voteSealPermanentFailures = new Set();
  const personVoteSealInFlight = new Set();
  const personVoteSealAttempts = new Map();
  const personVoteSealPermanentFailures = new Set();
  const personVoteFinalizeInFlight = new Set();
  const personVoteFinalizeAttempts = new Map();
  const voteSubscriptionRetryAttempts = new Map();
  const voteSubscriptionRetryTimers = new Map();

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
  // document publishes voteSealRound after all human markers are present.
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
    if (!force && ['submitted', 'none', 'error'].includes(previousState)) return previousState;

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

    voteProgressPublicationState.set(key, signature);
    target.voteProgress = progress;
    // Re-render the coordinator immediately; other clients receive the same
    // count-only field through the normal room snapshot listener.
    Net.persistLocal();
    GD.bus.emit('room', target);
    db.doc(`${C.ROOM_COLLECTION}/${docId(target.roomId)}`).update({ voteProgress: progress }).catch(error => {
      if (voteProgressPublicationState.get(key) === signature) voteProgressPublicationState.delete(key);
      console.warn('[vote-progress] aggregate publication failed', error && (error.code || error.message) || error);
    });
    return true;
  }

  async function writeImmutableVoteDoc(ref, payload, matchesExisting, label) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await db.runTransaction(async tx => {
          const snap = await tx.get(ref);
          if (snap.exists) {
            const previous = snap.data() || {};
            return matchesExisting(previous)
              ? { ok: true, duplicate: true }
              : { ok: false, reason: `本輪已存在不同的${label}紀錄；請勿重複送出。` };
          }
          tx.set(ref, payload);
          return { ok: true, duplicate: false };
        }, { maxAttempts: 8 });
        if (!result || !result.ok) return { ok: false, reason: result && result.reason || `伺服器沒有接受${label}。` };
        return { ok: true, duplicate: !!result.duplicate };
      } catch (error) {
        lastError = error;
        const code = String(error && (error.code || error.message) || '').toLowerCase();
        const retryable = ['aborted', 'unavailable', 'deadline-exceeded', 'internal', 'unknown', 'timeout'].some(token => code.includes(token));
        if (!retryable || attempt >= 2) break;
        await sleep(250 * (attempt + 1) + Math.floor(Math.random() * 200));
      }
    }
    console.error(`[vote-submit] ${label} write failed`, lastError);
    return { ok: false, error: lastError };
  }

  async function writeRoundBallotReceipt(active, rd, receipt, ref) {
    const roomRef = db.doc(`${C.ROOM_COLLECTION}/${docId(active.roomId)}`);
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await db.runTransaction(async tx => {
          // Read the parent seal in the same transaction as the receipt. If the
          // coordinator seals concurrently, Firestore retries and this update
          // is rejected after observing the seal.
          const sealRef = roundSealRef(active, rd);
          const [roomSnap, receiptSnap, sealSnap] = await Promise.all([tx.get(roomRef), tx.get(ref), tx.get(sealRef)]);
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
            // Preserve legacy behavior: an initial zero-chip abstention can be
            // replaced until the round seal commits; a positive ballot is final.
            tx.set(ref, receipt);
            return { ok: true, duplicate: false, replacedAbstention: true };
          }
          tx.set(ref, receipt);
          return { ok: true, duplicate: false };
        }, { maxAttempts: 8 });
        if (!result || !result.ok) return { ok: false, reason: result && result.reason || '伺服器沒有接受投票。' };
        return { ok: true, duplicate: !!result.duplicate, replacedAbstention: !!result.replacedAbstention };
      } catch (error) {
        lastError = error;
        const code = String(error && (error.code || error.message) || '').toLowerCase();
        const retryable = ['aborted', 'unavailable', 'deadline-exceeded', 'internal', 'unknown', 'timeout'].some(token => code.includes(token));
        if (!retryable || attempt >= 2) break;
        await sleep(250 * (attempt + 1) + Math.floor(Math.random() * 200));
      }
    }
    console.error('[vote-submit] receipt write failed', lastError);
    return { ok: false, error: lastError };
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

/* ============================================================================
 * js/net.js — 房間存取、同步與大廳清理（嚴格事務隔離與殭屍主機防禦版）
 * ========================================================================== */
(function (root) {
  'use strict';
  const GD = root.GD || (root.GD = {});
  const { U, Engine } = GD;
  const C = GD.CONFIG;
  const FirestoreRetry = GD.FirestoreRetry || null;

  let db = null, auth = null, unsub = null;
  let room = null, bgRoom = null, mode = 'solo';
  let chain = Promise.resolve();
  // 離開進行中賽局時先完成座位接管交易；重新加入前等待，避免立即回房時讀到舊快照。
  let pendingSeatTakeover = Promise.resolve();

  const clone = o => JSON.parse(JSON.stringify(o));
  const docId = code => C.ROOM_PREFIX + code;
  const sleep = ms => new Promise(res => setTimeout(res, ms));
  // v10.11.12: errors that cannot be fixed by sending the same request again.
  // Retrying them only burns Firestore quota (rules-denied and over-quota
  // requests can still be counted) and delays the player's real error message.
  function isFinalFirestoreError(error) {
    if (FirestoreRetry) return !FirestoreRetry.classify(error).retryable;
    const code = String(error && (error.code || error.message) || '').toLowerCase();
    return ['permission-denied','missing or insufficient permissions','resource-exhausted','quota',
      'unauthenticated','invalid-argument','not-found','failed-precondition','already-exists'].some(token => code.includes(token));
  }

  const withTimeout = (promise, ms) => {
    let timer = null;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })
    ]).finally(() => { if (timer) clearTimeout(timer); });
  };

  // A spectator is deliberately not a player identity. Keep this predicate
  // based on the room's two authoritative lists so it also works after sync.
  function isSpectatorSeat(target, playerId = Net.myId) {
    const id = String(playerId || '');
    if (!target || !id) return false;
    const isPlayer = (target.players || []).some(player => player && String(player.id) === id);
    return !isPlayer && (target.spectators || []).some(spectator => spectator && String(spectator.id) === id);
  }

  function waitForAuth(timeoutMs = 9000) {
    if (auth && auth.currentUser) return Promise.resolve(auth.currentUser);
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
  }

  // Online beast ballots are stored as one immutable receipt per player/round.
  // This removes the eight-player write hotspot on the shared room document.
  let unsubRoundVotes = null, watchedRoundVoteKey = null;
  const roundVoteCache = new Map();
  const roundCommitmentCache = new Map();
  const personVoteCache = new Map();
  const personCommitmentCache = new Map();
  const voteProgressPublicationState = new Map();
  // Each signed-in human restores only their own private receipt after a page
  // reload. Aggregate progress never identifies voters or exposes ballot data.
  const ownVoteRestoreState = new Map();
  const ownVoteRestoreInFlight = new Map();
  const voteFinalizeInFlight = new Set();
  const voteFinalizeAttempts = new Map();
  const voteSealInFlight = new Set();
  const voteSealAttempts = new Map();
  const voteSealPermanentFailures = new Set();
  const personVoteSealInFlight = new Set();
  const personVoteSealAttempts = new Map();
  const personVoteSealPermanentFailures = new Set();
  const personVoteFinalizeInFlight = new Set();
  const personVoteFinalizeAttempts = new Map();
  const voteSubscriptionRetryAttempts = new Map();
  const voteSubscriptionRetryTimers = new Map();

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
  // document publishes voteSealRound after all human markers are present.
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
    if (!force && ['submitted', 'none', 'error'].includes(previousState)) return previousState;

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

    voteProgressPublicationState.set(key, signature);
    target.voteProgress = progress;
    // Re-render the coordinator immediately; other clients receive the same
    // count-only field through the normal room snapshot listener.
    Net.persistLocal();
    GD.bus.emit('room', target);
    db.doc(`${C.ROOM_COLLECTION}/${docId(target.roomId)}`).update({ voteProgress: progress }).catch(error => {
      if (voteProgressPublicationState.get(key) === signature) voteProgressPublicationState.delete(key);
      console.warn('[vote-progress] aggregate publication failed', error && (error.code || error.message) || error);
    });
    return true;
  }

  async function writeImmutableVoteDoc(ref, payload, matchesExisting, label) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await db.runTransaction(async tx => {
          const snap = await tx.get(ref);
          if (snap.exists) {
            const previous = snap.data() || {};
            return matchesExisting(previous)
              ? { ok: true, duplicate: true }
              : { ok: false, reason: `本輪已存在不同的${label}紀錄；請勿重複送出。` };
          }
          tx.set(ref, payload);
          return { ok: true, duplicate: false };
        }, { maxAttempts: 8 });
        if (!result || !result.ok) return { ok: false, reason: result && result.reason || `伺服器沒有接受${label}。` };
        return { ok: true, duplicate: !!result.duplicate };
      } catch (error) {
        lastError = error;
        const code = String(error && (error.code || error.message) || '').toLowerCase();
        const retryable = ['aborted', 'unavailable', 'deadline-exceeded', 'internal', 'unknown', 'timeout'].some(token => code.includes(token));
        if (!retryable || attempt >= 2) break;
        await sleep(250 * (attempt + 1) + Math.floor(Math.random() * 200));
      }
    }
    console.error(`[vote-submit] ${label} write failed`, lastError);
    return { ok: false, error: lastError };
  }

  async function writeRoundBallotReceipt(active, rd, receipt, ref) {
    const roomRef = db.doc(`${C.ROOM_COLLECTION}/${docId(active.roomId)}`);
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await db.runTransaction(async tx => {
          // Read the parent seal in the same transaction as the receipt. If the
          // coordinator seals concurrently, Firestore retries and this update
          // is rejected after observing the seal.
          const sealRef = roundSealRef(active, rd);
          const [roomSnap, receiptSnap, sealSnap] = await Promise.all([tx.get(roomRef), tx.get(ref), tx.get(sealRef)]);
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
            // Preserve legacy behavior: an initial zero-chip abstention can be
            // replaced until the round seal commits; a positive ballot is final.
            tx.set(ref, receipt);
            return { ok: true, duplicate: false, replacedAbstention: true };
          }
          tx.set(ref, receipt);
          return { ok: true, duplicate: false };
        }, { maxAttempts: 8 });
        if (!result || !result.ok) return { ok: false, reason: result && result.reason || '伺服器沒有接受投票。' };
        return { ok: true, duplicate: !!result.duplicate, replacedAbstention: !!result.replacedAbstention };
      } catch (error) {
        lastError = error;
        const code = String(error && (error.code || error.message) || '').toLowerCase();
        const retryable = ['aborted', 'unavailable', 'deadline-exceeded', 'internal', 'unknown', 'timeout'].some(token => code.includes(token));
        if (!retryable || attempt >= 2) break;
        await sleep(250 * (attempt + 1) + Math.floor(Math.random() * 200));
      }
    }
    console.error('[vote-submit] receipt write failed', lastError);
    return { ok: false, error: lastError };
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

  function sealRoundVotes(

  function maybeFinalizeRoundVotes(target, receipts) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!currentUid || !target || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target))) return;
    if (!target || target.status !== 'voting' || !Array.isArray(target.players) || target.players.length !== 8) return;
    const rd = target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd || rd.voteResults || !GD.RoomSecurity || !GD.RoomSecurity.isBeastSealed(target, rd.roundNum)) return;
    const cache = receipts || roundVoteCache.get(roundVoteKey(target, rd)) || {};
    // Every human ballot must have been fetched from the sealed receipt query.
    // Bot ballots remain in the regular room transaction, as before.
    const allReady = target.players.every(player => player && (player.isBot
      ? !!(rd.votes && rd.votes[player.id] !== undefined)
      : !!cache[player.id]));
    if (!allReady) return;

    const key = `${target.roomId}|${target.gameId}|${rd.roundNum}`;
    if (voteFinalizeInFlight.has(key)) return;
    voteFinalizeInFlight.add(key);
    const capturedReceipts = clone(cache);
    const expectedGameId = target.gameId;
    const expectedRoundNum = rd.roundNum;

    Net.actOnRoom(target, draft => {
      if (draft.gameId !== expectedGameId || draft.status !== 'voting' || Number(draft.voteSealRound) !== Number(expectedRoundNum)) return false;
      const current = draft.rounds && draft.rounds[draft.currentRoundIdx];
      if (!current || Number(current.roundNum) !== Number(expectedRoundNum) || current.voteResults) return false;
      for (const player of draft.players || []) {
        if (current.votes && current.votes[player.id] !== undefined) continue;
        if (player.isBot) return false;
        const receipt = capturedReceipts[player.id];
        if (!receipt || receipt.gameId !== expectedGameId || Number(receipt.roundNum) !== Number(expectedRoundNum)) return false;
        if (!Engine.vote(draft, player.id, receipt.ballot || {})) {
          console.error('[vote-finalize] receipt rejected', { playerId: player.id, roundNum: expectedRoundNum });
          return false;
        }
      }
      return !!current.voteResults;
    }).then(ok => {
      if (ok) voteFinalizeAttempts.delete(key);
      else {
        const latest = room || bgRoom;
        const latestRound = latest && latest.rounds && latest.rounds[latest.currentRoundIdx];
        if (latest && latest.gameId === expectedGameId && latestRound && Number(latestRound.roundNum) === Number(expectedRoundNum) && !latestRound.voteResults) {
          GD.bus.emit('netwarn', '封票後仍在確認八份票單；請不要重複投票。');
        }
      }
    }).catch(error => {
      console.error('[vote-finalize] failed', error);
      GD.bus.emit('netwarn', '投票已封存，但開票同步遇到網路問題，系統會保留票據並重試。');
    }).finally(() => {
      voteFinalizeInFlight.delete(key);
      const latest = room || bgRoom;
      const latestRound = latest && latest.rounds && latest.rounds[latest.currentRoundIdx];
      if (latest && latest.gameId === expectedGameId && latest.status === 'voting' && latestRound &&
          Number(latestRound.roundNum) === Number(expectedRoundNum) && !latestRound.voteResults) {
        const attempts = (voteFinalizeAttempts.get(key) || 0) + 1;
        voteFinalizeAttempts.set(key, attempts);
        if (attempts <= 5) setTimeout(() => maybeFinalizeRoundVotes(latest, roundVoteCache.get(roundVoteKey(latest, latestRound)) || capturedReceipts), 800 * attempts);
      }
    });
  }

  function scheduleVoteSubscriptionRetry(target, phase, error) {
    if (!target || !target.roomId || !target.gameId) return;
    if (error && isFinalFirestoreError(error)) {
      GD.bus.emit('netwarn', '投票資料讀取被 Firestore 拒絕（權限或額度），已停止自動重試；請稍後重新整理頁面。');
      return;
    }
    const key = [target.roomId, target.gameId, phase, Number(target.currentRoundIdx) || 0].join('|');
    if (voteSubscriptionRetryTimers.has(key)) return;
    const attempts = (voteSubscriptionRetryAttempts.get(key) || 0) + 1;
    if (attempts > 8) {
      GD.bus.emit('netwarn', '投票資料同步連續失敗，已停止自動重試；請重新整理頁面。');
      return;
    }
    voteSubscriptionRetryAttempts.set(key, attempts);
    const delay = Math.min(15000, 500 * Math.pow(2, Math.min(attempts - 1, 5)));
    const timer = setTimeout(() => {
      voteSubscriptionRetryTimers.delete(key);
      const latest = room || bgRoom;
      const expectedStatus = phase === 'person' ? 'person_voting' : 'voting';
      if (!latest || latest.roomId !== target.roomId || latest.gameId !== target.gameId || latest.status !== expectedStatus || Number(latest.currentRoundIdx) !== Number(target.currentRoundIdx)) return;
      if (phase === 'beast') {
        const rd = latest.rounds && latest.rounds[latest.currentRoundIdx];
        if (!rd || rd.voteResults) return;
      }
      const recover = GD.RoomSecurity && typeof GD.RoomSecurity.ensureTrustedSeals === 'function'
        ? GD.RoomSecurity.ensureTrustedSeals(latest) : Promise.resolve(false);
      Promise.resolve(recover).catch(error => console.warn('[vote-retry] trusted seal recovery failed', error && error.message || error))
        .finally(() => syncRoundVoteSubscription(latest));
    }, delay);
    voteSubscriptionRetryTimers.set(key, timer);
  }

  function syncRoundVoteSubscription(target = room || bgRoom) {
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
    if (!db || mode !== 'online' || !target || !currentUid || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target)) || target.status !== 'voting') {
      stopRoundVoteSubscription();
      return;
    }
    const rd = target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd || rd.voteResults) { stopRoundVoteSubscription(); return; }
    const sealed = !!(GD.RoomSecurity && GD.RoomSecurity.isBeastSealed(target, rd.roundNum));
    const key = `${roundVoteKey(target, rd)}|${sealed ? 'sealed-receipts' : 'commitment-markers'}`;
    if (key === watchedRoundVoteKey) {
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
    watchedRoundVoteKey = key;
    const collection = sealed
      ? roundVoteCollection(target, rd).where('gameId', '==', target.gameId).where('roundNum', '==', Number(rd.roundNum))
      : roundVoteCommitmentCollection(target, rd).where('gameId', '==', target.gameId).where('roundNum', '==', Number(rd.roundNum));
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
        GD.bus.emit('netwarn', '投票票據同步暫時中斷；系統會自動重試，票據會保留。');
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

  function sealPersonVotes(

  function maybeFinalizePersonVotes(target, receipts) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!currentUid || !target || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target)) || target.status !== 'person_voting' ||
        !Array.isArray(target.players) || target.players.length !== 8 || !GD.RoomSecurity || !GD.RoomSecurity.isPersonSealed(target)) return;
    const cache = receipts || personVoteCache.get(String(target.gameId)) || {};
    const allReady = target.players.every(player => player && (player.isBot
      ? !!(target.personVotes && target.personVotes[player.id])
      : !!(cache[player.id] && cache[player.id].targetId)));
    if (!allReady) return;

    const expectedGameId = String(target.gameId);
    const key = `${target.roomId}|${expectedGameId}|person`;
    if (personVoteFinalizeInFlight.has(key)) return;
    personVoteFinalizeInFlight.add(key);
    const capturedReceipts = clone(cache);
    Net.actOnRoom(target, draft => {
      if (draft.gameId !== expectedGameId || draft.status !== 'person_voting' ||
          String(draft.personVoteSealGameId || '') !== expectedGameId) return false;
      for (const player of draft.players || []) {
        if (draft.personVotes && draft.personVotes[player.id]) continue;
        if (player.isBot) return false;
        const receipt = capturedReceipts[player.id];
        if (!receipt || receipt.gameId !== expectedGameId || !receipt.targetId || receipt.targetId === player.id || !U.byId(draft, receipt.targetId)) return false;
        if (!Engine.personVote(draft, player.id, receipt.targetId)) {
          console.error('[person-vote-finalize] receipt rejected', { playerId: player.id, gameId: expectedGameId });
          return false;
        }
      }
      return draft.status === 'gameover' && !!draft.gameOver;
    }).then(ok => {
      if (ok) personVoteFinalizeAttempts.delete(key);
      else GD.bus.emit('netwarn', '人物指認票已封存，正在確認八份票單與最終計分；請不要重複投票。');
    }).catch(error => {
      console.error('[person-vote-finalize] failed', error);
      GD.bus.emit('netwarn', '人物指認票已封存，但最終計分同步遇到網路問題，系統會保留票據並重試。');
    }).finally(() => {
      personVoteFinalizeInFlight.delete(key);
      const latest = room || bgRoom;
      if (latest && latest.gameId === expectedGameId && latest.status === 'person_voting' &&
          String(latest.personVoteSealGameId || '') === expectedGameId) {
        const attempts = (personVoteFinalizeAttempts.get(key) || 0) + 1;
        personVoteFinalizeAttempts.set(key, attempts);
        if (attempts <= 5) setTimeout(() => maybeFinalizePersonVotes(latest, personVoteCache.get(expectedGameId) || capturedReceipts), 800 * attempts);
      }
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
      ? personVoteCollection(target).where('gameId', '==', gameId)
      : personVoteCommitmentCollection(target).where('gameId', '==', gameId);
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
        snapshot.forEach(doc => {
          const data = doc.data();
          if (data && data.playerId && data.gameId === gameId && String(data.receiptId) === String(data.playerId)) {
            committedIds.add(String(data.playerId));
          }
        });
        personCommitmentCache.set(key, committedIds);
        applyCachedPersonCommitments(latest);
        publishVoteProgress(latest, 'person', committedIds);
        sealPersonVotes(latest, committedIds);
      }, error => {
        console.warn('[net] person-vote subscription failed', error && error.message);
        stopRoundVoteSubscription();
        scheduleVoteSubscriptionRetry(target, 'person', error);
        GD.bus.emit('netwarn', '人物指認票同步暫時中斷；系統會自動重試，票據會保留。');
      });
    } catch (error) {
      watchedRoundVoteKey = null;
      console.error('[net] cannot attach person-vote subscription', error);
    }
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
    let trustedRoundSealed = !!(currentRound && Number(active.voteSealRound) === Number(currentRound.roundNum));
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

    let confirmedReceipt = receipt;
    try {
      const confirmedSnap = await receiptRef.get();
      if (confirmedSnap && confirmedSnap.exists) confirmedReceipt = confirmedSnap.data() || receipt;
    } catch (_) { /* the transaction acknowledgement remains authoritative if this own-doc read fails */ }
    receiveRoundVoteReceipt(active, confirmedReceipt);
    return { ok: true, duplicate: receiptResult.duplicate && markerResult.duplicate, replacedAbstention: !!receiptResult.replacedAbstention, serverConfirmed: true };
  }

  function persistentPlayerId() {
    try {
      let id = localStorage.getItem('gudong_v9_pid') || sessionStorage.getItem('gudong_v9_pid');
      if (!id) id = U.uid('p');
      localStorage.setItem('gudong_v9_pid', id);
      sessionStorage.setItem('gudong_v9_pid', id);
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
    'roomId', 'gameId', 'status', 'mode', 'closed', 'rev',
    'updatedAt', 'hostId', 'hostAuthUid', 'playerAuth', 'currentRoundIdx', 'voteSealRound', 'personVoteSealGameId', 'playerIds',
    'turnStartTime', 'spectators', 'voteProgress'
  ];

  function packRoom(r) {
    if (!r) return r;
    const pub = {
      roomId: r.roomId, gameId: r.gameId, status: r.status, mode: r.mode,
      closed: !!r.closed, rev: r.rev || 0, updatedAt: r.updatedAt || Date.now(),
      hostId: r.hostId,
      hostAuthUid: ((r.players || []).find(p => p && p.id === r.hostId && !p.isBot) || {}).authUid || '',
      playerAuth: (r.players || []).filter(p => p && !p.isBot && p.authUid).map(p => ({ id: p.id, uid: p.authUid })),
      currentRoundIdx: r.currentRoundIdx || 0,
      voteSealRound: Number(r.voteSealRound) || 0,
      personVoteSealGameId: String(r.personVoteSealGameId || ''),
      playerIds: (r.players || []).map(p => p && p.id).filter(Boolean),
      turnStartTime: r.turnStartTime || Date.now(),
      spectators: r.spectators || [],
      voteProgress: r.voteProgress || null,
      lobbyPlayers: (r.players || []).map(p => ({ id: p.id, name: p.name, isBot: p.isBot, replacedHumanId: p.replacedHumanId || '', reclaimable: p.reclaimable === true }))
    };

    const secret = { ...r };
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

  function syncHostAuthUid(target) {
    if (!target) return;
    const host = (target.players || []).find(player => player && !player.isBot && String(player.id) === String(target.hostId));
    target.hostAuthUid = host && host.authUid ? String(host.authUid) : '';
  }

  const localPlayerId = persistentPlayerId();

  const Net = {
    myId: localPlayerId,
    localPlayerId: () => localPlayerId,
    setMyId(id) { Net.myId = String(id || localPlayerId); return Net.myId; },
    waitForPendingSeatTakeover: () => pendingSeatTakeover,
    room: () => room,
    bgRoom: () => bgRoom,
    mode: () => mode,
    me: () => (room ? U.byId(room, Net.myId) : null),
    isSpectator: target => isSpectatorSeat(target || room || bgRoom, Net.myId),
    onlineAvailable: () => !!db,
    submitVote(ballot) { return submitVote(ballot); },
    submitPersonVote(targetId) { return submitPersonVote(targetId); },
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
    // 個人策略資料庫：每位 Google 使用者只讀寫自己的經驗，避免跨帳號洩漏賽局私有資料。
    memoryAPI() {
      const uid = Net.user && Net.user.uid && auth && auth.currentUser && !auth.currentUser.isAnonymous
        ? String(Net.user.uid) : '';
      if (!db || !uid) return null;
      const rootRef = db.collection('GudongOnlineMemory').doc(uid);
      return {
        async readCards(role, limit = 600) {
          const safeLimit = Math.max(1, Math.min(600, Number(limit) || 600));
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
      try {
        if (typeof firebase === 'undefined') return;
        if (!firebase.apps.length) firebase.initializeApp(GD.FIREBASE_CONFIG);
        db = firebase.firestore();
        auth = firebase.auth();
        auth.onAuthStateChanged(u => {
          if (u && !u.isAnonymous) {
            Net.user = { uid: u.uid, name: String(u.displayName || (u.email || '').split('@')[0] || '').slice(0, 10), email: u.email || '' };
            GD.bus.emit('auth', Net.user);
          } else if (!u) auth.signInAnonymously().catch(error => { console.error('[net] Anonymous Firebase sign-in failed', error); });
        });
      } catch (e) { console.warn('[net] Firebase 無法初始化，僅提供單人模式：', e); db = null; }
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

    act(fn) {
      const p = chain.then(() => run(fn));
      chain = p.catch(() => {});
      return p;
    },

    actOnRoom(targetRoom, fn, targetMode = mode, options = {}) {
      const p = chain.then(() => run(fn, targetRoom, targetMode, !!(options && options.throwOnFinalError)));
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

    async join({ code, name, asMode, fillBots = false, spectatorOnly = false }) {
      // 若剛從進行中的賽局離開，必須先確定 AI 接管已寫入；否則快速重入可能讀到舊的人類座位。
      try { await pendingSeatTakeover; } catch (error) { console.warn('[net] 等待座位接管完成時發生錯誤', error); }
      Net.leave(true, true);
      if (asMode === 'online' && !db) throw new Error('Firebase 連線未初始化，線上模式已停止；請確認網路與 Firebase SDK 載入狀態。');
      mode = asMode === 'online' ? 'online' : 'solo';
      const key = docId(code);
      let existing = null;
      const cleanName = String(name || '掌眼人').trim();

      if (mode === 'online') {
        await waitForAuth();
        try {
          const snap = await withTimeout(db.doc(`${C.ROOM_COLLECTION}/${key}`).get(), 7000);
          existing = snap.exists ? unpackRoom(snap.data()) : null;
        } catch (e) {
          console.error('[net] 線上房間讀取失敗，拒絕降級為單機模式', e);
          throw new Error('無法讀取雲端房間；為避免誤開本機房間，線上加入已取消。請檢查網路後重試。');
        }
      } else {
        existing = unpackRoom(GD.store.get(C.STORAGE.room + code, null));
      }

      if (existing && (existing.closed || Date.now() - (existing.updatedAt || 0) > C.ROOM_STALE_MS)) existing = null;
      room = existing || Engine.newRoom(code, Net.myId);
      room.mode = mode;

      const ok = await Net.act(r => {
        if (!r.spectators) r.spectators = [];

        const byIdPlayer = r.players.find(p => p.id === Net.myId);
        const forceSpectator = mode === 'online' && spectatorOnly === true;
        // 遊戲進行中絕不只憑暱稱冒領真人座位；同名只能在等待大廳協助找回。
        const byNamePlayer = mode === 'solo' && r.status === 'waiting'
          ? r.players.find(p => !p.isBot && String(p.name).trim() === cleanName)
          : null;
        const ownedBotSeat = !byIdPlayer && Engine.reclaimBotSeat
          ? r.players.find(p => p && p.isBot && String(p.replacedHumanId || '') === String(Net.myId) && p.reclaimable === true)
          : null;
        const mine = byIdPlayer || byNamePlayer;

        if (forceSpectator) {
          // A spectator-only join never occupies a player slot, takes a Bot,
          // or enters the human playerIds list. Abort if the game reverted to
          // the waiting room between Worker rejection and this transaction.
          if (r.status === 'waiting' || r.closed) return false;
          const spec = r.spectators.find(s => String(s.id) === String(Net.myId));
          if (spec) spec.name = cleanName;
          else {
            r.spectators.push({ id: Net.myId, name: cleanName });
            if (r.spectators.length > 20) r.spectators.shift();
          }
        } else if (ownedBotSeat) {
          if (!Engine.reclaimBotSeat(r, Net.myId, cleanName, mode !== 'online')) return false;
        } else if (mine) {
          if (Engine.reclaimPlayer) {
            Engine.reclaimPlayer(r, mine.id, Net.myId, cleanName, mode !== 'online');
          } else {
            mine.id = Net.myId;
            mine.name = cleanName;
          }
        } else if (r.status === 'waiting' && r.players.length < 8) {
          r.spectators = r.spectators.filter(s => s.id !== Net.myId && (mode === 'solo' ? s.name !== cleanName : true));
          if (!Engine.addPlayer(r, { id: Net.myId, name: cleanName, matchByName: mode !== 'online' })) return false;
        } else if (r.status === 'waiting' && r.players.length >= 8 && r.players.some(p => p.isBot)) {
          r.spectators = r.spectators.filter(s => s.id !== Net.myId && (mode === 'solo' ? s.name !== cleanName : true));
          if (!Engine.addPlayer(r, { id: Net.myId, name: cleanName, matchByName: mode !== 'online' })) return false;
        } else {
          const spec = r.spectators.find(s => s.id === Net.myId) ||
            (mode === 'solo' ? r.spectators.find(s => s.name === cleanName) : null);
          if (spec) {
            spec.id = Net.myId;
            spec.name = cleanName;
          } else {
            r.spectators.push({ id: Net.myId, name: cleanName });
            if (r.spectators.length > 20) r.spectators.shift();
          }
        }

        const hostValid = r.hostId && (
          r.players.some(p => p.id === r.hostId && !p.isBot) ||
          r.spectators.some(s => s.id === r.hostId)
        );
        if (!hostValid) {
          const nextHost = r.players.find(p => !p.isBot);
          // A read-only spectator must never become the fallback host when a
          // room has no remaining human seat.
          r.hostId = nextHost ? nextHost.id : (forceSpectator ? null : Net.myId);
        }
        const signedInUid = mode === 'online' && auth && auth.currentUser ? String(auth.currentUser.uid || '') : '';
        const seatedMe = r.players.find(p => p && p.id === Net.myId && !p.isBot);
        if (seatedMe && signedInUid) seatedMe.authUid = signedInUid;
        r.mode = mode;
        if (fillBots && r.status === 'waiting' && r.players.length < 8) { Engine.fillBots(r); }
        return true;
      });
      if (!ok) { room = null; throw new Error('房間處理失敗，無法加入'); }

      if (mode === 'online') subscribe(key);
      GD.bus.emit('joined', room);
      return room;
    },

    leave(silent, hardStop = false) {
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

      if (!hardStop && room && room.status !== 'waiting' && room.status !== 'gameover') {
        const leavingRoom = room;
        const leavingMode = mode;
        const leavingPlayerId = Net.myId;
        bgRoom = leavingRoom;
        room = null;
        if (Engine.replaceWithBot) {
          // Capture the old identity before any subsequent join can switch Net.myId.
          const task = Net.actOnRoom(leavingRoom, r => {
            const meInSeat = r.players.find(p => p.id === leavingPlayerId && !p.isBot);
            if (!meInSeat) return false;
            const wasHost = r.hostId === leavingPlayerId;
            Engine.replaceWithBot(r, leavingPlayerId, 'self-leave');
            const nextHost = r.players.find(p => p && !p.isBot && p.id === r.hostId);
            r.hostAuthUid = nextHost && nextHost.authUid ? nextHost.authUid : '';
            return true;
          }, leavingMode);
          pendingSeatTakeover = task.then(async ok => {
            if (!ok) console.warn('[net] 真人離席後的 AI 座位接管未完成');
            if (ok && leavingMode === 'online' && GD.RoomSecurity && GD.RoomSecurity.deactivateOwnSeat) {
              try { await GD.RoomSecurity.deactivateOwnSeat(leavingRoom); }
              catch (error) { console.warn('[net] 離席座位停用延後處理', error && error.message || error); }
            }
            if (GD.Driver && GD.Driver.schedule) GD.Driver.schedule();
            return ok;
          }).catch(error => {
            console.error('[net] 真人離席後的 AI 座位接管失敗', error);
            return false;
          });
        }
        if (!silent) GD.bus.emit('left');
        return pendingSeatTakeover;
      }

      if (!hardStop && room && (room.status === 'waiting' || room.status === 'gameover')) {
        const leavingRoom = room;
        const leavingMode = mode;
        const leavingPlayerId = Net.myId;
        bgRoom = leavingRoom;
        room = null;
        const task = Net.actOnRoom(leavingRoom, r => {
          const index = r.players.findIndex(p => p && p.id === leavingPlayerId && !p.isBot);
          if (index < 0) return false;
          const wasHost = String(r.hostId || '') === String(leavingPlayerId);
          r.players.splice(index, 1);
          if (Array.isArray(r.spectators)) {
            r.spectators = r.spectators.filter(s => String(s.id) !== String(leavingPlayerId));
          }
          if (wasHost) {
            const nextHost = r.players.find(p => p && !p.isBot);
            r.hostId = nextHost ? nextHost.id : null;
            r.hostAuthUid = nextHost && nextHost.authUid ? nextHost.authUid : '';
          }
          if (!r.players.some(p => p && !p.isBot)) r.closed = true;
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

    async lobby() {
      const now = Date.now(), out = [];
      let candidateToAdopt = null;

      const consider = (data, source) => {
        if (!data || !data.roomId) return;
        const stale = now - (data.updatedAt || 0) > C.ROOM_STALE_MS;
        if (stale || data.closed) return;

        const pList = data.lobbyPlayers || data.players || [];
        const humans = pList.filter(p => !p.isBot).map(p => p.name);

        out.push({
          code: data.roomId, source, status: data.status, round: (data.currentRoundIdx || 0) + 1,
          humans, total: pList.length, updatedAt: data.updatedAt || 0, mode: data.mode || source
        });

        if (!room && data.status !== 'waiting' && data.status !== 'gameover') {
          const sameBackgroundRoom = bgRoom && bgRoom.roomId === data.roomId;
          if (humans.length === 0 || sameBackgroundRoom) {
            if (!candidateToAdopt) candidateToAdopt = { data, source };
          }
        }
      };

      const staleOnline = [];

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

          const snap = await withTimeout(db.collection(C.ROOM_COLLECTION).orderBy('updatedAt', 'desc').limit(40).get(), 6000);
          snap.forEach(d => {
            if (!d.id.startsWith(C.ROOM_PREFIX)) return;
            const data = d.data();
            if (!data.closed && now - (data.updatedAt || 0) > C.ROOM_STALE_MS) staleOnline.push(d.ref);
            consider(data, 'online');
          });
        } catch (e) { console.warn('[net] 大廳讀取失敗', e && e.message); }
      }
      GD.store.keys(C.STORAGE.room).forEach(k => {
        const data = unpackRoom(GD.store.get(k, null));
        if (!data) return;
        if (!data.closed && now - (data.updatedAt || 0) > C.ROOM_STALE_MS) { data.closed = true; GD.store.set(k, packRoom(data)); return; }
        if (!(db && out.some(o => o.code === data.roomId && o.source === 'online'))) consider(data, 'solo');
      });
      staleOnline.forEach(ref => ref.set({ closed: true }, { merge: true }).catch(() => {}));

      if (!room && candidateToAdopt) {
        Net.adoptInBackground(candidateToAdopt.data, candidateToAdopt.source);
      }

      return out.sort((a, b) => b.updatedAt - a.updatedAt);
    }
  };

  async function run(fn, activeOverride = null, modeOverride = mode, throwFinalError = false) {
    const active = activeOverride || room || bgRoom;
    const activeMode = modeOverride || mode;
    if (!active) return false;
    if (activeMode === 'online' && db) {
      const ref = db.doc(`${C.ROOM_COLLECTION}/${docId(active.roomId)}`);
      // Firestore already retries optimistic transaction conflicts internally. Do not wrap
      // it in Promise.race: a timeout does not cancel the underlying transaction and can
      // create overlapping retries from the same client.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = await db.runTransaction(async tx => {
            const snap = await tx.get(ref);
            const base = snap.exists ? unpackRoom(snap.data()) : active;
            const draft = clone(base);
            let ok = false;
            try { ok = fn(draft); } catch (e) { console.error('[act]', e); }
            if (!ok) return { aborted: true, latest: base };
            draft.rev = (base.rev || 0) + 1;
            draft.updatedAt = Date.now();
            const clean = clone(draft);
            tx.set(ref, packRoom(clean));
            return { aborted: false, clean };
          }, { maxAttempts: 10 });

          if (!result || result.aborted) {
            if (result && result.latest && (result.latest.rev || 0) > (active.rev || 0)) {
              Net.commit(result.latest);
            }
            return false;
          }
          Net.commit(result.clean);
          return true;
        } catch (e) {
          if (isFinalFirestoreError(e)) {
            console.warn('[net] 遠端交易被拒絕，不再重試：', e && (e.code || e.message));
            if (room) GD.bus.emit('netwarn', 'Firestore 拒絕這次操作（權限或額度），已停止重試；請稍後再試。');
            if (throwFinalError) throw e;
            return false;
          }
          console.warn(`[net] 遠端交易重試 (${attempt + 1}/3)：`, e && e.message);
          if (attempt < 2) await sleep(300 * (attempt + 1) + Math.random() * 250);
        }
      }
      if (room) GD.bus.emit('netwarn', '網路延遲過高，請再點擊一次確認動作');
      return false;
    }

    const draft = clone(active);
    let ok = false;
    try { ok = fn(draft); } catch (e) { console.error('[act]', e); }
    if (!ok) return false;
    draft.rev = (active.rev || 0) + 1;
    draft.updatedAt = Date.now();
    Net.commit(draft);
    return true;
  }

  function subscribe(key) {
    stopRoundVoteSubscription();
    unsub = db.doc(`${C.ROOM_COLLECTION}/${key}`).onSnapshot(snap => {
      const active = room || bgRoom;
      if (!snap.exists || !active) return;
      const raw = snap.data();
      
      const remote = unpackRoom(raw);
      if (remote.closed) {
        if (room) GD.bus.emit('closed');
        bgRoom = null;
        return;
      }
      const progressChanged = JSON.stringify(remote.voteProgress || null) !== JSON.stringify(active.voteProgress || null);
      if ((remote.rev || 0) > (active.rev || 0) || remote.gameId !== active.gameId || progressChanged) {
        Net.commit(remote);
      } else {
        applyCachedRoundVotes(active);
        syncRoundVoteSubscription(active);
      }
    }, err => console.warn('[net] 訂閱中斷', err && err.message));
    syncRoundVoteSubscription(room || bgRoom);
  }

  GD.Net = Net;

  if (typeof module !== 'undefined' && module.exports) module.exports = GD.Net;
})(typeof window !== 'undefined' ? window : global);

  function maybeFinalizeRoundVotes(target, receipts) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!currentUid || !target || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target))) return;
    if (!target || target.status !== 'voting' || !Array.isArray(target.players) || target.players.length !== 8) return;
    const rd = target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd || rd.voteResults || !GD.RoomSecurity || !GD.RoomSecurity.isBeastSealed(target, rd.roundNum)) return;
    const cache = receipts || roundVoteCache.get(roundVoteKey(target, rd)) || {};
    // Every human ballot must have been fetched from the sealed receipt query.
    // Bot ballots remain in the regular room transaction, as before.
    const allReady = target.players.every(player => player && (player.isBot
      ? !!(rd.votes && rd.votes[player.id] !== undefined)
      : !!cache[player.id]));
    if (!allReady) return;

    const key = `${target.roomId}|${target.gameId}|${rd.roundNum}`;
    if (voteFinalizeInFlight.has(key)) return;
    voteFinalizeInFlight.add(key);
    const capturedReceipts = clone(cache);
    const expectedGameId = target.gameId;
    const expectedRoundNum = rd.roundNum;

    Net.actOnRoom(target, draft => {
      if (draft.gameId !== expectedGameId || draft.status !== 'voting' || Number(draft.voteSealRound) !== Number(expectedRoundNum)) return false;
      const current = draft.rounds && draft.rounds[draft.currentRoundIdx];
      if (!current || Number(current.roundNum) !== Number(expectedRoundNum) || current.voteResults) return false;
      for (const player of draft.players || []) {
        if (current.votes && current.votes[player.id] !== undefined) continue;
        if (player.isBot) return false;
        const receipt = capturedReceipts[player.id];
        if (!receipt || receipt.gameId !== expectedGameId || Number(receipt.roundNum) !== Number(expectedRoundNum)) return false;
        if (!Engine.vote(draft, player.id, receipt.ballot || {})) {
          console.error('[vote-finalize] receipt rejected', { playerId: player.id, roundNum: expectedRoundNum });
          return false;
        }
      }
      return !!current.voteResults;
    }).then(ok => {
      if (ok) voteFinalizeAttempts.delete(key);
      else {
        const latest = room || bgRoom;
        const latestRound = latest && latest.rounds && latest.rounds[latest.currentRoundIdx];
        if (latest && latest.gameId === expectedGameId && latestRound && Number(latestRound.roundNum) === Number(expectedRoundNum) && !latestRound.voteResults) {
          GD.bus.emit('netwarn', '封票後仍在確認八份票單；請不要重複投票。');
        }
      }
    }).catch(error => {
      console.error('[vote-finalize] failed', error);
      GD.bus.emit('netwarn', '投票已封存，但開票同步遇到網路問題，系統會保留票據並重試。');
    }).finally(() => {
      voteFinalizeInFlight.delete(key);
      const latest = room || bgRoom;
      const latestRound = latest && latest.rounds && latest.rounds[latest.currentRoundIdx];
      if (latest && latest.gameId === expectedGameId && latest.status === 'voting' && latestRound &&
          Number(latestRound.roundNum) === Number(expectedRoundNum) && !latestRound.voteResults) {
        const attempts = (voteFinalizeAttempts.get(key) || 0) + 1;
        voteFinalizeAttempts.set(key, attempts);
        if (attempts <= 5) setTimeout(() => maybeFinalizeRoundVotes(latest, roundVoteCache.get(roundVoteKey(latest, latestRound)) || capturedReceipts), 800 * attempts);
      }
    });
  }

  function scheduleVoteSubscriptionRetry(target, phase, error) {
    if (!target || !target.roomId || !target.gameId) return;
    if (error && isFinalFirestoreError(error)) {
      GD.bus.emit('netwarn', '投票資料讀取被 Firestore 拒絕（權限或額度），已停止自動重試；請稍後重新整理頁面。');
      return;
    }
    const key = [target.roomId, target.gameId, phase, Number(target.currentRoundIdx) || 0].join('|');
    if (voteSubscriptionRetryTimers.has(key)) return;
    const attempts = (voteSubscriptionRetryAttempts.get(key) || 0) + 1;
    if (attempts > 8) {
      GD.bus.emit('netwarn', '投票資料同步連續失敗，已停止自動重試；請重新整理頁面。');
      return;
    }
    voteSubscriptionRetryAttempts.set(key, attempts);
    const delay = Math.min(15000, 500 * Math.pow(2, Math.min(attempts - 1, 5)));
    const timer = setTimeout(() => {
      voteSubscriptionRetryTimers.delete(key);
      const latest = room || bgRoom;
      const expectedStatus = phase === 'person' ? 'person_voting' : 'voting';
      if (!latest || latest.roomId !== target.roomId || latest.gameId !== target.gameId || latest.status !== expectedStatus || Number(latest.currentRoundIdx) !== Number(target.currentRoundIdx)) return;
      if (phase === 'beast') {
        const rd = latest.rounds && latest.rounds[latest.currentRoundIdx];
        if (!rd || rd.voteResults) return;
      }
      const recover = GD.RoomSecurity && typeof GD.RoomSecurity.ensureTrustedSeals === 'function'
        ? GD.RoomSecurity.ensureTrustedSeals(latest) : Promise.resolve(false);
      Promise.resolve(recover).catch(error => console.warn('[vote-retry] trusted seal recovery failed', error && error.message || error))
        .finally(() => syncRoundVoteSubscription(latest));
    }, delay);
    voteSubscriptionRetryTimers.set(key, timer);
  }

  function syncRoundVoteSubscription(target = room || bgRoom) {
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
    if (!db || mode !== 'online' || !target || !currentUid || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target)) || target.status !== 'voting') {
      stopRoundVoteSubscription();
      return;
    }
    const rd = target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd || rd.voteResults) { stopRoundVoteSubscription(); return; }
    const sealed = !!(GD.RoomSecurity && GD.RoomSecurity.isBeastSealed(target, rd.roundNum));
    const key = `${roundVoteKey(target, rd)}|${sealed ? 'sealed-receipts' : 'commitment-markers'}`;
    if (key === watchedRoundVoteKey) {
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
    watchedRoundVoteKey = key;
    const collection = sealed
      ? roundVoteCollection(target, rd).where('gameId', '==', target.gameId).where('roundNum', '==', Number(rd.roundNum))
      : roundVoteCommitmentCollection(target, rd).where('gameId', '==', target.gameId).where('roundNum', '==', Number(rd.roundNum));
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
        GD.bus.emit('netwarn', '投票票據同步暫時中斷；系統會自動重試，票據會保留。');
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
    if (!target.players.filter(player => player && player.isBot)
      .every(player => target.personVotes && target.personVotes[player.id])) return;

    const key = `${target.roomId}|${expectedGameId}|person`;
    if (personVoteSealInFlight.has(key) || personVoteSealPermanentFailures.has(key)) return;
    personVoteSealInFlight.add(key);
    Net.actOnRoom(target, draft => {
      if (draft.gameId !== expectedGameId || draft.status !== 'person_voting' ||
          String(draft.personVoteSealGameId || '') === expectedGameId) return false;
      draft.personVoteSealGameId = expectedGameId;
      return true;
    }, undefined, { throwOnFinalError: true }).then(ok => {
      if (ok) { personVoteSealAttempts.delete(key); personVoteSealPermanentFailures.delete(key); }
    }).catch(error => {
      const info = FirestoreRetry ? FirestoreRetry.classify(error) : { code: String(error && error.code || 'unknown'), retryable: !isFinalFirestoreError(error) };
      console.error('[person-vote-seal] room phase marker write failed', { code: info.code, retryable: info.retryable, roomId: target.roomId });
      if (!info.retryable) {
        personVoteSealPermanentFailures.add(key);
        GD.bus.emit('netwarn', `Firestore 拒絕人物指認封存（${info.code}），已停止自動重試；指認結果仍未公開。`);
      } else GD.bus.emit('netwarn', `人物指認封存暫時無法同步（${info.code}）；系統將採退避重試。`);
    }).finally(() => {
      personVoteSealInFlight.delete(key);
      const latest = room || bgRoom;
      if (latest && latest.gameId === expectedGameId && latest.status === 'person_voting' &&
          String(latest.personVoteSealGameId || '') !== expectedGameId && !personVoteSealPermanentFailures.has(key)) {
        const attempts = (personVoteSealAttempts.get(key) || 0) + 1;
        personVoteSealAttempts.set(key, attempts);
        if (attempts <= 6) {
          const delay = FirestoreRetry ? FirestoreRetry.retryDelay(attempts) : Math.min(30000, 1000 * Math.pow(2, attempts - 1));
          setTimeout(() => sealPersonVotes(latest, ids), delay);
        } else GD.bus.emit('netwarn', '人物指認封存已達重試上限；請房主確認連線後手動重新整理。');
      }
    });
  }

  function maybeFinalizePersonVotes(target, receipts) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!currentUid || !target || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target)) || target.status !== 'person_voting' ||
        !Array.isArray(target.players) || target.players.length !== 8 || !GD.RoomSecurity || !GD.RoomSecurity.isPersonSealed(target)) return;
    const cache = receipts || personVoteCache.get(String(target.gameId)) || {};
    const allReady = target.players.every(player => player && (player.isBot
      ? !!(target.personVotes && target.personVotes[player.id])
      : !!(cache[player.id] && cache[player.id].targetId)));
    if (!allReady) return;

    const expectedGameId = String(target.gameId);
    const key = `${target.roomId}|${expectedGameId}|person`;
    if (personVoteFinalizeInFlight.has(key)) return;
    personVoteFinalizeInFlight.add(key);
    const capturedReceipts = clone(cache);
    Net.actOnRoom(target, draft => {
      if (draft.gameId !== expectedGameId || draft.status !== 'person_voting' ||
          String(draft.personVoteSealGameId || '') !== expectedGameId) return false;
      for (const player of draft.players || []) {
        if (draft.personVotes && draft.personVotes[player.id]) continue;
        if (player.isBot) return false;
        const receipt = capturedReceipts[player.id];
        if (!receipt || receipt.gameId !== expectedGameId || !receipt.targetId || receipt.targetId === player.id || !U.byId(draft, receipt.targetId)) return false;
        if (!Engine.personVote(draft, player.id, receipt.targetId)) {
          console.error('[person-vote-finalize] receipt rejected', { playerId: player.id, gameId: expectedGameId });
          return false;
        }
      }
      return draft.status === 'gameover' && !!draft.gameOver;
    }).then(ok => {
      if (ok) personVoteFinalizeAttempts.delete(key);
      else GD.bus.emit('netwarn', '人物指認票已封存，正在確認八份票單與最終計分；請不要重複投票。');
    }).catch(error => {
      console.error('[person-vote-finalize] failed', error);
      GD.bus.emit('netwarn', '人物指認票已封存，但最終計分同步遇到網路問題，系統會保留票據並重試。');
    }).finally(() => {
      personVoteFinalizeInFlight.delete(key);
      const latest = room || bgRoom;
      if (latest && latest.gameId === expectedGameId && latest.status === 'person_voting' &&
          String(latest.personVoteSealGameId || '') === expectedGameId) {
        const attempts = (personVoteFinalizeAttempts.get(key) || 0) + 1;
        personVoteFinalizeAttempts.set(key, attempts);
        if (attempts <= 5) setTimeout(() => maybeFinalizePersonVotes(latest, personVoteCache.get(expectedGameId) || capturedReceipts), 800 * attempts);
      }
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
      ? personVoteCollection(target).where('gameId', '==', gameId)
      : personVoteCommitmentCollection(target).where('gameId', '==', gameId);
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
        snapshot.forEach(doc => {
          const data = doc.data();
          if (data && data.playerId && data.gameId === gameId && String(data.receiptId) === String(data.playerId)) {
            committedIds.add(String(data.playerId));
          }
        });
        personCommitmentCache.set(key, committedIds);
        applyCachedPersonCommitments(latest);
        publishVoteProgress(latest, 'person', committedIds);
        sealPersonVotes(latest, committedIds);
      }, error => {
        console.warn('[net] person-vote subscription failed', error && error.message);
        stopRoundVoteSubscription();
        scheduleVoteSubscriptionRetry(target, 'person', error);
        GD.bus.emit('netwarn', '人物指認票同步暫時中斷；系統會自動重試，票據會保留。');
      });
    } catch (error) {
      watchedRoundVoteKey = null;
      console.error('[net] cannot attach person-vote subscription', error);
    }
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
    let trustedRoundSealed = !!(currentRound && Number(active.voteSealRound) === Number(currentRound.roundNum));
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

    let confirmedReceipt = receipt;
    try {
      const confirmedSnap = await receiptRef.get();
      if (confirmedSnap && confirmedSnap.exists) confirmedReceipt = confirmedSnap.data() || receipt;
    } catch (_) { /* the transaction acknowledgement remains authoritative if this own-doc read fails */ }
    receiveRoundVoteReceipt(active, confirmedReceipt);
    return { ok: true, duplicate: receiptResult.duplicate && markerResult.duplicate, replacedAbstention: !!receiptResult.replacedAbstention, serverConfirmed: true };
  }

  function persistentPlayerId() {
    try {
      let id = localStorage.getItem('gudong_v9_pid') || sessionStorage.getItem('gudong_v9_pid');
      if (!id) id = U.uid('p');
      localStorage.setItem('gudong_v9_pid', id);
      sessionStorage.setItem('gudong_v9_pid', id);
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
    'roomId', 'gameId', 'status', 'mode', 'closed', 'rev',
    'updatedAt', 'hostId', 'hostAuthUid', 'playerAuth', 'currentRoundIdx', 'voteSealRound', 'personVoteSealGameId', 'playerIds',
    'turnStartTime', 'spectators', 'voteProgress'
  ];

  function packRoom(r) {
    if (!r) return r;
    const pub = {
      roomId: r.roomId, gameId: r.gameId, status: r.status, mode: r.mode,
      closed: !!r.closed, rev: r.rev || 0, updatedAt: r.updatedAt || Date.now(),
      hostId: r.hostId,
      hostAuthUid: ((r.players || []).find(p => p && p.id === r.hostId && !p.isBot) || {}).authUid || '',
      playerAuth: (r.players || []).filter(p => p && !p.isBot && p.authUid).map(p => ({ id: p.id, uid: p.authUid })),
      currentRoundIdx: r.currentRoundIdx || 0,
      voteSealRound: Number(r.voteSealRound) || 0,
      personVoteSealGameId: String(r.personVoteSealGameId || ''),
      playerIds: (r.players || []).map(p => p && p.id).filter(Boolean),
      turnStartTime: r.turnStartTime || Date.now(),
      spectators: r.spectators || [],
      voteProgress: r.voteProgress || null,
      lobbyPlayers: (r.players || []).map(p => ({ id: p.id, name: p.name, isBot: p.isBot, replacedHumanId: p.replacedHumanId || '', reclaimable: p.reclaimable === true }))
    };

    const secret = { ...r };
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

  function syncHostAuthUid(target) {
    if (!target) return;
    const host = (target.players || []).find(player => player && !player.isBot && String(player.id) === String(target.hostId));
    target.hostAuthUid = host && host.authUid ? String(host.authUid) : '';
  }

  const localPlayerId = persistentPlayerId();

  const Net = {
    myId: localPlayerId,
    localPlayerId: () => localPlayerId,
    setMyId(id) { Net.myId = String(id || localPlayerId); return Net.myId; },
    waitForPendingSeatTakeover: () => pendingSeatTakeover,
    room: () => room,
    bgRoom: () => bgRoom,
    mode: () => mode,
    me: () => (room ? U.byId(room, Net.myId) : null),
    isSpectator: target => isSpectatorSeat(target || room || bgRoom, Net.myId),
    onlineAvailable: () => !!db,
    submitVote(ballot) { return submitVote(ballot); },
    submitPersonVote(targetId) { return submitPersonVote(targetId); },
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
    // 個人策略資料庫：每位 Google 使用者只讀寫自己的經驗，避免跨帳號洩漏賽局私有資料。
    memoryAPI() {
      const uid = Net.user && Net.user.uid && auth && auth.currentUser && !auth.currentUser.isAnonymous
        ? String(Net.user.uid) : '';
      if (!db || !uid) return null;
      const rootRef = db.collection('GudongOnlineMemory').doc(uid);
      return {
        async readCards(role, limit = 600) {
          const safeLimit = Math.max(1, Math.min(600, Number(limit) || 600));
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
      try {
        if (typeof firebase === 'undefined') return;
        if (!firebase.apps.length) firebase.initializeApp(GD.FIREBASE_CONFIG);
        db = firebase.firestore();
        auth = firebase.auth();
        auth.onAuthStateChanged(u => {
          if (u && !u.isAnonymous) {
            Net.user = { uid: u.uid, name: String(u.displayName || (u.email || '').split('@')[0] || '').slice(0, 10), email: u.email || '' };
            GD.bus.emit('auth', Net.user);
          } else if (!u) auth.signInAnonymously().catch(error => { console.error('[net] Anonymous Firebase sign-in failed', error); });
        });
      } catch (e) { console.warn('[net] Firebase 無法初始化，僅提供單人模式：', e); db = null; }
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

    act(fn) {
      const p = chain.then(() => run(fn));
      chain = p.catch(() => {});
      return p;
    },

    actOnRoom(targetRoom, fn, targetMode = mode, options = {}) {
      const p = chain.then(() => run(fn, targetRoom, targetMode, !!(options && options.throwOnFinalError)));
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

    async join({ code, name, asMode, fillBots = false, spectatorOnly = false }) {
      // 若剛從進行中的賽局離開，必須先確定 AI 接管已寫入；否則快速重入可能讀到舊的人類座位。
      try { await pendingSeatTakeover; } catch (error) { console.warn('[net] 等待座位接管完成時發生錯誤', error); }
      Net.leave(true, true);
      if (asMode === 'online' && !db) throw new Error('Firebase 連線未初始化，線上模式已停止；請確認網路與 Firebase SDK 載入狀態。');
      mode = asMode === 'online' ? 'online' : 'solo';
      const key = docId(code);
      let existing = null;
      const cleanName = String(name || '掌眼人').trim();

      if (mode === 'online') {
        await waitForAuth();
        try {
          const snap = await withTimeout(db.doc(`${C.ROOM_COLLECTION}/${key}`).get(), 7000);
          existing = snap.exists ? unpackRoom(snap.data()) : null;
        } catch (e) {
          console.error('[net] 線上房間讀取失敗，拒絕降級為單機模式', e);
          throw new Error('無法讀取雲端房間；為避免誤開本機房間，線上加入已取消。請檢查網路後重試。');
        }
      } else {
        existing = unpackRoom(GD.store.get(C.STORAGE.room + code, null));
      }

      if (existing && (existing.closed || Date.now() - (existing.updatedAt || 0) > C.ROOM_STALE_MS)) existing = null;
      room = existing || Engine.newRoom(code, Net.myId);
      room.mode = mode;

      const ok = await Net.act(r => {
        if (!r.spectators) r.spectators = [];

        const byIdPlayer = r.players.find(p => p.id === Net.myId);
        const forceSpectator = mode === 'online' && spectatorOnly === true;
        // 遊戲進行中絕不只憑暱稱冒領真人座位；同名只能在等待大廳協助找回。
        const byNamePlayer = mode === 'solo' && r.status === 'waiting'
          ? r.players.find(p => !p.isBot && String(p.name).trim() === cleanName)
          : null;
        const ownedBotSeat = !byIdPlayer && Engine.reclaimBotSeat
          ? r.players.find(p => p && p.isBot && String(p.replacedHumanId || '') === String(Net.myId) && p.reclaimable === true)
          : null;
        const mine = byIdPlayer || byNamePlayer;

        if (forceSpectator) {
          // A spectator-only join never occupies a player slot, takes a Bot,
          // or enters the human playerIds list. Abort if the game reverted to
          // the waiting room between Worker rejection and this transaction.
          if (r.status === 'waiting' || r.closed) return false;
          const spec = r.spectators.find(s => String(s.id) === String(Net.myId));
          if (spec) spec.name = cleanName;
          else {
            r.spectators.push({ id: Net.myId, name: cleanName });
            if (r.spectators.length > 20) r.spectators.shift();
          }
        } else if (ownedBotSeat) {
          if (!Engine.reclaimBotSeat(r, Net.myId, cleanName, mode !== 'online')) return false;
        } else if (mine) {
          if (Engine.reclaimPlayer) {
            Engine.reclaimPlayer(r, mine.id, Net.myId, cleanName, mode !== 'online');
          } else {
            mine.id = Net.myId;
            mine.name = cleanName;
          }
        } else if (r.status === 'waiting' && r.players.length < 8) {
          r.spectators = r.spectators.filter(s => s.id !== Net.myId && (mode === 'solo' ? s.name !== cleanName : true));
          if (!Engine.addPlayer(r, { id: Net.myId, name: cleanName, matchByName: mode !== 'online' })) return false;
        } else if (r.status === 'waiting' && r.players.length >= 8 && r.players.some(p => p.isBot)) {
          r.spectators = r.spectators.filter(s => s.id !== Net.myId && (mode === 'solo' ? s.name !== cleanName : true));
          if (!Engine.addPlayer(r, { id: Net.myId, name: cleanName, matchByName: mode !== 'online' })) return false;
        } else {
          const spec = r.spectators.find(s => s.id === Net.myId) ||
            (mode === 'solo' ? r.spectators.find(s => s.name === cleanName) : null);
          if (spec) {
            spec.id = Net.myId;
            spec.name = cleanName;
          } else {
            r.spectators.push({ id: Net.myId, name: cleanName });
            if (r.spectators.length > 20) r.spectators.shift();
          }
        }

        const hostValid = r.hostId && (
          r.players.some(p => p.id === r.hostId && !p.isBot) ||
          r.spectators.some(s => s.id === r.hostId)
        );
        if (!hostValid) {
          const nextHost = r.players.find(p => !p.isBot);
          // A read-only spectator must never become the fallback host when a
          // room has no remaining human seat.
          r.hostId = nextHost ? nextHost.id : (forceSpectator ? null : Net.myId);
        }
        const signedInUid = mode === 'online' && auth && auth.currentUser ? String(auth.currentUser.uid || '') : '';
        const seatedMe = r.players.find(p => p && p.id === Net.myId && !p.isBot);
        if (seatedMe && signedInUid) seatedMe.authUid = signedInUid;
        r.mode = mode;
        if (fillBots && r.status === 'waiting' && r.players.length < 8) { Engine.fillBots(r); }
        return true;
      });
      if (!ok) { room = null; throw new Error('房間處理失敗，無法加入'); }

      if (mode === 'online') subscribe(key);
      GD.bus.emit('joined', room);
      return room;
    },

    leave(silent, hardStop = false) {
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

      if (!hardStop && room && room.status !== 'waiting' && room.status !== 'gameover') {
        const leavingRoom = room;
        const leavingMode = mode;
        const leavingPlayerId = Net.myId;
        bgRoom = leavingRoom;
        room = null;
        if (Engine.replaceWithBot) {
          // Capture the old identity before any subsequent join can switch Net.myId.
          const task = Net.actOnRoom(leavingRoom, r => {
            const meInSeat = r.players.find(p => p.id === leavingPlayerId && !p.isBot);
            if (!meInSeat) return false;
            const wasHost = r.hostId === leavingPlayerId;
            Engine.replaceWithBot(r, leavingPlayerId, 'self-leave');
            const nextHost = r.players.find(p => p && !p.isBot && p.id === r.hostId);
            r.hostAuthUid = nextHost && nextHost.authUid ? nextHost.authUid : '';
            return true;
          }, leavingMode);
          pendingSeatTakeover = task.then(async ok => {
            if (!ok) console.warn('[net] 真人離席後的 AI 座位接管未完成');
            if (ok && leavingMode === 'online' && GD.RoomSecurity && GD.RoomSecurity.deactivateOwnSeat) {
              try { await GD.RoomSecurity.deactivateOwnSeat(leavingRoom); }
              catch (error) { console.warn('[net] 離席座位停用延後處理', error && error.message || error); }
            }
            if (GD.Driver && GD.Driver.schedule) GD.Driver.schedule();
            return ok;
          }).catch(error => {
            console.error('[net] 真人離席後的 AI 座位接管失敗', error);
            return false;
          });
        }
        if (!silent) GD.bus.emit('left');
        return pendingSeatTakeover;
      }

      if (!hardStop && room && (room.status === 'waiting' || room.status === 'gameover')) {
        const leavingRoom = room;
        const leavingMode = mode;
        const leavingPlayerId = Net.myId;
        bgRoom = leavingRoom;
        room = null;
        const task = Net.actOnRoom(leavingRoom, r => {
          const index = r.players.findIndex(p => p && p.id === leavingPlayerId && !p.isBot);
          if (index < 0) return false;
          const wasHost = String(r.hostId || '') === String(leavingPlayerId);
          r.players.splice(index, 1);
          if (Array.isArray(r.spectators)) {
            r.spectators = r.spectators.filter(s => String(s.id) !== String(leavingPlayerId));
          }
          if (wasHost) {
            const nextHost = r.players.find(p => p && !p.isBot);
            r.hostId = nextHost ? nextHost.id : null;
            r.hostAuthUid = nextHost && nextHost.authUid ? nextHost.authUid : '';
          }
          if (!r.players.some(p => p && !p.isBot)) r.closed = true;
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

    async lobby() {
      const now = Date.now(), out = [];
      let candidateToAdopt = null;

      const consider = (data, source) => {
        if (!data || !data.roomId) return;
        const stale = now - (data.updatedAt || 0) > C.ROOM_STALE_MS;
        if (stale || data.closed) return;

        const pList = data.lobbyPlayers || data.players || [];
        const humans = pList.filter(p => !p.isBot).map(p => p.name);

        out.push({
          code: data.roomId, source, status: data.status, round: (data.currentRoundIdx || 0) + 1,
          humans, total: pList.length, updatedAt: data.updatedAt || 0, mode: data.mode || source
        });

        if (!room && data.status !== 'waiting' && data.status !== 'gameover') {
          const sameBackgroundRoom = bgRoom && bgRoom.roomId === data.roomId;
          if (humans.length === 0 || sameBackgroundRoom) {
            if (!candidateToAdopt) candidateToAdopt = { data, source };
          }
        }
      };

      const staleOnline = [];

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

          const snap = await withTimeout(db.collection(C.ROOM_COLLECTION).orderBy('updatedAt', 'desc').limit(40).get(), 6000);
          snap.forEach(d => {
            if (!d.id.startsWith(C.ROOM_PREFIX)) return;
            const data = d.data();
            if (!data.closed && now - (data.updatedAt || 0) > C.ROOM_STALE_MS) staleOnline.push(d.ref);
            consider(data, 'online');
          });
        } catch (e) { console.warn('[net] 大廳讀取失敗', e && e.message); }
      }
      GD.store.keys(C.STORAGE.room).forEach(k => {
        const data = unpackRoom(GD.store.get(k, null));
        if (!data) return;
        if (!data.closed && now - (data.updatedAt || 0) > C.ROOM_STALE_MS) { data.closed = true; GD.store.set(k, packRoom(data)); return; }
        if (!(db && out.some(o => o.code === data.roomId && o.source === 'online'))) consider(data, 'solo');
      });
      staleOnline.forEach(ref => ref.set({ closed: true }, { merge: true }).catch(() => {}));

      if (!room && candidateToAdopt) {
        Net.adoptInBackground(candidateToAdopt.data, candidateToAdopt.source);
      }

      return out.sort((a, b) => b.updatedAt - a.updatedAt);
    }
  };

  async function run(fn, activeOverride = null, modeOverride = mode, throwFinalError = false) {
    const active = activeOverride || room || bgRoom;
    const activeMode = modeOverride || mode;
    if (!active) return false;
    if (activeMode === 'online' && db) {
      const ref = db.doc(`${C.ROOM_COLLECTION}/${docId(active.roomId)}`);
      // Firestore already retries optimistic transaction conflicts internally. Do not wrap
      // it in Promise.race: a timeout does not cancel the underlying transaction and can
      // create overlapping retries from the same client.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = await db.runTransaction(async tx => {
            const snap = await tx.get(ref);
            const base = snap.exists ? unpackRoom(snap.data()) : active;
            const draft = clone(base);
            let ok = false;
            try { ok = fn(draft); } catch (e) { console.error('[act]', e); }
            if (!ok) return { aborted: true, latest: base };
            draft.rev = (base.rev || 0) + 1;
            draft.updatedAt = Date.now();
            const clean = clone(draft);
            tx.set(ref, packRoom(clean));
            return { aborted: false, clean };
          }, { maxAttempts: 10 });

          if (!result || result.aborted) {
            if (result && result.latest && (result.latest.rev || 0) > (active.rev || 0)) {
              Net.commit(result.latest);
            }
            return false;
          }
          Net.commit(result.clean);
          return true;
        } catch (e) {
          if (isFinalFirestoreError(e)) {
            console.warn('[net] 遠端交易被拒絕，不再重試：', e && (e.code || e.message));
            if (room) GD.bus.emit('netwarn', 'Firestore 拒絕這次操作（權限或額度），已停止重試；請稍後再試。');
            if (throwFinalError) throw e;
            return false;
          }
          console.warn(`[net] 遠端交易重試 (${attempt + 1}/3)：`, e && e.message);
          if (attempt < 2) await sleep(300 * (attempt + 1) + Math.random() * 250);
        }
      }
      if (room) GD.bus.emit('netwarn', '網路延遲過高，請再點擊一次確認動作');
      return false;
    }

    const draft = clone(active);
    let ok = false;
    try { ok = fn(draft); } catch (e) { console.error('[act]', e); }
    if (!ok) return false;
    draft.rev = (active.rev || 0) + 1;
    draft.updatedAt = Date.now();
    Net.commit(draft);
    return true;
  }

  function subscribe(key) {
    stopRoundVoteSubscription();
    unsub = db.doc(`${C.ROOM_COLLECTION}/${key}`).onSnapshot(snap => {
      const active = room || bgRoom;
      if (!snap.exists || !active) return;
      const raw = snap.data();
      
      const remote = unpackRoom(raw);
      if (remote.closed) {
        if (room) GD.bus.emit('closed');
        bgRoom = null;
        return;
      }
      const progressChanged = JSON.stringify(remote.voteProgress || null) !== JSON.stringify(active.voteProgress || null);
      if ((remote.rev || 0) > (active.rev || 0) || remote.gameId !== active.gameId || progressChanged) {
        Net.commit(remote);
      } else {
        applyCachedRoundVotes(active);
        syncRoundVoteSubscription(active);
      }
    }, err => console.warn('[net] 訂閱中斷', err && err.message));
    syncRoundVoteSubscription(room || bgRoom);
  }

  GD.Net = Net;

  if (typeof module !== 'undefined' && module.exports) module.exports = GD.Net;
})(typeof window !== 'undefined' ? window : global);

  function maybeFinalizePersonVotes(target, receipts) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!currentUid || !target || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target)) || target.status !== 'person_voting' ||
        !Array.isArray(target.players) || target.players.length !== 8 || !GD.RoomSecurity || !GD.RoomSecurity.isPersonSealed(target)) return;
    const cache = receipts || personVoteCache.get(String(target.gameId)) || {};
    const allReady = target.players.every(player => player && (player.isBot
      ? !!(target.personVotes && target.personVotes[player.id])
      : !!(cache[player.id] && cache[player.id].targetId)));
    if (!allReady) return;

    const expectedGameId = String(target.gameId);
    const key = `${target.roomId}|${expectedGameId}|person`;
    if (personVoteFinalizeInFlight.has(key)) return;
    personVoteFinalizeInFlight.add(key);
    const capturedReceipts = clone(cache);
    Net.actOnRoom(target, draft => {
      if (draft.gameId !== expectedGameId || draft.status !== 'person_voting' ||
          String(draft.personVoteSealGameId || '') !== expectedGameId) return false;
      for (const player of draft.players || []) {
        if (draft.personVotes && draft.personVotes[player.id]) continue;
        if (player.isBot) return false;
        const receipt = capturedReceipts[player.id];
        if (!receipt || receipt.gameId !== expectedGameId || !receipt.targetId || receipt.targetId === player.id || !U.byId(draft, receipt.targetId)) return false;
        if (!Engine.personVote(draft, player.id, receipt.targetId)) {
          console.error('[person-vote-finalize] receipt rejected', { playerId: player.id, gameId: expectedGameId });
          return false;
        }
      }
      return draft.status === 'gameover' && !!draft.gameOver;
    }).then(ok => {
      if (ok) personVoteFinalizeAttempts.delete(key);
      else GD.bus.emit('netwarn', '人物指認票已封存，正在確認八份票單與最終計分；請不要重複投票。');
    }).catch(error => {
      console.error('[person-vote-finalize] failed', error);
      GD.bus.emit('netwarn', '人物指認票已封存，但最終計分同步遇到網路問題，系統會保留票據並重試。');
    }).finally(() => {
      personVoteFinalizeInFlight.delete(key);
      const latest = room || bgRoom;
      if (latest && latest.gameId === expectedGameId && latest.status === 'person_voting' &&
          String(latest.personVoteSealGameId || '') === expectedGameId) {
        const attempts = (personVoteFinalizeAttempts.get(key) || 0) + 1;
        personVoteFinalizeAttempts.set(key, attempts);
        if (attempts <= 5) setTimeout(() => maybeFinalizePersonVotes(latest, personVoteCache.get(expectedGameId) || capturedReceipts), 800 * attempts);
      }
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
      ? personVoteCollection(target).where('gameId', '==', gameId)
      : personVoteCommitmentCollection(target).where('gameId', '==', gameId);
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
        snapshot.forEach(doc => {
          const data = doc.data();
          if (data && data.playerId && data.gameId === gameId && String(data.receiptId) === String(data.playerId)) {
            committedIds.add(String(data.playerId));
          }
        });
        personCommitmentCache.set(key, committedIds);
        applyCachedPersonCommitments(latest);
        publishVoteProgress(latest, 'person', committedIds);
        sealPersonVotes(latest, committedIds);
      }, error => {
        console.warn('[net] person-vote subscription failed', error && error.message);
        stopRoundVoteSubscription();
        scheduleVoteSubscriptionRetry(target, 'person', error);
        GD.bus.emit('netwarn', '人物指認票同步暫時中斷；系統會自動重試，票據會保留。');
      });
    } catch (error) {
      watchedRoundVoteKey = null;
      console.error('[net] cannot attach person-vote subscription', error);
    }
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
    let trustedRoundSealed = !!(currentRound && Number(active.voteSealRound) === Number(currentRound.roundNum));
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

    let confirmedReceipt = receipt;
    try {
      const confirmedSnap = await receiptRef.get();
      if (confirmedSnap && confirmedSnap.exists) confirmedReceipt = confirmedSnap.data() || receipt;
    } catch (_) { /* the transaction acknowledgement remains authoritative if this own-doc read fails */ }
    receiveRoundVoteReceipt(active, confirmedReceipt);
    return { ok: true, duplicate: receiptResult.duplicate && markerResult.duplicate, replacedAbstention: !!receiptResult.replacedAbstention, serverConfirmed: true };
  }

  function persistentPlayerId() {
    try {
      let id = localStorage.getItem('gudong_v9_pid') || sessionStorage.getItem('gudong_v9_pid');
      if (!id) id = U.uid('p');
      localStorage.setItem('gudong_v9_pid', id);
      sessionStorage.setItem('gudong_v9_pid', id);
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
    'roomId', 'gameId', 'status', 'mode', 'closed', 'rev',
    'updatedAt', 'hostId', 'hostAuthUid', 'playerAuth', 'currentRoundIdx', 'voteSealRound', 'personVoteSealGameId', 'playerIds',
    'turnStartTime', 'spectators', 'voteProgress'
  ];

  function packRoom(r) {
    if (!r) return r;
    const pub = {
      roomId: r.roomId, gameId: r.gameId, status: r.status, mode: r.mode,
      closed: !!r.closed, rev: r.rev || 0, updatedAt: r.updatedAt || Date.now(),
      hostId: r.hostId,
      hostAuthUid: ((r.players || []).find(p => p && p.id === r.hostId && !p.isBot) || {}).authUid || '',
      playerAuth: (r.players || []).filter(p => p && !p.isBot && p.authUid).map(p => ({ id: p.id, uid: p.authUid })),
      currentRoundIdx: r.currentRoundIdx || 0,
      voteSealRound: Number(r.voteSealRound) || 0,
      personVoteSealGameId: String(r.personVoteSealGameId || ''),
      playerIds: (r.players || []).map(p => p && p.id).filter(Boolean),
      turnStartTime: r.turnStartTime || Date.now(),
      spectators: r.spectators || [],
      voteProgress: r.voteProgress || null,
      lobbyPlayers: (r.players || []).map(p => ({ id: p.id, name: p.name, isBot: p.isBot, replacedHumanId: p.replacedHumanId || '', reclaimable: p.reclaimable === true }))
    };

    const secret = { ...r };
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

  function syncHostAuthUid(target) {
    if (!target) return;
    const host = (target.players || []).find(player => player && !player.isBot && String(player.id) === String(target.hostId));
    target.hostAuthUid = host && host.authUid ? String(host.authUid) : '';
  }

  const localPlayerId = persistentPlayerId();

  const Net = {
    myId: localPlayerId,
    localPlayerId: () => localPlayerId,
    setMyId(id) { Net.myId = String(id || localPlayerId); return Net.myId; },
    waitForPendingSeatTakeover: () => pendingSeatTakeover,
    room: () => room,
    bgRoom: () => bgRoom,
    mode: () => mode,
    me: () => (room ? U.byId(room, Net.myId) : null),
    isSpectator: target => isSpectatorSeat(target || room || bgRoom, Net.myId),
    onlineAvailable: () => !!db,
    submitVote(ballot) { return submitVote(ballot); },
    submitPersonVote(targetId) { return submitPersonVote(targetId); },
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
    // 個人策略資料庫：每位 Google 使用者只讀寫自己的經驗，避免跨帳號洩漏賽局私有資料。
    memoryAPI() {
      const uid = Net.user && Net.user.uid && auth && auth.currentUser && !auth.currentUser.isAnonymous
        ? String(Net.user.uid) : '';
      if (!db || !uid) return null;
      const rootRef = db.collection('GudongOnlineMemory').doc(uid);
      return {
        async readCards(role, limit = 600) {
          const safeLimit = Math.max(1, Math.min(600, Number(limit) || 600));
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
      try {
        if (typeof firebase === 'undefined') return;
        if (!firebase.apps.length) firebase.initializeApp(GD.FIREBASE_CONFIG);
        db = firebase.firestore();
        auth = firebase.auth();
        auth.onAuthStateChanged(u => {
          if (u && !u.isAnonymous) {
            Net.user = { uid: u.uid, name: String(u.displayName || (u.email || '').split('@')[0] || '').slice(0, 10), email: u.email || '' };
            GD.bus.emit('auth', Net.user);
          } else if (!u) auth.signInAnonymously().catch(error => { console.error('[net] Anonymous Firebase sign-in failed', error); });
        });
      } catch (e) { console.warn('[net] Firebase 無法初始化，僅提供單人模式：', e); db = null; }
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

    act(fn) {
      const p = chain.then(() => run(fn));
      chain = p.catch(() => {});
      return p;
    },

    actOnRoom(targetRoom, fn, targetMode = mode, options = {}) {
      const p = chain.then(() => run(fn, targetRoom, targetMode, !!(options && options.throwOnFinalError)));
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

    async join({ code, name, asMode, fillBots = false, spectatorOnly = false }) {
      // 若剛從進行中的賽局離開，必須先確定 AI 接管已寫入；否則快速重入可能讀到舊的人類座位。
      try { await pendingSeatTakeover; } catch (error) { console.warn('[net] 等待座位接管完成時發生錯誤', error); }
      Net.leave(true, true);
      if (asMode === 'online' && !db) throw new Error('Firebase 連線未初始化，線上模式已停止；請確認網路與 Firebase SDK 載入狀態。');
      mode = asMode === 'online' ? 'online' : 'solo';
      const key = docId(code);
      let existing = null;
      const cleanName = String(name || '掌眼人').trim();

      if (mode === 'online') {
        await waitForAuth();
        try {
          const snap = await withTimeout(db.doc(`${C.ROOM_COLLECTION}/${key}`).get(), 7000);
          existing = snap.exists ? unpackRoom(snap.data()) : null;
        } catch (e) {
          console.error('[net] 線上房間讀取失敗，拒絕降級為單機模式', e);
          throw new Error('無法讀取雲端房間；為避免誤開本機房間，線上加入已取消。請檢查網路後重試。');
        }
      } else {
        existing = unpackRoom(GD.store.get(C.STORAGE.room + code, null));
      }

      if (existing && (existing.closed || Date.now() - (existing.updatedAt || 0) > C.ROOM_STALE_MS)) existing = null;
      room = existing || Engine.newRoom(code, Net.myId);
      room.mode = mode;

      const ok = await Net.act(r => {
        if (!r.spectators) r.spectators = [];

        const byIdPlayer = r.players.find(p => p.id === Net.myId);
        const forceSpectator = mode === 'online' && spectatorOnly === true;
        // 遊戲進行中絕不只憑暱稱冒領真人座位；同名只能在等待大廳協助找回。
        const byNamePlayer = mode === 'solo' && r.status === 'waiting'
          ? r.players.find(p => !p.isBot && String(p.name).trim() === cleanName)
          : null;
        const ownedBotSeat = !byIdPlayer && Engine.reclaimBotSeat
          ? r.players.find(p => p && p.isBot && String(p.replacedHumanId || '') === String(Net.myId) && p.reclaimable === true)
          : null;
        const mine = byIdPlayer || byNamePlayer;

        if (forceSpectator) {
          // A spectator-only join never occupies a player slot, takes a Bot,
          // or enters the human playerIds list. Abort if the game reverted to
          // the waiting room between Worker rejection and this transaction.
          if (r.status === 'waiting' || r.closed) return false;
          const spec = r.spectators.find(s => String(s.id) === String(Net.myId));
          if (spec) spec.name = cleanName;
          else {
            r.spectators.push({ id: Net.myId, name: cleanName });
            if (r.spectators.length > 20) r.spectators.shift();
          }
        } else if (ownedBotSeat) {
          if (!Engine.reclaimBotSeat(r, Net.myId, cleanName, mode !== 'online')) return false;
        } else if (mine) {
          if (Engine.reclaimPlayer) {
            Engine.reclaimPlayer(r, mine.id, Net.myId, cleanName, mode !== 'online');
          } else {
            mine.id = Net.myId;
            mine.name = cleanName;
          }
        } else if (r.status === 'waiting' && r.players.length < 8) {
          r.spectators = r.spectators.filter(s => s.id !== Net.myId && (mode === 'solo' ? s.name !== cleanName : true));
          if (!Engine.addPlayer(r, { id: Net.myId, name: cleanName, matchByName: mode !== 'online' })) return false;
        } else if (r.status === 'waiting' && r.players.length >= 8 && r.players.some(p => p.isBot)) {
          r.spectators = r.spectators.filter(s => s.id !== Net.myId && (mode === 'solo' ? s.name !== cleanName : true));
          if (!Engine.addPlayer(r, { id: Net.myId, name: cleanName, matchByName: mode !== 'online' })) return false;
        } else {
          const spec = r.spectators.find(s => s.id === Net.myId) ||
            (mode === 'solo' ? r.spectators.find(s => s.name === cleanName) : null);
          if (spec) {
            spec.id = Net.myId;
            spec.name = cleanName;
          } else {
            r.spectators.push({ id: Net.myId, name: cleanName });
            if (r.spectators.length > 20) r.spectators.shift();
          }
        }

        const hostValid = r.hostId && (
          r.players.some(p => p.id === r.hostId && !p.isBot) ||
          r.spectators.some(s => s.id === r.hostId)
        );
        if (!hostValid) {
          const nextHost = r.players.find(p => !p.isBot);
          // A read-only spectator must never become the fallback host when a
          // room has no remaining human seat.
          r.hostId = nextHost ? nextHost.id : (forceSpectator ? null : Net.myId);
        }
        const signedInUid = mode === 'online' && auth && auth.currentUser ? String(auth.currentUser.uid || '') : '';
        const seatedMe = r.players.find(p => p && p.id === Net.myId && !p.isBot);
        if (seatedMe && signedInUid) seatedMe.authUid = signedInUid;
        r.mode = mode;
        if (fillBots && r.status === 'waiting' && r.players.length < 8) { Engine.fillBots(r); }
        return true;
      });
      if (!ok) { room = null; throw new Error('房間處理失敗，無法加入'); }

      if (mode === 'online') subscribe(key);
      GD.bus.emit('joined', room);
      return room;
    },

    leave(silent, hardStop = false) {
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

      if (!hardStop && room && room.status !== 'waiting' && room.status !== 'gameover') {
        const leavingRoom = room;
        const leavingMode = mode;
        const leavingPlayerId = Net.myId;
        bgRoom = leavingRoom;
        room = null;
        if (Engine.replaceWithBot) {
          // Capture the old identity before any subsequent join can switch Net.myId.
          const task = Net.actOnRoom(leavingRoom, r => {
            const meInSeat = r.players.find(p => p.id === leavingPlayerId && !p.isBot);
            if (!meInSeat) return false;
            const wasHost = r.hostId === leavingPlayerId;
            Engine.replaceWithBot(r, leavingPlayerId, 'self-leave');
            const nextHost = r.players.find(p => p && !p.isBot && p.id === r.hostId);
            r.hostAuthUid = nextHost && nextHost.authUid ? nextHost.authUid : '';
            return true;
          }, leavingMode);
          pendingSeatTakeover = task.then(async ok => {
            if (!ok) console.warn('[net] 真人離席後的 AI 座位接管未完成');
            if (ok && leavingMode === 'online' && GD.RoomSecurity && GD.RoomSecurity.deactivateOwnSeat) {
              try { await GD.RoomSecurity.deactivateOwnSeat(leavingRoom); }
              catch (error) { console.warn('[net] 離席座位停用延後處理', error && error.message || error); }
            }
            if (GD.Driver && GD.Driver.schedule) GD.Driver.schedule();
            return ok;
          }).catch(error => {
            console.error('[net] 真人離席後的 AI 座位接管失敗', error);
            return false;
          });
        }
        if (!silent) GD.bus.emit('left');
        return pendingSeatTakeover;
      }

      if (!hardStop && room && (room.status === 'waiting' || room.status === 'gameover')) {
        const leavingRoom = room;
        const leavingMode = mode;
        const leavingPlayerId = Net.myId;
        bgRoom = leavingRoom;
        room = null;
        const task = Net.actOnRoom(leavingRoom, r => {
          const index = r.players.findIndex(p => p && p.id === leavingPlayerId && !p.isBot);
          if (index < 0) return false;
          const wasHost = String(r.hostId || '') === String(leavingPlayerId);
          r.players.splice(index, 1);
          if (Array.isArray(r.spectators)) {
            r.spectators = r.spectators.filter(s => String(s.id) !== String(leavingPlayerId));
          }
          if (wasHost) {
            const nextHost = r.players.find(p => p && !p.isBot);
            r.hostId = nextHost ? nextHost.id : null;
            r.hostAuthUid = nextHost && nextHost.authUid ? nextHost.authUid : '';
          }
          if (!r.players.some(p => p && !p.isBot)) r.closed = true;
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

    async lobby() {
      const now = Date.now(), out = [];
      let candidateToAdopt = null;

      const consider = (data, source) => {
        if (!data || !data.roomId) return;
        const stale = now - (data.updatedAt || 0) > C.ROOM_STALE_MS;
        if (stale || data.closed) return;

        const pList = data.lobbyPlayers || data.players || [];
        const humans = pList.filter(p => !p.isBot).map(p => p.name);

        out.push({
          code: data.roomId, source, status: data.status, round: (data.currentRoundIdx || 0) + 1,
          humans, total: pList.length, updatedAt: data.updatedAt || 0, mode: data.mode || source
        });

        if (!room && data.status !== 'waiting' && data.status !== 'gameover') {
          const sameBackgroundRoom = bgRoom && bgRoom.roomId === data.roomId;
          if (humans.length === 0 || sameBackgroundRoom) {
            if (!candidateToAdopt) candidateToAdopt = { data, source };
          }
        }
      };

      const staleOnline = [];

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

          const snap = await withTimeout(db.collection(C.ROOM_COLLECTION).orderBy('updatedAt', 'desc').limit(40).get(), 6000);
          snap.forEach(d => {
            if (!d.id.startsWith(C.ROOM_PREFIX)) return;
            const data = d.data();
            if (!data.closed && now - (data.updatedAt || 0) > C.ROOM_STALE_MS) staleOnline.push(d.ref);
            consider(data, 'online');
          });
        } catch (e) { console.warn('[net] 大廳讀取失敗', e && e.message); }
      }
      GD.store.keys(C.STORAGE.room).forEach(k => {
        const data = unpackRoom(GD.store.get(k, null));
        if (!data) return;
        if (!data.closed && now - (data.updatedAt || 0) > C.ROOM_STALE_MS) { data.closed = true; GD.store.set(k, packRoom(data)); return; }
        if (!(db && out.some(o => o.code === data.roomId && o.source === 'online'))) consider(data, 'solo');
      });
      staleOnline.forEach(ref => ref.set({ closed: true }, { merge: true }).catch(() => {}));

      if (!room && candidateToAdopt) {
        Net.adoptInBackground(candidateToAdopt.data, candidateToAdopt.source);
      }

      return out.sort((a, b) => b.updatedAt - a.updatedAt);
    }
  };

  async function run(fn, activeOverride = null, modeOverride = mode, throwFinalError = false) {
    const active = activeOverride || room || bgRoom;
    const activeMode = modeOverride || mode;
    if (!active) return false;
    if (activeMode === 'online' && db) {
      const ref = db.doc(`${C.ROOM_COLLECTION}/${docId(active.roomId)}`);
      // Firestore already retries optimistic transaction conflicts internally. Do not wrap
      // it in Promise.race: a timeout does not cancel the underlying transaction and can
      // create overlapping retries from the same client.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = await db.runTransaction(async tx => {
            const snap = await tx.get(ref);
            const base = snap.exists ? unpackRoom(snap.data()) : active;
            const draft = clone(base);
            let ok = false;
            try { ok = fn(draft); } catch (e) { console.error('[act]', e); }
            if (!ok) return { aborted: true, latest: base };
            draft.rev = (base.rev || 0) + 1;
            draft.updatedAt = Date.now();
            const clean = clone(draft);
            tx.set(ref, packRoom(clean));
            return { aborted: false, clean };
          }, { maxAttempts: 10 });

          if (!result || result.aborted) {
            if (result && result.latest && (result.latest.rev || 0) > (active.rev || 0)) {
              Net.commit(result.latest);
            }
            return false;
          }
          Net.commit(result.clean);
          return true;
        } catch (e) {
          if (isFinalFirestoreError(e)) {
            console.warn('[net] 遠端交易被拒絕，不再重試：', e && (e.code || e.message));
            if (room) GD.bus.emit('netwarn', 'Firestore 拒絕這次操作（權限或額度），已停止重試；請稍後再試。');
            if (throwFinalError) throw e;
            return false;
          }
          console.warn(`[net] 遠端交易重試 (${attempt + 1}/3)：`, e && e.message);
          if (attempt < 2) await sleep(300 * (attempt + 1) + Math.random() * 250);
        }
      }
      if (room) GD.bus.emit('netwarn', '網路延遲過高，請再點擊一次確認動作');
      return false;
    }

    const draft = clone(active);
    let ok = false;
    try { ok = fn(draft); } catch (e) { console.error('[act]', e); }
    if (!ok) return false;
    draft.rev = (active.rev || 0) + 1;
    draft.updatedAt = Date.now();
    Net.commit(draft);
    return true;
  }

  function subscribe(key) {
    stopRoundVoteSubscription();
    unsub = db.doc(`${C.ROOM_COLLECTION}/${key}`).onSnapshot(snap => {
      const active = room || bgRoom;
      if (!snap.exists || !active) return;
      const raw = snap.data();
      
      const remote = unpackRoom(raw);
      if (remote.closed) {
        if (room) GD.bus.emit('closed');
        bgRoom = null;
        return;
      }
      const progressChanged = JSON.stringify(remote.voteProgress || null) !== JSON.stringify(active.voteProgress || null);
      if ((remote.rev || 0) > (active.rev || 0) || remote.gameId !== active.gameId || progressChanged) {
        Net.commit(remote);
      } else {
        applyCachedRoundVotes(active);
        syncRoundVoteSubscription(active);
      }
    }, err => console.warn('[net] 訂閱中斷', err && err.message));
    syncRoundVoteSubscription(room || bgRoom);
  }

  GD.Net = Net;

  if (typeof module !== 'undefined' && module.exports) module.exports = GD.Net;
})(typeof window !== 'undefined' ? window : global);

  function maybeFinalizeRoundVotes(target, receipts) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!currentUid || !target || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target))) return;
    if (!target || target.status !== 'voting' || !Array.isArray(target.players) || target.players.length !== 8) return;
    const rd = target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd || rd.voteResults || !GD.RoomSecurity || !GD.RoomSecurity.isBeastSealed(target, rd.roundNum)) return;
    const cache = receipts || roundVoteCache.get(roundVoteKey(target, rd)) || {};
    // Every human ballot must have been fetched from the sealed receipt query.
    // Bot ballots remain in the regular room transaction, as before.
    const allReady = target.players.every(player => player && (player.isBot
      ? !!(rd.votes && rd.votes[player.id] !== undefined)
      : !!cache[player.id]));
    if (!allReady) return;

    const key = `${target.roomId}|${target.gameId}|${rd.roundNum}`;
    if (voteFinalizeInFlight.has(key)) return;
    voteFinalizeInFlight.add(key);
    const capturedReceipts = clone(cache);
    const expectedGameId = target.gameId;
    const expectedRoundNum = rd.roundNum;

    Net.actOnRoom(target, draft => {
      if (draft.gameId !== expectedGameId || draft.status !== 'voting' || Number(draft.voteSealRound) !== Number(expectedRoundNum)) return false;
      const current = draft.rounds && draft.rounds[draft.currentRoundIdx];
      if (!current || Number(current.roundNum) !== Number(expectedRoundNum) || current.voteResults) return false;
      for (const player of draft.players || []) {
        if (current.votes && current.votes[player.id] !== undefined) continue;
        if (player.isBot) return false;
        const receipt = capturedReceipts[player.id];
        if (!receipt || receipt.gameId !== expectedGameId || Number(receipt.roundNum) !== Number(expectedRoundNum)) return false;
        if (!Engine.vote(draft, player.id, receipt.ballot || {})) {
          console.error('[vote-finalize] receipt rejected', { playerId: player.id, roundNum: expectedRoundNum });
          return false;
        }
      }
      return !!current.voteResults;
    }).then(ok => {
      if (ok) voteFinalizeAttempts.delete(key);
      else {
        const latest = room || bgRoom;
        const latestRound = latest && latest.rounds && latest.rounds[latest.currentRoundIdx];
        if (latest && latest.gameId === expectedGameId && latestRound && Number(latestRound.roundNum) === Number(expectedRoundNum) && !latestRound.voteResults) {
          GD.bus.emit('netwarn', '封票後仍在確認八份票單；請不要重複投票。');
        }
      }
    }).catch(error => {
      console.error('[vote-finalize] failed', error);
      GD.bus.emit('netwarn', '投票已封存，但開票同步遇到網路問題，系統會保留票據並重試。');
    }).finally(() => {
      voteFinalizeInFlight.delete(key);
      const latest = room || bgRoom;
      const latestRound = latest && latest.rounds && latest.rounds[latest.currentRoundIdx];
      if (latest && latest.gameId === expectedGameId && latest.status === 'voting' && latestRound &&
          Number(latestRound.roundNum) === Number(expectedRoundNum) && !latestRound.voteResults) {
        const attempts = (voteFinalizeAttempts.get(key) || 0) + 1;
        voteFinalizeAttempts.set(key, attempts);
        if (attempts <= 5) setTimeout(() => maybeFinalizeRoundVotes(latest, roundVoteCache.get(roundVoteKey(latest, latestRound)) || capturedReceipts), 800 * attempts);
      }
    });
  }

  function scheduleVoteSubscriptionRetry(target, phase, error) {
    if (!target || !target.roomId || !target.gameId) return;
    if (error && isFinalFirestoreError(error)) {
      GD.bus.emit('netwarn', '投票資料讀取被 Firestore 拒絕（權限或額度），已停止自動重試；請稍後重新整理頁面。');
      return;
    }
    const key = [target.roomId, target.gameId, phase, Number(target.currentRoundIdx) || 0].join('|');
    if (voteSubscriptionRetryTimers.has(key)) return;
    const attempts = (voteSubscriptionRetryAttempts.get(key) || 0) + 1;
    if (attempts > 8) {
      GD.bus.emit('netwarn', '投票資料同步連續失敗，已停止自動重試；請重新整理頁面。');
      return;
    }
    voteSubscriptionRetryAttempts.set(key, attempts);
    const delay = Math.min(15000, 500 * Math.pow(2, Math.min(attempts - 1, 5)));
    const timer = setTimeout(() => {
      voteSubscriptionRetryTimers.delete(key);
      const latest = room || bgRoom;
      const expectedStatus = phase === 'person' ? 'person_voting' : 'voting';
      if (!latest || latest.roomId !== target.roomId || latest.gameId !== target.gameId || latest.status !== expectedStatus || Number(latest.currentRoundIdx) !== Number(target.currentRoundIdx)) return;
      if (phase === 'beast') {
        const rd = latest.rounds && latest.rounds[latest.currentRoundIdx];
        if (!rd || rd.voteResults) return;
      }
      const recover = GD.RoomSecurity && typeof GD.RoomSecurity.ensureTrustedSeals === 'function'
        ? GD.RoomSecurity.ensureTrustedSeals(latest) : Promise.resolve(false);
      Promise.resolve(recover).catch(error => console.warn('[vote-retry] trusted seal recovery failed', error && error.message || error))
        .finally(() => syncRoundVoteSubscription(latest));
    }, delay);
    voteSubscriptionRetryTimers.set(key, timer);
  }

  function syncRoundVoteSubscription(target = room || bgRoom) {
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
    if (!db || mode !== 'online' || !target || !currentUid || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target)) || target.status !== 'voting') {
      stopRoundVoteSubscription();
      return;
    }
    const rd = target.rounds && target.rounds[target.currentRoundIdx];
    if (!rd || rd.voteResults) { stopRoundVoteSubscription(); return; }
    const sealed = !!(GD.RoomSecurity && GD.RoomSecurity.isBeastSealed(target, rd.roundNum));
    const key = `${roundVoteKey(target, rd)}|${sealed ? 'sealed-receipts' : 'commitment-markers'}`;
    if (key === watchedRoundVoteKey) {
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
    watchedRoundVoteKey = key;
    const collection = sealed
      ? roundVoteCollection(target, rd).where('gameId', '==', target.gameId).where('roundNum', '==', Number(rd.roundNum))
      : roundVoteCommitmentCollection(target, rd).where('gameId', '==', target.gameId).where('roundNum', '==', Number(rd.roundNum));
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
        GD.bus.emit('netwarn', '投票票據同步暫時中斷；系統會自動重試，票據會保留。');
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
    if (!target.players.filter(player => player && player.isBot)
      .every(player => target.personVotes && target.personVotes[player.id])) return;

    const key = `${target.roomId}|${expectedGameId}|person`;
    if (personVoteSealInFlight.has(key) || personVoteSealPermanentFailures.has(key)) return;
    personVoteSealInFlight.add(key);
    Net.actOnRoom(target, draft => {
      if (draft.gameId !== expectedGameId || draft.status !== 'person_voting' ||
          String(draft.personVoteSealGameId || '') === expectedGameId) return false;
      draft.personVoteSealGameId = expectedGameId;
      return true;
    }).then(ok => {
      if (ok) { personVoteSealAttempts.delete(key); personVoteSealPermanentFailures.delete(key); }
    }).catch(error => {
      const info = FirestoreRetry ? FirestoreRetry.classify(error) : { code: String(error && error.code || 'unknown'), retryable: !isFinalFirestoreError(error) };
      console.error('[person-vote-seal] room phase marker write failed', { code: info.code, retryable: info.retryable, roomId: target.roomId });
      if (!info.retryable) {
        personVoteSealPermanentFailures.add(key);
        GD.bus.emit('netwarn', `Firestore 拒絕人物指認封存（${info.code}），已停止自動重試；指認結果仍未公開。`);
      } else GD.bus.emit('netwarn', `人物指認封存暫時無法同步（${info.code}）；系統將採退避重試。`);
    }).finally(() => {
      personVoteSealInFlight.delete(key);
      const latest = room || bgRoom;
      if (latest && latest.gameId === expectedGameId && latest.status === 'person_voting' &&
          String(latest.personVoteSealGameId || '') !== expectedGameId && !personVoteSealPermanentFailures.has(key)) {
        const attempts = (personVoteSealAttempts.get(key) || 0) + 1;
        personVoteSealAttempts.set(key, attempts);
        if (attempts <= 6) {
          const delay = FirestoreRetry ? FirestoreRetry.retryDelay(attempts) : Math.min(30000, 1000 * Math.pow(2, attempts - 1));
          setTimeout(() => sealPersonVotes(latest, ids), delay);
        } else GD.bus.emit('netwarn', '人物指認封存已達重試上限；請房主確認連線後手動重新整理。');
      }
    });
  }

  function maybeFinalizePersonVotes(target, receipts) {
    const currentUid = auth && auth.currentUser && auth.currentUser.uid;
    if (!currentUid || !target || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target)) || target.status !== 'person_voting' ||
        !Array.isArray(target.players) || target.players.length !== 8 || !GD.RoomSecurity || !GD.RoomSecurity.isPersonSealed(target)) return;
    const cache = receipts || personVoteCache.get(String(target.gameId)) || {};
    const allReady = target.players.every(player => player && (player.isBot
      ? !!(target.personVotes && target.personVotes[player.id])
      : !!(cache[player.id] && cache[player.id].targetId)));
    if (!allReady) return;

    const expectedGameId = String(target.gameId);
    const key = `${target.roomId}|${expectedGameId}|person`;
    if (personVoteFinalizeInFlight.has(key)) return;
    personVoteFinalizeInFlight.add(key);
    const capturedReceipts = clone(cache);
    Net.actOnRoom(target, draft => {
      if (draft.gameId !== expectedGameId || draft.status !== 'person_voting' ||
          String(draft.personVoteSealGameId || '') !== expectedGameId) return false;
      for (const player of draft.players || []) {
        if (draft.personVotes && draft.personVotes[player.id]) continue;
        if (player.isBot) return false;
        const receipt = capturedReceipts[player.id];
        if (!receipt || receipt.gameId !== expectedGameId || !receipt.targetId || receipt.targetId === player.id || !U.byId(draft, receipt.targetId)) return false;
        if (!Engine.personVote(draft, player.id, receipt.targetId)) {
          console.error('[person-vote-finalize] receipt rejected', { playerId: player.id, gameId: expectedGameId });
          return false;
        }
      }
      return draft.status === 'gameover' && !!draft.gameOver;
    }).then(ok => {
      if (ok) personVoteFinalizeAttempts.delete(key);
      else GD.bus.emit('netwarn', '人物指認票已封存，正在確認八份票單與最終計分；請不要重複投票。');
    }).catch(error => {
      console.error('[person-vote-finalize] failed', error);
      GD.bus.emit('netwarn', '人物指認票已封存，但最終計分同步遇到網路問題，系統會保留票據並重試。');
    }).finally(() => {
      personVoteFinalizeInFlight.delete(key);
      const latest = room || bgRoom;
      if (latest && latest.gameId === expectedGameId && latest.status === 'person_voting' &&
          String(latest.personVoteSealGameId || '') === expectedGameId) {
        const attempts = (personVoteFinalizeAttempts.get(key) || 0) + 1;
        personVoteFinalizeAttempts.set(key, attempts);
        if (attempts <= 5) setTimeout(() => maybeFinalizePersonVotes(latest, personVoteCache.get(expectedGameId) || capturedReceipts), 800 * attempts);
      }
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
      ? personVoteCollection(target).where('gameId', '==', gameId)
      : personVoteCommitmentCollection(target).where('gameId', '==', gameId);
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
        snapshot.forEach(doc => {
          const data = doc.data();
          if (data && data.playerId && data.gameId === gameId && String(data.receiptId) === String(data.playerId)) {
            committedIds.add(String(data.playerId));
          }
        });
        personCommitmentCache.set(key, committedIds);
        applyCachedPersonCommitments(latest);
        publishVoteProgress(latest, 'person', committedIds);
        sealPersonVotes(latest, committedIds);
      }, error => {
        console.warn('[net] person-vote subscription failed', error && error.message);
        stopRoundVoteSubscription();
        scheduleVoteSubscriptionRetry(target, 'person', error);
        GD.bus.emit('netwarn', '人物指認票同步暫時中斷；系統會自動重試，票據會保留。');
      });
    } catch (error) {
      watchedRoundVoteKey = null;
      console.error('[net] cannot attach person-vote subscription', error);
    }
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
    let trustedRoundSealed = !!(currentRound && Number(active.voteSealRound) === Number(currentRound.roundNum));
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

    let confirmedReceipt = receipt;
    try {
      const confirmedSnap = await receiptRef.get();
      if (confirmedSnap && confirmedSnap.exists) confirmedReceipt = confirmedSnap.data() || receipt;
    } catch (_) { /* the transaction acknowledgement remains authoritative if this own-doc read fails */ }
    receiveRoundVoteReceipt(active, confirmedReceipt);
    return { ok: true, duplicate: receiptResult.duplicate && markerResult.duplicate, replacedAbstention: !!receiptResult.replacedAbstention, serverConfirmed: true };
  }

  function persistentPlayerId() {
    try {
      let id = localStorage.getItem('gudong_v9_pid') || sessionStorage.getItem('gudong_v9_pid');
      if (!id) id = U.uid('p');
      localStorage.setItem('gudong_v9_pid', id);
      sessionStorage.setItem('gudong_v9_pid', id);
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
    'roomId', 'gameId', 'status', 'mode', 'closed', 'rev',
    'updatedAt', 'hostId', 'hostAuthUid', 'playerAuth', 'currentRoundIdx', 'voteSealRound', 'personVoteSealGameId', 'playerIds',
    'turnStartTime', 'spectators', 'voteProgress'
  ];

  function packRoom(r) {
    if (!r) return r;
    const pub = {
      roomId: r.roomId, gameId: r.gameId, status: r.status, mode: r.mode,
      closed: !!r.closed, rev: r.rev || 0, updatedAt: r.updatedAt || Date.now(),
      hostId: r.hostId,
      hostAuthUid: ((r.players || []).find(p => p && p.id === r.hostId && !p.isBot) || {}).authUid || '',
      playerAuth: (r.players || []).filter(p => p && !p.isBot && p.authUid).map(p => ({ id: p.id, uid: p.authUid })),
      currentRoundIdx: r.currentRoundIdx || 0,
      voteSealRound: Number(r.voteSealRound) || 0,
      personVoteSealGameId: String(r.personVoteSealGameId || ''),
      playerIds: (r.players || []).map(p => p && p.id).filter(Boolean),
      turnStartTime: r.turnStartTime || Date.now(),
      spectators: r.spectators || [],
      voteProgress: r.voteProgress || null,
      lobbyPlayers: (r.players || []).map(p => ({ id: p.id, name: p.name, isBot: p.isBot, replacedHumanId: p.replacedHumanId || '', reclaimable: p.reclaimable === true }))
    };

    const secret = { ...r };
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

  function syncHostAuthUid(target) {
    if (!target) return;
    const host = (target.players || []).find(player => player && !player.isBot && String(player.id) === String(target.hostId));
    target.hostAuthUid = host && host.authUid ? String(host.authUid) : '';
  }

  const localPlayerId = persistentPlayerId();

  const Net = {
    myId: localPlayerId,
    localPlayerId: () => localPlayerId,
    setMyId(id) { Net.myId = String(id || localPlayerId); return Net.myId; },
    waitForPendingSeatTakeover: () => pendingSeatTakeover,
    room: () => room,
    bgRoom: () => bgRoom,
    mode: () => mode,
    me: () => (room ? U.byId(room, Net.myId) : null),
    isSpectator: target => isSpectatorSeat(target || room || bgRoom, Net.myId),
    onlineAvailable: () => !!db,
    submitVote(ballot) { return submitVote(ballot); },
    submitPersonVote(targetId) { return submitPersonVote(targetId); },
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
    // 個人策略資料庫：每位 Google 使用者只讀寫自己的經驗，避免跨帳號洩漏賽局私有資料。
    memoryAPI() {
      const uid = Net.user && Net.user.uid && auth && auth.currentUser && !auth.currentUser.isAnonymous
        ? String(Net.user.uid) : '';
      if (!db || !uid) return null;
      const rootRef = db.collection('GudongOnlineMemory').doc(uid);
      return {
        async readCards(role, limit = 600) {
          const safeLimit = Math.max(1, Math.min(600, Number(limit) || 600));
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
      try {
        if (typeof firebase === 'undefined') return;
        if (!firebase.apps.length) firebase.initializeApp(GD.FIREBASE_CONFIG);
        db = firebase.firestore();
        auth = firebase.auth();
        auth.onAuthStateChanged(u => {
          if (u && !u.isAnonymous) {
            Net.user = { uid: u.uid, name: String(u.displayName || (u.email || '').split('@')[0] || '').slice(0, 10), email: u.email || '' };
            GD.bus.emit('auth', Net.user);
          } else if (!u) auth.signInAnonymously().catch(error => { console.error('[net] Anonymous Firebase sign-in failed', error); });
        });
      } catch (e) { console.warn('[net] Firebase 無法初始化，僅提供單人模式：', e); db = null; }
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

    act(fn) {
      const p = chain.then(() => run(fn));
      chain = p.catch(() => {});
      return p;
    },

    actOnRoom(targetRoom, fn, targetMode = mode, options = {}) {
      const p = chain.then(() => run(fn, targetRoom, targetMode, !!(options && options.throwOnFinalError)));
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

    async join({ code, name, asMode, fillBots = false, spectatorOnly = false }) {
      // 若剛從進行中的賽局離開，必須先確定 AI 接管已寫入；否則快速重入可能讀到舊的人類座位。
      try { await pendingSeatTakeover; } catch (error) { console.warn('[net] 等待座位接管完成時發生錯誤', error); }
      Net.leave(true, true);
      if (asMode === 'online' && !db) throw new Error('Firebase 連線未初始化，線上模式已停止；請確認網路與 Firebase SDK 載入狀態。');
      mode = asMode === 'online' ? 'online' : 'solo';
      const key = docId(code);
      let existing = null;
      const cleanName = String(name || '掌眼人').trim();

      if (mode === 'online') {
        await waitForAuth();
        try {
          const snap = await withTimeout(db.doc(`${C.ROOM_COLLECTION}/${key}`).get(), 7000);
          existing = snap.exists ? unpackRoom(snap.data()) : null;
        } catch (e) {
          console.error('[net] 線上房間讀取失敗，拒絕降級為單機模式', e);
          throw new Error('無法讀取雲端房間；為避免誤開本機房間，線上加入已取消。請檢查網路後重試。');
        }
      } else {
        existing = unpackRoom(GD.store.get(C.STORAGE.room + code, null));
      }

      if (existing && (existing.closed || Date.now() - (existing.updatedAt || 0) > C.ROOM_STALE_MS)) existing = null;
      room = existing || Engine.newRoom(code, Net.myId);
      room.mode = mode;

      const ok = await Net.act(r => {
        if (!r.spectators) r.spectators = [];

        const byIdPlayer = r.players.find(p => p.id === Net.myId);
        const forceSpectator = mode === 'online' && spectatorOnly === true;
        // 遊戲進行中絕不只憑暱稱冒領真人座位；同名只能在等待大廳協助找回。
        const byNamePlayer = mode === 'solo' && r.status === 'waiting'
          ? r.players.find(p => !p.isBot && String(p.name).trim() === cleanName)
          : null;
        const ownedBotSeat = !byIdPlayer && Engine.reclaimBotSeat
          ? r.players.find(p => p && p.isBot && String(p.replacedHumanId || '') === String(Net.myId) && p.reclaimable === true)
          : null;
        const mine = byIdPlayer || byNamePlayer;

        if (forceSpectator) {
          // A spectator-only join never occupies a player slot, takes a Bot,
          // or enters the human playerIds list. Abort if the game reverted to
          // the waiting room between Worker rejection and this transaction.
          if (r.status === 'waiting' || r.closed) return false;
          const spec = r.spectators.find(s => String(s.id) === String(Net.myId));
          if (spec) spec.name = cleanName;
          else {
            r.spectators.push({ id: Net.myId, name: cleanName });
            if (r.spectators.length > 20) r.spectators.shift();
          }
        } else if (ownedBotSeat) {
          if (!Engine.reclaimBotSeat(r, Net.myId, cleanName, mode !== 'online')) return false;
        } else if (mine) {
          if (Engine.reclaimPlayer) {
            Engine.reclaimPlayer(r, mine.id, Net.myId, cleanName, mode !== 'online');
          } else {
            mine.id = Net.myId;
            mine.name = cleanName;
          }
        } else if (r.status === 'waiting' && r.players.length < 8) {
          r.spectators = r.spectators.filter(s => s.id !== Net.myId && (mode === 'solo' ? s.name !== cleanName : true));
          if (!Engine.addPlayer(r, { id: Net.myId, name: cleanName, matchByName: mode !== 'online' })) return false;
        } else if (r.status === 'waiting' && r.players.length >= 8 && r.players.some(p => p.isBot)) {
          r.spectators = r.spectators.filter(s => s.id !== Net.myId && (mode === 'solo' ? s.name !== cleanName : true));
          if (!Engine.addPlayer(r, { id: Net.myId, name: cleanName, matchByName: mode !== 'online' })) return false;
        } else {
          const spec = r.spectators.find(s => s.id === Net.myId) ||
            (mode === 'solo' ? r.spectators.find(s => s.name === cleanName) : null);
          if (spec) {
            spec.id = Net.myId;
            spec.name = cleanName;
          } else {
            r.spectators.push({ id: Net.myId, name: cleanName });
            if (r.spectators.length > 20) r.spectators.shift();
          }
        }

        const hostValid = r.hostId && (
          r.players.some(p => p.id === r.hostId && !p.isBot) ||
          r.spectators.some(s => s.id === r.hostId)
        );
        if (!hostValid) {
          const nextHost = r.players.find(p => !p.isBot);
          // A read-only spectator must never become the fallback host when a
          // room has no remaining human seat.
          r.hostId = nextHost ? nextHost.id : (forceSpectator ? null : Net.myId);
        }
        const signedInUid = mode === 'online' && auth && auth.currentUser ? String(auth.currentUser.uid || '') : '';
        const seatedMe = r.players.find(p => p && p.id === Net.myId && !p.isBot);
        if (seatedMe && signedInUid) seatedMe.authUid = signedInUid;
        r.mode = mode;
        if (fillBots && r.status === 'waiting' && r.players.length < 8) { Engine.fillBots(r); }
        return true;
      });
      if (!ok) { room = null; throw new Error('房間處理失敗，無法加入'); }

      if (mode === 'online') subscribe(key);
      GD.bus.emit('joined', room);
      return room;
    },

    leave(silent, hardStop = false) {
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

      if (!hardStop && room && room.status !== 'waiting' && room.status !== 'gameover') {
        const leavingRoom = room;
        const leavingMode = mode;
        const leavingPlayerId = Net.myId;
        bgRoom = leavingRoom;
        room = null;
        if (Engine.replaceWithBot) {
          // Capture the old identity before any subsequent join can switch Net.myId.
          const task = Net.actOnRoom(leavingRoom, r => {
            const meInSeat = r.players.find(p => p.id === leavingPlayerId && !p.isBot);
            if (!meInSeat) return false;
            const wasHost = r.hostId === leavingPlayerId;
            Engine.replaceWithBot(r, leavingPlayerId, 'self-leave');
            const nextHost = r.players.find(p => p && !p.isBot && p.id === r.hostId);
            r.hostAuthUid = nextHost && nextHost.authUid ? nextHost.authUid : '';
            return true;
          }, leavingMode);
          pendingSeatTakeover = task.then(async ok => {
            if (!ok) console.warn('[net] 真人離席後的 AI 座位接管未完成');
            if (ok && leavingMode === 'online' && GD.RoomSecurity && GD.RoomSecurity.deactivateOwnSeat) {
              try { await GD.RoomSecurity.deactivateOwnSeat(leavingRoom); }
              catch (error) { console.warn('[net] 離席座位停用延後處理', error && error.message || error); }
            }
            if (GD.Driver && GD.Driver.schedule) GD.Driver.schedule();
            return ok;
          }).catch(error => {
            console.error('[net] 真人離席後的 AI 座位接管失敗', error);
            return false;
          });
        }
        if (!silent) GD.bus.emit('left');
        return pendingSeatTakeover;
      }

      if (!hardStop && room && (room.status === 'waiting' || room.status === 'gameover')) {
        const leavingRoom = room;
        const leavingMode = mode;
        const leavingPlayerId = Net.myId;
        bgRoom = leavingRoom;
        room = null;
        const task = Net.actOnRoom(leavingRoom, r => {
          const index = r.players.findIndex(p => p && p.id === leavingPlayerId && !p.isBot);
          if (index < 0) return false;
          const wasHost = String(r.hostId || '') === String(leavingPlayerId);
          r.players.splice(index, 1);
          if (Array.isArray(r.spectators)) {
            r.spectators = r.spectators.filter(s => String(s.id) !== String(leavingPlayerId));
          }
          if (wasHost) {
            const nextHost = r.players.find(p => p && !p.isBot);
            r.hostId = nextHost ? nextHost.id : null;
            r.hostAuthUid = nextHost && nextHost.authUid ? nextHost.authUid : '';
          }
          if (!r.players.some(p => p && !p.isBot)) r.closed = true;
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

    async lobby() {
      const now = Date.now(), out = [];
      let candidateToAdopt = null;

      const consider = (data, source) => {
        if (!data || !data.roomId) return;
        const stale = now - (data.updatedAt || 0) > C.ROOM_STALE_MS;
        if (stale || data.closed) return;

        const pList = data.lobbyPlayers || data.players || [];
        const humans = pList.filter(p => !p.isBot).map(p => p.name);

        out.push({
          code: data.roomId, source, status: data.status, round: (data.currentRoundIdx || 0) + 1,
          humans, total: pList.length, updatedAt: data.updatedAt || 0, mode: data.mode || source
        });

        if (!room && data.status !== 'waiting' && data.status !== 'gameover') {
          const sameBackgroundRoom = bgRoom && bgRoom.roomId === data.roomId;
          if (humans.length === 0 || sameBackgroundRoom) {
            if (!candidateToAdopt) candidateToAdopt = { data, source };
          }
        }
      };

      const staleOnline = [];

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

          const snap = await withTimeout(db.collection(C.ROOM_COLLECTION).orderBy('updatedAt', 'desc').limit(40).get(), 6000);
          snap.forEach(d => {
            if (!d.id.startsWith(C.ROOM_PREFIX)) return;
            const data = d.data();
            if (!data.closed && now - (data.updatedAt || 0) > C.ROOM_STALE_MS) staleOnline.push(d.ref);
            consider(data, 'online');
          });
        } catch (e) { console.warn('[net] 大廳讀取失敗', e && e.message); }
      }
      GD.store.keys(C.STORAGE.room).forEach(k => {
        const data = unpackRoom(GD.store.get(k, null));
        if (!data) return;
        if (!data.closed && now - (data.updatedAt || 0) > C.ROOM_STALE_MS) { data.closed = true; GD.store.set(k, packRoom(data)); return; }
        if (!(db && out.some(o => o.code === data.roomId && o.source === 'online'))) consider(data, 'solo');
      });
      staleOnline.forEach(ref => ref.set({ closed: true }, { merge: true }).catch(() => {}));

      if (!room && candidateToAdopt) {
        Net.adoptInBackground(candidateToAdopt.data, candidateToAdopt.source);
      }

      return out.sort((a, b) => b.updatedAt - a.updatedAt);
    }
  };

  async function run(fn, activeOverride = null, modeOverride = mode, throwFinalError = false) {
    const active = activeOverride || room || bgRoom;
    const activeMode = modeOverride || mode;
    if (!active) return false;
    if (activeMode === 'online' && db) {
      const ref = db.doc(`${C.ROOM_COLLECTION}/${docId(active.roomId)}`);
      // Firestore already retries optimistic transaction conflicts internally. Do not wrap
      // it in Promise.race: a timeout does not cancel the underlying transaction and can
      // create overlapping retries from the same client.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = await db.runTransaction(async tx => {
            const snap = await tx.get(ref);
            const base = snap.exists ? unpackRoom(snap.data()) : active;
            const draft = clone(base);
            let ok = false;
            try { ok = fn(draft); } catch (e) { console.error('[act]', e); }
            if (!ok) return { aborted: true, latest: base };
            draft.rev = (base.rev || 0) + 1;
            draft.updatedAt = Date.now();
            const clean = clone(draft);
            tx.set(ref, packRoom(clean));
            return { aborted: false, clean };
          }, { maxAttempts: 10 });

          if (!result || result.aborted) {
            if (result && result.latest && (result.latest.rev || 0) > (active.rev || 0)) {
              Net.commit(result.latest);
            }
            return false;
          }
          Net.commit(result.clean);
          return true;
        } catch (e) {
          if (isFinalFirestoreError(e)) {
            console.warn('[net] 遠端交易被拒絕，不再重試：', e && (e.code || e.message));
            if (room) GD.bus.emit('netwarn', 'Firestore 拒絕這次操作（權限或額度），已停止重試；請稍後再試。');
            if (throwFinalError) throw e;
            return false;
          }
          console.warn(`[net] 遠端交易重試 (${attempt + 1}/3)：`, e && e.message);
          if (attempt < 2) await sleep(300 * (attempt + 1) + Math.random() * 250);
        }
      }
      if (room) GD.bus.emit('netwarn', '網路延遲過高，請再點擊一次確認動作');
      return false;
    }

    const draft = clone(active);
    let ok = false;
    try { ok = fn(draft); } catch (e) { console.error('[act]', e); }
    if (!ok) return false;
    draft.rev = (active.rev || 0) + 1;
    draft.updatedAt = Date.now();
    Net.commit(draft);
    return true;
  }

  function subscribe(key) {
    stopRoundVoteSubscription();
    unsub = db.doc(`${C.ROOM_COLLECTION}/${key}`).onSnapshot(snap => {
      const active = room || bgRoom;
      if (!snap.exists || !active) return;
      const raw = snap.data();
      
      const remote = unpackRoom(raw);
      if (remote.closed) {
        if (room) GD.bus.emit('closed');
        bgRoom = null;
        return;
      }
      const progressChanged = JSON.stringify(remote.voteProgress || null) !== JSON.stringify(active.voteProgress || null);
      if ((remote.rev || 0) > (active.rev || 0) || remote.gameId !== active.gameId || progressChanged) {
        Net.commit(remote);
      } else {
        applyCachedRoundVotes(active);
        syncRoundVoteSubscription(active);
      }
    }, err => console.warn('[net] 訂閱中斷', err && err.message));
    syncRoundVoteSubscription(room || bgRoom);
  }

  GD.Net = Net;

  if (typeof module !== 'undefined' && module.exports) module.exports = GD.Net;
})(typeof window !== 'undefined' ? window : global);