'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const worker = read('workers/room-auth/src/index.js');
const security = read('js/room-security.js');
const net = read('js/net.js');
const rules = read('FIRESTORE-RULES-v10.11.7-COMPLETE.rules');

assert.match(worker, /function validateClientSessionId[\s\S]*SESSION_ID_INVALID/);
assert.match(worker, /async function claimClientSession[\s\S]*activeSessions[\s\S]*rootSnap\.updateTime/);
assert.match(worker, /async function assertCurrentClientSession[\s\S]*SESSION_SUPERSEDED/);
assert.match(worker, /sessionProtectedRoutes[\s\S]*assertCurrentClientSession/);
assert.match(worker, /route === '\/v1\/seat\/activate'[\s\S]*claimClientSession/);
assert.match(worker, /async function requireProjectConfig\(env\)[\s\S]*FIRESTORE_EMULATOR_HOST[\s\S]*!env\.FIREBASE_SERVICE_ACCOUNT/,
  'Emulator may use its owner token, but production must still require the service-account secret');
assert.match(security, /PAGE_SESSION_ID[\s\S]*sessionId: PAGE_SESSION_ID/);
assert.match(security, /SESSION_SUPERSEDED[\s\S]*Net\.demoteToSpectator/);
assert.match(net, /demoteToSpectator\(reason\)[\s\S]*demoteCurrentSessionToSpectator[\s\S]*session-spectator-failed/);
assert.match(security, /demoteCurrentSessionToSpectator[\s\S]*spectatorOnly: true/);

// Preserve the v10.11.78 anti-false-downgrade rule: public roster is a retry
// hint only and never independently grants trusted seat authority.
assert.match(security, /function hasOwnPublicHumanSeat\(roomData, uid\)/);
assert.match(security, /console\.error\('\[room-security\] observer fallback blocked', \{[\s\S]*code: String\(retryError && retryError\.code \|\| 'SEAT_RESTORE_DENIED'\)/,
  'the still-present human seat guard must fail closed and emit only a denial code');
assert.match(security, /previousGameId === activeGameId && nextGameId !== activeGameId[\s\S]*STALE_AUTHORITY_GAME_SNAPSHOT/,
  'a delayed Root snapshot for another game must not overwrite the server-verified active-game authority cache');
const afterJoinStart = security.indexOf('async afterJoin(room, options = {}) {');
const afterJoinEnd = security.indexOf('registerOwnSeat,', afterJoinStart);
const afterJoin = security.slice(afterJoinStart, afterJoinEnd);
const preRegisterRefreshAt = afterJoin.indexOf('await refreshOwnSeatAuthorization(room, 6, true);');
const registerSeatAt = afterJoin.indexOf('await registerOwnSeat(room);', preRegisterRefreshAt);
const postRegisterRefreshAt = afterJoin.indexOf('authority = await refreshOwnSeatAuthorization(room, 6, true);', registerSeatAt);
assert(preRegisterRefreshAt >= 0 && registerSeatAt > preRegisterRefreshAt &&
  postRegisterRefreshAt > registerSeatAt,
  'afterJoin must verify Root before Seat/UID reads and again after Worker registration completes');
assert.match(security, /const latestRoot = authority \|\| \{\};[\s\S]*if \(!authority \|\| !ownPlayer \|\| !rootGameMatchesRoom \|\|/,
  'the final afterJoin gate must use the server-refreshed Root object, not a potentially stale listener cache');
assert.match(security, /watchAuthority\(room\);[\s\S]*authorityCache\.set\(docId\(room\.roomId\), authority\);[\s\S]*watchOwnBinding\(room\);/,
  'afterJoin must restore the server-verified Root after attaching its listener');
assert.match(security, /const joinPlayerId = String\(Net\.myId \|\| ''\);[\s\S]*const isJoinSessionCurrent = \(\) =>[\s\S]*if \(!isJoinSessionCurrent\(\)\) return true;/,
  'an async afterJoin flow must stop if session fencing changes its player identity or UID mid-flight');
assert.doesNotMatch(security, /UID-matched human seat remains in room; observer fallback blocked/,
  'session fencing diagnostics must not leak the old identity-bearing message');
assert.match(rules, /allow create, update, delete: if false/);
console.log('PASS v10.11.79 Worker session lease, superseded-tab demotion and v10.11.78 guard regression.');
