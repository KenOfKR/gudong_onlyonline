import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import worker, { __test } from '../src/index.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

/*
 * v10.11.17 - room membership and host-authority regression tests.
 *
 *   Part 1  The Worker membership predicate against a model of the Rules predicate,
 *           including the "Worker allows / Rules deny" states v10.11.16 could reach.
 *   Part 2  Static checks of FIRESTORE-RULES-v10.11.17-COMPLETE.rules.
 *   Part 3  Worker endpoints against an in-memory Firestore: activate, heartbeat,
 *           sync-game and transfer (explicit hand-off, and takeover with no timeout).
 *
 * The Firestore Rules engine itself is NOT run here. Part 1 uses a plain-JavaScript
 * model of the Rules expressions and Part 2 only inspects the rules text, so neither
 * proves how the real engine evaluates the file. That check needs the Firebase
 * emulator or the live project (see TEST-REPORT-v10.11.17.md, section BLOCKED).
 */

// ---------------------------------------------------------------------------
// Part 1 - membership: Worker predicate versus Rules predicate
// ---------------------------------------------------------------------------

// Firestore Rules `==` for plain values, lists and maps (maps need identical keys).
function rulesEqual(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((item, index) => rulesEqual(item, b[index]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    return aKeys.length === bKeys.length &&
      aKeys.every((key, index) => key === bKeys[index] && rulesEqual(a[key], b[key]));
  }
  return a === b;
}

function rulesHasAny(list, wanted) {
  return wanted.some(w => list.some(item => rulesEqual(item, w)));
}

// Rules `map.get(key, [])`: the default applies only when the key is missing.
function rulesField(room, key) {
  return room && typeof room === 'object' && Object.prototype.hasOwnProperty.call(room, key)
    ? room[key] : [];
}

// FIRESTORE-RULES-v10.11.17-COMPLETE.rules -> roomHasMember(roomDocId, playerId, uid)
function rulesV17RoomHasMember(room, playerId, uid) {
  const ids = rulesField(room, 'playerIds');
  const auth = rulesField(room, 'playerAuth');
  return (Array.isArray(ids) && rulesHasAny(ids, [playerId])) ||
    (Array.isArray(auth) && rulesHasAny(auth, [{ id: playerId, uid: uid }]));
}

// FIRESTORE-RULES-v10.11.16-COMPLETE.rules (previously published): playerIds only.
function rulesV16RoomHasMember(room, playerId) {
  const ids = room && typeof room === 'object' ? room.playerIds : undefined;
  return Array.isArray(ids) && rulesHasAny(ids, [playerId]);
}

// The v10.11.16 Worker predicate, kept verbatim as the reference for the contrast table.
function legacyWorkerHasRoomPlayerId(room, playerId) {
  const wanted = String(playerId || '');
  if (!wanted) return false;
  const lists = room && typeof room === 'object'
    ? [room.lobbyPlayers, room.players].filter(Array.isArray) : [];
  const ids = Array.isArray(room && room.playerIds) ? room.playerIds.map(String) : [];
  const listedIds = lists.flat().filter(Boolean).map(p => String(p.id || ''));
  const authenticatedIds = Array.isArray(room && room.playerAuth)
    ? room.playerAuth.filter(binding => binding && binding.id && binding.uid)
      .map(binding => String(binding.id))
    : [];
  return ids.includes(wanted) || listedIds.includes(wanted) || authenticatedIds.includes(wanted);
}

// Caller under test is always player p_a with UID uid_a.
const MEMBERSHIP_CASES = [
  { name: 'listed in playerIds',
    room: { playerIds: ['p_b', 'p_a'] },
    member: true, oldWorker: true, oldRules: true },
  { name: 'only in lobbyPlayers (human)',
    room: { playerIds: ['p_b'], lobbyPlayers: [{ id: 'p_a', isBot: false }] },
    member: false, oldWorker: true, oldRules: false },
  { name: 'only in players (human)',
    room: { playerIds: [], players: [{ id: 'p_a', isBot: false }] },
    member: false, oldWorker: true, oldRules: false },
  { name: 'exact playerAuth {id, uid} while playerIds lacks the player',
    room: { playerIds: ['p_b'], playerAuth: [{ id: 'p_a', uid: 'uid_a' }] },
    member: true, oldWorker: true, oldRules: false },
  { name: 'playerAuth with the same id but another uid',
    room: { playerIds: ['p_b'], playerAuth: [{ id: 'p_a', uid: 'uid_other' }] },
    member: false, oldWorker: true, oldRules: false },
  { name: 'playerAuth entry carrying an extra key',
    room: { playerIds: ['p_b'], playerAuth: [{ id: 'p_a', uid: 'uid_a', name: 'A' }] },
    member: false, oldWorker: true, oldRules: false },
  { name: 'playerAuth entry without a uid',
    room: { playerIds: ['p_b'], playerAuth: [{ id: 'p_a' }] },
    member: false, oldWorker: false, oldRules: false },
  { name: 'playerAuth entry with a numeric uid',
    room: { playerIds: [], playerAuth: [{ id: 'p_a', uid: 123 }] },
    member: false, oldWorker: true, oldRules: false },
  { name: 'playerIds is a string, not a list',
    room: { playerIds: 'p_a' },
    member: false, oldWorker: false, oldRules: false },
  { name: 'playerIds is null but an exact playerAuth entry exists',
    room: { playerIds: null, playerAuth: [{ id: 'p_a', uid: 'uid_a' }] },
    member: true, oldWorker: true, oldRules: false },
  { name: 'only somebody else is listed',
    room: { playerIds: ['p_b'], lobbyPlayers: [{ id: 'p_b', isBot: false }] },
    member: false, oldWorker: false, oldRules: false },
  { name: 'empty room document',
    room: {},
    member: false, oldWorker: false, oldRules: false }
];

test('membership: Worker and Rules agree on every documented room-document shape', () => {
  for (const c of MEMBERSHIP_CASES) {
    assert.equal(__test.hasRoomPlayerId(c.room, 'p_a', 'uid_a'), c.member, c.name + ' | Worker v10.11.17');
    assert.equal(rulesV17RoomHasMember(c.room, 'p_a', 'uid_a'), c.member, c.name + ' | Rules v10.11.17 model');
    assert.equal(legacyWorkerHasRoomPlayerId(c.room, 'p_a'), c.oldWorker, c.name + ' | Worker v10.11.16');
    assert.equal(rulesV16RoomHasMember(c.room, 'p_a'), c.oldRules, c.name + ' | Rules v10.11.16 model');
  }
});

test('contrast: every state where the v10.11.16 Worker allowed but the published Rules refused is now refused by the Worker as well', () => {
  const diverged = MEMBERSHIP_CASES.filter(c =>
    legacyWorkerHasRoomPlayerId(c.room, 'p_a') && !rulesV16RoomHasMember(c.room, 'p_a'));
  assert.ok(diverged.length >= 7, 'the table must keep documenting the old Worker-allows / Rules-denies states');
  for (const c of diverged) {
    const workerNow = __test.hasRoomPlayerId(c.room, 'p_a', 'uid_a');
    const rulesNow = rulesV17RoomHasMember(c.room, 'p_a', 'uid_a');
    assert.equal(workerNow, rulesNow, c.name + ': Worker and Rules must agree after v10.11.17');
  }
  // Two of them become legitimate members (Rules now accept exact playerAuth); the rest stay refused on both sides.
  const nowMembers = diverged.filter(c => c.member).map(c => c.name);
  assert.equal(nowMembers.length, 2);
});

test('membership: exhaustive grid of room-document shapes never makes the Worker and the Rules model disagree', () => {
  const playerIdsOptions = [undefined, null, 'p_a', [], ['p_b'], ['p_a'], ['p_b', 'p_a'], [1, 'p_b'], [{ id: 'p_a' }]];
  const playerAuthOptions = [
    undefined, null, 'p_a', [],
    [{ id: 'p_a', uid: 'uid_a' }],
    [{ id: 'p_a', uid: 'uid_b' }],
    [{ id: 'p_a', uid: 'uid_a', x: 1 }],
    [{ id: 'p_a' }],
    [{ uid: 'uid_a' }],
    [{ id: 'p_b', uid: 'uid_a' }],
    [{ id: 'p_b', uid: 'uid_b' }, { id: 'p_a', uid: 'uid_a' }],
    [null, { id: 'p_a', uid: 'uid_a' }],
    [['id', 'p_a']],
    [{ id: 'p_a', uid: null }]
  ];
  const rosterOptions = [undefined, [], [{ id: 'p_a', isBot: false }], [{ id: 'p_a', isBot: true }]];
  const callers = [['p_a', 'uid_a'], ['p_a', 'uid_b'], ['p_b', 'uid_a'], ['p_b', 'uid_b'], ['p_c', 'uid_a']];
  let checked = 0;
  let members = 0;
  for (const ids of playerIdsOptions) {
    for (const auth of playerAuthOptions) {
      for (const roster of rosterOptions) {
        const room = {};
        if (ids !== undefined) room.playerIds = ids;
        if (auth !== undefined) room.playerAuth = auth;
        if (roster !== undefined) { room.lobbyPlayers = roster; room.players = roster; }
        for (const [playerId, uid] of callers) {
          const fromWorker = __test.hasRoomPlayerId(room, playerId, uid);
          const fromRules = rulesV17RoomHasMember(room, playerId, uid);
          assert.equal(fromWorker, fromRules, JSON.stringify({ room, playerId, uid }));
          checked += 1;
          if (fromRules) members += 1;
        }
      }
    }
  }
  assert.ok(checked > 1000, 'grid should cover well over a thousand combinations, got ' + checked);
  assert.ok(members > 0 && members < checked, 'grid must contain both members and non-members');
});

test('membership: lobbyPlayers/players never prove membership, and being a member does not prove being human', () => {
  const lobbyOnly = { playerIds: ['p_b'], lobbyPlayers: [{ id: 'p_a', isBot: false }] };
  assert.equal(__test.hasRoomPlayerId(lobbyOnly, 'p_a', 'uid_a'), false);
  assert.equal(__test.isHumanPlayer(lobbyOnly, 'p_a', 'uid_a'), true,
    'humanity is still read from the roster; it is a separate question');
  const botMember = { playerIds: ['bot_1'], lobbyPlayers: [{ id: 'bot_1', isBot: true }] };
  assert.equal(__test.hasRoomPlayerId(botMember, 'bot_1', 'uid_a'), true);
  assert.equal(__test.isHumanPlayer(botMember, 'bot_1', 'uid_a'), false);
});

test('membership helper signature: hasExactPlayerAuth needs the whole {id, uid} map and nothing else', () => {
  assert.equal(__test.hasExactPlayerAuth({ playerAuth: [{ id: 'p_a', uid: 'uid_a' }] }, 'p_a', 'uid_a'), true);
  assert.equal(__test.hasExactPlayerAuth({ playerAuth: [{ id: 'p_a', uid: 'uid_a' }] }, 'p_a', ''), false);
  assert.equal(__test.hasExactPlayerAuth({ playerAuth: [{ id: 'p_a', uid: 'uid_a' }] }, '', 'uid_a'), false);
  assert.equal(__test.hasExactPlayerAuth({ playerAuth: [{ id: 'p_a', uid: 'uid_a', extra: 1 }] }, 'p_a', 'uid_a'), false);
  assert.equal(__test.hasExactPlayerAuth({ playerAuth: 'p_a' }, 'p_a', 'uid_a'), false);
  assert.equal(__test.hasExactPlayerAuth(null, 'p_a', 'uid_a'), false);
});

// ---------------------------------------------------------------------------
// Part 2 - static checks of the published Rules file and the Worker source
// ---------------------------------------------------------------------------

const rulesUrl = new URL('../../../FIRESTORE-RULES-v10.11.17-COMPLETE.rules', import.meta.url);

function ruleFunctionBody(text, name) {
  const start = text.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, 'rules must define ' + name);
  const next = text.indexOf('\n    function ', start + 1);
  return text.slice(start, next === -1 ? text.length : next);
}

const squash = text => text.replace(/\s+/g, ' ').trim();
const countOf = (text, needle) => text.split(needle).length - 1;

test('Rules text: one roomHasMember predicate, used by both binding helpers, replacing the old playerIds-only clause', async () => {
  const rules = (await readFile(rulesUrl, 'utf8')).replace(/\r/g, '');
  assert.equal(countOf(rules, 'function roomHasMember('), 1);
  assert.equal(squash(ruleFunctionBody(rules, 'roomHasMember')), squash(`function roomHasMember(roomDocId, playerId, uid) {
      return (roomData(roomDocId).get('playerIds', []) is list
          && roomData(roomDocId).get('playerIds', []).hasAny([playerId]))
        || (roomData(roomDocId).get('playerAuth', []) is list
          && roomData(roomDocId).get('playerAuth', []).hasAny([{'id': playerId, 'uid': uid}]));
    }`));

  const identity = ruleFunctionBody(rules, 'isBoundIdentity');
  assert.ok(identity.includes('&& roomHasMember(roomDocId, playerId, uid);'));
  assert.equal(/roomData\(roomDocId\)\.playerIds/.test(identity), false);

  const user = ruleFunctionBody(rules, 'isBoundRoomUser');
  assert.ok(user.includes(
    'roomHasMember(roomDocId, get(uidPath(roomDocId, request.auth.uid)).data.playerId, request.auth.uid)'));
  assert.equal(/roomData\(roomDocId\)\.playerIds/.test(user), false);
});

test('Rules text: every Seat/UID/Root binding condition is still present beside the membership predicate', async () => {
  const rules = (await readFile(rulesUrl, 'utf8')).replace(/\r/g, '');
  for (const name of ['isBoundIdentity', 'isBoundRoomUser']) {
    const body = ruleFunctionBody(rules, name);
    assert.equal(countOf(body, '.data.active == true'), 2, name + ': Seat and UID must both be active');
    assert.equal(countOf(body, '.data.schema == 2'), 2, name + ': schema 2 on Seat and UID');
    assert.equal(countOf(body, ".data.get('generation', '') == roomGeneration(roomDocId)"), 2,
      name + ': generation on Seat and UID');
    assert.ok(body.includes('.data.authUid =='), name + ': authUid');
    assert.ok(body.includes('.data.roomId == roomData(roomDocId).roomId'), name + ': roomId');
    assert.ok(body.includes('get(securityPath(roomDocId)).data.activePlayerIds is list'), name + ': activePlayerIds list');
    assert.ok(body.includes('.activePlayerIds.hasAny(['), name + ': activePlayerIds membership');
    assert.ok(body.includes('.activeBindings['), name + ': activeBindings');
  }
});

test('Worker source: no heartbeat-age election remains, and the new helpers are exported for tests', async () => {
  const source = await readFile(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.equal(/HOST_STALE_MS|isStaleTakeover|Date\.parse\(root\.heartbeatAt/.test(source), false);
  assert.equal(typeof __test.isSeatActiveBound, 'function');
  assert.equal(typeof __test.hasExactPlayerAuth, 'function');
});

// ---------------------------------------------------------------------------
// Part 3 - Worker endpoints against an in-memory Firestore
// ---------------------------------------------------------------------------

const CODE = '4321';
const GEN = '0123456789abcdef0123456789abcdef';
const ROOM_PATH = 'GudongOnlineGame/v9_room_' + CODE;
const ROOT_PATH = 'GudongRoomSecurity/v9_room_' + CODE;
const seatPath = playerId => ROOT_PATH + '/generations/' + GEN + '/seats/' + playerId;
const uidPath = uid => ROOT_PATH + '/generations/' + GEN + '/uids/' + uid;
const MSG_ACTIVATE_DENIED = '房間尚未確認此 UID 對應的人類座位，拒絕啟用投票權限。';
const OLD_HEARTBEAT = '2020-01-01T00:00:00.000Z';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicExponent: 0x10001,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' }
});
const ENV = {
  ALLOWED_ORIGIN: 'https://kenofkr.github.io',
  FIREBASE_API_KEY: 'test-firebase-api-key',
  FIREBASE_SERVICE_ACCOUNT: JSON.stringify({
    client_email: 'membership-takeover@tests.invalid',
    private_key_id: 'membership-takeover-key-20261203',
    private_key: privateKey,
    token_uri: 'https://oauth2.googleapis.com/token'
  })
};

function bindingDoc(playerId, uid, extra) {
  return Object.assign({
    roomId: CODE, playerId: playerId, authUid: uid, active: true, pendingUntil: 0,
    rejoinAllowed: false, schema: 2, generation: GEN
  }, extra || {});
}

// Three active humans: host, a, b. Public room, Root, and a Seat + UID document each.
function makeDocs() {
  const names = ['host', 'a', 'b'];
  const docs = new Map();
  docs.set(ROOM_PATH, {
    roomId: CODE, status: 'discussion', closed: false, updatedAt: Date.now(),
    hostId: 'p_host', gameId: 'game-1',
    playerIds: names.map(n => 'p_' + n),
    lobbyPlayers: names.map(n => ({ id: 'p_' + n, name: n, isBot: false }))
  });
  docs.set(ROOT_PATH, {
    roomDocId: 'v9_room_' + CODE, roomId: CODE, gameId: 'game-1',
    hostPlayerId: 'p_host', hostUid: 'uid_host', heartbeatAt: OLD_HEARTBEAT,
    schema: 2, activeSeats: 3, pendingSeats: 0,
    activePlayerIds: names.map(n => 'p_' + n),
    activeBindings: { p_host: 'uid_host', p_a: 'uid_a', p_b: 'uid_b' },
    reservationExpiresAt: 0, reservationUid: '', reservationPlayerId: '',
    reinitializedFromUpdateTime: '', generation: GEN
  });
  for (const n of names) {
    docs.set(seatPath('p_' + n), bindingDoc('p_' + n, 'uid_' + n));
    docs.set(uidPath('uid_' + n), bindingDoc('p_' + n, 'uid_' + n));
  }
  return docs;
}

const seatOf = (docs, n) => docs.get(seatPath('p_' + n));
const uidOf = (docs, n) => docs.get(uidPath('uid_' + n));

function scenario(mutate) {
  const docs = makeDocs();
  if (mutate) mutate(docs, docs.get(ROOM_PATH), docs.get(ROOT_PATH));
  return docs;
}

// The host left normally: Seat/UID inactive and removed from Root.
function hostLeft(docs) {
  seatOf(docs, 'host').active = false;
  uidOf(docs, 'host').active = false;
  const root = docs.get(ROOT_PATH);
  root.activePlayerIds = root.activePlayerIds.filter(id => id !== 'p_host');
  delete root.activeBindings.p_host;
  root.activeSeats = 2;
}

// A joiner holding an unactivated reservation (what /v1/seat/ensure creates).
function addJoiner(docs, roomPatch, seatPatch) {
  const pendingUntil = Date.now() + 60000;
  const extra = Object.assign({ active: false, rejoinAllowed: true, pendingUntil: pendingUntil }, seatPatch || {});
  docs.set(seatPath('p_new'), bindingDoc('p_new', 'uid_new', extra));
  docs.set(uidPath('uid_new'), bindingDoc('p_new', 'uid_new', { active: false, rejoinAllowed: true, pendingUntil: pendingUntil }));
  Object.assign(docs.get(ROOM_PATH), { status: 'waiting' }, roomPatch || {});
  return docs;
}

const HUMANS_PLUS_NEW = [
  { id: 'p_host', isBot: false }, { id: 'p_a', isBot: false },
  { id: 'p_b', isBot: false }, { id: 'p_new', isBot: false }
];

function installBackend(initialDocs) {
  const store = new Map();
  let clock = Date.parse('2026-12-03T00:00:00.000Z');
  const stamp = () => new Date(clock++).toISOString();
  for (const [path, data] of initialDocs) store.set(path, { data: structuredClone(data), updateTime: stamp() });

  const uidByToken = {
    'tok-host': 'uid_host', 'tok-a': 'uid_a', 'tok-b': 'uid_b',
    'tok-new': 'uid_new', 'tok-outsider': 'uid_outsider'
  };
  const log = { commits: 0 };
  const previousFetch = globalThis.fetch;
  const reply = (body, status) => new Response(JSON.stringify(body), {
    status: status || 200, headers: { 'content-type': 'application/json' }
  });
  const marker = '/documents/';
  const pathOf = name => decodeURIComponent(name.slice(name.indexOf(marker) + marker.length));

  globalThis.fetch = async (input, init) => {
    const options = init || {};
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = String(options.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase();

    if (url.hostname === 'identitytoolkit.googleapis.com') {
      const uid = uidByToken[JSON.parse(options.body || '{}').idToken];
      return reply(uid ? { users: [{ localId: uid }] } : { error: { message: 'INVALID_ID_TOKEN' } }, uid ? 200 : 400);
    }
    if (url.hostname === 'oauth2.googleapis.com') {
      return reply({ access_token: 'admin-test-token', expires_in: 3600 });
    }
    if (url.pathname.endsWith('/documents:commit') && method === 'POST') {
      const writes = JSON.parse(options.body || '{}').writes || [];
      for (const write of writes) {
        const current = store.get(pathOf(write.update ? write.update.name : write.delete));
        const pre = write.currentDocument;
        if (!pre) continue;
        if (pre.exists === false && current) return reply({ error: { message: 'ALREADY_EXISTS' } }, 409);
        if (pre.exists === true && !current) return reply({ error: { message: 'NOT_FOUND' } }, 404);
        if (pre.updateTime && (!current || current.updateTime !== pre.updateTime)) {
          return reply({ error: { message: 'FAILED_PRECONDITION: updateTime does not match' } }, 409);
        }
      }
      for (const write of writes) {
        if (write.delete) { store.delete(pathOf(write.delete)); continue; }
        const path = pathOf(write.update.name);
        const previous = store.get(path);
        const decoded = __test.decodeFields(write.update.fields || {});
        const next = write.updateMask ? Object.assign({}, previous ? previous.data : {}, decoded) : decoded;
        store.set(path, { data: next, updateTime: stamp() });
      }
      log.commits += 1;
      return reply({ writeResults: writes.map(() => ({})) });
    }
    if (url.pathname.includes(marker) && method === 'GET') {
      const found = store.get(pathOf(url.pathname));
      if (!found) return reply({ error: { message: 'NOT_FOUND' } }, 404);
      return reply({
        name: 'projects/gudong-787878/databases/(default)/documents/' + pathOf(url.pathname),
        fields: __test.encodeFields(found.data),
        updateTime: found.updateTime
      });
    }
    throw new Error('Unexpected fetch in membership/takeover test: ' + method + ' ' + url.toString());
  };

  return {
    log: log,
    read: path => (store.get(path) || {}).data,
    restore: () => { globalThis.fetch = previousFetch; }
  };
}

async function withBackend(docs, run) {
  const backend = installBackend(docs);
  try { return await run(backend); } finally { backend.restore(); }
}

async function call(route, token, body) {
  const response = await worker.fetch(new Request('https://worker.test' + route, {
    method: 'POST',
    headers: {
      origin: 'https://kenofkr.github.io',
      authorization: 'Bearer ' + token,
      'content-type': 'application/json'
    },
    body: JSON.stringify(Object.assign({ roomCode: CODE }, body || {}))
  }), ENV);
  return { status: response.status, body: await response.json() };
}

function assertRefused(result, status, reason, label) {
  assert.equal(result.status, status, label + ' | ' + JSON.stringify(result.body));
  assert.equal(result.body.ok, false, label);
  assert.equal(result.body.reason, reason, label + ' | reason');
}

// ---- /v1/seat/activate ----------------------------------------------------

test('activate: a joiner listed in playerIds becomes active and is bound in Root', async () => {
  const docs = addJoiner(scenario(), {
    playerIds: ['p_host', 'p_a', 'p_b', 'p_new'], lobbyPlayers: HUMANS_PLUS_NEW
  });
  await withBackend(docs, async backend => {
    const result = await call('/v1/seat/activate', 'tok-new');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.data.active, true);
    const root = backend.read(ROOT_PATH);
    assert.ok(root.activePlayerIds.includes('p_new'));
    assert.equal(root.activeBindings.p_new, 'uid_new');
    assert.equal(backend.read(seatPath('p_new')).active, true);
    assert.equal(backend.read(uidPath('uid_new')).active, true);
  });
});

test('activate: a legacy room that proves membership only through an exact playerAuth entry is accepted', async () => {
  const room = {
    playerIds: ['p_host', 'p_a', 'p_b'], lobbyPlayers: HUMANS_PLUS_NEW,
    playerAuth: [{ id: 'p_new', uid: 'uid_new' }]
  };
  // Contrast: the v10.11.16 Rules would have refused this seat, the v10.11.17 Rules accept it.
  assert.equal(rulesV16RoomHasMember(room, 'p_new'), false);
  assert.equal(rulesV17RoomHasMember(room, 'p_new', 'uid_new'), true);
  await withBackend(addJoiner(scenario(), room), async backend => {
    const result = await call('/v1/seat/activate', 'tok-new');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(backend.read(seatPath('p_new')).active, true);
  });
});

test('activate: a player only in lobbyPlayers is refused with reason not-room-member and nothing is written', async () => {
  const room = { playerIds: ['p_host', 'p_a', 'p_b'], lobbyPlayers: HUMANS_PLUS_NEW };
  // Contrast: the v10.11.16 Worker allowed this state while the Rules refused it.
  assert.equal(legacyWorkerHasRoomPlayerId(room, 'p_new'), true);
  assert.equal(rulesV16RoomHasMember(room, 'p_new'), false);
  assert.equal(rulesV17RoomHasMember(room, 'p_new', 'uid_new'), false);
  await withBackend(addJoiner(scenario(), room), async backend => {
    const result = await call('/v1/seat/activate', 'tok-new');
    assertRefused(result, 403, 'not-room-member', 'lobby-only joiner');
    assert.equal(result.body.error, MSG_ACTIVATE_DENIED, 'the user-facing message is unchanged');
    assert.equal(backend.log.commits, 0);
    assert.equal(backend.read(seatPath('p_new')).active, false);
    assert.equal(backend.read(ROOT_PATH).activePlayerIds.includes('p_new'), false);
  });
});

test('activate: playerAuth that names the player with a different uid does not make a member', async () => {
  const room = {
    playerIds: ['p_host', 'p_a', 'p_b'], lobbyPlayers: HUMANS_PLUS_NEW,
    playerAuth: [{ id: 'p_new', uid: 'uid_somebody_else' }]
  };
  assert.equal(legacyWorkerHasRoomPlayerId(room, 'p_new'), true);
  await withBackend(addJoiner(scenario(), room), async backend => {
    assertRefused(await call('/v1/seat/activate', 'tok-new'), 403, 'not-room-member', 'wrong-uid playerAuth');
    assert.equal(backend.log.commits, 0);
  });
});

test('activate: a member who is a Bot is refused with reason not-human-seat', async () => {
  const room = {
    playerIds: ['p_host', 'p_a', 'p_b', 'p_new'],
    lobbyPlayers: [
      { id: 'p_host', isBot: false }, { id: 'p_a', isBot: false },
      { id: 'p_b', isBot: false }, { id: 'p_new', isBot: true }
    ]
  };
  await withBackend(addJoiner(scenario(), room), async backend => {
    assertRefused(await call('/v1/seat/activate', 'tok-new'), 403, 'not-human-seat', 'bot member');
    assert.equal(backend.log.commits, 0);
  });
});

test('activate: a Seat that does not belong to the caller UID is refused with reason seat-binding-mismatch', async () => {
  const room = { playerIds: ['p_host', 'p_a', 'p_b', 'p_new'], lobbyPlayers: HUMANS_PLUS_NEW };
  await withBackend(addJoiner(scenario(), room, { authUid: 'uid_somebody_else' }), async backend => {
    assertRefused(await call('/v1/seat/activate', 'tok-new'), 403, 'seat-binding-mismatch', 'foreign seat');
    assert.equal(backend.log.commits, 0);
  });
});

// ---- the four ways a host stops being "active" ---------------------------

const HOST_NOT_ACTIVE = {
  'the host Seat is not active': docs => { seatOf(docs, 'host').active = false; },
  'the host UID binding is not active': docs => { uidOf(docs, 'host').active = false; },
  'the host dropped out of Root.activePlayerIds': (docs, room, root) => {
    root.activePlayerIds = root.activePlayerIds.filter(id => id !== 'p_host');
  },
  'Root.activeBindings maps the host to another UID': (docs, room, root) => { root.activeBindings.p_host = 'uid_other'; }
};

// ---- /v1/authority/heartbeat ---------------------------------------------

test('heartbeat: the active Root host may refresh heartbeatAt', async () => {
  await withBackend(scenario(), async backend => {
    const result = await call('/v1/authority/heartbeat', 'tok-host');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.notEqual(backend.read(ROOT_PATH).heartbeatAt, OLD_HEARTBEAT);
  });
});

for (const [label, mutate] of Object.entries(HOST_NOT_ACTIVE)) {
  test('heartbeat: refused with caller-seat-inactive when ' + label, async () => {
    await withBackend(scenario(mutate), async backend => {
      assertRefused(await call('/v1/authority/heartbeat', 'tok-host'), 403, 'caller-seat-inactive', label);
      assert.equal(backend.log.commits, 0);
    });
  });
}

test('heartbeat: a member who is not the Root host is refused with the unchanged coordinator message', async () => {
  await withBackend(scenario(), async backend => {
    const result = await call('/v1/authority/heartbeat', 'tok-a');
    assert.equal(result.status, 403);
    assert.equal(result.body.error, '目前帳號不是有效的可信房間協調者。');
    assert.equal(result.body.reason, undefined);
    assert.equal(backend.log.commits, 0);
  });
});

// ---- /v1/authority/sync-game ---------------------------------------------

test('sync-game: the active Root host publishes the new gameId', async () => {
  const docs = scenario((d, room) => { room.gameId = 'game-2'; });
  await withBackend(docs, async backend => {
    const result = await call('/v1/authority/sync-game', 'tok-host', { gameId: 'game-2' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(backend.read(ROOT_PATH).gameId, 'game-2');
  });
});

for (const [label, mutate] of Object.entries(HOST_NOT_ACTIVE)) {
  test('sync-game: refused with caller-seat-inactive when ' + label, async () => {
    const docs = scenario((d, room, root) => { room.gameId = 'game-2'; mutate(d, room, root); });
    await withBackend(docs, async backend => {
      assertRefused(await call('/v1/authority/sync-game', 'tok-host', { gameId: 'game-2' }), 403,
        'caller-seat-inactive', label);
      assert.equal(backend.read(ROOT_PATH).gameId, 'game-1');
    });
  });
}

test('sync-game: a non-host member and a wrong gameId are still refused', async () => {
  const docs = scenario((d, room) => { room.gameId = 'game-2'; });
  await withBackend(docs, async () => {
    assert.equal((await call('/v1/authority/sync-game', 'tok-a', { gameId: 'game-2' })).status, 403);
    assert.equal((await call('/v1/authority/sync-game', 'tok-host', { gameId: 'game-3' })).status, 403);
  });
});

// ---- /v1/authority/transfer: explicit hand-off by the current host --------

test('transfer: the active host hands authority to another active human member', async () => {
  const docs = scenario((d, room) => { room.hostId = 'p_a'; });
  await withBackend(docs, async backend => {
    const result = await call('/v1/authority/transfer', 'tok-host', { newHostPlayerId: 'p_a' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.data.transferred, true);
    const root = backend.read(ROOT_PATH);
    assert.equal(root.hostPlayerId, 'p_a');
    assert.equal(root.hostUid, 'uid_a');
  });
});

for (const [label, mutate] of Object.entries(HOST_NOT_ACTIVE)) {
  test('transfer: a host whose own binding is not valid cannot hand over when ' + label, async () => {
    const docs = scenario((d, room, root) => { room.hostId = 'p_a'; mutate(d, room, root); });
    await withBackend(docs, async backend => {
      assertRefused(await call('/v1/authority/transfer', 'tok-host', { newHostPlayerId: 'p_a' }), 403,
        'caller-seat-inactive', label);
      assert.equal(backend.read(ROOT_PATH).hostPlayerId, 'p_host');
    });
  });
}

test('transfer: the hand-off target must be an active, Root-bound human member', async () => {
  const cases = [
    ['target Seat inactive', 'target-seat-invalid', (d) => { seatOf(d, 'a').active = false; }],
    ['target UID binding inactive', 'target-uid-mismatch', (d) => { uidOf(d, 'a').active = false; }],
    ['target not listed in Root.activePlayerIds', 'target-not-bound', (d, room, root) => {
      root.activePlayerIds = root.activePlayerIds.filter(id => id !== 'p_a');
    }],
    ['target only in lobbyPlayers, not a room member', 'target-not-member', (d, room) => {
      room.playerIds = ['p_host', 'p_b'];
    }]
  ];
  for (const [label, reason, mutate] of cases) {
    const docs = scenario((d, room, root) => { room.hostId = 'p_a'; mutate(d, room, root); });
    await withBackend(docs, async backend => {
      assertRefused(await call('/v1/authority/transfer', 'tok-host', { newHostPlayerId: 'p_a' }), 403, reason, label);
      assert.equal(backend.read(ROOT_PATH).hostPlayerId, 'p_host', label);
    });
  }
});

test('transfer: input and public-room consistency errors keep their status codes', async () => {
  await withBackend(scenario(), async () => {
    const badId = await call('/v1/authority/transfer', 'tok-host', { newHostPlayerId: 'not a player id' });
    assert.equal(badId.status, 400);
    // The public room still names p_host, so a hand-off to p_a is a 409 until the room document is updated.
    const mismatch = await call('/v1/authority/transfer', 'tok-host', { newHostPlayerId: 'p_a' });
    assert.equal(mismatch.status, 409);
  });
});

// ---- /v1/authority/transfer: takeover, no time condition ------------------

test('takeover: an active host is never replaced, however old heartbeatAt is', async () => {
  for (const heartbeatAt of [OLD_HEARTBEAT, new Date().toISOString()]) {
    const docs = scenario((d, room, root) => { room.hostId = 'p_a'; root.heartbeatAt = heartbeatAt; });
    await withBackend(docs, async backend => {
      assertRefused(await call('/v1/authority/transfer', 'tok-a', { newHostPlayerId: 'p_a' }), 403,
        'host-still-active', 'heartbeatAt=' + heartbeatAt);
      const root = backend.read(ROOT_PATH);
      assert.equal(root.hostPlayerId, 'p_host');
      assert.equal(root.hostUid, 'uid_host');
      assert.equal(backend.log.commits, 0);
    });
  }
});

for (const [label, mutate] of Object.entries(HOST_NOT_ACTIVE)) {
  test('takeover: a valid-seat member may take over when ' + label, async () => {
    const docs = scenario((d, room, root) => { room.hostId = 'p_a'; mutate(d, room, root); });
    await withBackend(docs, async backend => {
      const result = await call('/v1/authority/transfer', 'tok-a', { newHostPlayerId: 'p_a' });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      const root = backend.read(ROOT_PATH);
      assert.equal(root.hostPlayerId, 'p_a');
      assert.equal(root.hostUid, 'uid_a');
    });
  });
}

test('takeover: after the host left, heartbeatAt plays no role (fresh and stale both work)', async () => {
  for (const heartbeatAt of [OLD_HEARTBEAT, new Date().toISOString()]) {
    const docs = scenario((d, room, root) => { hostLeft(d); room.hostId = 'p_a'; root.heartbeatAt = heartbeatAt; });
    await withBackend(docs, async backend => {
      const result = await call('/v1/authority/transfer', 'tok-a', { newHostPlayerId: 'p_a' });
      assert.equal(result.status, 200, 'heartbeatAt=' + heartbeatAt + ' | ' + JSON.stringify(result.body));
      assert.equal(backend.read(ROOT_PATH).hostPlayerId, 'p_a');
    });
  }
});

test('takeover: a host seat that still holds a live reservation counts as not yet left; an expired one does not', async () => {
  const cases = [[Date.now() + 60000, 403], [Date.now() - 1000, 200]];
  for (const [pendingUntil, expected] of cases) {
    const docs = scenario((d, room) => {
      room.hostId = 'p_a';
      for (const doc of [seatOf(d, 'host'), uidOf(d, 'host')]) { doc.active = false; doc.pendingUntil = pendingUntil; }
    });
    await withBackend(docs, async backend => {
      const result = await call('/v1/authority/transfer', 'tok-a', { newHostPlayerId: 'p_a' });
      assert.equal(result.status, expected, 'pendingUntil=' + pendingUntil + ' | ' + JSON.stringify(result.body));
      if (expected === 403) {
        assert.equal(result.body.reason, 'host-still-active');
        assert.equal(backend.read(ROOT_PATH).hostPlayerId, 'p_host');
      } else {
        assert.equal(backend.read(ROOT_PATH).hostPlayerId, 'p_a');
      }
    });
  }
});

test('takeover: a non-host may only take over for itself', async () => {
  const docs = scenario((d, room) => { hostLeft(d); room.hostId = 'p_b'; });
  await withBackend(docs, async backend => {
    assertRefused(await call('/v1/authority/transfer', 'tok-a', { newHostPlayerId: 'p_b' }), 403,
      'takeover-must-target-self', 'a nominates b');
    assert.equal(backend.read(ROOT_PATH).hostPlayerId, 'p_host');
    assert.equal(backend.log.commits, 0);
  });
});

test('takeover: callers without an active Root-bound Seat/UID are refused with caller-seat-inactive', async () => {
  // Member whose own Seat is inactive.
  const inactiveMember = scenario((d, room) => { hostLeft(d); room.hostId = 'p_a'; seatOf(d, 'a').active = false; });
  await withBackend(inactiveMember, async backend => {
    assertRefused(await call('/v1/authority/transfer', 'tok-a', { newHostPlayerId: 'p_a' }), 403,
      'caller-seat-inactive', 'inactive member');
    assert.equal(backend.read(ROOT_PATH).hostPlayerId, 'p_host');
  });
  // A UID with no Seat/UID documents at all.
  const outsider = scenario((d, room) => { hostLeft(d); room.hostId = 'p_a'; });
  await withBackend(outsider, async backend => {
    assertRefused(await call('/v1/authority/transfer', 'tok-outsider', { newHostPlayerId: 'p_a' }), 403,
      'caller-seat-inactive', 'outsider');
    assert.equal(backend.read(ROOT_PATH).hostPlayerId, 'p_host');
  });
});

test('takeover: a member that appears only in lobbyPlayers cannot take over even when the host left', async () => {
  const docs = scenario((d, room) => { hostLeft(d); room.hostId = 'p_a'; room.playerIds = ['p_b']; });
  await withBackend(docs, async backend => {
    assertRefused(await call('/v1/authority/transfer', 'tok-a', { newHostPlayerId: 'p_a' }), 403,
      'target-not-member', 'lobby-only taker');
    assert.equal(backend.read(ROOT_PATH).hostPlayerId, 'p_host');
  });
});
