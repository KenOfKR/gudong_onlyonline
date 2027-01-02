/* ============================================================================
 * room-security.js — Trusted ticket authorization anchors.
 * Load immediately after js/net.js.
 *
 * Security boundary:
 * - Firestore Rules, not these client checks, authorize receipts and seals.
 * - GudongRoomSecurity stores immutable room seat/UID bindings and host authority.
 * - Ballot reads require a coordinator-created seal under this security root.
 * ========================================================================== */
(function (root) {
  'use strict';
  const GD = root.GD || (root.GD = {});
  const Net = GD.Net;
  if (!Net) throw new Error('room-security.js must load after js/net.js');

  const C = GD.CONFIG;
  const FirestoreRetry = GD.FirestoreRetry || null;
  const authorityCache = new Map();
  // Keep wrapper ownership explicit so a disposed/reloaded module cannot leave
  // stale PAGE_SESSION_ID closures wrapped around the live Net methods.
  const netMethodOriginals = {
    join: Net.join,
    actOnRoom: Net.actOnRoom,
    act: Net.act,
    retryVoteSettlement: Net.retryVoteSettlement
  };
  let netMethodWrappers = null;
  const pendingSeatActivation = new Set();
  const ROOM_PRESENCE_INTERVAL_MS = 2 * 60 * 1000;
  let roomPresenceTimer = null;
  let roomPresenceInFlight = null;
  let roomPresenceEpoch = 0;
  let moduleDisposed = false;
  let moduleEpoch = 0;
  let roomPresenceRoomId = '';
  const explicitAuthorityHandoffs = new Set();
  const gameSyncInFlight = new Map();
  const refreshInFlight = new Map();
  const seatCheckInFlight = new Map();
  const seatCheckLastAt = new Map();
  const sealCheckInFlight = new Map();
  const sealFailureState = new Map();
  const sealRetryAttempts = new Map();
  const sealRetryTimers = new Map();
  const gameOverPrereqChecked = new Set();
  const gameOverSealCache = new Set();
  const authorityWatchers = new Map();
  const sealWatchers = new Map();
  const listenerRetryAttempts = new Map();
  const listenerRetryTimers = new Map();
  const listenerPermanentFailures = new Set();
  const verifiedBindingGenerations = new Map();
  const beastSealCache = new Set();
  const personSealCache = new Set();
  const boundKeys = new Set();
  let lastWarnAt = 0;
  const docId = code => C.ROOM_PREFIX + String(code || '');
  // Always use the same per-tab Firebase app as js/net.js; default-app access
  // would reintroduce the shared anonymous UID and break session fencing.
  const db = () => Net.firestore ? Net.firestore() : null;
  const authService = () => Net.authService ? Net.authService() : null;
  const auth = () => { const service = authService(); return service && service.currentUser || null; };
  const roomAuthUrl = () => String(C.ROOM_AUTH_URL || '').trim().replace(/\/+$/, '');
  const MID_GAME_JOIN_REJECTION = '賽局已開始，新帳號不能中途加入。';
  const OWN_SEAT_REJOIN_REJECTION = '原座位目前無法恢復，改以唯讀觀戰身分重新加入。';
  const OBSERVER_SESSION_KEY = 'gudong_v10_observer_id';
  const WORKER_REQUEST_TIMEOUT_MS = 15000;
  const PAGE_SESSION_ID = (() => { try { return 'sess_' + (root.crypto && root.crypto.randomUUID ? root.crypto.randomUUID().replace(/-/g, '') : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`); } catch (_) { return `sess_${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`; } })();
  const PAGE_OBSERVER_NONCE = (() => { try { return root.crypto && root.crypto.randomUUID ? root.crypto.randomUUID().replace(/-/g, '') : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`; } catch (_) { return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`; } })();
  let pageObserverId = '';
  let legacyObserverId = '';

  function getObserverId() {
    if (pageObserverId) return pageObserverId;
    try {
      let id = root.sessionStorage && root.sessionStorage.getItem(OBSERVER_SESSION_KEY);
      if (!/^obs_[A-Za-z0-9_-]{1,100}$/.test(String(id || ''))) {
        id = GD.U && GD.U.uid ? GD.U.uid('obs') : `obs_${Date.now().toString(36)}`;
        if (root.sessionStorage) root.sessionStorage.setItem(OBSERVER_SESSION_KEY, id);
      }
      legacyObserverId = String(id);
      pageObserverId = String(id) + '_' + PAGE_OBSERVER_NONCE.slice(0, 12);
      return pageObserverId;
    } catch (_) {
      pageObserverId = (GD.U && GD.U.uid ? GD.U.uid('obs') : `obs_${Date.now().toString(36)}`) + '_' + PAGE_OBSERVER_NONCE.slice(0, 12);
      return pageObserverId;
    }
  }

  // A revoked or stale seat binding must not strand an authenticated user at
  // the join screen. These explicit authorization denials are safe to downgrade
  // to read-only observation; transport, malformed-room and unrelated failures
  // remain hard errors. Each tab receives its own observer ID below.
  function isNewMidGameJoinRejection(error) {
    const path = String(error && error.path || '');
    const status = Number(error && error.status || 0);
    const message = String(error && error.message || '');
    const safeObserverFallbacks = [
      MID_GAME_JOIN_REJECTION,
      OWN_SEAT_REJOIN_REJECTION,
      '原座位目前無法恢復，改以唯讀觀戰身分重新加入。',
      '此座位目前沒有有效的重新加入或 Bot 取回授權。',
      '賽局已開始，新帳號尚未取得房主批准的座位授權。',
      'Firebase UID 與座位綁定不一致，已拒絕使用此座位。'
    ];
    return !!(error && (status === 403 || status === 409) &&
      path === '/v1/seat/ensure' && safeObserverFallbacks.includes(message));
  }

  async function readRoomForSpectating(code) {
    const service = db();
    if (!service) throw new Error('Firebase 尚未連線，無法確認觀戰房間。');
    const snapshot = await service.doc(`${C.ROOM_COLLECTION}/${docId(code)}`).get();
    if (!snapshot.exists) throw new Error('觀戰房間已不存在，請重新整理大廳。');
    const data = snapshot.data() || {};
    // Online spectator entry is valid only while a Worker-verified activity
    // mirror exists; a client-written updatedAt alone is not presence evidence.
    const lastActivityAt = Number(data.lastActivityAt || 0);
    const fresh = lastActivityAt > 0 && Date.now() - lastActivityAt <= Number(C.ROOM_STALE_MS || 600000);
    if (String(data.roomId || '') !== String(code) || data.closed === true || data.forcedClosed === true || !fresh ||
        !data.status || data.status === 'waiting' || !Array.isArray(data.playerIds) ||
        !Array.isArray(data.lobbyPlayers)) {
      throw new Error('房間狀態已改變或已逾時，無法以觀戰身分加入。');
    }
    return data;
  }

  // Public room projections are not authorization. This predicate is used only
  // to prevent a still-listed, UID-matched human from being silently demoted to
  // an observer when /seat/ensure temporarily disagrees with the room snapshot.
  // Worker Seat/UID documents remain the only authority for actual activation.
  function hasOwnPublicHumanSeat(roomData, uid) {
    const wantedUid = String(uid || '');
    if (!roomData || !wantedUid) return false;
    const bindings = new Map((Array.isArray(roomData.playerAuth) ? roomData.playerAuth : [])
      .filter(item => item && item.id && item.uid)
      .map(item => [String(item.id), String(item.uid)]));
    const lists = [roomData.lobbyPlayers, roomData.players].filter(Array.isArray);
    const listedIds = new Set([
      ...(Array.isArray(roomData.playerIds) ? roomData.playerIds.map(String) : []),
      ...lists.flat().filter(Boolean).map(player => String(player.id || ''))
    ]);
    return lists.some(players => players.some(player => {
      if (!player || player.isBot === true || String(player.seatStatus || 'active') === 'vacant') return false;
      const playerId = String(player.id || '');
      if (!playerId) return false;
      return String(player.authUid || '') === wantedUid || bindings.get(playerId) === wantedUid;
    })) || [...bindings.entries()].some(([playerId, boundUid]) =>
      boundUid === wantedUid && listedIds.has(playerId));
  }

  async function waitForFirebaseUser(timeoutMs = 20000) {
    const service = authService();
    if (!service) throw new Error('Firebase Auth 尚未初始化。');
    if (service.currentUser) return service.currentUser;
    return new Promise((resolve, reject) => {
      let done = false, off = null;
      const finish = (error, user) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (off) { try { off(); } catch (_) {} }
        if (error) reject(error); else resolve(user);
      };
      const timer = setTimeout(() => finish(new Error('等待 Firebase 身分驗證逾時。')), timeoutMs);
      off = service.onAuthStateChanged(user => { if (user) finish(null, user); }, error => finish(error));
      if (done && off) off();
    });
  }

  async function workerRequest(path, payload, options = {}) {
    const base = roomAuthUrl();
    if (!base) throw new Error('尚未設定房間授權 Worker URL。請先部署 gudong-room-auth，再設定 CONFIG.ROOM_AUTH_URL。');
    const user = await waitForFirebaseUser();
    const requestEpoch = moduleEpoch;
    const requestPresenceEpoch = options && Number.isFinite(Number(options.presenceEpoch))
      ? Number(options.presenceEpoch) : null;
    const idToken = await user.getIdToken();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timeoutId = null;
    let response;
    if (controller) timeoutId = root.setTimeout(() => controller.abort(), WORKER_REQUEST_TIMEOUT_MS);
    try {
      response = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + idToken },
        body: JSON.stringify(Object.assign({}, payload || {}, { sessionId: PAGE_SESSION_ID })),
        ...(controller ? { signal: controller.signal } : {})
      });
    } catch (networkError) {
      const detail = String(networkError && networkError.message || networkError || '未知連線錯誤');
      if (networkError && networkError.name === 'AbortError') {
        throw new Error(`房間授權服務連線逾時（${path}，${Math.round(WORKER_REQUEST_TIMEOUT_MS / 1000)} 秒）。原始錯誤：${detail}。請確認網路後點擊「回到牌桌」重試。`);
      }
      throw new Error(`房間授權服務連線失敗（${path}）。原始錯誤：${detail}。請確認網路後點擊「回到牌桌」重試。`);
    } finally {
      if (timeoutId !== null) root.clearTimeout(timeoutId);
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result || result.ok !== true) {
      if (!moduleDisposed && requestEpoch === moduleEpoch &&
          (requestPresenceEpoch === null || requestPresenceEpoch === roomPresenceEpoch) &&
          String(result && result.code || '') === 'SESSION_SUPERSEDED' &&
          Net && typeof Net.demoteToSpectator === 'function') {
        Net.demoteToSpectator(result.error || '此分頁已被同帳號的較新工作階段取代。');
      }
      const message = result && result.error ? result.error : `房間授權服務回應失敗（HTTP ${response.status}）。`;
      const error = new Error(message);
      error.status = response.status;
      error.path = String(path || '');
      error.code = String(result && result.code || '');
      error.retryAfterMs = Math.max(0, Number(result && result.retryAfterMs) || 0);
      if (isNewMidGameJoinRejection(error)) {
        console.info('[room-security] observer fallback', {
          code: error.code || 'SEAT_DENIED', path: error.path, status: error.status
        });
      } else {
        console.error('[room-security] Worker request rejected', {
          code: error.code || 'WORKER_REJECTED', path: error.path, status: error.status
        });
      }
      throw error;
    }
    return result.data || {};
  }


  function stopRoomPresence() {
    // Invalidate callbacks already queued by setInterval before clearing it.
    // A queued callback must never send an old page-session ID with a newly
    // switched Firebase Auth UID.
    roomPresenceEpoch += 1;
    if (roomPresenceTimer) root.clearInterval(roomPresenceTimer);
    roomPresenceTimer = null;
    roomPresenceRoomId = '';
    roomPresenceInFlight = null;
  }

  async function sendRoomPresence(room, expectedEpoch = roomPresenceEpoch) {
    if (expectedEpoch !== roomPresenceEpoch) return false;
    const current = Net.room() || Net.bgRoom();
    if (!room || !current || String(current.roomId || '') !== String(room.roomId || '') ||
        Net.mode() !== 'online' || (Net.isSpectator && Net.isSpectator(current))) return false;
    const player = (current.players || []).find(item =>
      item && !item.isBot && String(item.id || '') === String(Net.myId || ''));
    if (!player || String(player.seatStatus || 'active') !== 'active') return false;
    if (roomPresenceInFlight) return roomPresenceInFlight;
    const task = workerRequest('/v1/room/presence', { roomCode: String(room.roomId) }, {
      presenceEpoch: expectedEpoch
    })
      .then(result => {
        console.debug('[room-security][presence] verified', {
          roomId: String(room.roomId), lastActivityAt: Number(result.lastActivityAt) || 0
        });
        return true;
      })
      .catch(error => {
        const errorCode = String(error && error.code || 'PRESENCE_FAILED');
        console.warn('[room-security][presence] worker heartbeat failed', {
          roomId: String(room.roomId), code: errorCode
        });
        GD.bus.emit('netwarn', '房間真人在席更新失敗（' + errorCode +
          '）；請確認網路與座位授權，避免房間因逾時被清理。');
        return false;
      })
      .finally(() => { if (roomPresenceInFlight === task) roomPresenceInFlight = null; });
    roomPresenceInFlight = task;
    return task;
  }

  function startRoomPresence(room) {
    stopRoomPresence();
    const presenceEpoch = roomPresenceEpoch;
    const current = Net.room() || Net.bgRoom();
    if (!room || !current || String(current.roomId || '') !== String(room.roomId || '') ||
        Net.mode() !== 'online' || (Net.isSpectator && Net.isSpectator(current))) return;
    const player = (current.players || []).find(item =>
      item && !item.isBot && String(item.id || '') === String(Net.myId || ''));
    if (!player || String(player.seatStatus || 'active') !== 'active') return;
    roomPresenceRoomId = String(room.roomId);
    void sendRoomPresence(room, presenceEpoch);
    roomPresenceTimer = root.setInterval(() => {
      if (presenceEpoch !== roomPresenceEpoch) return;
      const latest = Net.room() || Net.bgRoom();
      if (!latest || String(latest.roomId || '') !== roomPresenceRoomId) {
        stopRoomPresence();
        return;
      }
      void sendRoomPresence(latest, presenceEpoch);
    }, ROOM_PRESENCE_INTERVAL_MS);
  }

  const rootRef = room => {
    if (!room || !room.roomId) {
      throw new Error('可信授權操作缺少有效 roomId；已中止，避免讀寫錯誤房間。');
    }
    return db().collection('GudongRoomSecurity').doc(docId(room.roomId));
  };
  const nowUid = () => String((auth() || {}).uid || '');

  // Resolve the immutable seat/UID namespace from the trusted Root. New room
  // lifecycles use generation-scoped collections; legacy schema-2 rooms keep
  // their original top-level subcollections for backward compatibility.
  function bindingCollection(room, name, authority) {
    const generation = String(authority && authority.generation || '');
    const base = rootRef(room);
    if (!generation) return base.collection(name);
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(generation)) {
      throw new Error('房間授權世代識別資料無效，拒絕讀取座位。');
    }
    return base.collection('generations').doc(generation).collection(name);
  }

  // A room may be started by a non-host client because the room document is
  // collaboratively writable. Only the trusted Root host can sync gameId.
  // Every client can observe the room update, so the host repairs the Root
  // when its snapshot listener receives the new gameId.
  async function syncTrustedGame(room) {
    if (!room || !room.gameId || Net.mode() !== 'online' || !db()) return null;
    const key = docId(room.roomId);
    if (gameSyncInFlight.has(key)) return gameSyncInFlight.get(key);

    const task = (async () => {
      const base = rootRef(room);
      const snapshot = await base.get();
      if (!snapshot.exists) return null;
      const current = snapshot.data() || {};
      authorityCache.set(key, current);
      const isTrustedHost = Number(current.schema) === 2 &&
        String(current.roomId) === String(room.roomId) &&
        String(current.hostUid || '') === nowUid() &&
        String(current.hostPlayerId || '') === String(room.hostId || '') &&
        String(room.hostId || '') === String(Net.myId || '');
      if (!isTrustedHost || String(current.gameId || '') === String(room.gameId || '')) return current;

      await workerRequest('/v1/authority/sync-game', {
        roomCode: String(room.roomId),
        gameId: String(room.gameId)
      });
      const refreshed = await base.get();
      if (!refreshed.exists) throw new Error('同步本局可信授權後找不到 Root 文件。');
      const updated = refreshed.data() || {};
      authorityCache.set(key, updated);
      return updated;
    })();

    gameSyncInFlight.set(key, task);
    try {
      return await task;
    } finally {
      if (gameSyncInFlight.get(key) === task) gameSyncInFlight.delete(key);
    }
  }

  function warn(message) {
    const now = Date.now();
    if (now - lastWarnAt < 5000) return;
    lastWarnAt = now;
    GD.bus && GD.bus.emit('netwarn', message);
  }

  function assertRoom(room, requireGame = false) {
    if (!room || !room.roomId || (requireGame && !room.gameId)) throw new Error('房間缺少必要的 roomId/gameId，無法建立投票授權。');
    if (!db() || !nowUid()) throw new Error('Firebase Auth 尚未完成，無法建立投票授權。');
  }

  function humanBindings(room) {
    return (room.players || []).filter(p => p && !p.isBot && p.id && p.authUid)
      .map(p => ({ playerId: String(p.id), authUid: String(p.authUid) }));
  }

  // Canonical shape shared with Worker startRosterProjection(). Keep object
  // records (not positional tuples): Firestore startPermit stores these exact
  // object arrays, and JSON serialization must preserve the same structure.
  function startPermitRosterProjection(room) {
    const players = (Array.isArray(room && room.players) ? room.players : [])
      .slice().sort((a, b) => Number(a && a.seatIndex) - Number(b && b.seatIndex));
    return {
      playerIds: players.map(player => String(player && player.id || '')).filter(Boolean),
      playerAuth: players.filter(player => player && player.isBot !== true && player.authUid)
        .map(player => ({ id: String(player.id), uid: String(player.authUid) })),
      lobbyPlayers: players.map(player => ({
        id: String(player && player.id || ''),
        name: String(player && player.name || ''),
        isBot: !!(player && player.isBot === true),
        seatStatus: String(player && player.seatStatus || 'active'),
        seatIndex: player && player.seatIndex !== null && player.seatIndex !== undefined &&
          Number.isInteger(Number(player.seatIndex)) && Number(player.seatIndex) >= 0 && Number(player.seatIndex) < 8
          ? Number(player.seatIndex) : null,
        replacedHumanId: String(player && player.replacedHumanId || ''),
        reclaimable: !!(player && player.reclaimable === true)
      }))
    };
  }

  function isStartPermitRosterMatch(room, permit) {
    if (!room || !permit || !Array.isArray(permit.playerIds) ||
        !Array.isArray(permit.playerAuth) || !Array.isArray(permit.lobbyPlayers)) return false;
    const expected = startPermitRosterProjection(room);
    const actual = {
      playerIds: permit.playerIds.map(String),
      playerAuth: permit.playerAuth.map(item => ({
        id: String(item && item.id || ''),
        uid: String(item && item.uid || '')
      })),
      lobbyPlayers: permit.lobbyPlayers.map(player => ({
        id: String(player && player.id || ''),
        name: String(player && player.name || ''),
        isBot: !!(player && player.isBot === true),
        seatStatus: String(player && player.seatStatus || 'active'),
        seatIndex: player && player.seatIndex !== null && player.seatIndex !== undefined &&
          Number.isInteger(Number(player.seatIndex)) && Number(player.seatIndex) >= 0 && Number(player.seatIndex) < 8
          ? Number(player.seatIndex) : null,
        replacedHumanId: String(player && player.replacedHumanId || ''),
        reclaimable: !!(player && player.reclaimable === true)
      }))
    };
    return JSON.stringify(expected.playerIds) === JSON.stringify(actual.playerIds) &&
      JSON.stringify(expected.playerAuth) === JSON.stringify(actual.playerAuth) &&
      JSON.stringify(expected.lobbyPlayers) === JSON.stringify(actual.lobbyPlayers);
  }

  // Derive the current human roster from the decrypted room plus the public
  // playerAuth index. UID conflicts are rejected rather than merged by display name.
  function getHumanSeatRoster(room) {
    const failures = [];
    const roster = [];
    if (!room || !Array.isArray(room.players)) {
      return { ok: false, failures: ['房間玩家名單尚未載入'], roster: [] };
    }
    // A bot-only continuation is an existing supported lifecycle: a trusted
    // host may coordinate it after departing the last human seat. An empty
    // human roster is therefore valid only when the Root also has no active
    // human seats/bindings (checked below).
    const humans = room.players.filter(player => player && !player.isBot);
    const authRows = Array.isArray(room.playerAuth) ? room.playerAuth : [];
    const seenPlayerIds = new Set();
    const seenUids = new Map();
    humans.forEach(player => {
      const playerId = String(player.id || '').trim();
      const label = String(player.name || (playerId ? '玩家 ' + playerId : '未知玩家'));
      if (!playerId) {
        failures.push(label + '（缺少 playerId）');
        return;
      }
      if (seenPlayerIds.has(playerId)) {
        failures.push(label + '（playerId 重複）');
        return;
      }
      seenPlayerIds.add(playerId);
      const mappedUids = Array.from(new Set(authRows
        .filter(binding => binding && String(binding.id || '') === playerId)
        .map(binding => String(binding.uid || '').trim())
        .filter(Boolean)));
      let authUid = String(player.authUid || '').trim();
      if (mappedUids.length > 1) {
        failures.push(label + '（同一 playerId 對應多個 Firebase UID）');
        return;
      }
      if (authUid && mappedUids.length === 1 && mappedUids[0] !== authUid) {
        failures.push(label + '（玩家資料與 Firebase UID 索引不一致）');
        return;
      }
      if (!authUid && mappedUids.length === 1) authUid = mappedUids[0];
      if (!authUid) {
        failures.push(label + '（缺少 Firebase UID）');
        return;
      }
      if (seenUids.has(authUid)) {
        failures.push(label + '（與' + seenUids.get(authUid) + '共用同一 Firebase UID）');
        return;
      }
      seenUids.set(authUid, label);
      roster.push({ playerId, authUid, name: label });
    });
    return { ok: failures.length === 0, failures, roster };
  }

  // Pure validation against a freshly-read Worker-managed Root. This is the
  // only source of truth for whether a human seat is active; public membership
  // and a room.players entry alone never grant permission to start.
  function auditSeatAuthorization(room, authority) {
    const rosterResult = getHumanSeatRoster(room);
    if (!rosterResult.ok) {
      return {
        ok: false,
        message: '開局前座位授權檢查未通過：' + rosterResult.failures.join('；') + '。',
        failures: rosterResult.failures,
        roster: rosterResult.roster
      };
    }
    const roomId = String(room && room.roomId || '');
    if (!/^\d{4}$/.test(roomId)) {
      return { ok: false, message: '開局前座位授權檢查未通過：房號格式無效。', failures: ['房號格式無效'], roster: rosterResult.roster };
    }
    const botSeats = (room.players || []).filter(player => player && player.isBot).length;
    const vacantSeats = (room.players || []).filter(player => player && player.seatStatus === 'vacant').length;
    if (rosterResult.roster.length !== 8 || botSeats !== 0 || vacantSeats > 0) {
      const failure = '線上開局必須剛好 8 位已授權真人、0 位電腦，且不得有空位。';
      return { ok: false, message: '開局前座位授權檢查未通過：' + failure,
        failures: [failure], roster: rosterResult.roster };
    }
    if (!authority || Number(authority.schema) !== 2) {
      return { ok: false, message: '開局前座位授權檢查未通過：找不到新版可信授權 Root。', failures: ['可信授權 Root 不存在或版本不符'], roster: rosterResult.roster };
    }
    if (String(authority.roomId || '') !== roomId) {
      return { ok: false, message: '開局前座位授權檢查未通過：可信授權 Root 的房號與目前房間不同。', failures: ['可信 Root 房號不一致'], roster: rosterResult.roster };
    }
    if (String(authority.gameId || '') !== String(room.gameId || '')) {
      return { ok: false, message: '開局前座位授權檢查未通過：可信授權 Root 與目前對局不同步。', failures: ['可信 Root gameId 不一致'], roster: rosterResult.roster };
    }
    const activeIds = new Set(Array.isArray(authority.activePlayerIds)
      ? authority.activePlayerIds.map(String)
      : []);
    const activeBindings = authority.activeBindings && typeof authority.activeBindings === 'object'
      ? authority.activeBindings
      : {};
    const failures = [];
    const expectedHumanIds = new Set(rosterResult.roster.map(player => player.playerId));
    const orphanActiveIds = [...activeIds].filter(playerId => !expectedHumanIds.has(playerId));
    const orphanBindingIds = Object.keys(activeBindings).filter(playerId => !expectedHumanIds.has(String(playerId)));
    if (orphanActiveIds.length) {
      failures.push('可信 Root 含有目前名單不存在的啟用座位（' + orphanActiveIds.join('、') + '）');
    }
    if (orphanBindingIds.length) {
      failures.push('可信 Root 含有目前名單不存在的 UID 綁定（' + orphanBindingIds.join('、') + '）');
    }
    rosterResult.roster.forEach(player => {
      if (!activeIds.has(player.playerId)) {
        failures.push(player.name + '（座位尚未啟用）');
      } else if (String(activeBindings[player.playerId] || '') !== player.authUid) {
        failures.push(player.name + '（可信 UID 綁定不存在或不一致）');
      }
    });
    if (failures.length) {
      return {
        ok: false,
        message: '開局前座位授權檢查未通過：' + failures.join('；') + '。請相關玩家重新加入，確認完成授權後再開局。',
        failures,
        roster: rosterResult.roster
      };
    }
    return { ok: true, message: '', failures: [], roster: rosterResult.roster };
  }

  // A fresh Root check happens before Net.act. Re-check the human identity set
  // inside the room transaction so a concurrent join/leave cannot use a stale
  // preflight result to start a different roster.
  function isSameStartRoster(room, preflight) {
    if (!preflight || preflight.ok !== true ||
        String(room && room.roomId || '') !== String(preflight.roomId || '') ||
        String(room && room.gameId || '') !== String(preflight.gameId || '')) return false;
    const current = getHumanSeatRoster(room);
    if (!current.ok || !Array.isArray(preflight.roster) ||
        current.roster.length !== preflight.roster.length) return false;
    const expected = new Map(preflight.roster.map(player => [
      String(player.playerId || ''), String(player.authUid || '')
    ]));
    return current.roster.every(player =>
      expected.has(player.playerId) && expected.get(player.playerId) === player.authUid
    );
  }

  function bindingData(room, playerId, uid) {
    return { roomId: String(room.roomId), playerId: String(playerId), authUid: String(uid), schema: 1 };
  }

  function syncOwnBindingFromAuthority(room, authority) {
    if (!room || !authority) return false;
    const uid = nowUid();
    const player = (room.players || []).find(p => p && String(p.id) === String(Net.myId) && !p.isBot);
    const key = uid && player ? `${room.roomId}|${uid}|${String(player.id)}` : '';
    for (const existing of [...boundKeys]) {
      if (existing.startsWith(`${room.roomId}|`) && existing !== key) boundKeys.delete(existing);
    }
    for (const existing of [...verifiedBindingGenerations.keys()]) {
      if (existing.startsWith(`${room.roomId}|`) && existing !== key) verifiedBindingGenerations.delete(existing);
    }
    if (!key) return false;
    const was = boundKeys.has(key);
    const verifiedGeneration = verifiedBindingGenerations.get(key);
    const generation = String(authority.generation || '');
    const valid = verifiedGeneration !== undefined && verifiedGeneration === generation &&
      Number(authority.schema) === 2 &&
      String(authority.roomId || '') === String(room.roomId) &&
      String(authority.gameId || '') === String(room.gameId || '') &&
      Array.isArray(authority.activePlayerIds) &&
      authority.activePlayerIds.map(String).includes(String(player.id)) &&
      authority.activeBindings &&
      String(authority.activeBindings[String(player.id)] || '') === uid &&
      String(player.authUid || '') === uid;
    if (valid) boundKeys.add(key); else boundKeys.delete(key);
    return was !== valid;
  }

  function clearListenerRetry(key, resetFailure = false) {
    const timer = listenerRetryTimers.get(key);
    if (timer) root.clearTimeout(timer);
    listenerRetryTimers.delete(key);
    listenerRetryAttempts.delete(key);
    if (resetFailure) listenerPermanentFailures.delete(key);
  }

  function scheduleSecurityListenerRetry(key, room, error, attach) {
    const info = FirestoreRetry ? FirestoreRetry.classify(error) : { code: 'unknown', retryable: false };
    if (!info.retryable) {
      listenerPermanentFailures.add(key);
      clearListenerRetry(key);
      warn(`可信授權／封票監聽遭 Firestore 拒絕（${info.code}），已停止自動重掛；房間維持 fail-closed，請檢查權限／額度後手動重新加入。`);
      return false;
    }
    if (listenerPermanentFailures.has(key) || listenerRetryTimers.has(key)) return false;
    const attempt = (listenerRetryAttempts.get(key) || 0) + 1;
    if (attempt > 3) {
      listenerPermanentFailures.add(key);
      warn(`可信授權／封票監聽暫時中斷（${info.code}）已達重掛上限；請手動重新加入。`);
      return false;
    }
    listenerRetryAttempts.set(key, attempt);
    const delay = FirestoreRetry ? FirestoreRetry.retryDelay(attempt, 600, 5000) : 600 * attempt;
    listenerRetryTimers.set(key, root.setTimeout(() => {
      listenerRetryTimers.delete(key);
      const latest = Net.room() || Net.bgRoom();
      if (!latest || String(latest.roomId || '') !== String(room.roomId || '') ||
          (room.gameId && String(latest.gameId || '') !== String(room.gameId || '')) ||
          listenerPermanentFailures.has(key)) return;
      attach(latest);
    }, delay));
    warn(`可信授權／封票監聽暫時中斷（${info.code}），將有限退避重掛。`);
    return true;
  }

  function watchAuthority(room) {
    // Event-bus callbacks from a stopped module can still be queued in the same JS realm.
    // Never let a disposed module attach a fresh Root listener after its stop() call.
    if (moduleDisposed || !room || !db()) return;
    const key = docId(room.roomId);
    const retryKey = `authority|${key}`;
    const watcherUid = nowUid();
    const watcherPlayerId = String(Net.myId || '');
    const watcherEpoch = moduleEpoch;
    const existingWatcher = authorityWatchers.get(key);
    if (existingWatcher) {
      if (existingWatcher.__uid === watcherUid &&
          existingWatcher.__playerId === watcherPlayerId &&
          existingWatcher.__epoch === watcherEpoch) return;
      // A same-room Auth/player switch must not keep the prior identity's
      // listener. Its snapshots could otherwise demote the newly joined user.
      try { existingWatcher(); } catch (_) {}
      authorityWatchers.delete(key);
      authorityCache.delete(key);
    }
    if (listenerPermanentFailures.has(retryKey)) return;
    const ref = rootRef(room);
    let off = null;
    off = ref.onSnapshot(snapshot => {
      if (moduleDisposed || watcherEpoch !== moduleEpoch ||
          nowUid() !== watcherUid || String(Net.myId || '') !== watcherPlayerId) return;
      // Firestore may deliver a cached Root snapshot after the server-confirmed
      // refresh performed during afterJoin. A stale cached activeSessions value
      // must never revoke the current page's freshly claimed Worker lease.
      if (snapshot.metadata && snapshot.metadata.fromCache === true) return;
      const previous = authorityCache.get(key) || null;
      if (!snapshot.exists) {
        authorityCache.delete(key);
        for (const boundKey of [...boundKeys]) {
          if (boundKey.startsWith(`${room.roomId}|`)) boundKeys.delete(boundKey);
        }
        return;
      }
      const next = snapshot.data() || {};
      const activeClient = Net.room() || Net.bgRoom();
      const activeGameId = activeClient && String(activeClient.roomId || '') === String(room.roomId || '')
        ? String(room.gameId || '') : '';
      const previousGameId = String(previous && previous.gameId || '');
      const nextGameId = String(next.gameId || '');
      // afterJoin has already server-verified and cached a Root matching the
      // active Room. A delayed listener snapshot for an older game must not
      // overwrite that trusted state or make the newly joined seat appear
      // inactive. The next authoritative Room/game transition will be checked
      // against its own server refresh.
      if (activeGameId && previousGameId === activeGameId && nextGameId !== activeGameId) {
        console.warn('[room-security][authority] ignored stale Root game snapshot', {
          roomId: String(room.roomId), code: 'STALE_AUTHORITY_GAME_SNAPSHOT'
        });
        return;
      }
      // Once this tab has held the trusted lease, a later Root update that
      // replaces it is authoritative proof that this tab was superseded.
      // Do not compare an unclaimed tab against an older lease during join.
      const playerKey = watcherPlayerId;
      const previousLease = previous && previous.activeSessions && previous.activeSessions[playerKey];
      const nextLease = next.activeSessions && next.activeSessions[playerKey];
      if (previousLease && String(previousLease.uid || '') === watcherUid &&
          String(previousLease.sessionId || '') === PAGE_SESSION_ID &&
          nextLease && String(nextLease.uid || '') === watcherUid &&
          String(nextLease.sessionId || '') !== PAGE_SESSION_ID &&
          activeClient && String(activeClient.roomId || '') === String(room.roomId || '') &&
          Net.demoteToSpectator) {
        Net.demoteToSpectator('此帳號已在其他瀏覽器或分頁取得較新的座位工作階段。');
      }
      authorityCache.set(key, next);
      const identityChanged = !previous || String(previous.hostUid) !== String(next.hostUid) ||
        String(previous.hostPlayerId) !== String(next.hostPlayerId) ||
        String(previous.gameId || '') !== String(next.gameId || '');
      const bindingsChanged = !previous ||
        JSON.stringify(previous.activePlayerIds || []) !== JSON.stringify(next.activePlayerIds || []) ||
        JSON.stringify(previous.activeBindings || {}) !== JSON.stringify(next.activeBindings || {});
      const takeoverApprovalsChanged = JSON.stringify(previous && previous.botTakeoverApprovals || {}) !==
        JSON.stringify(next.botTakeoverApprovals || {});
      const localBindingChanged = syncOwnBindingFromAuthority(room, next);
      const active = Net.room() || Net.bgRoom();
      if ((identityChanged || localBindingChanged || takeoverApprovalsChanged) &&
          active && active.roomId === room.roomId) Net.commit(active);
      const latest = Net.room() || Net.bgRoom() || active;
      if (bindingsChanged && latest && latest.roomId === room.roomId &&
          latest.status === 'person_voting' && latest.gameId &&
          String(next.hostUid || '') === nowUid() &&
          String(next.hostPlayerId || '') === String(Net.myId || '') &&
          String(latest.hostId || '') === String(Net.myId || '')) {
        const phaseKey = sealPhaseKey(latest);
        if (phaseKey) clearSealRetry(phaseKey);
        if (Net.retryPersonVoteSeal) Net.retryPersonVoteSeal(latest);
        void ensureTrustedSeals(latest);
      }
    }, error => {
      if (authorityWatchers.get(key) === off) authorityWatchers.delete(key);
      if (moduleDisposed || watcherEpoch !== moduleEpoch ||
          nowUid() !== watcherUid || String(Net.myId || '') !== watcherPlayerId) return;
      scheduleSecurityListenerRetry(retryKey, room, error, latest => watchAuthority(latest));
    });
    off.__uid = watcherUid;
    off.__playerId = watcherPlayerId;
    off.__epoch = watcherEpoch;
    authorityWatchers.set(key, off);
  }

  function watchOwnBinding(room) {
    if (!room || !db()) return;
    const authority = authorityCache.get(docId(room.roomId));
    if (!authority) return;
    syncOwnBindingFromAuthority(room, authority);
  }

  async function registerOwnSeat(room) {
    assertRoom(room);
    const uid = nowUid();
    const player = (room.players || []).find(p => p && String(p.id) === String(Net.myId) && !p.isBot);
    if (!player) return false;
    const base = rootRef(room);
    let authority = authorityCache.get(docId(room.roomId));
    if (!authority) {
      const rootSnapshot = await base.get();
      if (!rootSnapshot.exists) throw new Error('房間尚未建立新版可信授權。');
      authority = rootSnapshot.data() || {};
      authorityCache.set(docId(room.roomId), authority);
    }
    const seatRef = bindingCollection(room, 'seats', authority).doc(String(player.id));
    const uidRef = bindingCollection(room, 'uids', authority).doc(uid);
    // These documents are the authorization boundary. Never let a cached
    // Firestore snapshot turn a successful Worker activation into a false
    // "not authorized" result during room entry.
    const [seatSnap, uidSnap] = await Promise.all([
      seatRef.get({ source: 'server' }),
      uidRef.get({ source: 'server' })
    ]);
    const seat = seatSnap.exists ? seatSnap.data() || {} : {};
    const uidEntry = uidSnap.exists ? uidSnap.data() || {} : {};
    const generation = String(authority.generation || '');
    if (!seatSnap.exists || !uidSnap.exists || String(seat.authUid) !== uid ||
        String(seat.playerId) !== String(player.id) || String(uidEntry.playerId) !== String(player.id) ||
        String(uidEntry.authUid) !== uid || String(seat.roomId) !== String(room.roomId) ||
        String(uidEntry.roomId) !== String(room.roomId) ||
        String(seat.generation || '') !== generation || String(uidEntry.generation || '') !== generation ||
        seat.active !== true || uidEntry.active !== true ||
        Number(seat.schema) !== 2 || Number(uidEntry.schema) !== 2 ||
        !authority || !Array.isArray(authority.activePlayerIds) ||
        !authority.activePlayerIds.includes(String(player.id)) ||
        !authority.activeBindings || String(authority.activeBindings[String(player.id)] || '') !== uid) {
      throw new Error('這個 Firebase 帳號尚未取得有效的新版座位授權；請重新加入房間，並確認房間授權 Worker 已正常運作。');
    }
    const bindingKey = `${room.roomId}|${uid}|${player.id}`;
    verifiedBindingGenerations.set(bindingKey, generation);
    boundKeys.add(bindingKey);
    return true;
  }

  async function refreshOwnSeatAuthorization(room, attempts = 6, requireGameMatch = false) {
    assertRoom(room);
    const player = (room.players || []).find(p =>
      p && String(p.id) === String(Net.myId) && !p.isBot
    );
    if (!player) throw new Error('找不到目前登入者的真人座位，無法確認進房授權。');
    const uid = nowUid();
    if (!uid || String(player.authUid || '') !== uid) {
      throw new Error('目前 Firebase UID 與房間真人座位不一致，拒絕完成進房。');
    }
    const key = docId(room.roomId);
    const delays = [0, 120, 240, 480, 800, 1200];
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (delays[attempt]) await new Promise(resolve => setTimeout(resolve, delays[attempt]));
      try {
        // source:'server' is intentional: a cache hit here recreates the
        // exact race where the Worker has activated the seat but this tab
        // still believes the player is an observer.
        const snapshot = await rootRef(room).get({ source: 'server' });
        if (!snapshot.exists) throw new Error('找不到房間可信授權 Root。');
        const current = snapshot.data() || {};
        if (Number(current.schema) !== 2 ||
            String(current.roomId || '') !== String(room.roomId) ||
            (requireGameMatch && String(current.gameId || '') !== String(room.gameId || ''))) {
          throw new Error('房間可信授權 Root 與目前房間或對局不同步。');
        }
        const active = Array.isArray(current.activePlayerIds) &&
          current.activePlayerIds.map(String).includes(String(player.id));
        const boundUid = current.activeBindings &&
          String(current.activeBindings[String(player.id)] || '');
        if (active && boundUid === uid) {
          authorityCache.set(key, current);
          return current;
        }
        lastError = new Error('Worker 已回覆啟用，但可信 Root 尚未反映本人座位；正在重新確認。');
      } catch (error) {
        lastError = error;
        // Stop immediately for every non-transient Firestore failure, including
        // permission-denied and quota/resource-exhausted. Only the shared strict
        // transient allowlist may consume another server read.
        const info = FirestoreRetry ? FirestoreRetry.classify(error) : { retryable: false };
        if (!info.retryable) throw error;
      }
    }
    throw new Error('座位啟用後仍無法從 Firebase 伺服器確認本人授權；為避免錯誤進入觀戰模式，請保留目前房間狀態並稍後重試。' +
      (lastError && lastError.message ? '（' + lastError.message + '）' : ''));
  }

  async function syncSeatBindings(room) {
    // Seat/UID bindings are security roots. They are provisioned only by the
    // trusted Cloudflare Worker after Firebase ID Token verification; browser
    // clients never mint bindings from mutable room.playerAuth metadata.
    assertRoom(room);
    await registerOwnSeat(room);
    return true;
  }

  async function ensureAuthority(room) {
    assertRoom(room);
    const key = docId(room.roomId);
    // afterJoin has just fetched the Root in syncTrustedGame(). Reuse that
    // verified snapshot instead of issuing a second identical document read.
    let current = authorityCache.get(key);
    if (!current || String(current.roomId) !== String(room.roomId) ||
        String(current.gameId || '') !== String(room.gameId || '') || Number(current.schema) !== 2) {
      const snapshot = await rootRef(room).get();
      if (!snapshot.exists) {
        throw new Error('房間尚未建立新版可信授權。請使用新版房間授權 Worker 建立房間；舊版房間不能依靠公開欄位自動認領。');
      }
      current = snapshot.data() || {};
    }
    if (String(current.roomId) !== String(room.roomId) ||
        String(current.gameId || '') !== String(room.gameId || '') || Number(current.schema) !== 2) {
      throw new Error('房間可信授權資料與目前對局不一致。');
    }
    authorityCache.set(key, current);
    watchAuthority(room);
    return current;
  }

  async function hasBeastSeal(room, roundNum) {
    assertRoom(room, true);
    const key = roundKey(room, roundNum);
    const snap = await rootRef(room).collection('roundSeals').doc(key).get();
    if (!snap.exists) { updateSealCacheAndRefreshRoom(room, beastSealCache, beastSealKey(room, roundNum), false); return false; }
    const data = snap.data() || {};
    if (String(data.roomId) !== String(room.roomId) || String(data.gameId) !== String(room.gameId) || Number(data.roundNum) !== Number(roundNum)) {
      throw new Error('獸首封票證明與目前對局不一致；已拒絕提交。');
    }
    updateSealCacheAndRefreshRoom(room, beastSealCache, beastSealKey(room, roundNum), true);
    return true;
  }

  async function hasPersonSeal(room) {
    assertRoom(room, true);
    const snap = await rootRef(room).collection('personVoteSeals').doc(String(room.gameId)).get();
    if (!snap.exists) { updateSealCacheAndRefreshRoom(room, personSealCache, personSealKey(room), false); return false; }
    const data = snap.data() || {};
    if (String(data.roomId) !== String(room.roomId) || String(data.gameId) !== String(room.gameId)) {
      throw new Error('人物指認封票證明與目前對局不一致；已拒絕提交。');
    }
    updateSealCacheAndRefreshRoom(room, personSealCache, personSealKey(room), true);
    return true;
  }

  function beastSealKey(room, roundNum) {
    return `${room.roomId}|${room.gameId}|${Number(roundNum)}`;
  }
  function personSealKey(room) { return `${room.roomId}|${room.gameId}`; }

  // The coordinator may populate its local seal cache immediately after createSeal().
  // Its onSnapshot callback then sees the cache already populated and emits no room
  // update. Reconcile Net's vote subscription at the moment the cache actually changes.
  function updateSealCacheAndRefreshRoom(room, cache, key, exists) {
    const was = cache.has(key);
    if (exists) cache.add(key); else cache.delete(key);
    if (was === cache.has(key)) return false;
    const latest = Net.room() || Net.bgRoom();
    if (latest && latest.roomId === room.roomId && latest.gameId === room.gameId &&
        typeof Net.commit === 'function') {
      Net.commit(latest);
    }
    return true;
  }

  function watchActiveSeals(room) {
    if (!room || Net.mode() !== 'online' || !db()) return;
    const coordinator = !!room.gameId && Security.isCoordinator(room) && Security.hasAuthority(room);
    let desired = null;
    if (coordinator && room.status === 'voting') {
      const rd = room.rounds && room.rounds[room.currentRoundIdx];
      if (rd && Number(rd.roundNum) >= 1) {
        const key = beastSealKey(room, rd.roundNum);
        desired = {
          watchKey: `beast|${key}`,
          ref: rootRef(room).collection('roundSeals').doc(roundKey(room, rd.roundNum)),
          key, cache: beastSealCache,
          validate: data => String(data.roomId) === String(room.roomId) &&
            String(data.gameId) === String(room.gameId) &&
            Number(data.roundNum) === Number(rd.roundNum)
        };
      }
    } else if (coordinator && room.status === 'person_voting') {
      const key = personSealKey(room);
      desired = {
        watchKey: `person|${key}`,
        ref: rootRef(room).collection('personVoteSeals').doc(String(room.gameId)),
        key, cache: personSealCache,
        validate: data => String(data.roomId) === String(room.roomId) &&
          String(data.gameId) === String(room.gameId)
      };
    }
    // Keep at most one seal listener per room; prune old rounds/games/post-game.
    for (const [watchKey, off] of [...sealWatchers.entries()]) {
      if (watchKey.includes(`|${room.roomId}|`) &&
          (!desired || watchKey !== desired.watchKey)) {
        try { off(); } catch (_) {}
        sealWatchers.delete(watchKey);
        clearListenerRetry(`seal|${watchKey}`, true);
      }
    }
    const retryKey = desired && `seal|${desired.watchKey}`;
    if (!desired || sealWatchers.has(desired.watchKey) || listenerPermanentFailures.has(retryKey)) return;
    const off = desired.ref.onSnapshot(snapshot => {
      const exists = !!(snapshot.exists && desired.validate(snapshot.data() || {}));
      updateSealCacheAndRefreshRoom(room, desired.cache, desired.key, exists);
    }, error => {
      sealWatchers.delete(desired.watchKey);
      scheduleSecurityListenerRetry(retryKey, room, error, latest => watchActiveSeals(latest));
    });
    sealWatchers.set(desired.watchKey, off);
  }

  async function createSeal(room, kind, key, expectedValue) {
    assertRoom(room, true);
    const uid = nowUid();
    const sealRef = rootRef(room).collection(
      kind === 'beast' ? 'roundSeals' : kind === 'person' ? 'personVoteSeals' : 'gameOverSeals'
    ).doc(String(key));
    // expectedValue is the round number for beast seals, not the game ID.
    // The Rules require every seal's gameId to equal the live room.gameId.
    const sealedGameId = String(room.gameId || '');
    if (!sealedGameId) throw new Error('封票缺少有效 gameId，拒絕建立可信證明。');
    const data = {
      roomId: String(room.roomId), gameId: sealedGameId, sealedBy: uid,
      schema: 1, sealedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    if (kind === 'beast') {
      const roundNum = Number(expectedValue);
      if (!Number.isInteger(roundNum) || roundNum < 1 || roundNum > 3) {
        throw new Error('獸首封票輪次無效，拒絕建立可信證明。');
      }
      data.roundNum = roundNum;
    }

    const matchesExpectedSeal = previous => !!(previous &&
      String(previous.roomId || '') === String(room.roomId) &&
      String(previous.gameId || '') === sealedGameId &&
      String(previous.sealedBy || '') === uid &&
      Number(previous.schema) === 1 &&
      (kind !== 'beast' || Number(previous.roundNum) === Number(expectedValue)));
    const mismatchError = () => {
      const error = new Error('已存在不一致的封票證明，拒絕覆蓋。');
      error.code = 'already-exists';
      return error;
    };

    // IMPORTANT: only read the seal document inside this transaction.
    // The Firestore Rules validate the live room, trusted Root and every current
    // commitment marker atomically when the create is committed. Reading those
    // mutable documents here would add updateTime preconditions to the transaction;
    // an ordinary room/vote-progress update during the same phase then turns an
    // otherwise valid seal into FAILED_PRECONDITION.
    let lastConflict = null;
    // The SDK performs its own bounded conflict retries. Two outer attempts are
    // enough to recover a concurrent create without multiplying failed Commit RPCs.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await db().runTransaction(async tx => {
          const sealSnap = await tx.get(sealRef);
          if (sealSnap.exists) {
            if (!matchesExpectedSeal(sealSnap.data() || {})) throw mismatchError();
            return; // Another tab/coordinator attempt already created this exact seal.
          }
          tx.set(sealRef, data); // Rules enforce create-only and validate current trusted state.
        }, { maxAttempts: 2 });
        return;
      } catch (error) {
        const code = FirestoreRetry && FirestoreRetry.errorCode
          ? FirestoreRetry.errorCode(error)
          : String(error && (error.code || error.message) || '').toLowerCase();
        if (!['already-exists', 'aborted'].includes(code)) throw error;

        // A second tab may have won the create-only race. Read back the one
        // immutable target; if it is the same seal, treat the operation as success.
        let concurrentSeal = null;
        try {
          const latestSeal = await sealRef.get();
          if (latestSeal.exists) concurrentSeal = latestSeal.data() || {};
        } catch (readError) {
          // Do not hide a permission/quota failure from the read-back. The
          // outer trusted-seal classifier must see it and stop immediately.
          throw readError;
        }
        if (concurrentSeal) {
          if (matchesExpectedSeal(concurrentSeal)) return;
          throw mismatchError();
        }

        if (code !== 'aborted') throw error;
        lastConflict = error;
        if (attempt < 2) {
          const delay = FirestoreRetry ? FirestoreRetry.retryDelay(attempt, 200, 800) : 200 * attempt;
          await new Promise(resolve => root.setTimeout(resolve, delay));
          continue;
        }
      }
    }

    // Convert an exhausted optimistic-concurrency conflict into a retryable
    // signal. recordSealFailure() will back off and re-enter with a fresh read.
    const retryError = new Error(
      '封票文件持續遇到併發版本衝突；已重新讀取狀態，系統稍後會自動重試。'
    );
    retryError.code = 'aborted';
    retryError.cause = lastConflict;
    throw retryError;
  }

  function roundKey(room, roundNum) {
    const game = String(room.gameId || room.roomId || 'game').replace(/[^a-zA-Z0-9_-]/g, '_');
    return `${game}_r${Number(roundNum || 0)}`;
  }

  function allBeastBallotsReady(room, roundNum, committedIds) {
    if (!room || room.status !== 'voting') return false;
    const rd = room.rounds && room.rounds[room.currentRoundIdx];
    if (!rd || Number(rd.roundNum) !== Number(roundNum) || rd.voteResults || !(committedIds instanceof Set)) return false;
    // IDs-only snapshot cache: never query the commitment collection again here,
    // and never expose ballot directions or chip amounts before the trusted seal.
    const humans = (room.players || []).filter(player => player && !player.isBot);
    const bots = (room.players || []).filter(player => player && player.isBot);
    return bots.every(player => rd.votes && rd.votes[player.id] !== undefined) &&
      humans.every(player => committedIds.has(String(player.id)));
  }

  function allPersonVotesReady(room, committedIds) {
    if (!room || room.status !== 'person_voting' ||
        String(room.personVoteSealGameId || '') !== String(room.gameId || '') ||
        !(committedIds instanceof Set)) return false;
    const humans = (room.players || []).filter(player => player && !player.isBot);
    const bots = (room.players || []).filter(player => player && player.isBot);
    return bots.every(player => room.personVotes && room.personVotes[player.id]) &&
      humans.every(player => committedIds.has(String(player.id)));
  }

  function sealPhaseKey(room) {
    if (!room || !room.roomId || !room.gameId) return '';
    if (room.status === 'voting') {
      const round = room.rounds && room.rounds[room.currentRoundIdx];
      if (round && Number(round.roundNum) > 0)
        return `${room.roomId}|${room.gameId}|beast|${Number(round.roundNum)}`;
    }
    if (room.status === 'person_voting' && String(room.personVoteSealGameId || '') === String(room.gameId))
      return `${room.roomId}|${room.gameId}|person`;
    if (room.status === 'gameover' && String(room.personVoteSealGameId || '') === String(room.gameId))
      return `${room.roomId}|${room.gameId}|gameover`;
    return '';
  }

  function clearSealRetry(phaseKey) {
    const timer = sealRetryTimers.get(phaseKey);
    if (timer) { try { root.clearTimeout(timer); } catch (_) {} }
    sealRetryTimers.delete(phaseKey);
    sealFailureState.delete(phaseKey);
    sealRetryAttempts.delete(phaseKey);
  }

  function recordSealFailure(room, phaseKey, error, stage) {
    const info = FirestoreRetry ? FirestoreRetry.classify(error) : {
      code: String(error && (error.code || error.message) || 'unknown'),
      retryable: ['unavailable', 'deadline-exceeded', 'aborted'].some(token =>
        String(error && (error.code || error.message) || '').toLowerCase().includes(token))
    };
    const attempt = (sealRetryAttempts.get(phaseKey) || 0) + 1;
    sealRetryAttempts.set(phaseKey, attempt);
    console.error('[trusted-seal] failed', {
      stage, code: info.code, retryable: info.retryable,
      roomId: String(room.roomId), gameId: String(room.gameId),
      phase: String(phaseKey.split('|').slice(2).join('|')), attempt
    });
    if (!info.retryable) {
      sealFailureState.set(phaseKey, { terminal: true, code: info.code, stage });
      const timer = sealRetryTimers.get(phaseKey);
      if (timer) { try { root.clearTimeout(timer); } catch (_) {} }
      sealRetryTimers.delete(phaseKey);
      warn(`可信封票建立遭 Firestore 拒絕（${info.code}，${stage}）；已停止自動重試，票向仍保持隱藏。請檢查 Rules／授權資料。`);
      return;
    }
    if (attempt > 3 || sealRetryTimers.has(phaseKey)) {
      if (attempt > 3) {
        sealFailureState.set(phaseKey, { terminal: true, code: info.code, stage, exhausted: true });
        warn(`可信封票暫時失敗（${info.code}），已達重試上限；票向仍保持隱藏。`);
      }
      return;
    }
    const delay = FirestoreRetry ? FirestoreRetry.retryDelay(attempt, 800, 8000) : Math.min(8000, 800 * Math.pow(2, attempt - 1));
    const timer = root.setTimeout(() => {
      sealRetryTimers.delete(phaseKey);
      const latest = Net.room() || Net.bgRoom();
      if (!latest || sealPhaseKey(latest) !== phaseKey) return;
      void ensureTrustedSeals(latest);
    }, delay);
    sealRetryTimers.set(phaseKey, timer);
  }

  async function ensureTrustedSeals(room) {
    if (!room || Net.mode() !== 'online' || !Security.hasAuthority(room)) return false;
    const phaseKey = sealPhaseKey(room);
    if (!phaseKey) return true;
    if (room.status === 'voting') {
      const currentRound = room.rounds && room.rounds[room.currentRoundIdx];
      if (currentRound && beastSealCache.has(beastSealKey(room, currentRound.roundNum))) return true;
    }
    if (room.status === 'person_voting' && personSealCache.has(personSealKey(room))) return true;
    if (room.status === 'gameover' && gameOverSealCache.has(phaseKey)) return true;
    const failure = sealFailureState.get(phaseKey);
    if (failure && failure.terminal) return false;
    const pending = sealCheckInFlight.get(phaseKey);
    if (pending) return pending;

    const task = (async () => {
      let stage = 'readiness-cache';
      try {
        if (room.status === 'voting') {
          const rd = room.rounds && room.rounds[room.currentRoundIdx];
          const ids = rd && Net.getRoundCommitmentIds ? Net.getRoundCommitmentIds(room, rd.roundNum) : null;
          if (!rd || !allBeastBallotsReady(room, rd.roundNum, ids)) return false;
          stage = 'create-round-seal';
          await createSeal(room, 'beast', roundKey(room, rd.roundNum), rd.roundNum);
          updateSealCacheAndRefreshRoom(room, beastSealCache, beastSealKey(room, rd.roundNum), true);
        } else if (room.status === 'person_voting') {
          const ids = Net.getPersonCommitmentIds ? Net.getPersonCommitmentIds(room) : null;
          if (!allPersonVotesReady(room, ids)) return false;
          stage = 'create-person-seal';
          await createSeal(room, 'person', String(room.gameId), String(room.gameId));
          updateSealCacheAndRefreshRoom(room, personSealCache, personSealKey(room), true);
        } else if (room.status === 'gameover') {
          if (!personSealCache.has(personSealKey(room)) && !gameOverPrereqChecked.has(phaseKey)) {
            stage = 'verify-person-seal';
            const snap = await rootRef(room).collection('personVoteSeals').doc(String(room.gameId)).get();
            gameOverPrereqChecked.add(phaseKey);
            if (snap.exists) personSealCache.add(personSealKey(room));
          }
          if (personSealCache.has(personSealKey(room))) {
            stage = 'create-gameover-seal';
            await createSeal(room, 'gameover', String(room.gameId), String(room.gameId));
            gameOverSealCache.add(phaseKey);
          }
        }
        clearSealRetry(phaseKey);
        return true;
      } catch (error) {
        recordSealFailure(room, phaseKey, error, stage);
        return false;
      }
    })();
    sealCheckInFlight.set(phaseKey, task);
    try { return await task; }
    finally { if (sealCheckInFlight.get(phaseKey) === task) sealCheckInFlight.delete(phaseKey); }
  }

  async function waitForTrustedHost(room, expectedPlayerId, expectedUid, attempts = 6) {
    const delays = [0, 120, 240, 480, 800, 1200];
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (delays[attempt]) await new Promise(resolve => setTimeout(resolve, delays[attempt]));
      const snap = await rootRef(room).get();
      if (!snap.exists) continue;
      const current = snap.data() || {};
      authorityCache.set(docId(room.roomId), current);
      if (Number(current.schema) === 2 &&
          String(current.roomId || '') === String(room.roomId || '') &&
          String(current.hostPlayerId || '') === String(expectedPlayerId || '') &&
          String(current.hostUid || '') === String(expectedUid || '')) return current;
    }
    throw new Error('房主權限已送出，可信授權資料仍在同步；請稍後再試。');
  }

  async function transferAuthority(oldRoom, newRoom) {
    if (!oldRoom || !newRoom || !nowUid() || oldRoom.hostId === newRoom.hostId || !db()) return;
    await workerRequest('/v1/authority/transfer', {
      roomCode: String(newRoom.roomId),
      newHostPlayerId: String(newRoom.hostId || '')
    });
    const target = (newRoom.players || []).find(player =>
      player && !player.isBot && String(player.id || '') === String(newRoom.hostId || ''));
    await waitForTrustedHost(newRoom, newRoom.hostId, target && target.authUid || newRoom.hostAuthUid || '');
  }

  // The public hostId may change inside Net.join before the reservation seat
  // is active. Defer trusted authority transfer until activation has succeeded.
  async function reconcileJoinedHostAuthority(room) {
    if (!room || !room.roomId || !room.hostId || !db()) return false;
    const snap = await rootRef(room).get();
    if (!snap.exists) throw new Error('找不到房間可信授權 Root，無法確認房主。');
    const rootData = snap.data() || {};
    const roomKey = docId(room.roomId);
    authorityCache.set(roomKey, rootData);

    const trustedHostId = String(rootData.hostPlayerId || '');
    const trustedHostUid = String(rootData.hostUid || '');
    const currentUid = nowUid();
    if (trustedHostId === String(room.hostId) && trustedHostUid === currentUid) return true;

    const heartbeatAt = Date.parse(String(rootData.heartbeatAt || '')) || 0;
    const isCurrentUid = trustedHostUid === currentUid;
    const staleEnough = heartbeatAt > 0 && Date.now() - heartbeatAt > 25000;
    if (isCurrentUid || staleEnough) {
      // A stale-host claimant is the current authenticated seated player, not
      // necessarily the public room.hostId (which may still point at the dead host).
      const ownPlayer = (room.players || []).find(player => player && !player.isBot &&
        String(player.id || '') === String(Net.myId || '') &&
        String(player.seatStatus || 'active') === 'active');
      const targetId = isCurrentUid ? String(room.hostId || '') : String(ownPlayer && ownPlayer.id || '');
      const target = (room.players || []).find(player => player && !player.isBot &&
        String(player.id || '') === targetId && String(player.seatStatus || 'active') === 'active');
      const targetBinding = (room.playerAuth || []).find(binding =>
        binding && String(binding.id || '') === targetId);
      const targetUid = String(target && target.authUid ||
        targetBinding && targetBinding.uid ||
        (targetId === String(room.hostId || '') ? room.hostAuthUid : '') || '');
      if (!target || !targetUid || (!isCurrentUid && targetUid !== currentUid)) return false;
      const result = await workerRequest('/v1/authority/transfer', {
        roomCode: String(room.roomId), newHostPlayerId: targetId
      });
      if (!result || result.transferred !== true || result.atomic !== true ||
          String(result.hostPlayerId || '') !== targetId || String(result.hostUid || '') !== targetUid) {
        throw new Error('Worker 未確認房間與可信 Root 原子接任。');
      }
      await waitForTrustedHost(room, targetId, targetUid, 10);
      return true;
    }

    // A returning player may reclaim their Bot seat while another human still
    // owns the trusted coordinator lease. Never leave the public room hostId
    // pointing at the returning player: the old host and the current trusted
    // host would both fail isCoordinator(), leaving every host-only control
    // (including Bot takeover approval) disabled.
    const trustedHostIsActive = !!(trustedHostId && trustedHostUid &&
      Number(rootData.schema) === 2 &&
      Array.isArray(rootData.activePlayerIds) &&
      rootData.activePlayerIds.map(String).includes(trustedHostId) &&
      rootData.activeBindings &&
      String(rootData.activeBindings[trustedHostId] || '') === trustedHostUid);
    const trustedHostPlayer = (room.players || []).find(player =>
      player && !player.isBot && String(player.id || '') === trustedHostId &&
      String(player.authUid || '') === trustedHostUid);
    if (trustedHostIsActive && trustedHostPlayer &&
        String(room.hostId || '') !== trustedHostId) {
      const synced = await Net.actOnRoom(room, draft => {
        const latestTrustedHost = (draft.players || []).find(player =>
          player && !player.isBot && String(player.id || '') === trustedHostId &&
          String(player.authUid || '') === trustedHostUid);
        if (!latestTrustedHost) return false;
        draft.hostId = trustedHostId;
        draft.hostAuthUid = trustedHostUid;
        return true;
      }, 'online', { throwOnFinalError: true });
      if (!synced) throw new Error('房間公開房主與可信房主不同步，無法安全修復。');
      console.warn('[room-security][host-reconcile] public host restored', {
        roomId: String(room.roomId), code: 'PUBLIC_HOST_RESTORED'
      });
      return false; // The joining player is not the trusted coordinator.
    }

    console.warn('[room-security][host-reconcile] trusted host is not current client', {
      roomId: String(room.roomId), code: 'TRUSTED_HOST_NOT_CURRENT_CLIENT',
      trustedHostIsActive, trustedHostPlayerPresent: !!trustedHostPlayer,
      currentClientIsTrustedHost: isCurrentUid,
      heartbeatAgeMs: heartbeatAt ? Math.max(0, Date.now() - heartbeatAt) : null
    });
    return false;
  }

  const HOST_TRANSFER_REQUEST_TTL_MS = 120000;

  function freshHostTransferRequest(room) {
    const request = room && room.hostTransferRequest;
    const requestedAt = Number(request && request.requestedAt) || 0;
    if (!request || !request.requestId || !request.playerId || !request.authUid ||
        !requestedAt || Date.now() - requestedAt > HOST_TRANSFER_REQUEST_TTL_MS ||
        requestedAt > Date.now() + 30000) return null;
    return request;
  }

  async function restorePublicHostAfterFailedHandoff(room, trustedHostId, trustedHostUid, attemptedHostId) {
    try {
      const snapshot = await rootRef(room).get();
      if (!snapshot.exists) return false;
      const rootData = snapshot.data() || {};
      const latest = Net.room() || Net.bgRoom() || room;
      if (String(rootData.hostPlayerId || '') !== String(trustedHostId) ||
          String(rootData.hostUid || '') !== String(trustedHostUid) ||
          String(latest.hostId || '') !== String(attemptedHostId)) return false;
      const key = docId(room.roomId);
      explicitAuthorityHandoffs.add(key);
      try {
        return await Net.act(draft => {
          if (String(draft.hostId || '') !== String(attemptedHostId) ||
              String(draft.roomId || '') !== String(room.roomId)) return false;
          draft.hostId = String(trustedHostId);
          draft.hostAuthUid = String(trustedHostUid);
          delete draft.hostTransferRequest;
          return true;
        });
      } finally {
        explicitAuthorityHandoffs.delete(key);
      }
    } catch (error) {
      console.warn('[room-security][host-handoff] public-host rollback failed', {
        code: String(error && error.code || 'HOST_ROLLBACK_FAILED')
      });
      return false;
    }
  }

  async function submitAuthorityTransferRequest(room) {
    const active = Net.room() || Net.bgRoom() || room;
    if (!active || Net.mode() !== 'online' || !db()) {
      throw new Error('只有線上房間可以申請接任房主。');
    }
    const uid = nowUid();
    const player = (active.players || []).find(item =>
      item && !item.isBot && String(item.id) === String(Net.myId)
    );
    if (!uid || !player || String(player.authUid || '') !== uid) {
      throw new Error('只有已完成身分驗證且綁定有效座位的真人可以申請接任。');
    }

    const authority = await ensureAuthority(active);
    await registerOwnSeat(active);
    if (Security.isCoordinator(active)) return true;

    const trustedHostId = String(authority.hostPlayerId || '');
    const trustedHostUid = String(authority.hostUid || '');
    const heartbeatAt = Date.parse(String(authority.heartbeatAt || '')) || 0;
    const staleEnough = heartbeatAt > 0 && Date.now() - heartbeatAt > 25000;

    // The same authenticated account may repair its own public host marker.
    // A different account may self-take over only after the heartbeat is stale;
    // the Worker remains the final authority and enforces its own stale window.
    if (trustedHostUid === uid || staleEnough) {
      const result = await workerRequest('/v1/authority/transfer', {
        roomCode: String(active.roomId), newHostPlayerId: String(player.id)
      });
      if (!result || result.transferred !== true || result.atomic !== true ||
          String(result.hostPlayerId || '') !== String(player.id) || String(result.hostUid || '') !== uid)
        throw new Error('Worker 未確認公開房主與可信 Root 原子接任。');
      await waitForTrustedHost(active, player.id, uid, 10);
      return true;
    }

    const trustedHostPlayer = (active.players || []).find(item =>
      item && !item.isBot && String(item.id || '') === trustedHostId &&
      String(item.authUid || '') === trustedHostUid
    );
    const trustedHostIsActive = !!(trustedHostId && trustedHostUid &&
      Number(authority.schema) === 2 &&
      Array.isArray(authority.activePlayerIds) &&
      authority.activePlayerIds.map(String).includes(trustedHostId) &&
      authority.activeBindings &&
      String(authority.activeBindings[trustedHostId] || '') === trustedHostUid &&
      trustedHostPlayer);
    if (!trustedHostIsActive) {
      throw new Error('目前可信房主尚未完成離線逾時，且找不到有效的原房主座位；為避免權限分裂，暫時不能接任。');
    }

    const existing = freshHostTransferRequest(active);
    if (existing && String(existing.playerId) !== String(player.id)) {
      throw new Error('目前已有另一位玩家提出接任申請，請等待房主處理。');
    }
    if (existing && String(existing.playerId) === String(player.id) &&
        String(existing.authUid) === uid) return true;

    const request = {
      requestId: GD.U && GD.U.uid ? GD.U.uid('handoff') : 'handoff_' + Date.now().toString(36),
      playerId: String(player.id),
      authUid: uid,
      playerName: String(player.name || ''),
      requestedAt: Date.now()
    };
    const committed = await Net.act(draft => {
      const self = (draft.players || []).find(item =>
        item && !item.isBot && String(item.id || '') === String(player.id) &&
        String(item.authUid || '') === uid
      );
      if (!self || String(draft.roomId || '') !== String(active.roomId) ||
          String(draft.hostId || '') !== trustedHostId) return false;
      const pending = freshHostTransferRequest(draft);
      if (pending && String(pending.playerId) !== String(player.id)) return false;
      draft.hostTransferRequest = request;
      delete draft.hostTransferDecision;
      return true;
    });
    if (!committed) throw new Error('接任申請未能寫入房間，可能已有其他申請或房主狀態已改變。');
    return true;
  }

  async function acceptAuthorityTransferRequest(room) {
    const active = Net.room() || Net.bgRoom() || room;
    if (!active || Net.mode() !== 'online' || !db()) throw new Error('目前沒有可處理的線上房間。');
    if (!Security.isCoordinator(active) || !Security.hasAuthority(active)) throw new Error('只有目前可信任房主可以同意接任申請。');
    const request = freshHostTransferRequest(active);
    if (!request) throw new Error('接任申請已逾時或不存在，請對方重新申請。');
    const targetId = String(request.playerId), targetUid = String(request.authUid);
    const target = (active.players || []).find(item => item && !item.isBot &&
      String(item.id || '') === targetId && String(item.authUid || '') === targetUid &&
      String(item.seatStatus || 'active') === 'active');
    if (!target) throw new Error('申請者已離開房間或座位授權已失效，拒絕移交。');
    const result = await workerRequest('/v1/authority/transfer', { roomCode: String(active.roomId), newHostPlayerId: targetId });
    if (!result || result.transferred !== true || result.atomic !== true ||
        String(result.hostPlayerId || '') !== targetId || String(result.hostUid || '') !== targetUid)
      throw new Error('Worker 未確認房間與可信 Root 原子移交。');
    await waitForTrustedHost(active, targetId, targetUid, 10);
    return true;
  }

  async function rejectAuthorityTransferRequest(room) {
    const active = Net.room() || Net.bgRoom() || room;
    if (!active || Net.mode() !== 'online' || !db()) {
      throw new Error('目前沒有可處理的線上房間。');
    }
    if (!Security.isCoordinator(active) || !Security.hasAuthority(active)) {
      throw new Error('只有目前可信任房主可以拒絕接任申請。');
    }
    const request = freshHostTransferRequest(active);
    if (!request) throw new Error('接任申請已逾時或不存在，無須拒絕。');
    // Reject through the trusted Worker, not a best-effort public room write.
    // The Worker verifies the current host Seat/UID and atomically consumes the exact request ID.
    const result = await workerRequest('/v1/authority/reject-transfer', {
      roomCode: String(active.roomId), requestId: String(request.requestId)
    });
    if (!result || result.status !== 'rejected' || String(result.requestId || '') !== String(request.requestId)) {
      throw new Error('Worker 未確認拒絕結果，接任申請仍視為待處理。');
    }
    return true;
  }

  const Security = {
    isNewMidGameJoinRejection,
    refreshRoomPresence(room) {
      return sendRoomPresence(room);
    },
    startPermitRosterProjection(room) {
      return startPermitRosterProjection(room);
    },
    isStartPermitRosterMatch(room, permit) {
      return isStartPermitRosterMatch(room, permit);
    },
    async preflightStart(room) {
      const roomId = String(room && room.roomId || '');
      if (Net.mode() !== 'online') {
        return { ok: false, message: '目前不是線上房間，無須執行線上座位授權檢查。', failures: [], roster: [] };
      }
      if (!room || !/^\d{4}$/.test(roomId) || !Array.isArray(room.players)) {
        return { ok: false, message: '開局前座位授權檢查未通過：房間資料尚未完整載入。', failures: ['房間資料不完整'], roster: [] };
      }
      const active = Net.room() || Net.bgRoom();
      if (!active || String(active.roomId || '') !== roomId ||
          String(active.gameId || '') !== String(room.gameId || '')) {
        return { ok: false, message: '開局前房間狀態已改變，請重新整理後再試。', failures: ['目前房間與畫面資料不一致'], roster: [] };
      }
      try {
        const snapshot = await rootRef(room).get();
        if (!snapshot.exists) {
          return { ok: false, message: '開局前座位授權檢查未通過：找不到此房間的可信授權 Root，已阻止開局。', failures: ['可信授權 Root 不存在'], roster: [] };
        }
        const authority = snapshot.data() || {};
        const audit = auditSeatAuthorization(room, authority);
        if (!audit.ok) return audit;
        authorityCache.set(docId(roomId), authority);
        watchAuthority(room);
        return {
          ok: true,
          roomId,
          gameId: String(room.gameId || ''),
          roster: audit.roster.map(player => ({
            playerId: String(player.playerId),
            authUid: String(player.authUid)
          }))
        };
      } catch (error) {
        console.error('[room-security] start preflight failed', {
          code: String(error && error.code || 'START_PREFLIGHT_FAILED'),
          path: String(error && error.path || '')
        });
        return {
          ok: false,
          message: '開局前無法確認可信座位授權，已安全阻止開局（' +
            String(error && error.code || 'START_PREFLIGHT_FAILED') + '）。',
          failures: ['可信授權 Root 讀取失敗'],
          roster: []
        };
      }
    },
    isPreflightCurrent(room, preflight) {
      return isSameStartRoster(room, preflight);
    },
    async authorizeStart(room) {
      if (!room || Net.mode() !== 'online' || !/^\d{4}$/.test(String(room.roomId || ''))) {
        throw new Error('目前不是有效的線上房間，不能申請開局授權。');
      }
      const result = await workerRequest('/v1/room/start-authorize', {
        roomCode: String(room.roomId)
      });
      if (!result || result.authorized !== true || Number(result.humanCount) !== 8) {
        throw new Error('伺服器沒有核發八人開局許可，已阻止開局。');
      }
      const snapshot = await rootRef(room).get();
      if (!snapshot.exists) throw new Error('伺服器已核准，但讀取開局許可時找不到可信授權 Root。');
      authorityCache.set(docId(room.roomId), snapshot.data() || {});
      return result;
    },
    async afterJoin(room, options = {}) {
      if (!room || Net.mode() !== 'online') return true;
      moduleDisposed = false;
      if (Net.isSpectator && Net.isSpectator(room)) {
        this.stop();
        return true;
      }
      const joinPlayerId = String(Net.myId || '');
      const joinUid = nowUid();
      const isJoinSessionCurrent = () =>
        String(Net.myId || '') === joinPlayerId && nowUid() === joinUid;
      const activeKey = docId(room.roomId);
      clearListenerRetry(`authority|${activeKey}`, true);
      for (const retryKey of [...listenerPermanentFailures]) {
        if (retryKey.startsWith('seal|') && retryKey.includes(`|${room.roomId}|`)) clearListenerRetry(retryKey, true);
      }
      for (const [key, off] of authorityWatchers.entries()) {
        if (key !== activeKey) { try { off(); } catch (_) {} authorityWatchers.delete(key); authorityCache.delete(key); }
      }
      for (const key of [...verifiedBindingGenerations.keys()]) {
        if (!key.startsWith(`${room.roomId}|`)) {
          verifiedBindingGenerations.delete(key);
          boundKeys.delete(key);
        }
      }
      for (const [key, off] of sealWatchers.entries()) {
        if (!key.includes(`|${room.roomId}|`)) { try { off(); } catch (_) {} sealWatchers.delete(key); }
      }
      // Complete Worker seat registration first, then verify the final Root
      // from the Firestore server. Attaching the listener before this final
      // read can let its initial cached snapshot race activation and falsely
      // fence this newly claimed page.
      try {
        await syncTrustedGame(room);
      } catch (error) {
        if (!isJoinSessionCurrent()) return true;
        throw error;
      }
      if (!isJoinSessionCurrent()) return true;
      // First refresh the server Root before checking the Seat/UID documents;
      // registerOwnSeat uses this verified generation to resolve those paths.
      try {
        await refreshOwnSeatAuthorization(room, 6, true);
      } catch (error) {
        if (!isJoinSessionCurrent()) return true;
        throw error;
      }
      if (!isJoinSessionCurrent()) return true;
      try {
        await registerOwnSeat(room);
      } catch (error) {
        if (!isJoinSessionCurrent()) return true;
        throw error;
      }
      if (!isJoinSessionCurrent()) return true;
      // Re-read Root after Worker registration so the final authority check
      // cannot be satisfied by an older local cache snapshot.
      let authority;
      try {
        authority = await refreshOwnSeatAuthorization(room, 6, true);
      } catch (error) {
        if (!isJoinSessionCurrent()) return true;
        throw error;
      }
      if (!isJoinSessionCurrent()) return true;

      watchAuthority(room);
      // The listener may synchronously deliver an older cached Root snapshot.
      // Reinstall the just server-verified Root after attaching it; later stale
      // snapshots are rejected by the gameId guard in watchAuthority.
      authorityCache.set(docId(room.roomId), authority);
      watchOwnBinding(room);
      watchActiveSeals(room);
      const latestRoot = authority || {};
      const ownPlayer = (room.players || []).find(player =>
        player && !player.isBot && String(player.id || '') === joinPlayerId);
      const rootGameMatchesRoom = String(latestRoot.gameId || '') === String(room.gameId || '');
      const rootActive = !!(ownPlayer && Array.isArray(latestRoot.activePlayerIds) &&
        latestRoot.activePlayerIds.map(String).includes(String(ownPlayer.id)));
      const rootBindingMatches = !!(ownPlayer && latestRoot.activeBindings &&
        String(latestRoot.activeBindings[String(ownPlayer.id)] || '') === joinUid);
      const localBindingVerified = !!(ownPlayer && boundKeys.has(
        String(room.roomId) + '|' + joinUid + '|' + String(ownPlayer.id)));
      if (!authority || !ownPlayer || !rootGameMatchesRoom || !rootActive ||
          !rootBindingMatches || !localBindingVerified) {
        console.error('[room-security][after-join] trusted seat verification incomplete', {
          code: 'TRUSTED_SEAT_VERIFICATION_INCOMPLETE',
          rootGameMatchesRoom, ownSeatPresent: !!ownPlayer,
          rootActive, rootBindingMatches, localBindingVerified
        });
        throw new Error('此帳號尚未完成新版可信座位綁定；請檢查房間授權 Worker 與座位文件。');
      }
      Net.commit(Net.room() || room); // Re-evaluate vote coordination after the security cache is ready.
      if (!options || options.startPresence !== false) startRoomPresence(Net.room() || room);
      return true;
    },
    registerOwnSeat,
    syncSeatBindings,
    ensureAuthority,
    auditSeatAuthorization,
    createSeal,
    hasBeastSeal,
    hasPersonSeal,
    isBeastSealed(room, roundNum) { return !!room && beastSealCache.has(beastSealKey(room, roundNum)); },
    isPersonSealed(room) { return !!room && personSealCache.has(personSealKey(room)); },
    ensureTrustedSeals,
    retryTrustedSeals(room) {
      const key = sealPhaseKey(room);
      if (!key) return Promise.resolve(false);
      clearSealRetry(key);
      if (room) {
        const rootKey = docId(room.roomId);
        clearListenerRetry(`authority|${rootKey}`, true);
        for (const retryKey of [...listenerPermanentFailures]) {
          if (retryKey.startsWith('seal|') && retryKey.includes(`|${room.roomId}|`)) clearListenerRetry(retryKey, true);
        }
        watchAuthority(room);
        watchActiveSeals(room);
      }
      return ensureTrustedSeals(room);
    },
    hasAuthority(room) {
      const entry = room && authorityCache.get(docId(room.roomId));
      const uid = nowUid();
      const player = room && (room.players || []).find(p => p && String(p.id) === String(Net.myId) && !p.isBot);
      return !!(uid && player && entry && String(entry.roomId) === String(room.roomId) &&
        String(entry.gameId || '') === String(room.gameId || '') && Number(entry.schema) === 2 &&
        Array.isArray(entry.activePlayerIds) && entry.activePlayerIds.includes(String(player.id)) &&
        entry.activeBindings && String(entry.activeBindings[String(player.id)] || '') === uid &&
        boundKeys.has(`${room.roomId}|${uid}|${player.id}`));
    },
    isTrustedActivePlayer(room, player) {
      if (!room || !player || player.isBot) return false;
      const entry = authorityCache.get(docId(room.roomId));
      const playerId = String(player.id || '');
      const uid = String(player.authUid || '');
      return !!(entry && Number(entry.schema) === 2 &&
        String(entry.roomId) === String(room.roomId) &&
        String(entry.gameId || '') === String(room.gameId || '') &&
        playerId && uid &&
        Array.isArray(entry.activePlayerIds) && entry.activePlayerIds.map(String).includes(playerId) &&
        entry.activeBindings && String(entry.activeBindings[playerId] || '') === uid);
    },
    isCoordinator(room) {
      // Coordinator power is intentionally separate from a player's vote seat.
      // A departing host may still coordinate the bot-only continuation until
      // a trusted Worker handoff changes the root authority.
      const uid = nowUid();
      const entry = room && authorityCache.get(docId(room.roomId));
      return !!(uid && entry && Number(entry.schema) === 2 &&
        String(entry.roomId) === String(room.roomId) &&
        String(entry.gameId || '') === String(room.gameId || '') &&
        String(entry.hostUid) === uid && String(entry.hostPlayerId) === String(Net.myId) &&
        String(room.hostId) === String(Net.myId));
    },
    isBotTakeoverApproved(room, bot) {
      if (!room || !bot || !bot.isBot || bot.reclaimable !== true || !bot.replacedHumanId) return false;
      const entry = authorityCache.get(docId(room.roomId));
      const approval = entry && entry.botTakeoverApprovals &&
        entry.botTakeoverApprovals[String(bot.id || '')];
      return !!(approval &&
        String(approval.botId || '') === String(bot.id || '') &&
        String(approval.humanId || '') === String(bot.replacedHumanId || '') &&
        String(approval.gameId || '') === String(room.gameId || '') &&
        String(entry.gameId || '') === String(room.gameId || ''));
    },
    isBotTakeoverReady(room, bot) {
      if (!room || !bot || !bot.isBot || bot.reclaimable !== true || !bot.replacedHumanId) return false;
      const entry = authorityCache.get(docId(room.roomId));
      const humanId = String(bot.replacedHumanId || '');
      return !!(entry && Number(entry.schema) === 2 &&
        String(entry.gameId || '') === String(room.gameId || '') &&
        !(Array.isArray(entry.activePlayerIds) && entry.activePlayerIds.map(String).includes(humanId)) &&
        !(entry.activeBindings && String(entry.activeBindings[humanId] || '')));
    },
    async approveBotTakeover(room, botId) {
      const active = Net.room() || Net.bgRoom() || room;
      if (!room || !active) throw new Error('房間已離開，無法授權電腦代操。');

      // Refresh the Admin-written Root immediately before approval. A stale
      // client cache must not hide a valid approval or claim an obsolete host.
      const before = await rootRef(active).get();
      if (!before.exists) throw new Error('找不到房間可信授權 Root，電腦操作維持鎖定。');
      authorityCache.set(docId(active.roomId), before.data() || {});
      if (!this.isCoordinator(active)) {
        throw new Error('目前登入帳號不是可信 Root 指定的房主；請由畫面顯示的可信房主授權。');
      }

      const bot = (active.players || []).find(player => player &&
        String(player.id || '') === String(botId || '') && player.isBot === true &&
        player.reclaimable === true && String(player.replacedHumanId || ''));
      if (!bot) throw new Error('這個座位已不需要代操，或真人已經回來。');

      // Do not block on the browser's possibly stale roster cache here. The
      // Worker re-reads Root, host Seat/UID, departed Seat/UID and the current
      // room, and remains the sole authority that can grant the approval.
      console.info('[room-security][bot-takeover] approval-request', {
        roomId: String(active.roomId), code: 'BOT_TAKEOVER_APPROVAL_REQUESTED',
        trustedHostIsCurrentClient: this.isCoordinator(active),
        cachedSeatReady: this.isBotTakeoverReady(active, bot)
      });
      await workerRequest('/v1/seat/approve-bot-takeover', {
        roomCode: String(active.roomId), botId: String(bot.id)
      });
      const snap = await rootRef(active).get();
      if (!snap.exists) throw new Error('授權後找不到可信房間資料，電腦操作維持鎖定。');
      const latestRoot = snap.data() || {};
      authorityCache.set(docId(active.roomId), latestRoot);
      if (!this.isBotTakeoverApproved(active, bot)) {
        throw new Error('伺服器尚未確認此座位的代操授權，電腦仍維持等待。');
      }
      const current = Net.room() || Net.bgRoom();
      if (current && current.roomId === active.roomId && Net.commit) Net.commit(current);
      if (GD.Driver && GD.Driver.schedule) GD.Driver.schedule();
      return true;
    },
    
    async claimAuthority(room) {
      return submitAuthorityTransferRequest(room);
    },
    async acceptAuthorityTransfer(room) {
      return acceptAuthorityTransferRequest(room);
    },
    async rejectAuthorityTransfer(room) {
      return rejectAuthorityTransferRequest(room);
    },

    refresh(room) {
      if (!room || Net.mode() !== 'online') return Promise.resolve(null);
      if (Net.isSpectator && Net.isSpectator(room)) {
        this.stop();
        return Promise.resolve(null);
      }
      if (!db()) return Promise.resolve(null);

      const uid = nowUid();
      const refreshKey = docId(room.roomId) + '|' + String(room.gameId || '') + '|' + String(uid || '') + '|' + String(Net.myId || '');
      const existing = refreshInFlight.get(refreshKey);
      if (existing) return existing;

      const task = (async () => {
        const roomKey = docId(room.roomId);
        // Root snapshot listener maintains this cache after the first read.
        // Room/UI events must not cause another Root.get() on every update.
        let data = authorityCache.get(roomKey);
        if (!data) {
          const snap = await rootRef(room).get();
          if (!snap.exists) {
            authorityCache.delete(roomKey);
            return null;
          }
          data = snap.data() || {};
          authorityCache.set(roomKey, data);
        }

        if (room.gameId && String(data.gameId || '') !== String(room.gameId)) {
          try {
            const synced = await syncTrustedGame(room);
            if (synced) data = synced;
          } catch (error) {
            warn('本局可信投票協調身分同步失敗；投票會保持鎖定。' +
              (error && error.message ? '（' + error.message + '）' : ''));
          }
        }

        authorityCache.set(roomKey, data);
        watchAuthority(room);

        const player = (room.players || []).find(p => p && String(p.id) === String(Net.myId) && !p.isBot);
        if (player && uid) {
          const bindingKey = String(room.roomId) + '|' + String(uid) + '|' + String(player.id);
          if (!boundKeys.has(bindingKey)) {
            const pendingSeatCheck = seatCheckInFlight.get(bindingKey);
            if (pendingSeatCheck) {
              await pendingSeatCheck;
            } else {
              const lastCheck = seatCheckLastAt.get(bindingKey) || 0;
              if (Date.now() - lastCheck >= 3000) {
                seatCheckLastAt.set(bindingKey, Date.now());
                const check = registerOwnSeat(room).catch(() => false).finally(() => {
                  if (seatCheckInFlight.get(bindingKey) === check) seatCheckInFlight.delete(bindingKey);
                });
                seatCheckInFlight.set(bindingKey, check);
                await check;
              }
            }
          }
          if (boundKeys.has(bindingKey)) watchOwnBinding(room);
        }

        watchActiveSeals(room);
        if (this.isCoordinator(room) && this.hasAuthority(room)) await ensureTrustedSeals(room);
        return data;
      })();

      refreshInFlight.set(refreshKey, task);
      task.finally(() => {
        if (refreshInFlight.get(refreshKey) === task) refreshInFlight.delete(refreshKey);
      }).catch(() => {});
      return task;
    },
    stop() {
      moduleDisposed = true;
      moduleEpoch += 1;
      // A full browser reload naturally discards these closures. Test harnesses,
      // hot reloaders and embedded clients may dispose/recreate this module in
      // one JS realm; restore only wrappers still owned by this instance.
      if (netMethodWrappers) {
        if (Net.join === netMethodWrappers.join) Net.join = netMethodOriginals.join;
        if (Net.actOnRoom === netMethodWrappers.actOnRoom) Net.actOnRoom = netMethodOriginals.actOnRoom;
        if (Net.act === netMethodWrappers.act) Net.act = netMethodOriginals.act;
        if (netMethodOriginals.retryVoteSettlement &&
            Net.retryVoteSettlement === netMethodWrappers.retryVoteSettlement) {
          Net.retryVoteSettlement = netMethodOriginals.retryVoteSettlement;
        }
        netMethodWrappers = null;
      }
      stopRoomPresence();
      authorityWatchers.forEach(off => { try { off(); } catch (_) {} });
      authorityWatchers.clear();
      sealWatchers.forEach(off => { try { off(); } catch (_) {} });
      sealWatchers.clear();
      authorityCache.clear();
      beastSealCache.clear();
      personSealCache.clear();
      gameOverSealCache.clear();
      refreshInFlight.clear();
      seatCheckInFlight.clear();
      seatCheckLastAt.clear();
      sealCheckInFlight.clear();
      sealFailureState.clear();
      sealRetryAttempts.clear();
      sealRetryTimers.forEach(timer => { try { root.clearTimeout(timer); } catch (_) {} });
      sealRetryTimers.clear();
      listenerRetryTimers.forEach(timer => { try { root.clearTimeout(timer); } catch (_) {} });
      listenerRetryTimers.clear();
      listenerRetryAttempts.clear();
      listenerPermanentFailures.clear();
      gameOverPrereqChecked.clear();
      boundKeys.clear();
      verifiedBindingGenerations.clear();
    }
  };
  GD.RoomSecurity = Security;

  Security.checkClientSession = async room => {
    if (!room || !/^\d{4}$/.test(String(room.roomId || ''))) throw new Error('房間資料不完整，無法檢查分頁授權。');
    return workerRequest('/v1/seat/session-status', { roomCode: String(room.roomId) });
  };

  Security.pausePresence = async () => {
    // Stop and drain the old page-session heartbeat before Firebase Auth is
    // switched to another UID in the shared-page integration harness.
    const previousPresence = roomPresenceInFlight;
    stopRoomPresence();
    if (previousPresence) await previousPresence;
    return true;
  };

  Security.activateOwnSeat = async room => {
    if (!room || !/^\d{4}$/.test(String(room.roomId || ''))) {
      throw new Error('加入流程未取得有效房間資料（roomId 缺失），已停止啟用座位授權。請重新整理後再加入。');
    }
    await Security.pausePresence();
    const result = await workerRequest('/v1/seat/activate', {
      roomCode: String(room.roomId)
    });
    // Activation is committed by the Worker. Immediately replace any stale
    // Root cache with a server-confirmed snapshot before afterJoin/registerOwnSeat.
    await refreshOwnSeatAuthorization(room);
    return result;
  };

  // Stop this player's Seat/UID listeners before Room membership is removed.
  // The ensuing Rules revocation is expected, not a listener failure.
  Security.prepareOwnSeatLeave = room => {
    if (!room) return;
    const uid = nowUid();
    const prefix = String(room.roomId) + '|' + uid + '|';
    for (const key of [...boundKeys]) if (key.startsWith(prefix)) boundKeys.delete(key);
    for (const key of [...verifiedBindingGenerations.keys()]) {
      if (key.startsWith(prefix)) verifiedBindingGenerations.delete(key);
    }
  };

  Security.deactivateOwnSeat = async room => {
    Security.prepareOwnSeatLeave(room);
    return workerRequest('/v1/seat/deactivate', { roomCode: String(room.roomId) });
  };

  Security.releaseSeat = async (room, playerId) => {
    if (!room) throw new Error('房間資料不完整。');
    // Worker validates the trusted host and atomically updates Root + Room.
    return workerRequest('/v1/seat/release', {
      roomCode: String(room.roomId), gameId: String(room.gameId || ''),
      playerId: String(playerId || '')
    });
  };

  Security.requestSeatTakeover = async (room, playerId) => {
    if (!room || !/^\d{4}$/.test(String(room.roomId || ''))) throw new Error('房間資料不完整。');
    const seat = (room.players || []).find(player =>
      player && String(player.id || '') === String(playerId || ''));
    if (!seat || seat.seatStatus !== 'vacant') throw new Error('這個座位不是空位；暫離座位不能申請接手。');
    await waitForFirebaseUser();
    const result = await workerRequest('/v1/seat/request-takeover', {
      roomCode: String(room.roomId), gameId: String(room.gameId || ''),
      seatId: String(playerId || ''), playerId: '',
      observerId: /^obs_/.test(String(Net.myId || '')) ? String(Net.myId || '') : '',
      legacyObserverId: legacyObserverId,
      displayName: String(((Net.me() ||
        (room.spectators || []).find(spectator => spectator && String(spectator.id || '') === String(Net.myId || ''))) || {}).name || '玩家')
    });
    return result;
  };

  Security.approveSeatTakeover = async (room, playerId, requestId) => {
    if (!room) throw new Error('房間資料不完整。');
    return workerRequest('/v1/seat/approve-takeover', {
      roomCode: String(room.roomId), gameId: String(room.gameId || ''),
      playerId: String(playerId || ''), requestId: String(requestId || '')
    });
  };

  Security.rejectSeatTakeover = async (room, playerId, requestId) => {
    if (!room) throw new Error('房間資料不完整。');
    return workerRequest('/v1/seat/reject-takeover', {
      roomCode: String(room.roomId), gameId: String(room.gameId || ''),
      playerId: String(playerId || ''), requestId: String(requestId || '')
    });
  };

  const originalJoin = netMethodOriginals.join.bind(Net);

  Security.demoteCurrentSessionToSpectator = async (room, reason) => {
    if (!room || !/^\d{4}$/.test(String(room.roomId || ''))) throw new Error('房間資料不完整，無法切換觀戰。');
    const oldPlayerId = String(Net.myId || '');
    const player = (room.players || []).find(item => item && String(item.id || '') === oldPlayerId);
    const name = String(player && player.name || '觀戰者');
    const observerId = getObserverId();
    if (!observerId || observerId === oldPlayerId) throw new Error('SPECTATOR_ID_INVALID：無法建立獨立觀戰識別碼。');
    Net.setMyId(observerId);
    Security.stop();
    let lastError = null;
    // Idempotent retry: the same per-tab observer ID updates the same presence row.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const observed = await originalJoin({
          code: String(room.roomId), name, asMode: 'online',
          spectatorOnly: true, requireExistingRoom: true, fillBots: false
        });
        if (!observed || !Net.isSpectator || !Net.isSpectator(observed) ||
            (observed.players || []).some(item => String(item && item.id || '') === observerId) ||
            !(observed.spectators || []).some(item => String(item && item.id || '') === observerId)) {
          throw new Error('SPECTATOR_REGISTRATION_INVALID：觀戰者不得取得真人座位。');
        }
        GD.bus.emit('session-spectator-ready', {
          roomId: String(room.roomId), observerId, diagnosticCode: 'SPECTATOR_READY',
          message: String(reason || '此分頁已失去玩家座位，已切換為唯讀觀戰。')
        });
        return observed;
      } catch (error) {
        lastError = error;
        if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    throw new Error('SPECTATOR_RETRY_EXHAUSTED：' + String(lastError && lastError.message || lastError || '觀戰驗證失敗'));
  };

  const wrappedJoin = async options => {
    if (!options || options.asMode !== 'online') {
      if (Net.room() || Net.bgRoom()) {
        const leaveResult = Net.leave(true);
        if (leaveResult && typeof leaveResult.then === 'function') await leaveResult;
        if (Net.waitForPendingSeatTakeover) await Net.waitForPendingSeatTakeover();
      }
      Net.setMyId(Net.localPlayerId());
      return originalJoin(options || {});
    }

    // A prior normal leave can still be committing its Bot takeover and seat deactivation
    // after the local room pointer has changed. Never start the next ensure concurrently.
    if (Net.waitForPendingSeatTakeover) await Net.waitForPendingSeatTakeover();
    const targetRoomCode = String(options.code || '').replace(/\D/g, '').slice(0, 4);
    if (!/^\d{4}$/.test(targetRoomCode)) throw new Error('房號必須是四位數字。');
    const normalizedOptions = { ...options, code: targetRoomCode };
    const currentRoom = Net.room() || Net.bgRoom();
    const isRejoiningSameRoom = !!(currentRoom &&
      String(currentRoom.roomId || '') === targetRoomCode);

    // Re-entering the same room must not run the normal leave flow first:
    // leave() replaces the human with a Bot and asynchronously deactivates
    // this same trusted seat. Calling ensure before that teardown used to
    // return active:true, then teardown revoked the seat before activate().
    // For the same room, stop only this tab's listeners and preserve the
    // existing human seat. Different-room joins still use the normal handoff.
    if (isRejoiningSameRoom) {
      if (Net.waitForPendingSeatTakeover) await Net.waitForPendingSeatTakeover();
      await Net.leave(true, true);
    }

    let reservation;
    try {
      reservation = await workerRequest('/v1/seat/ensure', {
        roomCode: targetRoomCode,
        displayName: String(options.name || '')
      });
    } catch (error) {
      // A known UID may be rejected while the public room still lists that
      // same UID on a live human seat (for example, a transient projection /
      // authorization race during a version-triggered reload). Never silently
      // turn that player into an observer: retry ensure once, then fail closed.
      if (!isNewMidGameJoinRejection(error)) throw error;
      const publicRoom = await readRoomForSpectating(targetRoomCode);
      if (hasOwnPublicHumanSeat(publicRoom, nowUid())) {
        await new Promise(resolve => setTimeout(resolve, 200));
        try {
          reservation = await workerRequest('/v1/seat/ensure', {
            roomCode: targetRoomCode,
            displayName: String(options.name || '')
          });
        } catch (retryError) {
          console.error('[room-security] observer fallback blocked', {
            roomCode: targetRoomCode, status: Number(retryError && retryError.status || 0),
            code: String(retryError && retryError.code || 'SEAT_RESTORE_DENIED')
          });
          throw new Error('房間名單仍保留本人真人座位，但授權服務暫時拒絕恢復。為保護原座位，已停止降級觀戰；請保留房間狀態並重試。');
        }
      } else {
        // Only an account with no UID-matched human seat may take the
        // read-only observer path after an explicit Worker authorization denial.
        if (!isRejoiningSameRoom && (Net.room() || Net.bgRoom())) {
          const leaveResult = Net.leave(true);
          if (leaveResult && typeof leaveResult.then === 'function') await leaveResult;
          if (Net.waitForPendingSeatTakeover) await Net.waitForPendingSeatTakeover();
        }

        const spectatorId = getObserverId();
        Net.setMyId(spectatorId);
        Security.stop();
        try {
          const observed = await originalJoin({
            ...normalizedOptions,
            fillBots: false,
            spectatorOnly: true
          });
          if (!Net.isSpectator || !Net.isSpectator(observed) ||
              (observed.players || []).some(player => String(player.id) === spectatorId) ||
              !(observed.spectators || []).some(spectator => String(spectator.id) === spectatorId)) {
            throw new Error('觀戰加入驗證失敗：觀戰者不得取得真人座位。');
          }
          console.info('[room-security] 已以唯讀觀戰身分重新加入房間。', { roomCode: targetRoomCode });
          return observed;
        } catch (observerError) {
          try { Net.leave(true, true); } catch (_) {}
          Net.setMyId(Net.localPlayerId());
          throw observerError;
        }
      }
    }
    if (!reservation || !reservation.playerId ||
        String(reservation.roomCode || '') !== targetRoomCode) {
      throw new Error('授權服務回傳的房號或玩家座位 ID 不完整，已拒絕加入。請重新整理後再試。');
    }

    console.info('[room-security][fresh-room]', 'reservation-received', {
      roomCode: targetRoomCode, reservationIsNewRoom: reservation.isNewRoom === true,
      reservationActive: reservation.active === true
    });

    if (!isRejoiningSameRoom && (Net.room() || Net.bgRoom())) {
      const leaveResult = Net.leave(true);
      if (leaveResult && typeof leaveResult.then === 'function') await leaveResult;
      if (Net.waitForPendingSeatTakeover) await Net.waitForPendingSeatTakeover();
    }
    Net.setMyId(reservation.playerId);
    let joined = null;
    pendingSeatActivation.add(targetRoomCode);
    try {
      // Carry the Worker's fresh-lifecycle decision into the room transaction.
      // Net.join still verifies the Admin-written Root before replacing any public data.
      const joinOptions = {
        ...normalizedOptions,
        _workerFreshReservation: reservation && reservation.isNewRoom === true
      };
      joined = await originalJoin(joinOptions);
      if (!joined || String(joined.roomId || '') !== targetRoomCode ||
          !(joined.players || []).some(player => player && !player.isBot &&
            String(player.id || '') === String(reservation.playerId))) {
        throw new Error('房間交易未回傳有效的本人座位（roomId/playerId 不一致），已停止後續授權啟用。');
      }
      console.info('[room-security][fresh-room]', 'join-returned', {
        roomCode: targetRoomCode, roomRev: Number(joined && joined.rev || 0),
        roomPlayerCount: Array.isArray(joined && joined.players) ? joined.players.length : -1,
        joinedContainsReservationPlayer: Array.isArray(joined && joined.players) &&
          joined.players.some(player => String(player && player.id || '') === String(reservation.playerId))
      });
      try { await Security.activateOwnSeat(joined); }
      catch (activateError) {
        if (activateError && Number(activateError.status) === 403) await diagnoseActivateDenial(targetRoomCode, reservation.playerId);
        throw activateError;
      }
      const hostAuthorityReady = await reconcileJoinedHostAuthority(Net.room() || joined);
      await Security.afterJoin(Net.room() || joined);
      const finalRoom = Net.room() || joined;
      const trusted = authorityCache.get(docId(finalRoom.roomId)) || {};
      console.info('[room-security][fresh-room]', 'security-ready', {
        roomCode: String(finalRoom.roomId || ''),
        trustedHostIsCurrentClient: Security.isCoordinator(finalRoom),
        hostAuthorityReady: !!hostAuthorityReady,
        trustedGameMatchesRoom: String(trusted.gameId || '') === String(finalRoom.gameId || '')
      });
      Net.commit(finalRoom);
      return finalRoom;
    } catch (error) {
      console.error('[room-security][fresh-room] join-or-activation-failed', {
        roomCode: targetRoomCode, code: String(error && error.code || 'JOIN_ACTIVATION_FAILED'),
        errorStatus: Number(error && error.status || 0), errorPath: String(error && error.path || '')
      });
      // If the public join transaction already committed this exact reservation,
      // roll back only this tab's own seat. Normal leave removes the waiting-room
      // seat (or marks it away if the game started meanwhile) and then deactivates
      // the matching trusted binding. Never clean up by nickname or another ID.
      const currentRoom = Net.room();
      const ownsCommittedSeat = !!(currentRoom &&
        String(currentRoom.roomId || '') === targetRoomCode &&
        (currentRoom.players || []).some(player => player && !player.isBot &&
          String(player.id || '') === String(reservation && reservation.playerId || '')));
      if (ownsCommittedSeat) {
        try {
          const cleanup = Net.leave(true, false, false);
          if (cleanup && typeof cleanup.then === 'function') await cleanup;
          if (Net.waitForPendingSeatTakeover) await Net.waitForPendingSeatTakeover();
        } catch (cleanupError) {
          console.error('[room-security][fresh-room] own-seat rollback failed', {
            roomCode: targetRoomCode,
            code: String(cleanupError && cleanupError.code || 'SEAT_ROLLBACK_FAILED')
          });
          try { Net.leave(true, true); } catch (_) {}
        }
      } else {
        try { Net.leave(true, true); } catch (_) {}
      }
      Net.setMyId(Net.localPlayerId());
      throw error;
    } finally {
      pendingSeatActivation.delete(targetRoomCode);
    }
  };

  Net.join = wrappedJoin;

  // A takeover approval can seat a spectator while this tab is still using
  // its obs_* session ID. Promote that tab to the trusted UID-bound player ID
  // as soon as the room snapshot exposes the approved seat.
  let observerPromotionKey = '';
  const observerPromotionPending = new Set();
  GD.bus.on('room', target => {
    if (!target || !/^obs_/.test(String(Net.myId || ''))) return;
    const uid = nowUid();
    if (!uid) return;
    const seated = (target.players || []).find(player => player && !player.isBot &&
      player.seatStatus !== 'vacant' && String(player.authUid || '') === uid);
    if (!seated || !/^p_[A-Za-z0-9_-]{1,100}$/.test(String(seated.id || ''))) return;
    const oldObserverId = String(Net.myId || '');
    const key = String(target.roomId || '') + ':' + uid + ':' + String(seated.id);
    if (observerPromotionKey === key || observerPromotionPending.has(key)) return;
    observerPromotionPending.add(key);
    // Approval is authoritative, but the observer tab must independently
    // re-enter the Worker ensure/activate path before it becomes a player.
    // This closes the gap where the public Room changed but the tab retained
    // its old observer session and never acquired a verified seat binding.
    (async () => {
      try {
        const reservation = await workerRequest('/v1/seat/ensure', {
          roomCode: String(target.roomId || ''),
          displayName: String(seated.name || '玩家')
        });
        if (!reservation || reservation.active !== true ||
            String(reservation.roomCode || '') !== String(target.roomId || '') ||
            String(reservation.playerId || '') !== String(seated.id || '')) {
          throw new Error('Worker 未確認已批准的 UID／座位綁定，暫不提升觀戰工作階段。');
        }
        Net.setMyId(String(seated.id));
        await Security.activateOwnSeat(Net.room() || target);
        await Net.act(draft => {
          const before = Array.isArray(draft.spectators) ? draft.spectators : [];
          draft.spectators = before.filter(spec => spec &&
            String(spec.uid || '') !== uid && String(spec.id || '') !== oldObserverId);
          return draft.spectators.length !== before.length;
        });
        await Security.afterJoin(Net.room() || target);
        observerPromotionKey = key;
      } catch (error) {
        console.warn('[room-security] approved seat promotion deferred', {
          code: String(error && error.code || 'SEAT_PROMOTION_DEFERRED')
        });
      } finally {
        observerPromotionPending.delete(key);
      }
    })();
  });

  // Read-only, runs once after /v1/seat/activate is refused (the 403 text is shared by
  // several causes). Logs only non-secret facts; UIDs are masked.
  async function diagnoseActivateDenial(code, playerId) {
    try {
      const mask = v => v ? String(v).slice(0, 4) + '…' : v;
      const myUid = nowUid();
      const out = { roomCode: code, playerId, myUid: mask(myUid) };
      const roomSnap = await db().doc(`${C.ROOM_COLLECTION}/${docId(code)}`).get();
      out.roomExists = roomSnap.exists;
      if (roomSnap.exists) {
        const d = roomSnap.data() || {};
        const has = list => Array.isArray(list) ? list.some(x => x && String(x.id !== undefined ? x.id : x) === String(playerId)) : 'no-field';
        const lobbyMe = Array.isArray(d.lobbyPlayers) ? d.lobbyPlayers.find(x => x && String(x.id) === String(playerId)) : null;
        const authMe = Array.isArray(d.playerAuth) ? d.playerAuth.find(x => x && String(x.id) === String(playerId)) : null;
        Object.assign(out, {
          status: d.status, hostId: d.hostId, gameId: d.gameId,
          inPlayerIds: Array.isArray(d.playerIds) ? d.playerIds.map(String).includes(String(playerId)) : 'no-field',
          inLobbyPlayers: has(d.lobbyPlayers), lobbyIsBot: lobbyMe ? lobbyMe.isBot === true : null,
          inPlayerAuth: authMe ? { uidMatchesMe: String(authMe.uid) === String(myUid) } : (Array.isArray(d.playerAuth) ? 'absent' : 'no-field'),
          lobbySize: Array.isArray(d.lobbyPlayers) ? d.lobbyPlayers.length : 'no-field'
        });
      }
      try {
        const rs = await rootRef({ roomId: code }).get();
        const r = rs.exists ? rs.data() : null;
        out.root = r ? { schema: r.schema, generation: r.generation || '', hostPlayerId: r.hostPlayerId,
          activeCount: Array.isArray(r.activePlayerIds) ? r.activePlayerIds.length : 'no-field',
          meInActive: Array.isArray(r.activePlayerIds) ? r.activePlayerIds.includes(playerId) : 'no-field' } : 'missing';
        const gen = r && r.generation ? `generations/${r.generation}/` : '';
        for (const [label, path] of [['seat', `${gen}seats/${playerId}`], ['uid', `${gen}uids/${myUid}`]]) {
          try {
            const sn = await db().doc(`GudongRoomSecurity/${docId(code)}/${path}`).get();
            const x = sn.exists ? sn.data() : null;
            out[label] = x ? { active: x.active, schema: x.schema, generation: x.generation || '',
              authUidMatchesMe: String(x.authUid) === String(myUid), playerIdMatches: String(x.playerId) === String(playerId),
              pendingUntil: x.pendingUntil || 0 } : 'missing';
          } catch (e) { out[label] = 'unreadable:' + (e.code || e.message); }
        }
      } catch (e) { out.root = 'unreadable:' + (e.code || e.message); }
      console.error('[room-security] activate-403 diagnosis', {
        code: 'ACTIVATE_DENIED_DIAGNOSIS', fieldPaths: Object.keys(out).filter(key => key !== 'roomCode')
      });
    } catch (e) {
      console.error('[room-security] activate-403 diagnosis failed', {
        code: String(e && e.code || 'ACTIVATE_DIAGNOSIS_FAILED')
      });
    }
  }

  async function afterCommitted(before, latest) {
    if (!before || !latest || Net.mode() !== 'online' || before.roomId !== latest.roomId) return;
    try {
      if (before.hostId !== latest.hostId && latest.hostId &&
          !pendingSeatActivation.has(String(latest.roomId)) &&
          !explicitAuthorityHandoffs.has(docId(latest.roomId))) {
        let trustedRoot = authorityCache.get(docId(latest.roomId));
        if (!trustedRoot) {
          const rootSnapshot = await rootRef(latest).get();
          if (rootSnapshot.exists) {
            trustedRoot = rootSnapshot.data() || {};
            authorityCache.set(docId(latest.roomId), trustedRoot);
          }
        }
        const targetHost = (latest.players || []).find(player =>
          player && !player.isBot && String(player.id || '') === String(latest.hostId || ''));
        const expectedHostUid = String(targetHost && targetHost.authUid || latest.hostAuthUid || '');
        const alreadyTrustedHost = trustedRoot && expectedHostUid &&
          String(trustedRoot.hostPlayerId || '') === String(latest.hostId || '') &&
          String(trustedRoot.hostUid || '') === expectedHostUid;
        if (!alreadyTrustedHost) await transferAuthority(before, latest);
      }
      // Only membership changes need seat reconciliation. Ordinary speech,
      // progress and turn commits must not reread the authority Root twice.
      const beforeHumans = (before.humanPlayerIds || []).map(String).sort().join('|');
      const afterHumans = (latest.players || []).filter(player => player && !player.isBot)
        .map(player => String(player.id)).sort().join('|');
      const humanMembershipChanged = beforeHumans !== afterHumans;
      if (humanMembershipChanged && Security.isCoordinator(latest)) {
        const roomKey = docId(latest.roomId);
        let trustedRoot = authorityCache.get(roomKey);
        if (!trustedRoot) {
          const rootSnapshot = await rootRef(latest).get();
          if (rootSnapshot.exists) {
            trustedRoot = rootSnapshot.data() || {};
            authorityCache.set(roomKey, trustedRoot);
          }
        }
        if (trustedRoot) {
          const currentHumans = new Set(afterHumans.split('|').filter(Boolean));
          const activeIds = Array.isArray(trustedRoot.activePlayerIds) ? trustedRoot.activePlayerIds : [];
          let deactivatedAny = false;
          for (const removedId of activeIds) {
            if (String(removedId) === String(Net.myId) || currentHumans.has(String(removedId))) continue;
            const replacement = (latest.players || []).find(player => player && player.isBot &&
              String(player.replacedHumanId || '') === String(removedId));
            await workerRequest('/v1/seat/deactivate-player', {
              roomCode: String(latest.roomId), playerId: String(removedId),
              reclaimable: !!(replacement && replacement.reclaimable === true)
            });
            deactivatedAny = true;
          }
          if (deactivatedAny) {
            const refreshedRoot = await rootRef(latest).get();
            if (refreshedRoot.exists) authorityCache.set(roomKey, refreshedRoot.data() || {});
          }
        }
      }
      if (before.gameId !== latest.gameId && latest.gameId) {
        const refreshed = await syncTrustedGame(latest);
        if (refreshed) authorityCache.set(docId(latest.roomId), refreshed);
      }
      await ensureTrustedSeals(latest);
    } catch (error) {
      warn('可信投票授權／封票證明尚未同步；票據不會退回公開房間欄位。' +
        (error && error.message ? `（${error.message}）` : ''));
    }
  }
  // Only transactions initiated by this client may request an authority handoff
  // or issue a seal. Remote room snapshots must never cause this client to accept
  // a forged public hostId / seal marker as an authorized command.
  const originalActOnRoom = netMethodOriginals.actOnRoom.bind(Net);
  const wrappedActOnRoom = async (target, fn, targetMode, options) => {
    const before = target ? { roomId: target.roomId, gameId: target.gameId, hostId: target.hostId,
      personVoteSealGameId: String(target.personVoteSealGameId || ''), status: target.status,
      humanPlayerIds: (target.players || []).filter(player => player && !player.isBot).map(player => String(player.id)) } : null;
    const ok = await originalActOnRoom(target, fn, targetMode, options);
    if (ok && before) {
      const latest = Net.room() || Net.bgRoom();
      if (latest && latest.roomId === before.roomId) await afterCommitted(before, latest);
    }
    return ok;
  };
  Net.actOnRoom = wrappedActOnRoom;
  if (typeof netMethodOriginals.retryVoteSettlement === 'function') {
    const originalRetryVoteSettlement = netMethodOriginals.retryVoteSettlement.bind(Net);
    const wrappedRetryVoteSettlement = async phase => {
      const active = Net.room() || Net.bgRoom();
      if (GD.Engine && GD.Engine.hasVacantOnlineSeats && GD.Engine.hasVacantOnlineSeats(active)) {
        return { ok: false, reason: '房間有空位，必須等真人接手並經房主同意後才能結算。' };
      }
      return originalRetryVoteSettlement(phase);
    };
    Net.retryVoteSettlement = wrappedRetryVoteSettlement;
  }

  const originalAct = netMethodOriginals.act.bind(Net);
  const wrappedAct = async (fn, options = {}) => {
    const active = Net.room() || Net.bgRoom();
    const before = active ? { roomId: active.roomId, gameId: active.gameId, hostId: active.hostId,
      personVoteSealGameId: String(active.personVoteSealGameId || ''), status: active.status,
      humanPlayerIds: (active.players || []).filter(player => player && !player.isBot).map(player => String(player.id)) } : null;
    const ok = await originalAct(fn, options);
    if (ok && before) {
      const latest = Net.room() || Net.bgRoom();
      if (latest && latest.roomId === before.roomId) await afterCommitted(before, latest);
    }
    return ok;
  };
  Net.act = wrappedAct;
  netMethodWrappers = {
    join: wrappedJoin,
    actOnRoom: wrappedActOnRoom,
    act: wrappedAct,
    retryVoteSettlement: typeof wrappedRetryVoteSettlement === 'function' ? wrappedRetryVoteSettlement : null
  };

  // The lightweight event bus does not expose unsubscribe handles. A module
  // disposed by hot reload/test page recreation must therefore make its
  // retained callbacks inert; otherwise an old PAGE_SESSION_ID can reinstall
  // stale authority listeners and demote the newly opened page.
  GD.bus && GD.bus.on('room', room => {
    if (moduleDisposed) return;
    if (room && Net.mode() === 'online' && !(Net.isSpectator && Net.isSpectator(room))) {
      void Security.refresh(room).catch(error => warn('房間安全授權同步失敗，投票會保持鎖定。' + (error && error.message ? `（${error.message}）` : '')));
    }
  });
  GD.bus && GD.bus.on('left', () => {
    if (moduleDisposed) return;
    if (!Net.room() && !Net.bgRoom()) Security.stop();
  });
})(typeof window !== 'undefined' ? window : globalThis);
