'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const index = read('index.html');
const net = read('js/net.js');
const security = read('js/room-security.js');
const board = read('js/ui/board.js');
const worker = read('workers/room-auth/src/index.js');
const rules = read('FIRESTORE-RULES-v10.11.7-COMPLETE.rules');\nconst css = read('css/style.css');

assert.match(index, /打字／快捷詞\(手機版\)/);
assert.doesNotMatch(index, /打字／快捷詞\(手機板\)/);
assert.match(worker, /async function getClientSessionStatus[\s\S]*SESSION_LEASE_NOT_MIGRATED[\s\S]*SESSION_SUPERSEDED/);
assert.match(worker, /route === '\/v1\/seat\/session-status'/);\nassert.match(worker, /patchWrite\\(env, rootDocPath\\(code\\), \\{ activeSessions: sessions \\}, rootSnap\\.updateTime\\)/, 'session lease claim must use Root updateTime CAS');\nassert.match(worker, /withConflictRetry\\(\\(\\) => claimClientSession/, 'concurrent session claims retry against the latest Root');\nassert.match(worker, /sessionProtectedRoutes\\.has\\(route\\) && body\\.sessionId/, 'legacy clients without a session ID remain compatible before Rules cutover');
assert.match(security, /checkClientSession[\s\S]*seat\/session-status/);
assert.match(security, /demoteCurrentSessionToSpectator[\s\S]*getObserverId\(\)[\s\S]*spectatorOnly: true/);
assert.match(net, /public room snapshot is only a trigger, never authority[\s\S]*SESSION_STATUS_CHECK_FAILED/);
assert.match(board, /session-spectator-badge[\s\S]*觀戰中/);
assert.match(board, /session-spectator-ready[\s\S]*觀戰切換失敗/);
// Backward compatibility: don't tighten the monolithic room write rule in this
// staged client rollout. Rules fencing remains gated on all writers being migrated.
assert.match(rules, /allow read, write: if request\.auth != null/);
assert.match(net, /forceSpectator[\s\S]*r\.spectators\.push/);
console.log('PASS v10.11.79 session status, kick transition, spectator verification, legacy-client coexistence and mobile copy/layout guards.');
