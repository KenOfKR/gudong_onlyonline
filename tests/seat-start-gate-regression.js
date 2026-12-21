'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const security = fs.readFileSync(path.join(root, 'js/room-security.js'), 'utf8');
const net = fs.readFileSync(path.join(root, 'js/net.js'), 'utf8');
const worker = fs.readFileSync(path.join(root, 'workers/room-auth/src/index.js'), 'utf8');

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

// Regression proof for the original P0: the doubled escape rejects ordinary
// four-digit room IDs, while the corrected pattern accepts them.
assert.strictEqual(/^\\d{4}$/.test('1234'), false,
  'the old double-escaped regex must reject a normal room ID');
assert.strictEqual(/^\\d{4}$/.test('\\dddd'), true,
  'the old regex must be demonstrated to match a literal backslash plus four d characters');
assert.strictEqual(/^\d{4}$/.test('1234'), true,
  'the corrected regex must accept a normal four-digit room ID');
assert(security.includes("if (!room || !/^\\d{4}$/.test(String(room.roomId || '')))"),
  'activateOwnSeat must retain the corrected four-digit room ID guard');

// Run the production pure audit helpers directly, without mocking Firestore.
const helperStart = security.indexOf('  function getHumanSeatRoster(room) {');
const helperEnd = security.indexOf('  function bindingData(room, playerId, uid) {', helperStart);
assert(helperStart >= 0 && helperEnd > helperStart,
  'trusted seat audit helpers must remain in a separately testable pure section');
const helperSource = security.slice(helperStart, helperEnd);
const sandbox = {};
vm.runInNewContext(
  helperSource +
  '\nthis.auditSeatAuthorization = auditSeatAuthorization;' +
  '\nthis.isSameStartRoster = isSameStartRoster;',
  sandbox
);
const auditSeatAuthorization = sandbox.auditSeatAuthorization;
const isSameStartRoster = sandbox.isSameStartRoster;

function makeRoom() {
  const players = Array.from({ length: 5 }, (_, index) => ({
    id: 'player-' + (index + 1),
    name: '真人玩家' + (index + 1),
    isBot: false,
    authUid: 'firebase-uid-' + (index + 1)
  }));
  players.push(
    { id: 'bot-1', name: '電腦一', isBot: true },
    { id: 'bot-2', name: '電腦二', isBot: true },
    { id: 'bot-3', name: '電腦三', isBot: true }
  );
  const room = {
    roomId: '1234',
    gameId: '',
    mode: 'online',
    status: 'waiting',
    players,
    playerAuth: players.filter(player => !player.isBot)
      .map(player => ({ id: player.id, uid: player.authUid }))
  };
  const activePlayerIds = players.filter(player => !player.isBot).map(player => player.id);
  const activeBindings = Object.fromEntries(players.filter(player => !player.isBot)
    .map(player => [player.id, player.authUid]));
  const authority = {
    schema: 2,
    roomId: room.roomId,
    gameId: '',
    activePlayerIds,
    activeBindings
  };
  return { room, authority };
}

{
  const { room, authority } = makeRoom();
  const result = auditSeatAuthorization(room, authority);
  assert.strictEqual(result.ok, true, 'all five active human seats plus three bots should pass');
  assert.strictEqual(result.roster.length, 5, 'bots must not be included in the human authorization roster');
}

{
  const { room, authority } = makeRoom();
  room.players[0].name = room.players[1].name;
  room.playerAuth[0] = { id: room.players[0].id, uid: room.players[0].authUid };
  assert.strictEqual(auditSeatAuthorization(room, authority).ok, true,
    'same display names with different UIDs must remain separate human identities');
}

{
  const { room, authority } = makeRoom();
  authority.activePlayerIds = authority.activePlayerIds.filter(id => id !== 'player-3');
  delete authority.activeBindings['player-3'];
  const result = auditSeatAuthorization(room, authority);
  assert.strictEqual(result.ok, false, 'a human missing from activePlayerIds must block the start');
  assert(result.message.includes('真人玩家3'), 'the blocked player must be identified by display name');
}

{
  const { room, authority } = makeRoom();
  authority.activeBindings['player-2'] = 'another-firebase-uid';
  const result = auditSeatAuthorization(room, authority);
  assert.strictEqual(result.ok, false, 'a mismatched trusted UID binding must block the start');
  assert(result.message.includes('真人玩家2'), 'UID mismatch must identify the affected player');
}

{
  const { room, authority } = makeRoom();
  room.players[1].authUid = room.players[0].authUid;
  room.playerAuth[1].uid = room.players[0].authUid;
  const result = auditSeatAuthorization(room, authority);
  assert.strictEqual(result.ok, false, 'two human seats cannot claim the same Firebase UID');
}

{
  const { room, authority } = makeRoom();
  room.players[0].authUid = '';
  room.playerAuth = room.playerAuth.filter(binding => binding.id !== 'player-1');
  const result = auditSeatAuthorization(room, authority);
  assert.strictEqual(result.ok, false, 'a human seat without a resolvable Firebase UID must block the start');
  assert(result.message.includes('真人玩家1'), 'missing UID must identify the affected player');
}

{
  const { room, authority } = makeRoom();
  room.playerAuth[0].uid = 'different-uid';
  const result = auditSeatAuthorization(room, authority);
  assert.strictEqual(result.ok, false, 'the encrypted player UID and public playerAuth index must agree');
}

{
  const { room, authority } = makeRoom();
  authority.gameId = 'stale-game-id';
  assert.strictEqual(auditSeatAuthorization(room, authority).ok, false,
    'a trusted Root belonging to another game lifecycle must block the start');
}

{
  const { room, authority } = makeRoom();
  room.players = room.players.map(player => ({ ...player, isBot: true }));
  room.playerAuth = [];
  authority.activePlayerIds = [];
  authority.activeBindings = {};
  assert.strictEqual(auditSeatAuthorization(room, authority).ok, true,
    'an intentionally bot-only continuation may proceed when the trusted Root has no active human seats');
}

{
  const { room, authority } = makeRoom();
  room.players = room.players.map(player => ({ ...player, isBot: true }));
  room.playerAuth = [];
  authority.activePlayerIds = ['departed-human'];
  authority.activeBindings = { 'departed-human': 'old-uid' };
  assert.strictEqual(auditSeatAuthorization(room, authority).ok, false,
    'a bot-only room must not proceed while the trusted Root retains orphan active human bindings');
}

{
  const { room, authority } = makeRoom();
  const result = auditSeatAuthorization(room, authority);
  const preflight = {
    ok: true,
    roomId: room.roomId,
    gameId: room.gameId,
    roster: result.roster.map(player => ({
      playerId: player.playerId,
      authUid: player.authUid
    }))
  };
  assert.strictEqual(isSameStartRoster(room, preflight), true,
    'the same human UID/playerId roster must pass the transaction-time check');
  room.players[4].authUid = 'new-uid-after-preflight';
  room.playerAuth[4].uid = 'new-uid-after-preflight';
  assert.strictEqual(isSameStartRoster(room, preflight), false,
    'a human identity change after preflight must block the start transaction');
}

// The final authorization check must read the trusted Root inside the same
// Firestore transaction that writes the room start. Checking only before Net.act
// would leave a race with a concurrent Worker seat deactivation.
const transactionStart = net.indexOf('  async function run(fn, activeOverride = null, modeOverride = mode, throwFinalError = false, options = {}) {');
const transactionGateEnd = net.indexOf('            const draft = clone(base);', transactionStart);
assert(transactionStart >= 0 && transactionGateEnd > transactionStart,
  'Net.run must expose the online room transaction');
const transactionGate = net.slice(transactionStart, transactionGateEnd);
assert(transactionGate.includes('options.requireTrustedSeatAuthorization === true'),
  'online start transaction must opt into the trusted-seat gate');
assert(net.includes("options.requireTrustedSeatAuthorization === true && !db) return false"),
  'an online start must fail closed when Firestore is unavailable');
assert(transactionGate.includes('await tx.get(trustedRootRef)'),
  'the trusted Root must be read by the same Firestore transaction as the room');
assert(transactionGate.includes('security.auditSeatAuthorization(base, authority)'),
  'the transaction must verify every human against the trusted Root');
assert(transactionGate.includes('security.isPreflightCurrent(base, options.seatAuthorizationPreflight)'),
  'the transaction must reject roster changes since the preflight');
const trustedReadIndex = net.indexOf('await tx.get(trustedRootRef)', transactionStart);
const startMutatorIndex = net.indexOf('const draft = clone(base);', transactionStart);
assert(trustedReadIndex >= 0 && startMutatorIndex > trustedReadIndex,
  'trusted authorization must be checked before the start mutator can run');

// All four production start paths must run a fresh preflight and then verify
// that the transaction still contains precisely the checked human roster.
for (const relativePath of [
  'js/ui/home.js',
  'js/ui/board.js',
  'js/ui/console.js',
  'js/ui/gameover.js'
]) {
  const source = read(relativePath);
  assert(source.includes('preflightStart('), relativePath + ' must run the trusted seat preflight');
  assert(source.includes('isPreflightCurrent('), relativePath + ' must re-check the roster in Net.act');
}

// The frontend gate relies on the Worker's existing UID/Seat checks; guard
// against accidentally removing cross-room or cross-identity rejection.
const activateStart = worker.indexOf('async function activateSeat(env, token, uid, code) {');
const activateEnd = worker.indexOf('async function activateSeatWithRetry', activateStart);
assert(activateStart >= 0 && activateEnd > activateStart, 'Worker activateSeat implementation must exist');
const workerActivate = worker.slice(activateStart, activateEnd);
for (const required of [
  "String(seatSnap.data.authUid || '') !== uid",
  "String(uidSnap.data.authUid || '') !== uid",
  "String(seatSnap.data.playerId || '') !== playerId",
  "String(uidSnap.data.playerId || '') !== playerId",
  "String(seatSnap.data.roomId || '') !== code",
  "String(uidSnap.data.roomId || '') !== code",
  "!hasRoomPlayerId(room, playerId) || !isHumanPlayer(room, playerId, uid)"
]) {
  assert(workerActivate.includes(required), 'Worker must preserve activation identity check: ' + required);
}

console.log('PASS seat-start-gate regression: roomId regex, trusted all-human binding, UID conflicts, roster races, all four start paths, Worker cross-room checks');
