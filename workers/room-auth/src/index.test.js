import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import worker, { __test } from './index.js';

globalThis.crypto ||= webcrypto;
const originalFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = originalFetch; });

test('start authorization re-reads Room and Root after one CAS conflict and re-runs full roster/host checks', async () => {
  const players = Array.from({ length: 8 }, (_, index) => ({
    id: 'p_cas_' + index, name: 'CAS座位' + index, isBot: false,
    authUid: 'uid_cas_' + index, seatStatus: 'active', seatIndex: index
  }));
  // The previous host (seat 3 in the real incident) has dropped; seat 1
  // is now the trusted successor before the new host presses Start.
  let room = {
    roomId: '1357', gameId: 'game_cas_1357', status: 'waiting', closed: false,
    hostId: players[0].id, players, rev: 8, lastActivityAt: Date.now() + 60_000
  };
  let root = {
    schema: 2, roomId: '1357', gameId: room.gameId,
    generation: 'generation_cas_1357_current',
    hostUid: players[0].authUid, hostPlayerId: players[0].id,
    activeSeats: 8, pendingSeats: 0,
    activePlayerIds: players.map(player => player.id),
    activeBindings: Object.fromEntries(players.map(player => [player.id, player.authUid])),
    lastActivityAt: Date.now() + 60_000
  };
  let roomReads = 0, rootReads = 0, commits = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.endsWith('/GudongOnlineGame/v9_room_1357')) {
      roomReads++;
      return new Response(JSON.stringify({
        name: 'projects/demo/databases/(default)/documents/GudongOnlineGame/v9_room_1357',
        updateTime: roomReads === 1 ? '2027-01-02T00:00:01.000Z' : '2027-01-02T00:00:03.000Z',
        fields: __test.encodeFields(__test.encodeRoomDocument(room))
      }), { status: 200 });
    }
    if (target.endsWith('/GudongRoomSecurity/v9_room_1357')) {
      rootReads++;
      return new Response(JSON.stringify({
        name: 'projects/demo/databases/(default)/documents/GudongRoomSecurity/v9_room_1357',
        updateTime: rootReads === 1 ? '2027-01-02T00:00:01.000Z' : '2027-01-02T00:00:03.000Z',
        fields: __test.encodeFields(root)
      }), { status: 200 });
    }
    if (target.endsWith(':commit')) {
      commits++;
      if (commits === 1) {
        // Simulate a host handoff + seat movement winning the CAS race after
        // the first paired reads. The second attempt must fetch both new docs.
        [players[0].seatIndex, players[1].seatIndex] = [1, 0];
        room = { ...room, players: players.slice(), hostId: players[0].id, rev: 9 };
        root = { ...root, activePlayerIds: players.slice().sort((a,b) => a.seatIndex-b.seatIndex).map(p => p.id) };
        return new Response(JSON.stringify({
          error: { message: 'the stored version does not match the required base version' }
        }), { status: 409 });
      }
      const body = JSON.parse(options.body || '{}');
      const rootWrite = (body.writes || []).find(write =>
        String(write.update && write.update.name || '').endsWith('/GudongRoomSecurity/v9_room_1357'));
      assert.ok(rootWrite, 'retry must write a new trusted Root permit');
      const permit = __test.decodeFields(rootWrite.update.fields).startPermit;
      assert.deepEqual(permit.playerIds, players.slice().sort((a,b) => a.seatIndex-b.seatIndex).map(p => p.id),
        'permit must be built from the re-read physical seat order');
      assert.equal(permit.hostUid, players[0].authUid);
      return new Response(JSON.stringify({ writeResults: [{ updateTime: '2027-01-02T00:00:04.000Z' }] }), { status: 200 });
    }
    throw new Error('Unexpected mocked Worker fetch: ' + target);
  };
  try {
    const result = await __test.authorizeRoomStart({ FIREBASE_PROJECT_ID: 'demo' }, 'test-token',
      players[0].authUid, '1357');
    assert.equal(result.authorized, true);
    assert.equal(roomReads, 2, 'Room must be re-read after the first CAS conflict');
    assert.equal(rootReads, 2, 'trusted Root must be re-read in the same retry attempt');
    assert.equal(commits, 2, 'exactly one retry is allowed');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('start authorization CAS retry rejects a changed host and never reuses the prior permit', async () => {
  const players = Array.from({ length: 8 }, (_, index) => ({
    id: 'p_casdeny_' + index, name: '拒絕座位' + index, isBot: false,
    authUid: 'uid_casdeny_' + index, seatStatus: 'active', seatIndex: index
  }));
  let room = { roomId: '1358', gameId: 'game_cas_1358', status: 'waiting',
    hostId: players[2].id, players, lastActivityAt: Date.now() + 60_000 };
  let root = { schema: 2, roomId: '1358', gameId: room.gameId,
    generation: 'generation_cas_1358_current',
    hostUid: players[2].authUid, hostPlayerId: players[2].id,
    activeSeats: 8, pendingSeats: 0, activePlayerIds: players.map(p => p.id),
    activeBindings: Object.fromEntries(players.map(p => [p.id, p.authUid])), lastActivityAt: Date.now() + 60_000 };
  let commits = 0, reads = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.endsWith('/GudongOnlineGame/v9_room_1358')) {
      reads++;
      return new Response(JSON.stringify({ updateTime: '2027-01-02T00:00:0' + reads + '.000Z',
        fields: __test.encodeFields(__test.encodeRoomDocument(room)) }), { status: 200 });
    }
    if (target.endsWith('/GudongRoomSecurity/v9_room_1358')) {
      return new Response(JSON.stringify({ updateTime: '2027-01-02T00:00:0' + reads + '.000Z',
        fields: __test.encodeFields(root) }), { status: 200 });
    }
    if (target.endsWith(':commit')) {
      commits++;
      assert.equal(commits, 1, 'a non-host retry must be rejected before another permit write');
      root = { ...root, hostUid: players[0].authUid, hostPlayerId: players[0].id };
      return new Response(JSON.stringify({
        error: { message: 'the stored version does not match the required base version' }
      }), { status: 409 });
    }
    throw new Error('Unexpected mocked Worker fetch: ' + target);
  };
  try {
    await assert.rejects(
      __test.authorizeRoomStart({ FIREBASE_PROJECT_ID: 'demo' }, 'test-token', players[2].authUid, '1358'),
      error => error.status === 403 && error.code === 'START_HOST_REQUIRED'
    );
    assert.equal(reads, 2, 'retry must re-read the latest Room and Root');
    assert.equal(commits, 1, 'old host must not receive a permit after takeover');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Worker writes rebuild public roster arrays from internal seats in physical-seat order', () => {
  const players = Array.from({ length: 8 }, (_, index) => ({
    id: 'p_roster_' + index, name: '座位' + index, isBot: false,
    authUid: 'uid_roster_' + index, seatStatus: 'active', seatIndex: index
  }));
  [players[0].seatIndex, players[1].seatIndex] = [players[1].seatIndex, players[0].seatIndex];
  const room = { roomId: '1357', gameId: 'game-roster', status: 'waiting',
    hostId: players[2].id, players, playerIds: ['stale-id'],
    playerAuth: [{ id: 'stale-id', uid: 'stale-uid' }],
    lobbyPlayers: [{ id: 'stale-id', name: '舊名', seatIndex: 0 }] };
  const packed = __test.encodeRoomDocument(room);
  const expected = players.slice().sort((a, b) => Number(a.seatIndex) - Number(b.seatIndex));
  assert.deepEqual(packed.playerIds, expected.map(player => player.id));
  assert.deepEqual(packed.playerAuth, expected.map(player => ({ id: player.id, uid: player.authUid })));
  assert.deepEqual(packed.lobbyPlayers.map(player => ({ id: player.id, name: player.name, seatIndex: player.seatIndex })),
    expected.map(player => ({ id: player.id, name: player.name, seatIndex: player.seatIndex })));
  assert.deepEqual(__test.decodeRoomDocument(packed).players.map(player => player.id),
    players.map(player => player.id), 'private player order remains unchanged');
  assert.equal(packed.players, undefined);
});

test('activePlayerIds are ordered by physical seat without changing membership', () => {
  const players = [{ id: 'p_c', seatIndex: 2 }, { id: 'p_a', seatIndex: 0 }, { id: 'p_b', seatIndex: 1 }];
  assert.deepEqual(__test.orderActivePlayerIdsByRoom({ players }, ['p_c', 'p_b', 'p_a']),
    ['p_a', 'p_b', 'p_c']);
  assert.deepEqual(__test.orderActivePlayerIdsByRoom({ players }, ['p_c', 'p_unknown', 'p_a', 'p_b']),
    ['p_a', 'p_b', 'p_c', 'p_unknown']);
});

test('same-UID already-active rejoin repairs Root activePlayerIds physical-seat order', async () => {
  const fixture = makeFixture();
  fixture.docs.get(rootPath).data.roomId = CODE;
  fixture.docs.get(rootPath).data.activePlayerIds = ['p_old', 'p_host'];
  fixture.docs.get(rootPath).data.activeUids = ['uid-host', 'uid-old'];
  installFirestoreMock(fixture.docs);
  const result = await __test.ensureSeatWithToken({ ...env, FIREBASE_API_KEY: 'test-api-key', FIREBASE_SERVICE_ACCOUNT: '{}' }, 'uid-host', {
    roomCode: CODE, displayName: '房主'
  });
  assert.equal(result.alreadyActive, true);
  assert.deepEqual(fixture.docs.get(rootPath).data.activePlayerIds, ['p_host', 'p_old'],
    'same-UID rejoin must repair stale Root order even when UID projection is already correct');
});

test('same UID reopens a 7/8 room and receives the exact original physical seat', async () => {
  const fixture = makeFixture();
  const room = readRoomRecord(fixture);
  const root = fixture.docs.get(rootPath).data;
  root.roomId = CODE;
  room.status = 'waiting';
  for (let index = 2; index < 7; index++) {
    const playerId = 'p_extra_' + index;
    const uid = 'uid_extra_' + index;
    const player = { id: playerId, name: '額外真人' + index, isBot: false,
      authUid: uid, seatStatus: 'active', seatIndex: index };
    room.players.push(player);
    room.playerIds.push(playerId);
    room.playerAuth.push({ id: playerId, uid });
    root.activePlayerIds.push(playerId);
    root.activeBindings[playerId] = uid;
    const seat = { roomId: CODE, playerId, authUid: uid, active: true,
      pendingUntil: 0, schema: 2, generation: GENERATION };
    fixture.docs.set(seatPath(playerId), { data: seat, updateTime: 'extra-seat-' + index });
    fixture.docs.set(uidPath(uid), { data: seat, updateTime: 'extra-uid-' + index });
  }
  root.activeSeats = 7;
  writeRoomRecord(fixture, room);
  fixture.docs.set(rootPath, { data: root, updateTime: 'v2' });
  installFirestoreMock(fixture.docs);

  // New browser session has a different local tab ID; Firebase UID is unchanged.
  const result = await __test.ensureSeatWithToken(
    { ...env, FIREBASE_API_KEY: 'test-api-key', FIREBASE_SERVICE_ACCOUNT: '{}' },
    'uid-old', { roomCode: CODE, displayName: '原玩家重開回座' }
  );
  assert.equal(result.playerId, 'p_old',
    'Worker must return the immutable UID mapping, never the new tab-local player ID');
  assert.equal(result.active, true);
  assert.equal(result.alreadyActive, true);
  const stored = readRoomRecord(fixture);
  assert.equal(stored.players.length, 7, 'same UID rejoin must not allocate an eighth duplicate identity');
  assert.equal(stored.players.find(player => player.id === 'p_old').seatIndex, 1,
    'the original physical seat must remain unchanged');
});

test('all room statuses expire after ten minutes without Worker-verified human presence', () => {
  const now = Date.now();
  const stale = now - (10 * 60 * 1000 + 1);
  for (const status of ['waiting', 'playing', 'discussion', 'voting', 'person_voting', 'gameover']) {
    assert.equal(__test.isRoomIdle({ status, updatedAt: now }, { lastActivityAt: stale }, now), true,
      status + ' must expire when Root has no recent verified human activity');
    assert.equal(__test.isRoomClosedOrStale({ status, updatedAt: now }, now,
      { lastActivityAt: stale }), true);
  }
  assert.equal(__test.isRoomIdle({ status: 'discussion' }, {
    lastActivityAt: now - 599999
  }, now), false);
  assert.equal(__test.isRoomIdle({ status: 'discussion' }, {
    lastActivityAt: now - 600000
  }, now), false, 'the exact ten-minute boundary is not past the limit');
  assert.equal(__test.isRoomIdle({ status: 'discussion', updatedAt: now - 6000000 }, {
    lastActivityAt: now - 60_000
  }, now), false, 'the trusted Root activity timestamp wins over stale public room timestamps');
  assert.equal(__test.isRoomIdle({ status: 'waiting', updatedAt: now }, {
    heartbeatAt: new Date(now - 30_000).toISOString()
  }, now), false, 'legacy trusted Root heartbeat is a valid migration fallback');
  assert.equal(__test.isRoomIdle({
    status: 'waiting', updatedAt: stale, lastActivityAt: now
  }, {}, now), false, 'a Worker-written Room activity marker remains valid without a Root document');
  assert.equal(__test.isRoomIdle({ status: 'waiting' }, {}, now), true,
    'legacy rooms with no trusted timestamp are force-closed');
  assert.equal(__test.isRoomClosedOrStale({ status: 'playing', forcedClosed: true }, now), true);
});

test('room activity trusts only Worker Root/Room markers, not generic server updateTime', () => {
  const now = Date.now();
  const stale = now - 900_000;
  const recent = now - 30_000;
  assert.equal(__test.roomLastActivityMs({
    updatedAt: recent,
    lastActivityAt: stale
  }, { lastActivityAt: recent }), recent,
    'trusted Root activity is the source of truth, even when public timestamps disagree');
  assert.equal(__test.roomLastActivityMs({
    updatedAt: recent,
    lastActivityAt: recent
  }, {}), recent,
    'a Rules-protected Worker-written Room marker remains valid without a Root document');
  assert.equal(__test.roomLastActivityMs({
    updatedAt: recent
  }, {}), 0,
    'client-provided updatedAt alone is not presence evidence');
  assert.equal(__test.roomLastActivityMs({
    updatedAt: stale
  }, {}), 0,
    'a Firestore server updateTime supplied by any generic document write is not presence evidence');
  assert.equal(__test.roomLastActivityMs({
    updatedAt: recent
  }, { heartbeatAt: new Date(stale).toISOString() }), stale,
    'an old trusted Root heartbeat cannot be extended by later public document writes');
});

test('force-closed tombstone rejects joining from either room or trusted Root', () => {
  assert.throws(() => __test.assertRoomJoinable({ roomId: '4536', forcedClosed: true }, {}),
    error => error.status === 410 && error.code === 'ROOM_FORCE_CLOSED');
  assert.throws(() => __test.assertRoomJoinable({ roomId: '4536' }, { forcedClosed: true }),
    error => error.status === 410 && error.code === 'ROOM_FORCE_CLOSED');
});

test('legacy human seats without isBot are emitted as explicit false in start permits', () => {
  const players = Array.from({ length: 8 }, (_, index) => ({
    id: 'p_legacy_' + index,
    name: '舊版真人' + index,
    authUid: 'uid_legacy_' + index,
    seatStatus: 'active',
    seatIndex: index
  }));
  const room = { roomId: '7391', status: 'waiting', closed: false, hostId: players[0].id, players };
  const root = {
    schema: 2, roomId: '7391', generation: 'generation_7391_current', gameId: '',
    hostPlayerId: players[0].id, hostUid: players[0].authUid,
    activeSeats: 8, pendingSeats: 0,
    activePlayerIds: players.map(player => player.id),
    activeBindings: Object.fromEntries(players.map(player => [player.id, player.authUid]))
  };
  assert.equal(__test.startEligibility(room, root, players[0].authUid).humanCount, 8,
    'legacy seats without isBot remain eligible as humans');
  const projection = __test.startRosterProjection(room);
  assert.equal(projection.lobbyPlayers.length, 8);
  assert.ok(projection.lobbyPlayers.every(player => player.isBot === false),
    'every omitted legacy isBot field must be normalized to false before Rules evaluate the permit');

  const shiftedPlayers = players.map(player => ({ ...player }));
  [shiftedPlayers[0].seatIndex, shiftedPlayers[1].seatIndex] =
    [shiftedPlayers[1].seatIndex, shiftedPlayers[0].seatIndex];
  const shiftedProjection = __test.startRosterProjection({ ...room, players: shiftedPlayers });
  assert.deepEqual(shiftedProjection.lobbyPlayers.map(player => player.seatIndex),
    [0, 1, 2, 3, 4, 5, 6, 7],
    'Worker start permit lobby rows must be ordered by physical seat, not players[] insertion order');
  assert.equal(shiftedProjection.playerIds[0], shiftedPlayers.find(player => player.seatIndex === 0).id,
    'Worker playerIds must use the same physical-seat order as lobbyPlayers');
  const oldUnsortedPublicProjection = {
    playerIds: shiftedPlayers.map(player => player.id),
    playerAuth: shiftedPlayers.map(player => ({ id: player.id, uid: player.authUid })),
    lobbyPlayers: shiftedPlayers.map(player => ({
      id: player.id, name: player.name, isBot: false, seatStatus: 'active',
      seatIndex: player.seatIndex, replacedHumanId: '', reclaimable: false
    }))
  };
  const unsortedComparison = __test.compareStartRosterProjection(oldUnsortedPublicProjection, shiftedProjection);
  assert.equal(unsortedComparison.matches, false,
    'Worker must reject raw public arrays that are not in canonical physical-seat order');
  assert.ok(unsortedComparison.differences.some(item => item.field === 'playerIds[0]'));
  assert.ok(unsortedComparison.differences.some(item => item.field === 'lobbyPlayers[0].id'));
});

test('kick + refill repairs only pure public roster ordering drift before issuing the real start permit', async () => {
  const players = Array.from({ length: 8 }, (_, index) => ({
    id: 'p_kickfill_' + index, name: '原座位' + index, isBot: false,
    authUid: 'uid_kickfill_' + index, seatStatus: 'active', seatIndex: index
  }));
  const kicked = players.splice(1, 1)[0];
  players.push({
    id: 'p_akitomo', name: '秋本', isBot: false,
    authUid: 'uid_akitomo', seatStatus: 'active', seatIndex: kicked.seatIndex
  });
  const room = {
    roomId: CODE, gameId: GAME, status: 'waiting', closed: false,
    hostId: players[0].id, players, rev: 31,
    updatedAt: Date.now(), lastActivityAt: Date.now() + 60_000
  };
  const root = {
    schema: 2, roomId: CODE, gameId: GAME, generation: GENERATION,
    hostPlayerId: players[0].id, hostUid: players[0].authUid,
    activeSeats: 8, pendingSeats: 0,
    activePlayerIds: players.map(player => player.id),
    activeBindings: Object.fromEntries(players.map(player => [player.id, player.authUid])),
    lastActivityAt: Date.now() + 60_000
  };
  const expected = __test.startRosterProjection(room);
  const packed = __test.encodeRoomDocument(room);
  // The exact same UID/id/name/seatIndex rows are present; only array order differs.
  packed.playerIds.reverse();
  packed.playerAuth.reverse();
  packed.lobbyPlayers.reverse();
  const comparison = __test.compareStartRosterProjection(packed, expected);
  assert.equal(comparison.matches, false);
  assert.equal(comparison.orderOnly, true,
    'the repair gate must identify a pure permutation and nothing broader');

  const docs = new Map([
    [roomPath, { data: packed, updateTime: 'room-kickfill-order-v1' }],
    [rootPath, { data: root, updateTime: 'root-kickfill-order-v1' }]
  ]);
  installFirestoreMock(docs);
  const result = await __test.authorizeRoomStart(
    { ...env, FIREBASE_API_KEY: 'test-api-key', FIREBASE_SERVICE_ACCOUNT: '{}' },
    token, players[0].authUid, CODE
  );
  assert.equal(result.authorized, true,
    'kick + refill may proceed after an ordering-only projection repair');
  assert.equal(result.repaired, undefined);
  const repaired = docs.get(roomPath).data;
  assert.deepEqual(repaired.playerIds, expected.playerIds);
  assert.deepEqual(repaired.playerAuth, expected.playerAuth);
  assert.deepEqual(repaired.lobbyPlayers, expected.lobbyPlayers);
  assert.equal(__test.compareStartRosterProjection(repaired, expected).matches, true);
  assert.equal(docs.get(rootPath).data.startPermit.hostPlayerId, players[0].id);
  console.log('[room-auth] START_ROSTER_ORDER_REPAIRED', JSON.stringify({
    roomId: CODE, repaired: true, kind: 'ordering-only', players: expected.playerIds.length
  }));
});

test('start authorization fails closed for any public roster identity, name, seat or membership mismatch', async () => {
  const mutations = [
    ['uid', data => { data.playerAuth[0].uid = 'uid_attacker'; }],
    ['id', data => { data.playerIds[0] = 'p_other'; }],
    ['name', data => { data.lobbyPlayers[0].name = '不同名稱'; }],
    ['seatIndex', data => { data.lobbyPlayers[0].seatIndex = 7; }],
    ['missing', data => { data.lobbyPlayers.pop(); }],
    ['extra', data => { data.playerIds.push('p_extra'); }]
  ];
  for (const [label, mutate] of mutations) {
    const players = Array.from({ length: 8 }, (_, index) => ({
      id: 'p_roster_deny_' + index, name: '拒絕座位' + index, isBot: false,
      authUid: 'uid_roster_deny_' + index, seatStatus: 'active', seatIndex: index
    }));
    const room = {
      roomId: CODE, gameId: GAME, status: 'waiting', closed: false,
      hostId: players[0].id, players, rev: 41,
      updatedAt: Date.now(), lastActivityAt: Date.now() + 60_000
    };
    const root = {
      schema: 2, roomId: CODE, gameId: GAME, generation: GENERATION,
      hostPlayerId: players[0].id, hostUid: players[0].authUid,
      activeSeats: 8, pendingSeats: 0,
      activePlayerIds: players.map(player => player.id),
      activeBindings: Object.fromEntries(players.map(player => [player.id, player.authUid])),
      lastActivityAt: Date.now() + 60_000
    };
    const packed = __test.encodeRoomDocument(room);
    mutate(packed);
    const docs = new Map([
      [roomPath, { data: packed, updateTime: 'room-deny-' + label }],
      [rootPath, { data: root, updateTime: 'root-deny-' + label }]
    ]);
    installFirestoreMock(docs);
    const mockFetch = globalThis.fetch;
    let commits = 0;
    globalThis.fetch = async (input, init = {}) => {
      if (String(input).endsWith(':commit')) commits += 1;
      return mockFetch(input, init);
    };
    try {
      await assert.rejects(
        __test.authorizeRoomStart(
          { ...env, FIREBASE_API_KEY: 'test-api-key', FIREBASE_SERVICE_ACCOUNT: '{}' },
          token, players[0].authUid, CODE
        ),
        error => error && error.status === 409 &&
          error.code === 'START_ROSTER_IDENTITY_MISMATCH' &&
          /公開名單與可信座位/.test(error.message) &&
          /"field"/.test(error.message),
        label + ' mismatch must be explicitly rejected with its diagnostic'
      );
      assert.equal(commits, 0, label + ' mismatch must never be overwritten');
      console.log('[room-auth] START_ROSTER_IDENTITY_MISMATCH', JSON.stringify({
        case: label, commits, action: 'fail-closed'
      }));
    } finally {
      globalThis.fetch = mockFetch;
    }
  }
});

test('Worker start authorization requires exactly eight active real humans', () => {
  const players = Array.from({ length: 8 }, (_, index) => ({
    id: 'p_start_' + index, name: '玩家' + index, isBot: false,
    authUid: 'uid_start_' + index, seatStatus: 'active', seatIndex: index
  }));
  const room = { roomId: '4536', status: 'waiting', closed: false, rev: 12, hostId: players[0].id, players };
  const root = {
    schema: 2, roomId: '4536', gameId: '',
    hostPlayerId: players[0].id, hostUid: players[0].authUid,
    activeSeats: 8, pendingSeats: 0,
    activePlayerIds: players.map(player => player.id),
    activeBindings: Object.fromEntries(players.map(player => [player.id, player.authUid]))
  };
  assert.equal(__test.startEligibility(room, root, players[0].authUid).humanCount, 8);
  for (let count = 0; count < 8; count += 1) {
    const roster = players.slice(0, count);
    const fewer = { ...room, players: roster };
    const fewerRoot = {
      ...root, activeSeats: count, pendingSeats: 8 - count,
      activePlayerIds: roster.map(player => player.id),
      activeBindings: Object.fromEntries(roster.map(player => [player.id, player.authUid]))
    };
    assert.throws(() => __test.startEligibility(fewer, fewerRoot, players[0].authUid),
      error => error.code === 'START_REQUIRES_EIGHT_HUMANS',
      count + ' real humans must not start');
  }
  const bot = { ...room, players: players.map((player, i) => i === 7
    ? { ...player, isBot: true, authUid: '' } : player) };
  assert.throws(() => __test.startEligibility(bot, root, players[0].authUid),
    error => error.code === 'START_REQUIRES_EIGHT_HUMANS');
  const away = { ...room, players: players.map((player, i) => i === 7
    ? { ...player, seatStatus: 'away' } : player) };
  assert.throws(() => __test.startEligibility(away, root, players[0].authUid),
    error => error.code === 'START_REQUIRES_EIGHT_HUMANS');
  const duplicate = { ...room, players: players.map((player, i) => i === 7
    ? { ...player, seatIndex: 6 } : player) };
  assert.throws(() => __test.startEligibility(duplicate, root, players[0].authUid),
    error => error.code === 'START_REQUIRES_EIGHT_HUMANS');
  const duplicateUid = { ...room, players: players.map((player, i) => i === 7
    ? { ...player, authUid: players[0].authUid } : player) };
  assert.throws(() => __test.startEligibility(duplicateUid, root, players[0].authUid),
    error => error.code === 'START_SEAT_AUTHORIZATION_INCOMPLETE',
    'eight player rows cannot represent eight real humans if any Firebase UID is duplicated');
  assert.throws(() => __test.startEligibility(room, root, 'uid_not_host'),
    error => error.code === 'START_HOST_REQUIRED');
  assert.throws(() => __test.startEligibility(room, {
    ...root, roomId: '9999'
  }, players[0].authUid), error => error.code === 'START_AUTHORITY_MISSING',
  'a Root copied from another room must not authorize this Room');
  assert.throws(() => __test.startEligibility(room, {
    ...root, gameId: 'game_from_another_round'
  }, players[0].authUid), error => error.code === 'START_GAME_MISMATCH',
  'a Root from another game must not authorize this Room');

  assert.throws(() => __test.startEligibility(room, {
    ...root, activeSeats: 7, pendingSeats: 1
  }, players[0].authUid), error => error.code === 'START_SEAT_AUTHORIZATION_INCOMPLETE');
});

test('start roster comparison ignores Firestore map key order and normalizes equivalent field types', () => {
  const players = Array.from({ length: 8 }, (_, index) => ({
    id: 'p_start_' + index,
    name: '玩家' + index,
    isBot: false,
    authUid: 'uid_start_' + index,
    seatStatus: 'active',
    seatIndex: index
  }));
  const expected = __test.startRosterProjection({ players });

  // Exact Firebase observation supplied by the maintainer:
  // lobbyPlayers maps contain exactly seven keys in alphabetical order.
  const firebaseAlphabeticalFixture = {
    playerIds: expected.playerIds.slice(),
    playerAuth: expected.playerAuth.map(binding => ({
      id: binding.id,
      uid: binding.uid
    })),
    lobbyPlayers: expected.lobbyPlayers.map(player => ({
      id: player.id,
      isBot: player.isBot,
      name: player.name,
      reclaimable: player.reclaimable,
      replacedHumanId: player.replacedHumanId,
      seatIndex: player.seatIndex,
      seatStatus: player.seatStatus
    }))
  };
  assert.deepEqual(Object.keys(firebaseAlphabeticalFixture.lobbyPlayers[0]), [
    'id', 'isBot', 'name', 'reclaimable', 'replacedHumanId', 'seatIndex', 'seatStatus'
  ], 'fixture must match the exact seven-field alphabetical Firebase lobbyPlayers map');
  assert.equal(
    __test.compareStartRosterProjection(firebaseAlphabeticalFixture, expected).matches,
    true,
    'the exact Firebase alphabetical seven-field lobbyPlayers map must match the Worker projection'
  );

  const reverseObjectKeys = value => {
    if (Array.isArray(value)) return value.map(reverseObjectKeys);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).reverse().map(key => [key, reverseObjectKeys(value[key])]));
    }
    return value;
  };
  const keyShuffledFixture = reverseObjectKeys({
    playerIds: expected.playerIds.slice(),
    playerAuth: expected.playerAuth.map(binding => ({
      uid: binding.uid,
      id: binding.id
    })),
    lobbyPlayers: expected.lobbyPlayers.map(player => ({
      reclaimable: player.reclaimable,
      replacedHumanId: player.replacedHumanId,
      seatIndex: String(player.seatIndex),
      seatStatus: player.seatStatus,
      isBot: player.isBot,
      name: player.name,
      id: player.id
    }))
  });
  const comparison = __test.compareStartRosterProjection(keyShuffledFixture, expected);
  assert.equal(comparison.matches, true,
    'the same roster must pass when Firestore returns every map with a different key order');
  assert.deepEqual(comparison.differences, []);

  const changedSeat = structuredClone(keyShuffledFixture);
  changedSeat.lobbyPlayers[3].seatIndex = 7;
  const seatMismatch = __test.compareStartRosterProjection(changedSeat, expected);
  assert.equal(seatMismatch.matches, false,
    'a real seat-index change must remain a mismatch after normalization');
  assert.ok(seatMismatch.differences.some(item => item.field === 'lobbyPlayers[3].seatIndex'));

  const changedIdentity = structuredClone(keyShuffledFixture);
  changedIdentity.playerAuth[2].uid = 'uid_changed_after_permit';
  const identityMismatch = __test.compareStartRosterProjection(changedIdentity, expected);
  assert.equal(identityMismatch.matches, false,
    'a real Firebase UID binding change must remain a mismatch');
  assert.ok(identityMismatch.differences.some(item => item.field === 'playerAuth[2].uid'));
  assert.equal(identityMismatch.differences.find(item => item.field === 'playerAuth[2].uid').expected,
    '[redacted UID]', 'mismatch diagnostics must not write raw Firebase UIDs to logs');
});

test('start roster comparison reports the exact changed public roster field', () => {
  const expected = {
    playerIds: ['p_a', 'p_b'],
    playerAuth: [{ id: 'p_a', uid: 'uid-a' }],
    lobbyPlayers: [{ id: 'p_a', name: 'A', isBot: false, seatStatus: 'active',
      seatIndex: 0, replacedHumanId: '', reclaimable: false }]
  };
  const actual = structuredClone(expected);
  actual.lobbyPlayers[0].name = 'Changed';
  const result = __test.compareStartRosterProjection(actual, expected);
  assert.equal(result.matches, false);
  assert.deepEqual(result.differences.map(item => item.field), ['lobbyPlayers[0].name']);
});

test('duplicate human display name blocks a second identity in a waiting room', () => {
  const room = { lobbyPlayers: [
    { id: 'p_existing', name: '炭治郎', isBot: false },
    { id: 'bot_1', name: '善逸', isBot: true }
  ] };
  assert.equal(__test.hasConflictingHumanName(room, '炭治郎'), true);
  assert.equal(__test.hasConflictingHumanName(room, '  炭治郎  '), true);
  assert.equal(__test.hasConflictingHumanName(room, '禰豆子'), false);
});

test('duplicate-name comparison normalizes compatibility characters and case', () => {
  const room = { players: [{ id: 'p_1', name: 'Tanjiro', isBot: false }] };
  assert.equal(__test.hasConflictingHumanName(room, 'ＴＡＮＪＩＲＯ'), true);
});

test('bot names and empty names do not block a new human seat', () => {
  const room = { lobbyPlayers: [{ id: 'bot_1', name: '炭治郎', isBot: true }] };
  assert.equal(__test.hasConflictingHumanName(room, '炭治郎'), false);
  assert.equal(__test.hasConflictingHumanName(room, ''), false);
  assert.equal(__test.hasConflictingHumanName(null, '炭治郎'), false);
});

const CODE = '6039';
const GAME = 'game-2030';
const GENERATION = 'generation_12345678901234567890';
const roomPath = 'GudongOnlineGame/v9_room_' + CODE;
const rootPath = 'GudongRoomSecurity/v9_room_' + CODE;
const seatPath = id => rootPath + '/generations/' + GENERATION + '/seats/' + id;
const uidPath = uid => rootPath + '/generations/' + GENERATION + '/uids/' + uid;

function makeFixture(overrides = {}) {
  const room = {
    roomId: CODE, gameId: GAME, status: 'playing', hostId: 'p_host',
    players: [
      { id: 'p_host', name: '房主', isBot: false, seatStatus: 'active', seatIndex: 0, role: '鑑定師' },
      { id: 'p_old', name: '原玩家', isBot: false, seatStatus: 'active', seatIndex: 1,
        role: '青木', colorId: 'green', cards: ['A', 'B'], chips: 4, skillUsed: true,
        investigationResult: { targetId: 'p_host', result: '真' } }
    ],
    playerAuth: [{ id: 'p_host', uid: 'uid-host' }, { id: 'p_old', uid: 'uid-old' }],
    playerIds: ['p_host', 'p_old'], humanPlayerIds: ['p_host', 'p_old'],
    spectators: [{ id: 'p_new', name: '新玩家' }],
    rounds: [{
      passOrder: ['p_host', 'p_old'], speechOrder: ['p_old', 'p_host'],
      turnLogs: { p_old: { fangTargetId: 'p_host', nextPlayerId: 'p_old' } },
      votes: { p_old: 'p_host' }, voteAudit: { p_old: [{ voterId: 'p_old', targetId: 'p_host' }] },
      mind: { p_old: { targetIds: ['p_old', 'p_host'] } },
      speeches: [{ playerId: 'p_old', speakerName: '原玩家', p: { sourcePlayerId: 'p_old' } }],
      voiceTranscripts: [{ playerId: 'p_old', speakerName: '原玩家', source: 'human' }],
      voteResults: { chips: { green: [{ voterId: 'p_old', voterName: '原玩家' }] } }
    }],
    personVotes: { p_old: 'p_host' }, rev: 7, updatedAt: Date.now()
  };
  const root = {
    schema: 2, roomId: CODE, generation: GENERATION, gameId: GAME,
    hostPlayerId: 'p_host', hostUid: 'uid-host', lastActivityAt: Date.now(),
    activeSeats: 2, pendingSeats: 0, activePlayerIds: ['p_host', 'p_old'],
    activeBindings: { p_host: 'uid-host', p_old: 'uid-old' }, vacantSeats: {}
  };
  const hostSeat = { roomId: CODE, playerId: 'p_host', authUid: 'uid-host', active: true, pendingUntil: 0, schema: 2, generation: GENERATION };
  const oldSeat = { roomId: CODE, playerId: 'p_old', authUid: 'uid-old', active: true, pendingUntil: 0, schema: 2, generation: GENERATION };
  const docs = new Map([
    [roomPath, { data: __test.encodeRoomDocument(room), updateTime: 'v1' }],
    [rootPath, { data: root, updateTime: 'v2' }],
    [seatPath('p_host'), { data: hostSeat, updateTime: 'v3' }],
    [uidPath('uid-host'), { data: hostSeat, updateTime: 'v4' }],
    [seatPath('p_old'), { data: oldSeat, updateTime: 'v5' }],
    [uidPath('uid-old'), { data: oldSeat, updateTime: 'v6' }]
  ]);
  if (overrides.room) docs.set(roomPath, { data: __test.encodeRoomDocument({ ...room, ...overrides.room }), updateTime: 'v1' });
  if (overrides.root) docs.set(rootPath, { data: { ...root, ...overrides.root }, updateTime: 'v2' });
  return { docs, room, root };
}

function readRoomRecord(fixture) {
  return __test.decodeRoomDocument(fixture.docs.get(roomPath).data);
}
function writeRoomRecord(fixture, room) {
  const current = fixture.docs.get(roomPath);
  fixture.docs.set(roomPath, { data: __test.encodeRoomDocument(room), updateTime: current.updateTime });
}

function installFirestoreMock(docs, beforeCommit) {
  let version = 10;
  let beforeCommitCalled = false;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith(':commit')) {
      const payload = JSON.parse(init.body || '{}');
      const writes = payload.writes || [];
      if (beforeCommit && !beforeCommitCalled) {
        beforeCommitCalled = true;
        await beforeCommit(writes, docs);
      }
      const keyFor = resource => decodeURIComponent(resource.split('/documents/')[1]);
      for (const write of writes) {
        const resource = write.update ? write.update.name : write.delete;
        const key = keyFor(resource);
        const current = docs.get(key);
        const condition = write.currentDocument || {};
        if (condition.exists === false && current) {
          return new Response(JSON.stringify({ error: { message: 'ALREADY_EXISTS' } }), { status: 409 });
        }
        if (condition.exists === true && !current) {
          return new Response(JSON.stringify({ error: { message: 'FAILED_PRECONDITION' } }), { status: 409 });
        }
        if (condition.updateTime && (!current || current.updateTime !== condition.updateTime)) {
          return new Response(JSON.stringify({ error: { message: 'FAILED_PRECONDITION updateTime mismatch' } }), { status: 409 });
        }
      }
      for (const write of writes) {
        const resource = write.update ? write.update.name : write.delete;
        const key = keyFor(resource);
        if (write.delete) {
          docs.delete(key);
          continue;
        }
        const decoded = __test.decodeFields(write.update.fields || {});
        const current = docs.get(key);
        const next = current ? { ...current.data } : {};
        const fields = write.updateMask && write.updateMask.fieldPaths
          ? write.updateMask.fieldPaths : Object.keys(decoded);
        for (const field of fields) next[field] = decoded[field];
        docs.set(key, { data: next, updateTime: 'v' + (++version) });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const marker = '/documents/';
    const at = url.pathname.indexOf(marker);
    const key = decodeURIComponent(url.pathname.slice(at + marker.length));
    const record = docs.get(key);
    if (!record) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify({
      fields: __test.encodeFields(record.data), updateTime: record.updateTime,
      name: 'projects/gudong-787878/databases/(default)/documents/' + key
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

const env = { FIREBASE_PROJECT_ID: 'gudong-787878' };
const token = 'mock-admin-token';

async function releaseFixture(fixture) {
  installFirestoreMock(fixture.docs);
  return __test.releaseSeat(env, token, 'uid-host', CODE, 'p_old', GAME);
}

test('300 randomized kick/refill interleavings never leave Room 8 with Root 7', async () => {
  for (let iteration = 0; iteration < 300; iteration += 1) {
    const players = Array.from({ length: 8 }, (_, index) => ({
      id: 'p_stress_' + iteration + '_' + index,
      name: '壓測座位' + index,
      authUid: 'uid_stress_' + iteration + '_' + index,
      isBot: false, seatStatus: 'active', seatIndex: index
    }));
    const kicked = players[7];
    const room = {
      roomId: CODE, gameId: GAME, status: 'playing', hostId: players[0].id,
      players: players.slice(0, 7), playerIds: players.slice(0, 7).map(player => player.id),
      playerAuth: players.slice(0, 7).map(player => ({ id: player.id, uid: player.authUid })),
      rev: 80 + iteration, updatedAt: Date.now(), lastActivityAt: Date.now()
    };
    const root = {
      schema: 2, roomId: CODE, generation: GENERATION, gameId: GAME,
      hostPlayerId: players[0].id, hostUid: players[0].authUid,
      activeSeats: 8, pendingSeats: 0,
      activePlayerIds: players.map(player => player.id),
      activeBindings: Object.fromEntries(players.map(player => [player.id, player.authUid]))
    };
    const docs = new Map([
      [roomPath, { data: __test.encodeRoomDocument(room), updateTime: 'room-' + iteration }],
      [rootPath, { data: root, updateTime: 'root-' + iteration }]
    ]);
    for (const player of players) {
      const seat = { roomId: CODE, playerId: player.id, authUid: player.authUid,
        active: true, pendingUntil: 0, schema: 2, generation: GENERATION };
      docs.set(seatPath(player.id), { data: seat, updateTime: 'seat-' + player.id });
      docs.set(uidPath(player.authUid), { data: seat, updateTime: 'uid-' + player.id });
    }
    const replacement = {
      id: 'p_refill_' + iteration, name: '補位真人',
      authUid: 'uid_refill_' + iteration, isBot: false, seatStatus: 'active', seatIndex: 7
    };
    installFirestoreMock(docs, async () => {
      await new Promise(resolve => setTimeout(resolve, Math.floor(Math.random() * 4)));
      const latest = __test.decodeRoomDocument(docs.get(roomPath).data);
      latest.players.push(replacement);
      latest.playerIds.push(replacement.id);
      latest.playerAuth.push({ id: replacement.id, uid: replacement.authUid });
      docs.set(roomPath, { data: __test.encodeRoomDocument(latest), updateTime: 'room-interleaved-' + iteration });
      const latestRoot = docs.get(rootPath).data;
      latestRoot.activeSeats = 9;
      latestRoot.activePlayerIds.push(replacement.id);
      latestRoot.activeBindings[replacement.id] = replacement.authUid;
      docs.set(rootPath, { data: latestRoot, updateTime: 'root-interleaved-' + iteration });
      const newSeat = { roomId: CODE, playerId: replacement.id, authUid: replacement.authUid,
        active: true, pendingUntil: 0, schema: 2, generation: GENERATION };
      docs.set(seatPath(replacement.id), { data: newSeat, updateTime: 'seat-refill-' + iteration });
      docs.set(uidPath(replacement.authUid), { data: newSeat, updateTime: 'uid-refill-' + iteration });
    });
    const result = await __test.deactivatePlayerWithRetry(
      env, token, players[0].authUid, CODE, kicked.id, false
    );
    assert.equal(result.deactivated, true, 'iteration ' + iteration + ' must complete deactivation after CAS re-read');
    const finalRoom = __test.decodeRoomDocument(docs.get(roomPath).data);
    const finalRoot = docs.get(rootPath).data;
    const roomHumans = finalRoom.players.filter(player => player && player.isBot !== true &&
      String(player.seatStatus || 'active') === 'active');
    assert.equal(roomHumans.length, 8, 'iteration ' + iteration + ' must retain eight active humans in Room');
    assert.equal(finalRoot.activeSeats, 8, 'iteration ' + iteration + ' must retain eight active seats in Root');
    assert.equal(finalRoot.activePlayerIds.length, 8, 'iteration ' + iteration + ' must retain eight Root player IDs');
    assert.ok(roomHumans.every(player => String(finalRoot.activeBindings[player.id] || '') === player.authUid),
      'iteration ' + iteration + ' must keep every Room human bound to the same Root UID');
  }
});

test('deactivatePlayer atomically CAS-locks Room with Root, Seat and UID on normal kick', async () => {
  const fixture = makeFixture();
  fixture.room.players = fixture.room.players.filter(player => player.id !== 'p_old');
  fixture.room.playerIds = ['p_host'];
  fixture.room.playerAuth = [{ id: 'p_host', uid: 'uid-host' }];
  writeRoomRecord(fixture, fixture.room);
  const roomVersionBefore = fixture.docs.get(roomPath).updateTime;
  installFirestoreMock(fixture.docs);
  const result = await __test.deactivatePlayerWithRetry(env, token, 'uid-host', CODE, 'p_old', false);
  assert.equal(result.deactivated, true);
  assert.notEqual(fixture.docs.get(roomPath).updateTime, roomVersionBefore,
    'Room must participate in the same atomic commit as Root/Seat/UID');
  assert.equal(fixture.docs.get(rootPath).data.activeBindings.p_old, undefined);
  assert.equal(fixture.docs.get(seatPath('p_old')).data.active, false);
  assert.equal(fixture.docs.get(uidPath('uid-old')).data.active, false);
});

test('deactivatePlayer CAS conflict re-reads Room and refuses a concurrent reinserted human', async () => {
  const fixture = makeFixture();
  fixture.room.players = fixture.room.players.filter(player => player.id !== 'p_old');
  fixture.room.playerIds = ['p_host'];
  fixture.room.playerAuth = [{ id: 'p_host', uid: 'uid-host' }];
  writeRoomRecord(fixture, fixture.room);
  installFirestoreMock(fixture.docs, () => {
    const latest = readRoomRecord(fixture);
    latest.players.push({ id: 'p_old', name: '並發回座玩家', authUid: 'uid-old',
      isBot: false, seatStatus: 'active', seatIndex: 1 });
    latest.playerIds = ['p_host', 'p_old'];
    latest.playerAuth = [{ id: 'p_host', uid: 'uid-host' }, { id: 'p_old', uid: 'uid-old' }];
    fixture.docs.set(roomPath, { data: __test.encodeRoomDocument(latest), updateTime: 'interleaved-room-v99' });
  });
  await assert.rejects(
    __test.deactivatePlayerWithRetry(env, token, 'uid-host', CODE, 'p_old', false),
    error => error && error.status === 409,
    'a Room write between read and commit must force revalidation and reject a still-listed human'
  );
  assert.equal(fixture.docs.get(rootPath).data.activeBindings.p_old, 'uid-old',
    'the failed stale deactivation must not remove the current Root binding');
  assert.equal(fixture.docs.get(seatPath('p_old')).data.active, true);
  assert.equal(fixture.docs.get(uidPath('uid-old')).data.active, true);
});

test('deactivateSeat also includes a Room updateTime precondition in its atomic revoke', async () => {
  const fixture = makeFixture();
  fixture.room.players = fixture.room.players.filter(player => player.id !== 'p_old');
  fixture.room.playerIds = ['p_host'];
  fixture.room.playerAuth = [{ id: 'p_host', uid: 'uid-host' }];
  writeRoomRecord(fixture, fixture.room);
  const roomVersionBefore = fixture.docs.get(roomPath).updateTime;
  installFirestoreMock(fixture.docs);
  const result = await __test.deactivateSeatWithRetry(env, token, 'uid-old', CODE);
  assert.equal(result.deactivated, true);
  assert.notEqual(fixture.docs.get(roomPath).updateTime, roomVersionBefore);
  assert.equal(fixture.docs.get(rootPath).data.activeBindings.p_old, undefined);
  assert.equal(fixture.docs.get(seatPath('p_old')).data.active, false);
  assert.equal(fixture.docs.get(uidPath('uid-old')).data.active, false);
});

test('seat release cannot kick the trusted host or be invoked by a non-host', async () => {
  const hostTarget = makeFixture();
  installFirestoreMock(hostTarget.docs);
  await assert.rejects(
    __test.releaseSeat(env, token, 'uid-host', CODE, 'p_host', GAME),
    error => error.status === 409 && error.code === 'SEAT_NOT_VACANT',
    'even the trusted host cannot release their own host seat'
  );

  const nonHostActor = makeFixture();
  installFirestoreMock(nonHostActor.docs);
  await assert.rejects(
    __test.releaseSeat(env, token, 'uid-old', CODE, 'p_host', GAME),
    error => error.status === 403,
    'a non-host cannot release the host or another player seat'
  );
  assert.equal(readRoomRecord(nonHostActor).players.length, 2,
    'denied kick attempts must not mutate the Room roster');
});

test('release reads and writes the real _sealed room format without exposing plaintext players', async () => {
  const fixture = makeFixture();
  const originalSeatIndex = fixture.room.players.find(player => player.id === 'p_old').seatIndex;
  const packed = __test.encodeRoomDocument(fixture.room);
  const malformed = { ...fixture.room, players: fixture.room.players.map(player => player.id === 'p_old' ? { ...player, seatIndex: null } : player) };
  assert.equal(__test.encodeRoomDocument(malformed).lobbyPlayers.find(player => player.id === 'p_old').seatIndex, null);
  assert.equal(packed.players, undefined);
  assert.ok(packed._sealed);
  fixture.docs.set(roomPath, { data: packed, updateTime: 'v1' });
  const result = await releaseFixture(fixture);
  assert.equal(result.status, 'vacant');
  const raw = fixture.docs.get(roomPath).data;
  assert.equal(raw.players, undefined, 'Worker must not add a plaintext players field');
  assert.ok(raw._sealed, 'Worker must preserve the sealed payload');
  const decoded = __test.decodeRoomDocument(raw);
  const released = decoded.players.find(player => player.id === 'p_old');
  assert.equal(released.seatStatus, 'vacant');
  assert.equal(released.authUid, '');
  assert.equal(decoded.playerAuth.some(row => row.id === 'p_old'), false);
  assert.equal(raw.lobbyPlayers.find(player => player.id === 'p_old').name, '原玩家');
  assert.equal(raw.lobbyPlayers.find(player => player.id === 'p_old').seatIndex, originalSeatIndex,
    'Worker lobby projection must preserve the released seat physical index');
  assert.equal(raw.lobbyPlayers.find(player => player.id === 'p_old').seatStatus, 'vacant',
    'Worker lobby projection must preserve the released seat state');
});

test('host authority transfer requires the current trusted host and an active target seat', async () => {
  const fixture = makeFixture();
  fixture.room.hostId = 'p_old';
  fixture.docs.get(rootPath).data.activePlayerIds = ['p_old', 'p_host'];
  writeRoomRecord(fixture, fixture.room);
  installFirestoreMock(fixture.docs);
  const result = await __test.transferAuthority(env, token, 'uid-host', CODE, 'p_old');
  assert.equal(result.transferred, true);
  assert.equal(fixture.docs.get(rootPath).data.hostPlayerId, 'p_old');
  assert.equal(fixture.docs.get(rootPath).data.hostUid, 'uid-old');
  assert.deepEqual(fixture.docs.get(rootPath).data.activePlayerIds, ['p_host', 'p_old'],
    'host succession must normalize Root activePlayerIds without changing membership');

  const denied = makeFixture();
  denied.room.hostId = 'p_old';
  writeRoomRecord(denied, denied.room);
  installFirestoreMock(denied.docs);
  await assert.rejects(
    () => __test.transferAuthority(env, token, 'uid-attacker', CODE, 'p_old'),
    /只有目前房主或逾時後的有效座位持有人/
  );
  assert.equal(denied.docs.get(rootPath).data.hostPlayerId, 'p_host',
    'an untrusted UID must not change the trusted Root host');
});

test('trusted host can restore a missing already-vacant seat row from its encrypted snapshot', async () => {
  const fixture = makeFixture();
  const missing = JSON.parse(JSON.stringify(fixture.room.players.find(player => player.id === 'p_old')));
  missing.seatStatus = 'vacant';
  missing.authUid = '';
  fixture.room.seatBackup = [missing];
  fixture.room.players = fixture.room.players.filter(player => player.id !== 'p_old');
  writeRoomRecord(fixture, fixture.room);

  const rootDoc = fixture.docs.get(rootPath);
  rootDoc.data = {
    ...rootDoc.data,
    activeSeats: 1,
    activePlayerIds: ['p_host'],
    activeBindings: { p_host: 'uid-host' },
    vacantSeats: {
      p_old: { seatId: 'p_old', oldPlayerId: 'p_old', oldPlayerName: '原玩家',
        oldUid: 'uid-old', seatIndex: 1, gameId: GAME, vacatedAt: Date.now() }
    }
  };
  fixture.docs.get(seatPath('p_old')).data.active = false;
  fixture.docs.get(uidPath('uid-old')).data.active = false;

  const result = await releaseFixture(fixture);
  const room = readRoomRecord(fixture);
  const restored = room.players.find(player => player.id === 'p_old');
  assert.equal(result.restored, true);
  assert.ok(restored);
  assert.equal(restored.seatIndex, 1);
  assert.equal(restored.colorId, 'green');
  assert.equal(restored.seatStatus, 'vacant');
  assert.equal(restored.authUid, '');
  assert.equal(fixture.docs.get(rootPath).data.activeSeats, 1,
    'restoring an existing vacancy must not decrement the active seat count twice');
});

test('trusted host can restore a missing player row from the last encrypted seat snapshot and release it', async () => {
  const fixture = makeFixture();
  const missing = JSON.parse(JSON.stringify(fixture.room.players.find(player => player.id === 'p_old')));
  fixture.room.seatBackup = [missing];
  fixture.room.players = fixture.room.players.filter(player => player.id !== 'p_old');
  writeRoomRecord(fixture, fixture.room);

  const result = await releaseFixture(fixture);
  const room = readRoomRecord(fixture);
  const restored = room.players.find(player => player.id === 'p_old');
  const root = fixture.docs.get(rootPath).data;
  assert.equal(result.status, 'vacant');
  assert.ok(restored, 'the missing seat row must be restored from the sealed backup');
  assert.equal(restored.seatIndex, 1);
  assert.equal(restored.colorId, 'green');
  assert.equal(restored.role, '青木');
  assert.deepEqual(restored.cards, ['A', 'B']);
  assert.equal(restored.seatStatus, 'vacant');
  assert.equal(restored.authUid, '');
  assert.equal(root.activeBindings.p_old, undefined);
  assert.equal(fixture.docs.get(uidPath('uid-old')).data.active, false);
});

test('release atomically turns a kicked active/away human seat into a vacancy and revokes its UID', async () => {
  const fixture = makeFixture();
  const result = await releaseFixture(fixture);
  const room = readRoomRecord(fixture);
  const root = fixture.docs.get(rootPath).data;
  assert.equal(result.status, 'vacant');
  assert.equal(room.players.find(p => p.id === 'p_old').seatStatus, 'vacant');
  assert.equal(room.players.find(p => p.id === 'p_old').authUid, '');
  assert.equal(room.playerAuth.some(row => row.id === 'p_old'), false);
  assert.equal(root.activeBindings.p_old, undefined);
  assert.equal(root.activePlayerIds.includes('p_old'), false);
  assert.equal(root.vacantSeats.p_old.oldUid, 'uid-old');
  assert.equal(fixture.docs.get(uidPath('uid-old')).data.active, false);
  assert.equal(fixture.docs.get(seatPath('p_old')).data.active, false);
});

test('two simultaneous applicants cannot overwrite the first pending request', async () => {
  const fixture = makeFixture();
  await releaseFixture(fixture);
  const attempts = await Promise.allSettled([
    __test.requestSeatTakeoverWithRetry(env, token, 'uid-a', CODE, 'p_old', 'p_applicant_a', '申請者 A', GAME),
    __test.requestSeatTakeoverWithRetry(env, token, 'uid-b', CODE, 'p_old', 'p_applicant_b', '申請者 B', GAME)
  ]);
  assert.equal(attempts.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter(x => x.status === 'rejected').length, 1);
  const rootRequest = fixture.docs.get(rootPath).data.vacantSeats.p_old.pendingRequest;
  const publicRequest = readRoomRecord(fixture).seatTakeoverRequests.p_old;
  assert.ok(rootRequest.requestId);
  assert.equal(publicRequest.requestId, rootRequest.requestId);
  assert.equal(publicRequest.uid, undefined);
});

test('approved takeover preserves game state and atomically transfers UID binding', async () => {
  const fixture = makeFixture();
  await releaseFixture(fixture);
  const request = await __test.requestSeatTakeover(env, token, 'uid-new', CODE, 'p_old', 'p_new', '接手者', GAME);
  const result = await __test.approveSeatTakeover(env, token, 'uid-host', CODE, 'p_old', request.requestId, GAME);
  const room = readRoomRecord(fixture);
  const newPlayerId = result.playerId;
  const root = fixture.docs.get(rootPath).data;
  const player = room.players.find(p => p.id === newPlayerId);
  assert.equal(result.status, 'active');
  assert.equal(player.name, '接手者');
  assert.equal(player.seatIndex, 1);
  assert.equal(player.role, '青木');
  assert.deepEqual(player.cards, ['A', 'B']);
  assert.equal(player.chips, 4);
  assert.equal(player.skillUsed, true);
  assert.deepEqual(player.investigationResult, { targetId: 'p_host', result: '真' });
  assert.equal(room.rounds[0].passOrder[1], newPlayerId);
  assert.equal(room.rounds[0].speechOrder[0], newPlayerId);
  assert.ok(room.rounds[0].turnLogs[newPlayerId]);
  assert.equal(room.rounds[0].votes[newPlayerId], 'p_host');
  assert.ok(room.rounds[0].voteAudit[newPlayerId]);
  assert.ok(room.rounds[0].mind[newPlayerId]);
  assert.equal(room.rounds[0].speeches[0].playerId, newPlayerId);
  assert.equal(room.rounds[0].voiceTranscripts[0].playerId, newPlayerId);
  assert.equal(room.rounds[0].voteResults.chips.green[0].voterId, newPlayerId);
  assert.equal(room.personVotes[newPlayerId], 'p_host');
  assert.equal(room.spectators.some(s => s.id === newPlayerId), false);
  assert.equal(room.seatTakeoverRequests.p_old, undefined);
  assert.equal(room.seatTakeoverDecisions[newPlayerId].status, 'approved');
  assert.equal(room.seatTakeoverDecisions[newPlayerId].requestId, request.requestId);
  assert.equal(root.vacantSeats.p_old, undefined);
  assert.equal(root.activeBindings.p_old, undefined);
  assert.equal(root.activeBindings[newPlayerId], 'uid-new');
  assert.equal(root.activePlayerIds.includes(newPlayerId), true);
  assert.equal(fixture.docs.get(seatPath(newPlayerId)).data.active, true);
  assert.equal(fixture.docs.get(uidPath('uid-new')).data.playerId, newPlayerId);
  assert.equal(fixture.docs.has(seatPath('p_old')), false);
  assert.equal(fixture.docs.get(uidPath('uid-old')).data.active, false);
});

test('reject applies a 30-second UID cooldown but leaves the vacancy open to another UID', async () => {
  const fixture = makeFixture();
  await releaseFixture(fixture);
  const request = await __test.requestSeatTakeover(env, token, 'uid-rejected', CODE, 'p_old', 'p_rejected', '被拒者', GAME);
  const result = await __test.rejectSeatTakeover(env, token, 'uid-host', CODE, 'p_old', request.requestId, GAME);
  assert.equal(result.cooldownMs, 30000);
  const room = readRoomRecord(fixture);
  const root = fixture.docs.get(rootPath).data;
  assert.equal(room.seatTakeoverRequests.p_old, undefined);
  assert.equal(room.seatTakeoverDecisions[request.playerId].status, 'rejected',
    'the rejection must remain in the room after the 30-second cooldown expires');
  assert.equal(room.seatTakeoverDecisions[request.playerId].requestId, request.requestId);
  assert.equal(room.seatTakeoverDecisions[request.playerId].retryAfterAt, result.retryAfter);
  assert.ok(room.seatTakeoverCooldowns[request.playerId] > Date.now());
  assert.ok(root.takeoverCooldowns['uid-rejected'] > Date.now());
  await assert.rejects(
    __test.requestSeatTakeover(env, token, 'uid-rejected', CODE, 'p_old', 'p_rejected', '被拒者', GAME),
    error => error.status === 429 && error.code === 'TAKEOVER_COOLDOWN'
  );
  const second = await __test.requestSeatTakeover(env, token, 'uid-other', CODE, 'p_old', 'p_other', '另一位玩家', GAME);
  assert.equal(second.status, 'pending');
});

test('away seats cannot be requested; only a released vacant seat can be taken over', async () => {
  const fixture = makeFixture({ room: { players: [
    { id: 'p_host', name: '房主', isBot: false, seatStatus: 'active', seatIndex: 0 },
    { id: 'p_old', name: '暫離者', isBot: false, seatStatus: 'away', seatIndex: 1 }
  ] } });
  installFirestoreMock(fixture.docs);
  await assert.rejects(
    __test.requestSeatTakeover(env, token, 'uid-new', CODE, 'p_old', 'p_new', '申請者', GAME),
    error => error.status === 409 && error.code === 'SEAT_NOT_VACANT'
  );
});

test('the original revoked UID can request and reclaim its own released seat', async () => {
  const fixture = makeFixture();
  await releaseFixture(fixture);
  const request = await __test.requestSeatTakeover(env, token, 'uid-old', CODE, 'p_old', 'obs_not_a_player_id', '原玩家', GAME, 'obs_tab_old');
  assert.equal(request.status, 'pending');
  assert.match(request.playerId, /^p_[A-Za-z0-9_-]{1,100}$/);
  const result = await __test.approveSeatTakeover(env, token, 'uid-host', CODE, 'p_old', request.requestId, GAME);
  assert.equal(result.status, 'active');
  assert.equal(fixture.docs.get(uidPath('uid-old')).data.active, true);
  assert.equal(fixture.docs.get(seatPath(request.playerId)).data.authUid, 'uid-old');
  const room = readRoomRecord(fixture);
  const restored = room.players.find(player => player.id === result.playerId);
  assert.ok(restored);
  assert.equal(restored.seatIndex, 1);
  assert.equal(restored.colorId, 'green');
  assert.equal(restored.authUid, 'uid-old',
    'the original Firebase UID must reclaim its exact former seat and color');
});


test('revoked host-kicked identities cannot be reactivated by ensure-seat activation rules', () => {
  const room = { players: [{ id: 'p_old', isBot: false, seatStatus: 'vacant' }] };
  const revokedSeat = {
    playerId: 'p_old', authUid: 'uid-old', active: false,
    revokedByHost: true, rejoinAllowed: false
  };
  assert.equal(__test.canActivateSeat(revokedSeat, false, room, 'p_old'), false);
  // Even inconsistent stale active flags must not override an explicit revocation.
  assert.equal(__test.canActivateSeat({ ...revokedSeat, active: true }, true, room, 'p_old'), false);
});

test('client-writable public request hints cannot lock a vacancy without a Root pending request', async () => {
  const fixture = makeFixture();
  await releaseFixture(fixture);
  const roomRecord = readRoomRecord(fixture);
  roomRecord.seatTakeoverRequests = {
    p_old: { requestId: 'forged-public-request', playerId: 'p_forged', displayName: '假申請' }
  };
  writeRoomRecord(fixture, roomRecord);
  const request = await __test.requestSeatTakeover(env, token, 'uid-real', CODE, 'p_old', 'p_real', '真正申請者', GAME);
  assert.ok(request.requestId);
  const publicRequest = readRoomRecord(fixture).seatTakeoverRequests.p_old;
  assert.equal(publicRequest.requestId, request.requestId);
  assert.equal(publicRequest.playerId, request.playerId);
});


test('legacy Bot vacancy can be registered only after trusted Seat/UID ownership is inactive', async () => {
  const fixture = makeFixture();
  const roomRecord = readRoomRecord(fixture);
  const oldPlayer = roomRecord.players.find(p => p.id === 'p_old');
  oldPlayer.seatStatus = 'vacant';
  oldPlayer.legacyBotVacancy = true;
  oldPlayer.vacatedPlayerId = 'p_old';
  oldPlayer.authUid = '';
  roomRecord.playerAuth = roomRecord.playerAuth.filter(row => row.id !== 'p_old');
  writeRoomRecord(fixture, roomRecord);
  const rootRecord = fixture.docs.get(rootPath);
  rootRecord.data.activeSeats = 1;
  rootRecord.data.activePlayerIds = ['p_host'];
  delete rootRecord.data.activeBindings.p_old;
  fixture.docs.set(rootPath, rootRecord);
  const oldSeat = fixture.docs.get(seatPath('p_old'));
  oldSeat.data.active = false;
  fixture.docs.set(seatPath('p_old'), oldSeat);
  const oldUid = fixture.docs.get(uidPath('uid-old'));
  oldUid.data.active = false;
  fixture.docs.set(uidPath('uid-old'), oldUid);
  installFirestoreMock(fixture.docs);
  const result = await __test.requestSeatTakeover(env, token, 'uid-legacy-applicant', CODE,
    'p_old', 'p_legacy_applicant', '舊 Bot 空位申請者', GAME);
  assert.equal(result.status, 'pending');
  assert.equal(fixture.docs.get(rootPath).data.vacantSeats.p_old.legacyBotVacancy, true);
});

test('a revoked former UID may request another vacancy but cannot hold two active seats', async () => {
  const fixture = makeFixture();
  await releaseFixture(fixture);
  const roomRecord = readRoomRecord(fixture);
  roomRecord.players = roomRecord.players.filter(p => p.id !== 'p_old');
  roomRecord.players.push({
    id: 'p_other_vacancy', name: '另一個空位', isBot: false, seatStatus: 'vacant', seatIndex: 1
  });
  writeRoomRecord(fixture, roomRecord);
  const rootRecord = fixture.docs.get(rootPath);
  rootRecord.data.vacantSeats.p_other_vacancy = {
    seatId: 'p_other_vacancy', oldPlayerId: 'p_other_vacancy', oldUid: 'uid-other',
    seatIndex: 1, gameId: GAME, vacatedAt: Date.now()
  };
  fixture.docs.set(rootPath, rootRecord);
  installFirestoreMock(fixture.docs);
  const request = await __test.requestSeatTakeover(env, token, 'uid-old', CODE,
    'p_other_vacancy', 'obs_anything', '原玩家', GAME, 'obs_tab');
  assert.equal(request.status, 'pending');
  assert.equal(request.playerId, 'p_old');
});


test('a kicked former player can apply from a fresh observer tab and reclaim through host approval', async () => {
  const fixture = makeFixture();
  await releaseFixture(fixture);
  const room = readRoomRecord(fixture);
  room.spectators = [
    { id: 'obs_old_tab', uid: 'uid-old', name: '舊分頁', lastSeen: Date.now() },
    { id: 'obs_current_tab', uid: 'uid-old', name: '新分頁', lastSeen: Date.now() }
  ];
  writeRoomRecord(fixture, room);
  const request = await __test.requestSeatTakeover(env, token, 'uid-old', CODE,
    'p_old', 'obs_current_tab', '橘馬斯克', GAME, 'obs_current_tab', 'obs_legacy_tab');
  assert.equal(request.status, 'pending');
  const approved = await __test.approveSeatTakeover(env, token, 'uid-host', CODE,
    'p_old', request.requestId, GAME);
  assert.equal(approved.status, 'active');
  const after = readRoomRecord(fixture);
  assert.equal(after.players.find(p => p.id === 'p_old').authUid, 'uid-old');
  assert.equal(after.spectators.some(s => s.uid === 'uid-old'), false,
    'approval must clear all old-tab spectator sessions for the approved UID');
});

test('any signed-in third party can apply for a host-released vacancy; host approval atomically assigns the seat', async () => {
  const fixture = makeFixture();
  await releaseFixture(fixture);
  const request = await __test.requestSeatTakeover(env, token, 'uid-third-party', CODE,
    'p_old', 'obs_third_party_tab', '第三方申請者', GAME, 'obs_third_party_tab', 'obs_old_session');
  assert.equal(request.status, 'pending');
  const approved = await __test.approveSeatTakeover(env, token, 'uid-host', CODE,
    'p_old', request.requestId, GAME);
  assert.equal(approved.status, 'active');
  const after = readRoomRecord(fixture);
  const seated = after.players.find(p => p.id === approved.playerId);
  assert.equal(seated.authUid, 'uid-third-party');
  assert.equal(seated.seatStatus, 'active');
});


test('health reports deployed Worker build SHA and matching frontend version', async () => {
  const response = await worker.fetch(new Request('https://worker.test/health'), {
    ALLOWED_ORIGIN: 'https://kenofkr.github.io',
    WORKER_BUILD_SHA: 'abc123buildsha',
    CLIENT_VERSION: '10.12.7'
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.buildSha, 'abc123buildsha');
  assert.equal(body.clientVersion, '10.12.7');
});
