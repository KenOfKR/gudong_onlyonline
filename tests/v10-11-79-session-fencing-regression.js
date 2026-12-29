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
assert.match(security, /PAGE_SESSION_ID[\s\S]*sessionId: PAGE_SESSION_ID/);
assert.match(security, /SESSION_SUPERSEDED[\s\S]*Net\.demoteToSpectator/);
assert.match(net, /demoteToSpectator\(reason\)[\s\S]*demoteCurrentSessionToSpectator[\s\S]*session-spectator-failed/);\nassert.match(security, /demoteCurrentSessionToSpectator[\s\S]*spectatorOnly: true/);

// Preserve the v10.11.78 anti-false-downgrade rule: a public roster is only a
// retry/fail-closed hint and never independently grants trusted seat authority.
assert.match(security, /function hasOwnPublicHumanSeat\(roomData, uid\)/);
assert.match(security, /UID-matched human seat remains in room; observer fallback blocked/);
assert.match(rules, /allow create, update, delete: if false/);
console.log('PASS v10.11.79 Worker session lease, superseded-tab demotion and v10.11.78 guard regression.');
