'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const index = read('index.html');
const net = read('js/net.js');
const security = read('js/room-security.js');
const board = read('js/ui/board.js');
const consoleUi = read('js/ui/console.js');
const worker = read('workers/room-auth/src/index.js');
const rules = read('FIRESTORE-RULES-v10.11.7-COMPLETE.rules');
const css = read('css/style.css');
const legacyStart = read('tests/online-room-regression.js');

// Same-origin windows must never share the persisted player identity.
assert.match(net, /sessionStorage\.getItem\('gudong_v10_tab_pid'\)/);
assert.match(net, /sessionStorage\.setItem\('gudong_v10_tab_pid'/);
assert.doesNotMatch(net, /localStorage\.getItem\('gudong_v9_pid'\)|localStorage\.setItem\('gudong_v9_pid'/,
  'playerId must not be stored in origin-wide localStorage');
assert.ok(net.includes('async function resolveTabAuthAppName'), 'tab-scoped Firebase app resolver must exist');
assert.ok(net.includes("new BroadcastChannel('gudong-v10-auth-tab-isolation')"), 'duplicate tabs must detect cloned sessionStorage');
assert.ok(net.includes("sessionStorage.setItem('gudong_v10_tab_pid', localPlayerId)") && net.includes('Net.myId = localPlayerId'), 'a duplicated tab must rotate both playerId and Firebase app identity');
assert.ok(net.includes('firebase.initializeApp(GD.FIREBASE_CONFIG, appName)'), 'each tab must use its own named Firebase app');
assert.ok(net.includes("localStorage.getItem('gudong_v10_primary_auth_app')"),
  'the primary Firebase app identity must survive a full browser close/reopen');
assert.match(net, /tabAuthPersistence = 'LOCAL'/,
  'the primary authenticated UID must persist across browser restarts');
assert.ok(net.includes("tabAuthPersistence = 'SESSION';") && net.includes("if (collision) {"),
  'a duplicated concurrent tab must retain isolated session-only Auth');
assert.ok(security.includes('Net.firestore()') && security.includes('Net.authService()'), 'room-security must use the same tab-scoped services');
assert.ok(board.includes("const onlineLobby = Net.mode() === 'online' || String(room.mode || '').toLowerCase() === 'online';"),
  'an online room must not show offline Bot-fill controls if the local mode flag is stale');
assert.ok(index.includes('id="typeBox"') && index.includes('打字／快捷詞'), 'speech composer must retain the quick-phrase heading');
assert.doesNotMatch(index, /打字／快捷詞\(手機板\)/);
assert.match(worker, /async function getClientSessionStatus[\s\S]*SESSION_LEASE_NOT_MIGRATED[\s\S]*SESSION_SUPERSEDED/);
assert.match(worker, /route === '\/v1\/seat\/session-status'/);
assert.match(worker, /patchWrite\(env, rootDocPath\(code\), \{ activeSessions: sessions \}, rootSnap\.updateTime\)/,
  'session lease claim must use Root updateTime compare-and-set');
assert.match(worker, /withConflictRetry\(\(\) => claimClientSession/,
  'simultaneous session claims must retry against the latest Root');
assert.match(worker, /sessionProtectedRoutes\.has\(route\) && body\.sessionId/,
  'old clients without sessionId remain accepted during Worker→Pages rollout');
assert.match(worker, /function classifyClientSessionLease[\s\S]*state: 'legacy'[\s\S]*state: 'superseded'/);
assert.match(security, /checkClientSession[\s\S]*seat\/session-status/);
const authorityWatch = security.slice(security.indexOf('function watchAuthority'), security.indexOf('function watchOwnBinding'));
assert.match(authorityWatch, /const watcherUid = nowUid\(\)/);
assert.match(authorityWatch, /existingWatcher\.__uid === watcherUid[\s\S]*existingWatcher\(\)/,
  'same-room listeners must be replaced when Firebase UID or player identity changes');
assert.match(authorityWatch, /const watcherEpoch = moduleEpoch/);
assert.match(authorityWatch, /moduleDisposed \|\| watcherEpoch !== moduleEpoch[\s\S]*nowUid\(\) !== watcherUid[\s\S]*Net\.myId/,
  'queued snapshots from a stopped module or prior Auth identity must not mutate the new page session');
assert.match(security, /stop\(\) \{[\s\S]*moduleDisposed = true;[\s\S]*moduleEpoch \+= 1/);
assert.match(security, /async afterJoin\([^)]*\)[\s\S]*moduleDisposed = false/,
  'a fresh successful join may reactivate the module while its old callbacks stay fenced');
assert.match(security, /roomPresenceEpoch \+= 1[\s\S]*async function sendRoomPresence\(room, expectedEpoch = roomPresenceEpoch\)[\s\S]*expectedEpoch !== roomPresenceEpoch[\s\S]*presenceEpoch !== roomPresenceEpoch/,
  'queued presence timer callbacks must be fenced before an Auth UID switch');
assert.match(security, /requestPresenceEpoch === null \|\| requestPresenceEpoch === roomPresenceEpoch/,
  'an in-flight stale presence response must not demote the Auth identity after its epoch is stopped');
assert.match(authorityWatch, /previousLease\.uid \|\| ''\) === watcherUid/);



assert.match(worker, /async function rejectAuthorityTransfer[\s\S]*assertTrustedHost[\s\S]*HOST_TRANSFER_REQUEST_EXPIRED/);
assert.match(worker, /route === '\/v1\/authority\/reject-transfer'/);
assert.match(security, /authority\/reject-transfer[\s\S]*requestId/);
assert.match(net, /explicitlyVacated[\s\S]*SESSION_STATUS_CHECK_FAILED/);
assert.doesNotMatch(board, /bFill|UI\.on\('fill'/, 'legacy Bot-fill board controls must be removed');
assert.match(consoleUi, /真人入座 \$\{humanSeats\} \/ 8/, 'waiting UI must show the live human seat count');
assert.match(consoleUi, /全真人 8 人就緒/, 'only the all-human roster may show the start control');
assert.match(security, /previousLease[\s\S]*PAGE_SESSION_ID[\s\S]*Net\.demoteToSpectator/,
  'Root listener must promptly demote a tab after another tab wins the lease');
assert.match(security, /demoteCurrentSessionToSpectator[\s\S]*getObserverId\(\)[\s\S]*spectatorOnly: true/);
assert.match(net, /public room snapshot is only a trigger, never authority[\s\S]*SESSION_STATUS_CHECK_FAILED/);
assert.match(net, /SPECTATOR_SUBSCRIPTION_TIMEOUT[\s\S]*SPECTATOR_REGISTRATION_INVALID/,
  'spectator success requires server snapshot and unique presence confirmation');
assert.match(net, /seatAwayReason = 'manual'/);
assert.match(net, /AWAY_WRITE_FAILED/);
assert.match(board, /session-spectator-badge[\s\S]*觀戰中/);
assert.match(board, /session-spectator-ready[\s\S]*觀戰切換失敗/);
assert.match(board, /手動暫離[\s\S]*暫離／狀態待確認/);
assert.match(css, /@media \(max-width: 320px\)/);
assert.match(css, /@media \(min-width: 321px\) and \(max-width: 375px\)/);
assert.match(css, /safe-area-inset-top/);
assert.match(index, /viewport-fit=cover/);

// Backward compatibility: keep the old room write contract until every client
// writer can prove its session. Existing old-client games must still start;
// a new client may join the same existing room before the final Rules cutover.
assert.match(rules, /allow read, write: if request\.auth != null/);
assert.match(legacyStart, /Engine\.start\(onlineStartRoom\)/);
assert.match(net, /existing = snap\.exists \? unpackRoom\(snap\.data\(\)\) : null/);
assert.match(net, /forceSpectator[\s\S]*r\.spectators\.push/);

// A closed browser loses sessionStorage, but the primary Firebase Auth app and
// anonymous UID must survive. Concurrent duplicate tabs still rotate to an
// isolated SESSION app so they cannot steal the primary player's seat.
assert.match(net, /localStorage\.getItem\('gudong_v10_primary_auth_app'\)/);
assert.match(net, /localStorage\.setItem\('gudong_v10_primary_auth_app'/);
assert.match(net, /tabAuthPersistence = 'LOCAL'/);
assert.ok(net.includes("tabAuthPersistence = 'SESSION';") && net.includes("if (collision) {"),
  'a duplicated concurrent tab must retain isolated session-only Auth');
assert.match(net, /firebase\.initializeApp\(GD\.FIREBASE_CONFIG, appName\)/);
assert.match(net, /sessionStorage\.setItem\('gudong_v10_tab_pid', localPlayerId\)/,
  'a simultaneously duplicated tab must still rotate its local player identity');
assert.match(worker, /async function ensureSeat[\s\S]*if \(isCurrentHuman\)[\s\S]*alreadyActive: true/);

// Keep the main home screen unchanged: it must show the original failure and
// release its in-flight lock. The trusted rebind layer owns the actionable retry
// instruction so the human layout does not need a home.js patch.
const home = read('js/ui/home.js');
const security = read('js/room-security.js');
assert.match(home, /UI\.toast\('加入失敗：' \+ raw, 'warn'\)/);
assert.match(home, /finally \{\s*enterInFlight = false;/);
assert.match(security, /房間授權服務連線失敗[\s\S]*原始錯誤[\s\S]*回到牌桌重試/);
assert.match(security, /房間授權服務連線逾時[\s\S]*回到牌桌[\s\S]*重試/);

console.log('PASS v10.11.79 session transition, persistent UID rejoin, duplicate-tab isolation and visible retry guards.');
