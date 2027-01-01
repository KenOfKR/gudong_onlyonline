import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { __test } from '../src/index.js';


test('vacant-seat applicant identity is generated from verified Firebase UID, not observer ID', () => {
  const first = __test.stableApplicantPlayerId('firebase_uid_new_account');
  const again = __test.stableApplicantPlayerId('firebase_uid_new_account');
  const other = __test.stableApplicantPlayerId('firebase_uid_other');
  assert.match(first, /^p_[A-Za-z0-9_-]{1,100}$/);
  assert.equal(first, again, 'retries and duplicate clicks resolve to the same player identity');
  assert.notEqual(first, other, 'different verified UIDs resolve to different player identities');
  assert.equal(first.startsWith('obs_'), false);
});


test('seat approval removes every observer session for the applicant UID', () => {
  const remaining = __test.removeSpectatorPresenceForUid([
    { id: 'obs_tab_a', uid: 'uid_chen', name: '陳其邁' },
    { id: 'obs_tab_b', uid: 'uid_chen', name: '陳其邁' },
    { id: 'obs_other', uid: 'uid_other', name: '其他玩家' },
    { id: 'p_chen', uid: 'uid_chen', name: '陳其邁' }
  ], 'uid_chen', 'p_chen', 'p_vacant', 'obs_tab_a');
  assert.deepEqual(remaining, [{ id: 'obs_other', uid: 'uid_other', name: '其他玩家' }]);
});

test('MUSE server projection is a strict public whitelist and never exposes sealed truth or ballots', () => {
  const room = {
    roomId: '6039', gameId: 'game_muse_1', appVersion: '10.12.4', status: 'discussion',
    currentRoundIdx: 0, currentTurnPlayerId: 'p_a', currentSpeakerId: 'p_b',
    players: [
      { id: 'p_a', name: '甲', seatIndex: 0, color: 'red', isBot: false, authUid: 'uid_a', role: '許願', secretTeammateName: '乙' },
      { id: 'p_b', name: '乙', seatIndex: 1, color: 'blue', isBot: false, authUid: 'uid_b', role: '老朝奉' }
    ],
    rounds: [{
      roundNum: 1,
      beasts: [{ name: '獸首甲', isReal: true }, { name: '獸首乙', isReal: false }],
      speeches: [{ playerId: 'p_b', speakerName: '乙', text: '公開陳詞', p: { speakerClaims: [{ beast: '獸首甲', real: true }] } }],
      votes: { p_a: { secret: 'private-ballot' } },
      voteAudit: { p_a: { private: 'audit' } },
      turnLogs: { p_a: { inspect: [{ secret: 'truth' }] } },
      voteResults: null
    }]
  };
  const view = __test.musePublicProjection(room, 'p_a');
  assert.equal(view.viewer, undefined, 'public projection must not expose a viewer identity object');
  assert.equal(view.seats.length, 8);
  assert.equal(view.seats[0].seat, 1);
  assert.equal(view.seats[0].id, undefined, 'public seat must not expose player id');
  assert.equal(view.beasts.length, 2);
  assert.equal(view.beasts[0].isReal, undefined);
  assert.equal(view.beasts[0].opened, undefined, 'public beast flow must not reveal sealed opened state');
  assert.equal(view.speeches[0].speakerId, undefined, 'public speech must not expose player identity');
  assert.equal(view.speeches[0].text, '公開陳詞');
  assert.equal(view.currentTurnPlayerId, undefined);
  assert.equal(view.currentSpeakerId, undefined);
  assert.equal(view.votes, undefined);
  assert.equal(view.voteAudit, undefined);
  const serialized = JSON.stringify(view);
  for (const secret of ['private-ballot','secret-teammate','uid_a','p_a','p_b','許願','老朝奉','inspectionHistory','turnLogs']) {
    assert.equal(serialized.includes(secret), false, 'public projection leaked ' + secret);
  }
  assert.throws(() => __test.musePublicProjection({ ...room, players: [{ ...room.players[0], isBot: true }, room.players[1]] }, 'p_a'), /真人座位/);
});

test('MUSE server-side R3 gate names every missing field and rejects invalid chip budgets and targets', () => {
  const context = { seatIds: ['p_a', 'p_b'], viewerId: 'p_a', availableChips: 4, ballotUsed: 2, beastNames: ['獸首甲', '獸首乙'] };
  const empty = __test.museR3ServerGate({}, context);
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.missing, ['盤1-R1 真偽', '盤1-R2 真偽', '盤2 對象', '盤3 查驗記錄', '盤4 籌碼預算', '盤4 投放目標']);
  const invalid = __test.museR3ServerGate({
    pan1R1: '真', pan1R2: '贗', pan2: 'p_a', pan3: '查驗',
    pan4Budget: 1, pan4Target: '不存在'
  }, context);
  assert.equal(invalid.ok, false);
  assert.ok(invalid.missing.includes('盤2 對象'));
  assert.ok(invalid.missing.includes('盤4 籌碼預算（低於已配置籌碼）'));
  assert.ok(invalid.missing.includes('盤4 投放目標'));
  const valid = __test.museR3ServerGate({
    pan1R1: '真', pan1R2: '贗', pan2: 'p_b', pan3: '第1尊獸首查驗',
    pan4Budget: 3, pan4Target: '獸首甲'
  }, context);
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.missing, []);
});

test('room code accepts exactly four numeric digits after normalization', () => {
  assert.equal(__test.validateRoomCode('4536'), '4536');
  assert.equal(__test.validateRoomCode('45a36'), '4536');
  assert.throws(() => __test.validateRoomCode('123'));
  assert.throws(() => __test.validateRoomCode('abcd'));
});

test('Firestore commit writes use resource names rather than full REST URLs', () => {
  const env = { FIREBASE_PROJECT_ID: 'gudong-787878' };
  const path = 'GudongRoomSecurity/v9_room_3660/seats/p_test';
  const expectedName = 'projects/gudong-787878/databases/(default)/documents/GudongRoomSecurity/v9_room_3660/seats/p_test';

  assert.equal(__test.documentResourceName(env, path), expectedName);
  assert.equal(__test.createWrite(env, path, { schema: 2 }).update.name, expectedName);
  assert.equal(__test.patchWrite(env, path, { active: true }, '2026-12-01T00:00:00.000Z').update.name, expectedName);
  assert.equal(__test.deleteWrite(env, path).delete, expectedName);

  for (const name of [
    __test.createWrite(env, path, { schema: 2 }).update.name,
    __test.patchWrite(env, path, { active: true }).update.name,
    __test.deleteWrite(env, path).delete
  ]) {
    assert.equal(name.startsWith('https://'), false);
    assert.equal(name.startsWith('projects/'), true);
  }
});

test('Firestore values round-trip nested data and timestamp markers', () => {
  const sample = {
    roomId: '4536',
    active: true,
    count: 7,
    ratio: 1.25,
    pending: null,
    ids: ['p_a', 'p_b'],
    nested: { host: 'p_a', seen: { __timestamp: '2026-12-01T10:00:00.000Z' } }
  };
  assert.deepEqual(__test.decodeFields(__test.encodeFields(sample)), {
    roomId: '4536',
    active: true,
    count: 7,
    ratio: 1.25,
    pending: null,
    ids: ['p_a', 'p_b'],
    nested: { host: 'p_a', seen: '2026-12-01T10:00:00.000Z' }
  });
});

test('available slots support one through eight human players and bot replacement', () => {
  for (let humans = 1; humans <= 8; humans += 1) {
    assert.equal(__test.availableSlots({
      lobbyPlayers: Array.from({ length: humans }, (_, i) => ({ id: 'p_' + i, isBot: false }))
    }), 8 - humans);
  }
  assert.equal(__test.availableSlots({
    lobbyPlayers: [
      { id: 'p_1', isBot: false },
      { id: 'bot_1', isBot: true },
      { id: 'bot_2', isBot: true },
      { id: 'bot_3', isBot: true }
    ]
  }), 7);
  assert.equal(__test.availableSlots({ lobbyPlayers: Array.from({ length: 8 }, (_, i) => ({ id: 'p_' + i, isBot: false })) }), 0);
});

test('only a live reclaimable Bot without its original human can be approved for takeover', () => {
  const room = {
    status: 'discussion',
    playerIds: ['p_host', 'bot_takeover_1'],
    lobbyPlayers: [
      { id: 'p_host', isBot: false },
      { id: 'bot_takeover_1', isBot: true, replacedHumanId: 'p_departed', reclaimable: true },
      { id: 'bot_regular', isBot: true }
    ]
  };
  assert.equal(__test.findReclaimableBot(room, 'bot_takeover_1').replacedHumanId, 'p_departed');
  assert.equal(__test.findReclaimableBot(room, 'bot_regular'), null,
    'ordinary pre-filled Bots are not eligible for this approval flow');
  assert.equal(__test.findReclaimableBot(room, 'missing_bot'), null);
  assert.equal(__test.findReclaimableBot({ ...room, status: 'waiting' }, 'bot_takeover_1'), null,
    'takeover approval is limited to an active game');
  const returned = {
    ...room,
    playerIds: [...room.playerIds, 'p_departed']
  };
  assert.equal(__test.findReclaimableBot(returned, 'bot_takeover_1'), null,
    'the original human returning invalidates the approval target');
});

test('bot identity is never treated as a human seat', () => {
  const room = { lobbyPlayers: [
    { id: 'p_owner', name: 'A', isBot: false },
    { id: 'bot_1', name: 'B', isBot: true, replacedHumanId: 'p_former', reclaimable: true }
  ] };
  assert.equal(__test.isHumanPlayer(room, 'p_owner'), true);
  assert.equal(__test.isHumanPlayer(room, 'bot_1'), false);
  assert.equal(__test.hasReclaimableBot(room, 'p_former'), true);
  assert.equal(__test.hasReclaimableBot(room, 'p_unknown'), false);
});

test('legacy public playerAuth snapshot proves only its matching UID-bound human seat', () => {
  const room = {
    playerIds: ['p_legacy'],
    playerAuth: [{ id: 'p_legacy', uid: 'uid_legacy' }]
  };
  assert.equal(__test.hasRoomPlayerId(room, 'p_legacy'), true);
  assert.equal(__test.isHumanPlayer(room, 'p_legacy', 'uid_legacy'), true);
  assert.equal(__test.isHumanPlayer(room, 'p_legacy', 'uid_other'), false);
  assert.equal(__test.isHumanPlayer(room, 'p_missing', 'uid_legacy'), false);
});

test('Firestore stored-version/base-version preconditions are retriable conflicts even when REST returns 400', () => {
  const message = 'The stored version (1796103092512034) does not match the required base version (1796103091528048).';
  assert.equal(__test.isFirestoreWriteConflict(400, message), true);
  assert.equal(__test.isFirestoreWriteConflict(409, 'conflict'), true);
  assert.equal(__test.isFirestoreWriteConflict(412, 'precondition'), true);
  assert.equal(__test.isFirestoreWriteConflict(403, 'permission denied'), false);
  assert.equal(__test.isFirestoreWriteConflict(400, 'invalid field value'), false);
  assert.ok(__test.retryDelay(1) > __test.retryDelay(0));
});

test('legacy playerAuth seat can recover only for the same UID without playerIds/lobbyPlayers', () => {
  const seat = { playerId: 'p_legacy', authUid: 'uid_legacy', active: false, pendingUntil: 0, rejoinAllowed: false };
  const room = {
    status: 'discussion',
    playerAuth: [{ id: 'p_legacy', uid: 'uid_legacy' }]
  };
  assert.equal(__test.canActivateSeat(seat, false, room, 'p_legacy'), true);
  assert.equal(__test.canActivateSeat({ ...seat, authUid: 'uid_other' }, false, room, 'p_legacy'), false);
});

test('an exact UID-bound seat still present as a human can recover from stale deactivation without a live reservation', () => {
  const seat = { playerId: 'p_return', active: false, pendingUntil: 0, rejoinAllowed: false };
  const room = {
    status: 'discussion', playerIds: ['p_return'],
    lobbyPlayers: [{ id: 'p_return', isBot: false }]
  };
  assert.equal(__test.canActivateSeat(seat, false, room, 'p_return'), true,
    'only the same existing human seat can recover; this is not a new mid-game join');
  assert.equal(__test.canActivateSeat({ ...seat, playerId: 'p_other' }, false, room, 'p_other'), false,
    'a different player id cannot borrow the existing human seat');
  assert.equal(__test.canActivateSeat(seat, false, {
    status: 'discussion', playerIds: [], lobbyPlayers: []
  }, 'p_return'), false,
    'an identity absent from every public human-membership hint cannot recover');
});

test('seat activation enforces waiting rejoin vs short-lived bot reclaim reservations', () => {
  const pendingUntil = Date.now() + 30_000;
  const waitingRoom = {
    status: 'waiting',
    lobbyPlayers: [{ id: 'p_wait', isBot: false }]
  };
  assert.equal(__test.canActivateSeat({ rejoinAllowed: true, pendingUntil }, false, waitingRoom, 'p_wait'), true);
  assert.equal(__test.canActivateSeat({ rejoinAllowed: false, pendingUntil }, false, waitingRoom, 'p_wait'), false);

  const gameRoom = {
    status: 'discussion',
    lobbyPlayers: [
      { id: 'p_return', isBot: false }
    ]
  };
  assert.equal(__test.canActivateSeat({ rejoinAllowed: true, pendingUntil }, false, gameRoom, 'p_return'), false,
    'waiting-room rejoin permission cannot be used to join an already-running game');
  assert.equal(__test.canActivateSeat({ reclaimPending: true, pendingUntil }, false, gameRoom, 'p_return'), true,
    'a Worker-approved short-lived reclaim reservation survives the bot-to-human replacement');
  assert.equal(__test.canActivateSeat({ reclaimable: true, pendingUntil }, false, gameRoom, 'p_return'), false,
    'a reclaimable flag alone is insufficient without a Worker-issued pending reservation');
  assert.equal(__test.canActivateSeat({ reclaimPending: true, pendingUntil: Date.now() - 1 }, false, gameRoom, 'p_return'), false,
    'an expired bot reclaim reservation cannot activate');
  assert.equal(__test.canActivateSeat({ reclaimPending: true, pendingUntil }, false, { status: 'gameover' }, 'p_return'), false,
    'a completed game cannot accept a bot reclaim');
  assert.equal(__test.canActivateSeat({ active: true }, true, gameRoom, 'p_alive'), true,
    'an already-active seat remains active');
});


test('Worker CORS accepts both local development and the configured GitHub Pages origin', async () => {
  const env = { ALLOWED_ORIGIN: 'http://localhost:8000,http://127.0.0.1:8000,https://kenofkr.github.io' };
  const local = await worker.fetch(new Request('https://worker.test/health', {
    headers: { origin: 'http://localhost:8000' }
  }), env);
  assert.equal(local.status, 200);
  assert.equal(local.headers.get('access-control-allow-origin'), 'http://localhost:8000');

  const loopback = await worker.fetch(new Request('https://worker.test/health', {
    headers: { origin: 'http://127.0.0.1:8000' }
  }), env);
  assert.equal(loopback.status, 200);
  assert.equal(loopback.headers.get('access-control-allow-origin'), 'http://127.0.0.1:8000');

  const pages = await worker.fetch(new Request('https://worker.test/health', {
    headers: { origin: 'https://kenofkr.github.io' }
  }), env);
  assert.equal(pages.status, 200);
  assert.equal(pages.headers.get('access-control-allow-origin'), 'https://kenofkr.github.io');

  const rejected = await worker.fetch(new Request('https://worker.test/health', {
    headers: { origin: 'https://not-authorized.example' }
  }), env);
  assert.equal(rejected.status, 403);
});

test('per-tab session IDs are bounded and validated before claiming trusted leases', () => {
  const valid = 'sess_0123456789abcdef0123456789abcdef';
  assert.equal(__test.validateClientSessionId(valid), valid);
  for (const invalid of ['', 'short', 'session with spaces', 'x'.repeat(101)]) {
    assert.throws(() => __test.validateClientSessionId(invalid), error =>
      error && error.code === 'SESSION_ID_INVALID');
  }
});

test('session lease classifier has exactly one active winner and preserves old clients', () => {
  const classify = __test.classifyClientSessionLease;
  assert.equal(classify({ trusted: false, lease: null, uid: 'u', sessionId: 'old' }).state, 'revoked');
  assert.equal(classify({ trusted: true, lease: null, uid: 'u', sessionId: 'old' }).state, 'legacy');
  assert.equal(classify({ trusted: true, lease: { uid: 'u', sessionId: 'new' }, uid: 'u', sessionId: 'new' }).state, 'active');
  assert.equal(classify({ trusted: true, lease: { uid: 'u', sessionId: 'new' }, uid: 'u', sessionId: 'old' }).state, 'superseded');
  const simultaneous = ['tab-a', 'tab-b', 'tab-c'].map(sessionId =>
    classify({ trusted: true, lease: { uid: 'u', sessionId: 'tab-c' }, uid: 'u', sessionId }));
  assert.deepEqual(simultaneous.map(result => result.state), ['superseded', 'superseded', 'active']);
});


test('stale trusted host succession atomically updates public Room and Root', async () => {
  const originalFetch = globalThis.fetch;
  const code = '4686', oldHostId = 'p_old_host', newHostId = 'p_new_host';
  const oldUid = 'uid_old_host', newUid = 'uid_new_host';
  const staleHeartbeat = new Date(Date.now() - 120000).toISOString();
  const docs = new Map([
    ['GudongOnlineGame/v9_room_' + code, {
      roomId: code, gameId: 'game_atomic_host', status: 'discussion', rev: 7,
      hostId: oldHostId, hostAuthUid: oldUid, playerIds: [oldHostId, newHostId],
      playerAuth: [{ id: oldHostId, uid: oldUid }, { id: newHostId, uid: newUid }],
      players: [{ id: oldHostId, name: '舊房主', authUid: oldUid, seatIndex: 0, seatStatus: 'active' },
        { id: newHostId, name: '接任者', authUid: newUid, seatIndex: 1, seatStatus: 'active' }],
      spectators: [{ id: 'obs_new', uid: newUid, name: '接任者' }]
    }],
    ['GudongRoomSecurity/v9_room_' + code, {
      schema: 2, roomId: code, gameId: 'game_atomic_host', hostPlayerId: oldHostId,
      hostUid: oldUid, heartbeatAt: staleHeartbeat, activePlayerIds: [oldHostId, newHostId],
      activeBindings: { [oldHostId]: oldUid, [newHostId]: newUid }
    }],
    ['GudongRoomSecurity/v9_room_' + code + '/seats/' + newHostId, {
      schema: 2, roomId: code, playerId: newHostId, authUid: newUid, active: true
    }],
    ['GudongRoomSecurity/v9_room_' + code + '/uids/' + newUid, {
      schema: 2, roomId: code, playerId: newHostId, authUid: newUid, active: true
    }]
  ]);
  const commits = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith(':commit')) {
      commits.push(JSON.parse(init.body || '{}'));
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const marker = '/documents/', at = url.indexOf(marker);
    const path = at >= 0 ? decodeURIComponent(url.slice(at + marker.length).split('?')[0]) : '';
    const data = docs.get(path);
    if (!data) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify({ name: path, updateTime: '2027-01-01T00:00:00.000Z',
      fields: __test.encodeFields(data) }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const result = await __test.transferAuthority({ FIREBASE_PROJECT_ID: 'gudong-test' }, 'test-token', newUid, code, newHostId);
    assert.equal(result.transferred, true);
    assert.equal(result.atomic, true);
    assert.equal(commits.length, 1);
    const writes = commits[0].writes;
    assert.equal(writes.length, 2);
    const paths = writes.map(write => String(write.update && write.update.name || '').split('/documents/')[1]);
    assert.ok(paths.includes('GudongOnlineGame/v9_room_' + code));
    assert.ok(paths.includes('GudongRoomSecurity/v9_room_' + code));
    const roomWrite = writes.find(write => String(write.update.name).includes('/GudongOnlineGame/'));
    const rootWrite = writes.find(write => String(write.update.name).includes('/GudongRoomSecurity/'));
    const roomPatch = __test.decodeFields(roomWrite.update.fields), rootPatch = __test.decodeFields(rootWrite.update.fields);
    assert.equal(roomPatch.hostId, newHostId);
    assert.equal(roomPatch.hostAuthUid, newUid);
    assert.equal(rootPatch.hostPlayerId, newHostId);
    assert.equal(rootPatch.hostUid, newUid);
  } finally { globalThis.fetch = originalFetch; }
});


test('new mid-game UID must be approved before ensure succeeds, then recovers the exact approved seat', async () => {
  const originalFetch = globalThis.fetch;
  const code = '4687', generation = 'generation_test_20270101';
  const hostId = 'p_host_4687', hostUid = 'uid_host_4687', applicantUid = 'uid_new_4687';
  const roomPath = 'GudongOnlineGame/v9_room_' + code;
  const rootPath = 'GudongRoomSecurity/v9_room_' + code;
  const docs = new Map([
    [roomPath, {
      roomId: code, gameId: 'game_mid_join', status: 'discussion', rev: 9,
      updatedAt: Date.now(), lastActivityAt: Date.now(),
      hostId, hostAuthUid: hostUid,
      playerAuth: [{ id: hostId, uid: hostUid }],
      players: [
        { id: hostId, name: '房主', authUid: hostUid, seatIndex: 0, seatStatus: 'active', isBot: false },
        { id: 'p_vacant_4687', name: '空位', seatIndex: 1, seatStatus: 'vacant', isBot: false }
      ],
      spectators: [{ id: 'obs_new_4687', uid: applicantUid, name: '新帳號' }]
    }],
    [rootPath, {
      schema: 2, roomId: code, gameId: 'game_mid_join', generation,
      hostPlayerId: hostId, hostUid, heartbeatAt: Date.now(), lastActivityAt: Date.now(),
      activeSeats: 1, pendingSeats: 0, activePlayerIds: [hostId],
      activeBindings: { [hostId]: hostUid },
      vacantSeats: {
        p_vacant_4687: {
          seatId: 'p_vacant_4687', oldPlayerId: 'p_vacant_4687',
          oldPlayerName: '離席玩家', oldUid: '', seatIndex: 1,
          gameId: 'game_mid_join', vacatedAt: Date.now()
        }
      }
    }],
    [rootPath + '/generations/' + generation + '/seats/' + hostId, {
      schema: 2, generation, roomId: code, playerId: hostId, authUid: hostUid,
      active: true, pendingUntil: 0
    }],
    [rootPath + '/generations/' + generation + '/uids/' + hostUid, {
      schema: 2, generation, roomId: code, playerId: hostId, authUid: hostUid,
      active: true, pendingUntil: 0
    }]
  ]);
  let version = 1;
  const commits = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith(':commit')) {
      const payload = JSON.parse(init.body || '{}');
      commits.push(payload);
      for (const write of payload.writes || []) {
        if (write.delete) {
          const path = decodeURIComponent(write.delete.split('/documents/')[1]);
          docs.delete(path);
          continue;
        }
        const path = decodeURIComponent(write.update.name.split('/documents/')[1]);
        const incoming = __test.decodeFields(write.update.fields || {});
        const previous = docs.get(path) || {};
        const next = write.updateMask && Array.isArray(write.updateMask.fieldPaths)
          ? { ...previous, ...incoming } : incoming;
        docs.set(path, next);
      }
      version += 1;
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const marker = '/documents/', at = url.indexOf(marker);
    const path = at >= 0 ? decodeURIComponent(url.slice(at + marker.length).split('?')[0]) : '';
    const data = docs.get(path);
    if (!data) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify({
      name: path, updateTime: '2027-01-01T00:00:0' + Math.min(9, version) + '.000Z',
      fields: __test.encodeFields(data)
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const env = { FIREBASE_PROJECT_ID: 'gudong-test', FIREBASE_API_KEY: 'test-key', FIREBASE_SERVICE_ACCOUNT: 'test-only' };
  try {
    await assert.rejects(
      __test.ensureSeatWithToken(env, applicantUid, { roomCode: code, displayName: '新帳號' }),
      error => error && error.status === 403 && error.code === 'SEAT_APPROVAL_REQUIRED',
      'an unapproved new UID must be denied before any seat/UID binding is created'
    );
    assert.equal(docs.has(rootPath + '/generations/' + generation + '/uids/' + applicantUid), false);

    const request = await __test.requestSeatTakeover(
      env, 'test-token', applicantUid, code, 'p_vacant_4687', '',
      '新帳號', 'game_mid_join', 'obs_new_4687', 'legacy_obs_new_4687'
    );
    assert.equal(request.status, 'pending');
    const approved = await __test.approveSeatTakeover(
      env, 'test-token', hostUid, code, 'p_vacant_4687', request.requestId, 'game_mid_join'
    );
    assert.equal(approved.status, 'active');
    assert.equal(approved.playerId, request.playerId);
    assert.equal(approved.seatIndex, 1);

    const approvedRoom = __test.decodeRoomDocument(docs.get(roomPath));
    assert.ok(approvedRoom.players.some(player =>
      player.id === request.playerId && player.authUid === applicantUid &&
      player.seatIndex === 1 && player.seatStatus === 'active'));
    assert.equal(approvedRoom.spectators.some(spectator => spectator.uid === applicantUid), false,
      'approval commit must clear every observer session for this UID');
    assert.ok(approvedRoom.playerIds.includes(request.playerId),
      'approval must materialize playerIds even for a legacy public Room projection because Firestore Rules bind active UID access through this field');

    const ensured = await __test.ensureSeatWithToken(env, applicantUid, { roomCode: code, displayName: '新帳號' });
    assert.equal(ensured.active, true);
    assert.equal(ensured.playerId, request.playerId,
      'ensure must return the exact approved seat rather than minting another identity');
    const activated = await __test.activateSeat(env, 'test-token', applicantUid, code);
    assert.equal(activated.active, true);
    assert.equal(activated.playerId, request.playerId);
    assert.ok(commits.some(commit => (commit.writes || []).some(write =>
      String(write.update && write.update.name || '').endsWith('/uids/' + applicantUid))));
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('temporarily departed UID re-enters its exact existing human seat during an active game', async () => {
  const originalFetch = globalThis.fetch;
  const code = '4791', generation = 'generation_rejoin_20270101';
  const playerId = 'p_return_4791', uid = 'uid_return_4791';
  const hostId = 'p_host_4791', hostUid = 'uid_host_4791';
  const roomPath = 'GudongOnlineGame/v9_room_' + code;
  const rootPath = 'GudongRoomSecurity/v9_room_' + code;
  const seatPath = rootPath + '/generations/' + generation + '/seats/' + playerId;
  const uidPath = rootPath + '/generations/' + generation + '/uids/' + uid;
  const now = Date.now();
  const docs = new Map([
    [roomPath, {
      roomId: code, gameId: 'game_rejoin', appVersion: '10.12.4',
      status: 'discussion', updatedAt: now, lastActivityAt: now,
      hostId, hostAuthUid: hostUid,
      playerIds: [hostId, playerId],
      playerAuth: [{ id: hostId, uid: hostUid }, { id: playerId, uid }],
      players: [
        { id: hostId, name: '房主', authUid: hostUid, seatIndex: 0, seatStatus: 'active', isBot: false },
        { id: playerId, name: '暫離玩家', authUid: uid, seatIndex: 1, seatStatus: 'active', isBot: false }
      ],
      lobbyPlayers: [
        { id: hostId, name: '房主', seatIndex: 0, seatStatus: 'active', isBot: false },
        { id: playerId, name: '暫離玩家', seatIndex: 1, seatStatus: 'active', isBot: false }
      ]
    }],
    [rootPath, {
      schema: 2, roomId: code, gameId: 'game_rejoin', generation,
      hostPlayerId: hostId, hostUid, lastActivityAt: now, heartbeatAt: now,
      activeSeats: 1, pendingSeats: 0, activePlayerIds: [hostId],
      activeBindings: { [hostId]: hostUid }
    }],
    [seatPath, {
      schema: 2, generation, roomId: code, playerId, authUid: uid,
      active: false, pendingUntil: 0, rejoinAllowed: true
    }],
    [uidPath, {
      schema: 2, generation, roomId: code, playerId, authUid: uid,
      active: false, pendingUntil: 0, rejoinAllowed: true
    }]
  ]);
  const commits = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith(':commit')) {
      const payload = JSON.parse(init.body || '{}');
      commits.push(payload);
      for (const write of payload.writes || []) {
        if (write.delete) {
          docs.delete(decodeURIComponent(write.delete.split('/documents/')[1]));
          continue;
        }
        const path = decodeURIComponent(write.update.name.split('/documents/')[1]);
        const incoming = __test.decodeFields(write.update.fields || {});
        docs.set(path, { ...(docs.get(path) || {}), ...incoming });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const marker = '/documents/', at = url.indexOf(marker);
    const path = at >= 0 ? decodeURIComponent(url.slice(at + marker.length).split('?')[0]) : '';
    const data = docs.get(path);
    if (!data) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify({
      name: path, updateTime: '2027-01-01T00:00:00.000Z',
      fields: __test.encodeFields(data)
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const result = await __test.ensureSeatWithToken(
      { FIREBASE_PROJECT_ID: 'gudong-test', FIREBASE_API_KEY: 'test-key', FIREBASE_SERVICE_ACCOUNT: 'test-only' },
      uid, { roomCode: code, displayName: '暫離玩家' }
    );
    assert.equal(result.active, true);
    assert.equal(result.playerId, playerId, 'rejoin must recover the original UID-bound seat');
    assert.equal(docs.get(seatPath).active, true);
    assert.equal(docs.get(uidPath).active, true);
    const root = docs.get(rootPath);
    assert.ok(root.activePlayerIds.includes(playerId));
    assert.equal(root.activeBindings[playerId], uid);
    assert.equal(commits.length, 1, 'seat + UID + Root reactivation must be one atomic commit');
    assert.equal((docs.get(roomPath).spectators || []).some(item => item.uid === uid), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
