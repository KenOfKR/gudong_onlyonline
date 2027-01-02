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
const helperStart = security.indexOf('  function startPermitRosterProjection(room) {');
const helperEnd = security.indexOf('  function bindingData(room, playerId, uid) {', helperStart);
assert(helperStart >= 0 && helperEnd > helperStart,
  'trusted seat audit helpers must remain in a separately testable pure section');
const helperSource = security.slice(helperStart, helperEnd);
const sandbox = {};
vm.runInNewContext(
  helperSource +
  '\nthis.startPermitRosterProjection = startPermitRosterProjection;' +
  '\nthis.isStartPermitRosterMatch = isStartPermitRosterMatch;' +
  '\nthis.auditSeatAuthorization = auditSeatAuthorization;' +
  '\nthis.isSameStartRoster = isSameStartRoster;',
  sandbox
);
const startPermitRosterProjection = sandbox.startPermitRosterProjection;
const isStartPermitRosterMatch = sandbox.isStartPermitRosterMatch;
const auditSeatAuthorization = sandbox.auditSeatAuthorization;
const isSameStartRoster = sandbox.isSameStartRoster;

function makeRoom() {
  const players = Array.from({ length: 8 }, (_, index) => ({
    id: 'player-' + (index + 1),
    name: '真人玩家' + (index + 1),
    isBot: false,
    seatStatus: 'active',
    seatIndex: index,
    authUid: 'firebase-uid-' + (index + 1)
  }));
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
  assert.strictEqual(result.ok, true, 'a stable roster of eight active human seats and zero bots must pass');
  assert.strictEqual(result.roster.length, 8, 'the online start roster must contain exactly eight authorized humans');

  // Reproduce room 4663: Worker stores playerAuth/lobbyPlayers as object arrays.
  // The old frontend compared positional tuple arrays, so a valid 8-human permit
  // was rejected even though every UID and seat binding was stable.
  const clientProjection = startPermitRosterProjection(room);
  const workerStart = worker.indexOf('function publicLobbyPlayer(player) {');
  const workerEnd = worker.indexOf('function startEligibility(room, root, uid) {', workerStart);
  assert(workerStart >= 0 && workerEnd > workerStart, 'Worker start roster projection must remain testable');
  const workerSandbox = {};
  vm.runInNewContext(
    worker.slice(workerStart, workerEnd) + '\nthis.workerStartRosterProjection = startRosterProjection;',
    workerSandbox
  );
  const workerProjection = workerSandbox.workerStartRosterProjection(room);
  assert.strictEqual(JSON.stringify(clientProjection), JSON.stringify(workerProjection),
    'client and Worker must serialize the same eight-human start permit projection');
  // Legacy Room payloads can omit isBot for human players. Worker start
  // eligibility treats only literal true as a Bot; the permit projection must
  // therefore emit explicit false to satisfy the deliberately strict Rules.
  const legacyRoom = {
    ...room,
    players: room.players.map(({ isBot, ...player }) => player)
  };
  const legacyProjection = workerSandbox.workerStartRosterProjection(legacyRoom);
  assert.strictEqual(legacyProjection.lobbyPlayers.length, 8);
  assert.ok(legacyProjection.lobbyPlayers.every(player => player.isBot === false),
    'legacy human seats without isBot must be serialized as explicit false');
  assert.strictEqual(clientProjection.playerIds.length, 8, 'permit must contain all eight player IDs');
  assert.strictEqual(clientProjection.playerAuth.length, 8, 'permit must contain all eight UID bindings');
  assert.strictEqual(clientProjection.lobbyPlayers.length, 8, 'permit must contain all eight public seat projections');
  const permit = {
    schema: 1,
    roomId: room.roomId,
    roomRev: 41,
    playerIds: workerProjection.playerIds,
    playerAuth: workerProjection.playerAuth,
    lobbyPlayers: workerProjection.lobbyPlayers
  };
  room.rev = 41;
  assert.strictEqual(isStartPermitRosterMatch(room, permit), true,
    'an unchanged eight-human roster must match the Worker permit');
  room.rev = 42;
  assert.strictEqual(isStartPermitRosterMatch(room, permit), true,
    'an unrelated room revision (for example observer heartbeat) must not invalidate a stable roster permit');
  room.players[4].authUid = 'changed-after-permit';
  assert.strictEqual(isStartPermitRosterMatch(room, permit), false,
    'a real UID/roster change must still invalidate the permit');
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
  assert.strictEqual(auditSeatAuthorization(room, authority).ok, false,
    'online rooms may never start with Bot-only seats, even when the trusted Root has no active human seats');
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
assert(net.includes("options.requireTrustedSeatAuthorization === true && !db") &&
  net.includes('Firebase 尚未連線'),
  'an online start must fail closed with a visible warning when Firestore is unavailable');
assert(transactionGate.includes('await tx.get(trustedRootRef)'),
  'the trusted Root must be read by the same Firestore transaction as the room');
assert(transactionGate.includes('security.auditSeatAuthorization(base, authority)'),
  'the transaction must verify every human against the trusted Root');
assert(transactionGate.includes('security.isPreflightCurrent(base, options.seatAuthorizationPreflight)'),
  'the transaction must reject roster changes since the preflight');
assert(transactionGate.includes('security.isStartPermitRosterMatch(base, permit)'),
  'the transaction must compare the Worker permit using the canonical roster-only seal');
assert(!transactionGate.includes('Number(permit.roomRev) === Number(base.rev || 0)'),
  'unrelated room revision changes must not invalidate a stable roster permit');
assert(transactionGate.includes('playerAuth.map(item => item.uid)'),
  'the eight-human uniqueness check must count UID fields in the canonical object projection');
assert(transactionGate.includes('開局授權檢查未通過：'),
  'a rejected start authorization must always publish a visible reason');
assert(net.includes("failureCode = 'START_PREFLIGHT_ROSTER_CHANGED'") &&
  net.includes("failureCode = 'START_PERMIT_ROSTER_MISMATCH'") &&
  net.includes("code: failureCode") &&
  net.includes("GD.bus.emit('startfailure', failure)"),
  'start authorization failures must expose structured reason codes separately from toast text');
assert(net.includes("code: 'START_TRANSACTION_CONDITION_FAILED'"),
  'a rejected start mutator must expose a structured non-retryable reason');
assert(!transactionGate.includes('permit.roomRev') &&
  !transactionGate.includes('Number(base.rev || 0) === Number(permit.roomRev)'),
  'start authorization must not use room revision as a permit condition');
const trustedReadIndex = net.indexOf('await tx.get(trustedRootRef)', transactionStart);
const startMutatorIndex = net.indexOf('const draft = clone(base);', transactionStart);
assert(trustedReadIndex >= 0 && startMutatorIndex > trustedReadIndex,
  'trusted authorization must be checked before the start mutator can run');

// All waiting-room start paths must obtain a fresh Worker permit before
// verifying that the transaction still contains precisely the checked roster.
for (const relativePath of [
  'js/ui/home.js',
  'js/ui/console.js'
]) {
  const source = read(relativePath);
  assert(source.includes('preflightStart('), relativePath + ' must run the trusted seat preflight');
  assert(source.includes('isPreflightCurrent('), relativePath + ' must re-check the roster in Net.act');
  assert(source.includes('authorizeStart('), relativePath + ' must obtain the Worker start permit before the transaction');
}

// Firestore Rules must enforce the same roster-only permit seal. A full room
// revision comparison incorrectly rejects stable rosters after observer heartbeats.
const rules = read('FIRESTORE-RULES-v10.11.17-COMPLETE.rules');
const rulesStart = rules.indexOf('function hasValidWorkerStartPermit()');
const rulesEnd = rules.indexOf('allow read:', rulesStart);
assert(rulesStart >= 0 && rulesEnd > rulesStart, 'Firestore start-permit Rules function must exist');
const startRules = rules.slice(rulesStart, rulesEnd);
assert(startRules.includes("let bindings = authority.get('activeBindings', {})"),
  'start permit must verify that the trusted active seat binding projection is a map');
assert(startRules.includes("bindings.get(resource.data.hostId, '') == request.auth.uid"),
  'the current host UID must resolve to the current hostPlayerId in canonical Root bindings');
assert(!startRules.includes('activeUids'),
  'start authorization must not reject a valid successor because a denormalized activeUids index is stale');
assert(startRules.includes("permit.get('priorGameId', '') == normalizedCurrentGameId") &&
  startRules.includes("let normalizedCurrentGameId = currentGameId == null ? '' : currentGameId"),
  'a start permit must be bound to the normalized Room gameId it was issued against');
assert(worker.includes("priorGameId: String(room.gameId || '')"),
  'Worker start authorization must stamp the prior Room gameId into its permit');
assert(worker.includes("generation: String(rootGeneration(root) || '')"),
  'Worker start authorization must stamp the current Root generation into its permit');
assert(startRules.includes("permit.get('generation', '') == authority.get('generation', '')"),
  'Firestore Rules must reject permits issued under an older room generation');
const transferStart = worker.indexOf('async function transferAuthority(');
const transferEnd = worker.indexOf('async function rejectAuthorityTransfer(', transferStart);
assert(transferStart >= 0 && transferEnd > transferStart &&
  worker.slice(transferStart, transferEnd).includes('activeUids: activeUidList(root.activeBindings)'),
  'host succession must refresh the denormalized activeUids projection from canonical activeBindings in the same Root commit');
assert(!startRules.includes("permit.get('roomRev', -1) == resource.data.get('rev', 0)"),
  'Firestore Rules must not invalidate the permit on unrelated room revision changes');
assert(!startRules.includes("permit.get('roomRev', -1) == resource.data.get('rev', 0)") &&
  startRules.includes("request.resource.data.get('roomId', '') == resource.data.get('roomId', '')") &&
  startRules.includes("request.resource.data.get('playerIds', []) == ids") &&
  startRules.includes("request.resource.data.get('playerAuth', []) == permit.get('playerAuth', [])") &&
  startRules.includes("lobbyRosterMatches(request.resource.data.get('lobbyPlayers', []), ids)") &&
  /function lobbySeatMatches\([\s\S]*?seat\.get\('isBot', true\) == false/.test(rules) &&
  /function lobbySeatMatches\([\s\S]*?seat\.get\('seatStatus', ''\) == 'active'/.test(rules) &&
  /function lobbySeatMatches\([\s\S]*?seat\.get\('seatIndex', -1\) == seatIndex/.test(rules),
  'Firestore Rules must validate the proposed eight-seat identity/status/index roster with bounded field checks');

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

console.log('PASS seat-start-gate regression: eight-human Worker/client permit projection, unrelated room revision drift, true roster-change rejection, UID conflicts, start paths, Firestore Rules roster seal, Worker cross-room checks');
