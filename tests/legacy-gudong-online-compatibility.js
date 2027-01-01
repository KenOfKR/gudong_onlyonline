'use strict';

// Static cross-version contract checks. Runtime authorization is exercised by
// tests/firestore-rules-v10.11.7-emulator.js; this file verifies that the
// checked-in shared Rules keep the two client namespaces and security gates.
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
function hasFunction(source, name) {
  return new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{').test(source);
}

assert.match(rules, /match \/GudongOnlineGame\/\{roomId\}/,
  'shared Rules must match the GudongOnlineGame collection');
const roomRules = section(rules, 'match /GudongOnlineGame/{roomId} {', 'match /GudongDatabase/{docId}');

// Check every helper declaration independent of whether it takes parameters.
for (const helper of [
  'roomSecurityExists', 'roomServerFieldsUnchanged', 'isLegacyRoomDocumentId',
  'legacyRoomCodeMatches', 'isLegacyRootlessRoom', 'isLegacyRoomCreate',
  'isNewV9RoomCreate', 'isLegacyRootlessRoomUpdate', 'isLeavingWaitingLobby',
  'isStartingGameplay', 'hasValidWorkerStartPermit'
]) {
  assert.equal(hasFunction(roomRules, helper), true,
    'shared Rules must define helper ' + helper);
}

// Legacy namespace: room_<4 digits>, plus the historic 8888 active_room alias.
assert.match(roomRules, /roomId\.matches\('\^room_\[0-9\]\{4\}\$'\)/,
  'legacy room document IDs must be limited to room_<four digits>');
assert.match(roomRules, /roomId\s*==\s*'active_room'/,
  'legacy room code 8888 must retain active_room');
assert.match(roomRules, /data\.get\('roomId',\s*''\)\s*==\s*'8888'/,
  'active_room must be bound specifically to legacy room code 8888');
assert.match(roomRules, /!roomSecurityExists\(\)/,
  'legacy exception must be restricted to documents without a Trusted Root');
assert.match(roomRules, /request\.resource\.data\.get\('status',\s*''\)\s*==\s*'waiting'/,
  'legacy creation must begin in waiting state');
assert.match(roomRules, /request\.resource\.data\.get\('players',\s*\[\]\)\s+is\s+list/,
  'legacy creation must require a players list');

// New namespace must remain separate from the root-less legacy exception.
assert.match(roomRules, /roomId\.matches\('\^v9_room_\[0-9\]\{4\}\$'\)/,
  'new client must retain v9_room_<four digits>');
assert.match(roomRules, /roomId\s*==\s*'v9_room_'\s*\+\s*request\.resource\.data\.get\('roomId'/,
  'new v9 document ID must agree with roomId');

// Check actual top-level create/update authorization expressions.
const createRule = section(roomRules, 'allow create:', 'allow update:');
const updateRule = section(roomRules, 'allow update:', 'allow delete:');
const serverFieldsGuard = section(
  roomRules, 'function roomServerFieldsUnchanged() {', 'function isLegacyRoomDocumentId() {'
);
assert.match(createRule, /request\.auth\s*!=\s*null/,
  'both clients must require authenticated (including anonymous Auth) users');
assert.match(createRule, /!trustedRootForceClosed\(\)/,
  'create must continue honoring trusted Root forced-close state');
assert.match(createRule, /isLegacyRoomCreate\(\)\s*\|\|\s*isNewV9RoomCreate\(\)/,
  'create must explicitly route legacy and v9 room IDs to separate predicates');
for (const field of ['lastActivityAt', 'forcedClosed', 'forceClosedAt', 'forceCloseReason']) {
  assert(createRule.includes("'" + field + "'"),
    'create must reserve server-owned field ' + field);
  assert(serverFieldsGuard.includes("'" + field + "'"),
    'shared update guard must reserve server-owned field ' + field);
}
assert.match(updateRule, /roomServerFieldsUnchanged\(\)/,
  'all room updates must protect Worker-owned lifecycle fields');
assert.match(roomRules, /function isLegacyRootlessRoomDocument\(\)/,
  'legacy private documents must be tied to the root-less parent room');
assert.match(roomRules, /function isLegacyPrivateWrite\(\)/,
  'legacy role documents and _roleHistory must use the original hostAuthUid/getAfter write contract');
assert.match(roomRules, /function isLegacyPrivateRead\(\)/,
  'legacy players must be able to read only their own private role and waiting-stage history');
assert.match(updateRule, /isLegacyRootlessRoomUpdate\(\)/,
  'authenticated root-less legacy clients must retain the original full room-state write contract');
assert.match(roomRules, /function isLegacyRootlessRoomUpdate\(\)/,
  'legacy root writes must remain limited to root-less legacy document IDs');
assert.match(roomRules, /legacyRoomCodeMatches\(request\.resource\.data\)/,
  'legacy root updates must preserve the room-code/document-ID binding');
assert.match(roomRules, /afterRoom\.get\('hostAuthUid',\s*''\) == request\.auth\.uid/,
  'legacy private role transaction must authorize the original host through getAfter');
assert.equal((updateRule.match(/allow update:/g) || []).length, 1,
  'room lifecycle updates must use one short-circuit dispatch to stay within the Rules expression budget');
assert.match(updateRule, /isVotingLifecycleUpdate\(\)\s*\?\s*\(/,
  'voting lifecycle updates must short-circuit directly to sealed-round authorization');
assert.match(updateRule, /\(isLeavingWaitingLobby\(\)\s*\|\|\s*isStartingGameplay\(\)\)\s*\?\s*hasValidWorkerStartPermit\(\)/,
  'only leaving-lobby or new-game transitions may evaluate the Worker permit'); 
assert.match(updateRule, /hasValidWorkerStartPermit\(\)/,
  'v9 and other non-legacy transitions must retain the Worker permit gate');
assert.match(roomRules, /request\.resource\.data\.get\('status',\s*''\)\s*==\s*'playing'/,
  'Worker permit predicate must bind the requested state to playing');

// Old fixture must reflect the legacy client contract and not masquerade as v9.
assert.equal(fixture.roomId, '4746');
assert.equal(fixture.status, 'waiting');
assert.equal(fixture.gameState, 'ready');
assert.ok(Array.isArray(fixture.players) && fixture.players.length > 0);
assert.ok(Number.isFinite(fixture.lastActivityTime) && fixture.lastActivityTime > 0);
for (const field of ['playerIds', 'playerAuth', 'lobbyPlayers', 'rev',
  'lastActivityAt', 'forcedClosed']) {
  assert.equal(Object.prototype.hasOwnProperty.call(fixture, field), false,
    'legacy fixture must remain root-less and use the old schema: ' + field);
}
const joinPatch = {
  players: fixture.players.concat([{
    id: 'p_legacy_joiner', name: 'legacy-joiner', authUid: 'legacy-joiner-uid',
    seatIndex: 1, readyToStart: false
  }]),
  lastActivityTime: fixture.lastActivityTime + 1000
};
assert.deepEqual(Object.keys(joinPatch).sort(), ['lastActivityTime', 'players']);
assert.equal(fixture.status, 'waiting',
  'legacy join operation must be a waiting-to-waiting update');

console.log('PASS legacy gudong_online v10.11.7 Rules contract: root-less authenticated room writes and hostAuthUid private-role transactions remain isolated from v9 Worker start authorization');
