'use strict';

// Cross-version contract test for the legacy gudong_online Pages client.
// The legacy client stores rooms at GudongOnlineGame/room_<4-digit-code>,
// creates a waiting document with { roomId, status, gameState, lastActivityTime,
// players, ... }, and joins by updating players + lastActivityTime while
// keeping status === 'waiting'. It has no GudongRoomSecurity Root or Worker
// start permit. These are open/join compatibility checks only; legacy game
// start is not authorized by the new Worker permit contract.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const rules = fs.readFileSync(path.join(root, 'FIRESTORE-RULES-v10.11.17-COMPLETE.rules'), 'utf8');
const fixture = JSON.parse(fs.readFileSync(
  path.join(root, 'tests/fixtures/gudong-online-legacy-room.json'), 'utf8'
));

function section(source, start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + start.length);
  assert(a >= 0 && b > a, 'missing Rules section: ' + start);
  return source.slice(a, b);
}

assert.match(rules, /match \/GudongOnlineGame\/\{roomId\}/,
  'shared Rules must continue matching the legacy GudongOnlineGame room collection');

const roomRules = section(rules, 'match /GudongOnlineGame/{roomId} {', 'match /GudongDatabase/{docId}');
for (const helper of ['isLegacyRoomDocumentId', 'legacyRoomCodeMatches',
  'isLegacyRootlessRoom', 'isLegacyRoomCreate', 'isNewV9RoomCreate',
  'isLegacyWaitingRoomJoin']) {
  assert(roomRules.includes('function ' + helper + '()') ||
    roomRules.includes('function ' + helper + '(data)'),
    'shared Rules must explicitly define compatibility helper ' + helper);
}
assert(roomRules.includes("roomId == 'active_room'"),
  'legacy room code 8888 must retain its active_room document path');
assert(roomRules.includes("!roomSecurityExists()"),
  'legacy compatibility must be limited to documents without a Trusted Root');
assert(roomRules.includes("roomId.matches('^v9_room_[0-9]{4}$')"),
  'new v9 room creation must remain a separate supported path');
const createRule = section(roomRules, 'allow create:', 'allow update:');
const updateRule = section(roomRules, 'allow update:', 'allow delete:');

assert(createRule.includes('request.auth != null'),
  'legacy room creation must remain available to authenticated (including anonymous) clients');
assert(createRule.includes('!trustedRootForceClosed()'),
  'legacy room creation must remain allowed when no trusted Root exists');
assert(createRule.includes("request.resource.data.keys().hasAny(["),
  'room creation must reject only server-owned lifecycle fields, not legacy room fields');
for (const field of ['lastActivityAt', 'forcedClosed', 'forceClosedAt', 'forceCloseReason']) {
  assert(createRule.includes("'" + field + "'"),
    'create guard must explicitly reserve server-owned field ' + field);
}
for (const legacyField of ['roomId', 'status', 'gameState', 'lastActivityTime', 'players']) {
  assert(!createRule.includes("'" + legacyField + "'"),
    'legacy room field must not be blocked by the create guard: ' + legacyField);
}

assert(updateRule.includes('request.auth != null'),
  'legacy waiting-room join writes must remain authenticated');
assert(updateRule.includes('roomServerFieldsUnchanged()'),
  'legacy join writes must still protect Worker-owned lifecycle fields');
assert(updateRule.includes('!(isLeavingWaitingLobby() || isStartingGameplay()) || hasValidWorkerStartPermit()'),
  'the Worker permit must be required only for leaving the waiting lobby or entering gameplay');

const legacyWaitingUpdate = {
  players: fixture.players.concat([{
    id: 'p_legacy_joiner',
    name: 'legacy-joiner',
    authUid: 'legacy-joiner-uid',
    seatIndex: 1,
    readyToStart: false
  }]),
  lastActivityTime: fixture.lastActivityTime + 1000
};
const changedKeys = Object.keys(legacyWaitingUpdate);
const serverOwnedKeys = new Set(['lastActivityAt', 'forcedClosed', 'forceClosedAt', 'forceCloseReason']);
const serverFieldsUnchanged = changedKeys.every(key => !serverOwnedKeys.has(key));
const remainsWaiting = fixture.status === 'waiting';
const startsGameplay = Object.prototype.hasOwnProperty.call(legacyWaitingUpdate, 'status') &&
  legacyWaitingUpdate.status === 'playing';
const leavesWaiting = Object.prototype.hasOwnProperty.call(legacyWaitingUpdate, 'status') &&
  legacyWaitingUpdate.status !== 'waiting';

assert.equal(fixture.status, 'waiting');
assert.equal(fixture.gameState, 'ready');
assert.equal(fixture.players.length, 1);
assert.equal(fixture.lastActivityTime > 0, true);
assert.equal(serverFieldsUnchanged, true,
  'legacy join patch must not touch Worker-owned lastActivityAt/force-close fields');
assert.equal(remainsWaiting, true);
assert.equal(leavesWaiting || startsGameplay, false,
  'legacy waiting-to-waiting join must not require a Worker start permit');

// Guard the fixture against accidentally drifting into the new v10.11.73
// roster/Root schema. The old app intentionally has no trusted seat projection.
for (const field of ['playerIds', 'playerAuth', 'lobbyPlayers', 'rev', 'lastActivityAt', 'forcedClosed']) {
  assert.equal(Object.prototype.hasOwnProperty.call(fixture, field), false,
    'legacy fixture must remain Root-less and use the old room schema: ' + field);
}

console.log('PASS legacy gudong_online compatibility: authenticated room create + waiting-room join remain allowed under shared Rules without Worker Root/startPermit');
)"),
  'new v9 room creation must remain a separate supported path');
const createRule = section(roomRules, 'allow create:', 'allow update:');
const updateRule = section(roomRules, 'allow update:', 'allow delete:');

assert(createRule.includes('request.auth != null'),
  'legacy room creation must remain available to authenticated (including anonymous) clients');
assert(createRule.includes('!trustedRootForceClosed()'),
  'legacy room creation must remain allowed when no trusted Root exists');
assert(createRule.includes("request.resource.data.keys().hasAny(["),
  'room creation must reject only server-owned lifecycle fields, not legacy room fields');
for (const field of ['lastActivityAt', 'forcedClosed', 'forceClosedAt', 'forceCloseReason']) {
  assert(createRule.includes("'" + field + "'"),
    'create guard must explicitly reserve server-owned field ' + field);
}
for (const legacyField of ['roomId', 'status', 'gameState', 'lastActivityTime', 'players']) {
  assert(!createRule.includes("'" + legacyField + "'"),
    'legacy room field must not be blocked by the create guard: ' + legacyField);
}

assert(updateRule.includes('request.auth != null'),
  'legacy waiting-room join writes must remain authenticated');
assert(updateRule.includes('roomServerFieldsUnchanged()'),
  'legacy join writes must still protect Worker-owned lifecycle fields');
assert(updateRule.includes('!(isLeavingWaitingLobby() || isStartingGameplay()) || hasValidWorkerStartPermit()'),
  'the Worker permit must be required only for leaving the waiting lobby or entering gameplay');

const legacyWaitingUpdate = {
  players: fixture.players.concat([{
    id: 'p_legacy_joiner',
    name: 'legacy-joiner',
    authUid: 'legacy-joiner-uid',
    seatIndex: 1,
    readyToStart: false
  }]),
  lastActivityTime: fixture.lastActivityTime + 1000
};
const changedKeys = Object.keys(legacyWaitingUpdate);
const serverOwnedKeys = new Set(['lastActivityAt', 'forcedClosed', 'forceClosedAt', 'forceCloseReason']);
const serverFieldsUnchanged = changedKeys.every(key => !serverOwnedKeys.has(key));
const remainsWaiting = fixture.status === 'waiting';
const startsGameplay = Object.prototype.hasOwnProperty.call(legacyWaitingUpdate, 'status') &&
  legacyWaitingUpdate.status === 'playing';
const leavesWaiting = Object.prototype.hasOwnProperty.call(legacyWaitingUpdate, 'status') &&
  legacyWaitingUpdate.status !== 'waiting';

assert.equal(fixture.status, 'waiting');
assert.equal(fixture.gameState, 'ready');
assert.equal(fixture.players.length, 1);
assert.equal(fixture.lastActivityTime > 0, true);
assert.equal(serverFieldsUnchanged, true,
  'legacy join patch must not touch Worker-owned lastActivityAt/force-close fields');
assert.equal(remainsWaiting, true);
assert.equal(leavesWaiting || startsGameplay, false,
  'legacy waiting-to-waiting join must not require a Worker start permit');

// Guard the fixture against accidentally drifting into the new v10.11.73
// roster/Root schema. The old app intentionally has no trusted seat projection.
for (const field of ['playerIds', 'playerAuth', 'lobbyPlayers', 'rev', 'lastActivityAt', 'forcedClosed']) {
  assert.equal(Object.prototype.hasOwnProperty.call(fixture, field), false,
    'legacy fixture must remain Root-less and use the old room schema: ' + field);
}

console.log('PASS legacy gudong_online compatibility: authenticated room create + waiting-room join remain allowed under shared Rules without Worker Root/startPermit');
