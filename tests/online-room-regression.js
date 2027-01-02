'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const net = fs.readFileSync(path.join(root, 'js/net.js'), 'utf8');
const security = fs.readFileSync(path.join(root, 'js/room-security.js'), 'utf8');
const engine = fs.readFileSync(path.join(root, 'js/core/engine.js'), 'utf8');
const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const main = fs.readFileSync(path.join(root, 'js/main.js'), 'utf8');
const config = fs.readFileSync(path.join(root, 'js/config.js'), 'utf8');
const fixtureVersionMatch = config.match(/VERSION:\s*'([^']+)'/);
assert(fixtureVersionMatch, 'cloud-room fixtures must use the configured application version');
const fixtureAppVersion = fixtureVersionMatch[1];
const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
const board = fs.readFileSync(path.join(root, 'js/ui/board.js'), 'utf8');
const consoleUi = fs.readFileSync(path.join(root, 'js/ui/console.js'), 'utf8');
const home = fs.readFileSync(path.join(root, 'js/ui/home.js'), 'utf8');
const style = fs.readFileSync(path.join(root, 'css/style.css'), 'utf8');
const worker = fs.readFileSync(path.join(root, 'workers/room-auth/src/index.js'), 'utf8');
const workerConfig = fs.readFileSync(path.join(root, 'workers/room-auth/wrangler.toml'), 'utf8');
const rules = fs.readFileSync(path.join(root, 'FIRESTORE-RULES-v10.11.17-COMPLETE.rules'), 'utf8');

function body(source, start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + start.length);
  assert(a >= 0 && b > a, 'missing source region: ' + start);
  return source.slice(a, b);
}

// Net.act decorators must preserve transaction options used by fresh-room verification.
const actWrapper = body(security, '  const originalAct = netMethodOriginals.act.bind(Net);', '  Net.act = wrappedAct;');
assert(actWrapper.includes('const wrappedAct = async (fn, options = {}) => {'),
  'room-security Net.act wrapper must accept transaction options');
assert(actWrapper.includes('originalAct(fn, options)'),
  'room-security Net.act wrapper must forward transaction options');

// Seat/UID documents are read once at join; the trusted Root is the live binding source.
const watcher = body(security, '  function watchOwnBinding(room) {', '  async function registerOwnSeat(room)');
assert(watcher.includes('syncOwnBindingFromAuthority(room, authority)'),
  'local verified binding must be reconciled from the trusted Root');
assert(!watcher.includes('onSnapshot'),
  'per-player Seat/UID listeners must not duplicate Root listener updates');
const rootWatcher = body(security, '  function watchAuthority(room) {', '  function watchOwnBinding(room) {');
assert(rootWatcher.includes('syncOwnBindingFromAuthority(room, next)') &&
  rootWatcher.includes('localBindingChanged'),
  'trusted Root snapshots must update local binding without waking unrelated clients');

const afterJoin = body(security, '    async afterJoin(room, options = {}) {', '    registerOwnSeat,');
assert(afterJoin.indexOf('await registerOwnSeat(room)') >= 0,
  'afterJoin must run trusted registration');
assert(afterJoin.indexOf('watchOwnBinding(room)') > afterJoin.indexOf('await registerOwnSeat(room)'),
  'afterJoin must sync own binding only after initial Seat/UID validation');
assert(afterJoin.indexOf('watchActiveSeals(room)') > afterJoin.indexOf('await registerOwnSeat(room)'),
  'seal listener must be attached after trusted seat validation');
const ensureAuthority = body(security, '  async function ensureAuthority(room) {', '  async function hasBeastSeal(');
assert(!ensureAuthority.includes('watchOwnBinding(room)'),
  'ensureAuthority must not create a seat listener before registerOwnSeat');

const refresh = body(security, '    refresh(room) {', '    stop() {');
assert(refresh.indexOf('watchOwnBinding(room)') > refresh.indexOf('registerOwnSeat(room)'),
  'refresh must sync own binding only after initial registration');
assert(refresh.indexOf('watchActiveSeals(room)') > refresh.indexOf('watchOwnBinding(room)'),
  'refresh must attach/prune seal listener after local binding validation');

// Seat identity and host succession are separate, type-safe capabilities.
const seatIdentityHelpers = body(board, '  function normalizedSeatIndex(player) {', '  function isVerifiedActiveHumanSeat(player) {');
const seatIdentity = vm.runInNewContext('(function(){' + seatIdentityHelpers + 'return { normalizedSeatIndex, isOccupiedHumanSeat };})()');
assert.strictEqual(seatIdentity.normalizedSeatIndex({ seatIndex: '3' }), 3);
assert.strictEqual(seatIdentity.isOccupiedHumanSeat({ id: 'p_a', seatIndex: '3', seatStatus: 'active' }), true);
assert.strictEqual(seatIdentity.isOccupiedHumanSeat({ id: 'p_a', seatIndex: 3, seatStatus: 'vacant' }), false);
assert.strictEqual(seatIdentity.isOccupiedHumanSeat({ id: 'bot_a', seatIndex: 3, isBot: true }), false);
assert(board.includes('isVerifiedActiveHumanSeat(me) && !isTrustedCoordinator'));
const ovalRenderer = body(board, '  function renderOval(room, me, rd) {', '  function renderColors');
assert(!ovalRenderer.includes("String(room.hostId || '') === String(p.id || '') ? ' 👑' : ''"),
  'human oval renderer must not receive the MUSE-only host badge');
const museSeatRenderer = body(board, '  function renderMuseTerminal(room, me, rd) {', '  function renderIntel');
assert(museSeatRenderer.includes("String(room.hostId || '') === String(player.id || '') ? ' <em class=\"muse-host-badge\" title=\"房主\">👑</em>' : ''"),
  'MUSE seat list must show the host badge without changing the human renderer');
assert(board.includes("seatStatus === 'vacant' && !isPlayer"));
assert(board.includes("closest('.gd-seat-request-btn')") && board.includes('handleSeatRequest(request.getAttribute'));
assert(board.includes("closest('.gd-seat-approve-btn')") && board.includes('handleSeatReview(!!approve'));
const claimFlow = body(security, '  async function submitAuthorityTransferRequest(room)', '  async function rejectAuthorityTransferRequest(room)');
const staleBranchStart = claimFlow.indexOf('if (trustedHostUid === uid || staleEnough)');
const staleBranchEnd = claimFlow.indexOf('return true;', staleBranchStart);
const staleClaim = claimFlow.slice(staleBranchStart, staleBranchEnd);
assert(staleClaim.includes("workerRequest('/v1/authority/transfer'") && !staleClaim.includes('Net.act('));
const acceptFlow = body(security, '  async function acceptAuthorityTransferRequest(room)', '  async function rejectAuthorityTransferRequest(room)');
assert(acceptFlow.includes("workerRequest('/v1/authority/transfer'") && !acceptFlow.includes('Net.act('));
const workerTransfer = body(worker, 'async function transferAuthority(', '\nasync function rejectAuthorityTransfer(');
assert(workerTransfer.includes('staleTakeover') && workerTransfer.includes('HOST_STALE_MS'));
assert(workerTransfer.includes('patchWrite(env, rootDocPath(code)') && workerTransfer.includes('patchWrite(env, roomDocPath(code)'));
const seatApproval = body(worker, 'async function approveSeatTakeover(', '\nasync function approveSeatTakeoverWithRetry(');
const compactSeatApproval = seatApproval.replace(/\s+/g, '');
assert(compactSeatApproval.includes('room.spectators=removeSpectatorPresenceForUid(') &&
  compactSeatApproval.includes('constwrites=[patchWrite(env,roomDocPath(code)') &&
  compactSeatApproval.includes('patchWrite(env,rootDocPath(code),') &&
  compactSeatApproval.includes('awaitfirestoreCommit(env,token,writes)'),
  'approval must atomically persist Room + Root + Seat/UID bindings and remove all observer sessions for the applicant UID');
const approvedPromotion = body(security, "  let observerPromotionKey = '';", "  // Read-only, runs once after /v1/seat/activate");
assert(approvedPromotion.includes("workerRequest('/v1/seat/ensure'") &&
  approvedPromotion.includes('Security.activateOwnSeat') &&
  approvedPromotion.includes('Security.afterJoin') &&
  approvedPromotion.includes('reservation.active !== true'),
  'approved observer must pass Worker ensure + activate before its session is promoted');
const hostReconcile = body(security, '  async function reconcileJoinedHostAuthority(room)', '\n  const HOST_TRANSFER_REQUEST_TTL_MS');
assert(hostReconcile.includes('rootData.hostPlayerId') &&
  hostReconcile.includes('rootData.hostUid') &&
  hostReconcile.includes('rootData.activeBindings') &&
  hostReconcile.includes('draft.hostId = trustedHostId') &&
  hostReconcile.includes('draft.hostAuthUid = trustedHostUid'),
  'public host marker must be repaired from the active trusted Root binding, never from a client claim');
const hostJoinOrder = security.indexOf('await reconcileJoinedHostAuthority(Net.room() || joined)');
assert(hostJoinOrder >= 0 && hostJoinOrder < security.indexOf('await Security.afterJoin(Net.room() || joined)'),
  'trusted host marker reconciliation must complete before post-join authority is published');
const autoAdvanceSource = body(net, '  function maybeAdvanceSettledRound(target) {', '\n  function syncRoundVoteSubscription(');
assert(autoAdvanceSource.includes('GD.RoomSecurity.hasAuthority(target)') &&
  autoAdvanceSource.includes('GD.RoomSecurity.hasBeastSeal(latest, expectedRoundNum)') &&
  autoAdvanceSource.includes('Number(draft.currentRoundIdx) !== Number(latest.currentRoundIdx)') &&
  autoAdvanceSource.includes('return Engine.advance(draft)'),
  'automatic progression must require an active trusted seat, a sealed/tallied round and an exact round guard');
assert(net.includes('Engine.advance(draft)') && net.includes('retryVoteSettlement(phase)'),
  'automatic progression must coexist with the existing manual recovery control');
const ownSeatFallback = body(security, '  function hasOwnPublicHumanSeat(', '\n  async function waitForFirebaseUser(');
assert(security.includes("'賽局已開始，新帳號尚未取得房主批准的座位授權。'"),
  'an unapproved mid-game UID must be allowed into read-only spectator mode so it can request an approved vacant seat');
assert(ownSeatFallback.includes('roomData.playerIds') && ownSeatFallback.includes('bindings.entries()'),
  'UID-bound playerAuth plus playerIds must block observer fallback even when the player projection is incomplete');

assert(rules.includes('function isTrustedRoundAdvance') && rules.includes('isTrustedRoundAdvance()'));


const lobby = body(net, '    async _readLobby() {', '\n  };');
assert(lobby.includes('cloudRoomDocIds.add(d.id);'),
  'lobby must remember cloud documents even when they are closed');
assert(lobby.includes("if (String(data.mode || '') !== 'solo') continue;"),
  'only explicitly local rooms can be shown as Solo fallback');
assert(lobby.includes("db.doc(C.ROOM_COLLECTION + '/' + key).get()"),
  'cached Solo fallback must verify whether a cloud document already exists');
assert(lobby.includes('if (cloudSnap.exists) continue;'),
  'an existing cloud room must suppress the local cache fallback');
assert(lobby.includes('console.warn(\'[net] 無法驗證本機房間來源'),
  'lobby must fail closed if source verification fails');
assert.strictEqual(net.indexOf('seatIndexesComplete'), -1,
  'the v10.11.68 ReferenceError identifier must not exist anywhere in the network client');
assert(net.includes('const away = online && hasSeatIndexData'),
  'the online away-player summary must use the declared seat-index availability flag');
assert(net.includes('if (lobbyInFlight) return lobbyInFlight'),
  'concurrent lobby refreshes must share one in-flight Firestore read');
assert(net.includes('lobbyCacheAt < 4000'),
  'rapid lobby refreshes must reuse a short-lived successful snapshot');
assert(lobby.includes("orderBy('updatedAt', 'desc').limit(30).get(), 15000"),
  'the lobby query must use a bounded page and tolerate normal Firestore latency');
assert(net.includes('async join({ code, name, asMode, fillBots = false, spectatorOnly = false, requireExistingRoom = false'),
  'join must support an explicit existing-room requirement');
assert(net.includes('尚未取得有效雲端資料；為避免建立錯誤房間'),
  'a lobby join must fail clearly rather than create a phantom room when the room read is empty');
assert(net.includes('get(), 15000'),
  'the intended room document read must not use the previous seven-second timeout');
assert(net.includes('async function readWithRetry(read, timeoutMs, label, attempts = 2)'),
  'room and lobby reads must retry transient failures through one idempotent read helper');
assert(net.includes("readWithRetry(() => db.doc(`${C.ROOM_COLLECTION}/${key}`).get(), 15000, '房間')"),
  'the room document read must retry a transient timeout without changing the target room');
assert(lobby.includes('readWithRetry(() => db.collection(C.ROOM_COLLECTION)'),
  'the lobby query must retry transient failures rather than return a false empty room list');
assert(net.includes('if (requireExistingRoom && !existing)'),
  'a lobby join must not create a replacement room if the intended cloud room was not read');
assert(net.includes('無法讀取雲端房間（${causeCode}）'),
  'a failed room read must expose the safe Firestore error code, not a raw backend message');
assert(net.includes("console.error('[net] 線上房間讀取失敗，拒絕降級為單機模式', { code: causeCode })"),
  'room-read diagnostics must log only the error code and never raw backend details');

// Normal human leave must stop binding listeners before Room.playerIds changes.
const leaveSection = body(net, '    leave(silent, hardStop = false, markLobbyWander = true) {', '    adoptInBackground(data, srcMode) {');
const activeLeaveBranch = leaveSection.slice(leaveSection.indexOf("if (!hardStop && room && room.status !== 'waiting' && room.status !== 'gameover')"));
assert(activeLeaveBranch.indexOf('prepareOwnSeatLeave(leavingRoom)') >= 0,
  'active-game leave must stop Seat/UID listeners');
assert(activeLeaveBranch.indexOf('prepareOwnSeatLeave(leavingRoom)') < activeLeaveBranch.indexOf('Net.actOnRoom(leavingRoom'),
  'active-game listener cleanup must precede Room transaction');

const gameoverLeaveBranch = leaveSection.slice(
  leaveSection.indexOf("if (!hardStop && room && room.status === 'gameover')"),
  leaveSection.indexOf("if (!hardStop && room && room.status !== 'waiting' && room.status !== 'gameover')")
);
assert(gameoverLeaveBranch.length > 0, 'gameover must have a dedicated leave branch');
assert(!gameoverLeaveBranch.includes('players.splice('),
  'gameover leave must preserve all player records for the final review');
assert(gameoverLeaveBranch.includes('deactivateOwnSeat'),
  'online gameover leave must still release the departing trusted seat');
assert(gameoverLeaveBranch.includes('isTrustedActivePlayer') && gameoverLeaveBranch.includes('draft.hostId'),
  'a departing gameover host must hand off only to a trusted active successor');

const waitingLeaveBranch = leaveSection.slice(leaveSection.indexOf("if (!hardStop && room && room.status === 'waiting')"));
assert(waitingLeaveBranch.indexOf('prepareOwnSeatLeave(leavingRoom)') >= 0,
  'waiting-room leave must stop Seat/UID listeners');
assert(waitingLeaveBranch.indexOf('prepareOwnSeatLeave(leavingRoom)') < waitingLeaveBranch.indexOf('Net.actOnRoom(leavingRoom'),
  'waiting-room listener cleanup must precede Room transaction');

const newRoom = body(engine, '  Engine.newRoom = function', '  const freeColor =');
assert(newRoom.includes('seatReservations: {}'), 'new rooms must initialize seat reservations');
const addPlayer = body(engine, '  Engine.addPlayer = function', '  Engine.fillBots = function');
assert(addPlayer.includes('room.seatReservations[String(id)]'),
  'addPlayer must look up the returning player seat reservation');
assert(addPlayer.includes('const nextSeat = canRestoreSeat ? preferredSeat : freeSeat(room);'),
  'addPlayer restores the prior seat only when it remains free');
assert(addPlayer.includes('delete room.seatReservations[String(id)];'),
  'the seat reservation must be consumed');

const waitingLeaveTx = waitingLeaveBranch.slice(waitingLeaveBranch.indexOf('const task = Net.actOnRoom(leavingRoom, r => {'));
assert(waitingLeaveTx.includes('r.seatReservations[String(leavingPlayerId)]'),
  'waiting-room leave must persist the departing player seat');
assert(!waitingLeaveTx.includes('lobbyWander: true'),
  'pre-start departures must release their seat without creating a lobby-wanderer record');
const startOnline = body(engine, '  Engine.start = function (room) {', '    const deck = U.shuffle');
assert(startOnline.includes("String(player.seatStatus || 'active') === 'active'") &&
  startOnline.includes('new Set(indexes).size !== 8'),
  'online start must require eight active humans with unique physical seat indexes');
assert(startOnline.includes('spectator.lobbyWander !== true'),
  'starting a match must clear stale pre-start lobby-wanderer records while retaining real spectators');

// Host approval must remain aligned with the Admin-written trusted Root.
const reconcileHost = body(security, '  async function reconcileJoinedHostAuthority(room) {', '  const Security = {');
assert(reconcileHost.includes('trustedHostIsActive') &&
  reconcileHost.includes('Net.actOnRoom(room, draft =>') &&
  reconcileHost.includes("code: 'PUBLIC_HOST_RESTORED'"),
  'a returning player must not leave room.hostId pointing away from the active trusted coordinator');

assert(security.includes("workerRequest('/v1/seat/release'"),
  'active-game host kick must delegate vacancy creation and UID revocation to the Worker');
assert(security.includes("workerRequest('/v1/seat/request-takeover'"),
  'spectator takeover requests must be arbitrated by the Worker');
assert(security.includes("workerRequest('/v1/seat/approve-takeover'") &&
  security.includes("workerRequest('/v1/seat/reject-takeover'"),
  'host approval and rejection must be authorized by the Worker');

const takeoverRender = body(board, '      const seatRequest =', '      const seatFooter =');
assert(takeoverRender.includes("seatStatus === 'vacant'") &&
  takeoverRender.includes('gd-seat-request-btn') &&
  takeoverRender.includes('gd-seat-approve-btn') &&
  takeoverRender.includes('gd-seat-reject-btn'),
  'vacant seats must expose request controls to spectators and approve/reject controls to the host');
assert(board.includes('GD.RoomSecurity.hasAuthority(room)') &&
  consoleUi.includes('GD.RoomSecurity.hasAuthority(active)') &&
  consoleUi.includes('preflightStart(active)') &&
  consoleUi.includes('isPreflightCurrent(r, preflight)'),
  'online start control and click handler must require the trusted active host seat and Worker permit');
assert(board.includes('lobbyAway') && board.includes('readySeatIndexes') &&
  board.includes('dataset.onlineHost') && board.includes('dataset.onlineLobby') &&
  board.includes('暫離／狀態待確認'),
  'online lobby counts must use unique ready seat indexes and visibly label away players');
assert.doesNotMatch(style, /data-online-host="1"[^\n]*#bFill/,
  'the obsolete Bot-fill header button must have no mobile styling');
assert.match(style, /#board\[data-online-lobby="1"\] #bPhase/,
  'mobile online rooms must retain the phase and waiting reason/count display');
assert.match(style, /\.seat \.done \{\s*width: 20px; height: 20px/,
  'seat checkmarks must have enough space to render completely');
assert.match(style, /#bRoom \{ max-width: 100%; overflow: visible/,
  'mobile room status labels must not be ellipsized');
assert(board.includes('renderSeatDecision') && board.includes('seatDecisionKey') &&
  board.includes('data-act="dismiss-seat-decision"'),
  'seat rejection and cooldown notices must persist until acknowledged or superseded');
assert(board.includes('retryAfterAt') && board.includes('durableDecision'),
  'the persistent rejection notice must recover its durable Worker decision even after cooldown expiry');
assert(board.includes('RoomSecurity.approveSeatTakeover(room, seatId, requestId)') &&
  board.includes('RoomSecurity.rejectSeatTakeover(room, seatId, requestId)'),
  'host review controls must call the Worker-backed approval/rejection APIs');
assert(board.includes('Date.now() - takenAt < 2000') && board.includes('已接手'),
  'the successful takeover label must be transient for two seconds');
assert(engine.includes('Engine.hasVacantOnlineSeats') &&
  engine.includes('房間目前有空位，必須等真人接手'),
  'online game actions must be blocked while any seat is vacant');

// A remote close event must invalidate local copies and active listeners.
const subscribe = body(net, '  function subscribe(key) {', '  GD.Net = Net;');
assert(subscribe.includes('GD.store.remove(C.STORAGE.room + closedRoomId);'),
  'a cloud close must remove the local room copy');
assert(subscribe.includes('if (room && String(room.roomId) === closedRoomId) room = null;'),
  'a cloud close must clear the foreground room');
assert(subscribe.includes('if (bgRoom && String(bgRoom.roomId) === closedRoomId) bgRoom = null;'),
  'a cloud close must clear the background room');
assert(subscribe.includes('remoteIsActiveGame') && subscribe.includes('remote.closed === true && remoteIsActiveGame'),
  'a stale closed flag must never discard an active game or its local state');
assert(subscribe.includes('remote.closed === true && isClosedOrStaleRoom(remote)'),
  'only terminal/idle rooms may be discarded as closed');

// Both the regular page and the Service Worker must fetch every patched asset, including remote-memory read cap.
const assetVersion = (text, file) => { const m = text.match(new RegExp(file.replace(/[.]/g, '\\.') + '\\?v=([0-9.]+)')); return m && m[1]; };
for (const file of ['js/net.js', 'js/room-security.js', 'js/bot/memory.js', 'js/core/engine.js', 'js/ui/home.js', 'js/ui/board.js', 'css/style.css']) {
  assert(assetVersion(index, file) && assetVersion(index, file) === assetVersion(sw, file), file + ' version differs between index.html and sw.js');
}
assert(sw.includes('gudong-v' + assetVersion(index, 'js/room-security.js') + '-shell'), 'sw cache name must match the current app-shell asset version');
assert.match(net, /data\.forcedClosed === true/,
  'the client must treat server force-close tombstones as non-joinable');
assert.match(net, /source === 'online'[\s\S]*Number\(data\.lastActivityAt\) \|\| 0/,
  'the online lobby must not display a room based only on a client-updated timestamp');
assert.doesNotMatch(net, /staleOnline\.forEach\(ref => ref\.set\(\{ closed: true \}/,
  'only the Worker may force-close cloud rooms; the client must not fake closure');
assert.match(worker, /const ROOM_IDLE_TIMEOUT_MS = 10 \* 60 \* 1000/);
assert.match(worker, /function roomLastActivityMs\(room, root = null\)/,
  'room activity must be resolved only from Worker-owned Root or Rules-protected Room markers');
assert.match(worker, /return Math\.max\(rootActivity, timestampMs\(room && room\.lastActivityAt\)\)/,
  'the newest trusted Worker activity marker must prevent premature room closure');
const roomActivityHelper = worker.slice(
  worker.indexOf('function roomLastActivityMs('),
  worker.indexOf('function isRoomIdle(', worker.indexOf('function roomLastActivityMs('))
).replace(/\/\/.*$/gm, '');
assert.doesNotMatch(roomActivityHelper, /updatedAt|updateTime/,
  'the activity helper must not read browser-updated timestamps or Firestore updateTime');
assert.match(worker, /async function sweepStaleRooms/);
assert.match(worker, /async scheduled\(controller, env, ctx\)/,
  'the Worker must run the paginated room sweep on a scheduled trigger');
assert.match(worker, /START_REQUIRES_EIGHT_HUMANS/);
assert.match(worker, /activeSeats \|\| 0\) !== 8/,
  'the Worker must require all eight trusted active human seats');
assert.match(worker, /async function recordRoomPresence/);
assert.match(worker, /ROOM_FORCE_CLOSED/);
assert.match(workerConfig, /crons = \["\* \* \* \* \*"\]/,
  'the cleanup job must run once per minute');
assert.match(rules, /function hasValidWorkerStartPermit\(\)/);
assert.match(rules, /function roomForceClosed\(\)/);
assert.match(rules, /&& roomServerFieldsUnchanged\(\)/,
  'clients cannot alter the Worker-owned activity or force-close fields');
assert.match(net, /exactlyEightHumans/);
assert.match(net, /permitMatchesRoster/);
assert.match(security, /ROOM_PRESENCE_INTERVAL_MS = 2 \* 60 \* 1000/);
assert.match(security, /workerRequest\('\/v1\/room\/presence'/);
assert.match(security, /async authorizeStart\(room\)/);
assert.match(consoleUi, /authorizeStart\(active\)/,
  'the Start handler must acquire a server-issued eight-human permit before commit');
assert.match(net, /Legacy observer rows without a heartbeat are stale, not immortal/,
  'legacy observer rows without lastSeen must be reclaimed');
assert.match(net, /seatStatus: p\.seatStatus \|\| 'active'/,
  'public lobby summaries must expose vacant-seat status');
assert.match(net, /seatIndex: p\.seatIndex !== null && p\.seatIndex !== undefined && Number\.isInteger\(Number\(p\.seatIndex\)\)/,
  'new public lobby summaries must include physical seat indexes');
assert.match(net, /hasSeatIndexData/,
  'legacy lobby summaries without seat indexes must retain a safe count fallback, while partial index data fails closed');
assert.match(net, /const activeSeats = pList\.filter\(player => player && player\.seatStatus !== 'vacant'\)/,
  'the lobby must not count a released seat as an occupied human');
assert.match(net, /const readyIndexes = new Set\(readyPlayers\.filter\(validIndex\)\.map\(player => Number\(player\.seatIndex\)\)\)/,
  'the online lobby must count unique ready human seats rather than raw player records');
assert.match(net, /Net\.lobbyError = String/,
  'failed lobby reads must be distinguished from a genuinely empty room list');
assert.match(home, /大廳讀取失敗/,
  'the lobby UI must show a recoverable read error instead of falsely claiming no active room');
assert.match(net, /const away = online/,
  'the online lobby must report away players separately from ready humans');
assert.match(home, /r\.away && r\.away\.length/,
  'the lobby list must display away players separately from the ready count');
assert.match(engine, /players\.length !== 8/,
  'an active online game with a missing seat must pause');
assert.match(net, /secret\.seatBackup = clone\(roster\)/,
  'the client must keep a last-known complete eight-seat snapshot encrypted');
assert.match(board, /backupBySeat/,
  'a missing seat must retain its original physical position and color from the backup');
assert.match(board, /修復空席/,
  'the trusted host must have a repair-and-release action for a missing seat row');
assert.match(board, /dedupePresence/,
  'spectator and lobby-wanderer labels must be deduplicated by UID');
assert.match(board, /seatedUids/,
  'a seated UID must be excluded from the spectator list');
assert.match(board, /seatedIds/,
  'legacy observer rows matching an existing player ID must be excluded');
assert.match(net, /own\.uid = uid/,
  'real observer heartbeat must carry the authenticated UID for approval and cleanup');
assert.match(net, /addEventListener\('pagehide'/,
  'closing an observer tab must attempt immediate presence cleanup');
assert.match(net, /return !!\(target && staleEligible/,
  'a closed flag must not make an active match eligible for replacement');
assert.match(net, /data\.closed && staleEligible/,
  'a legacy closed flag must not hide an active match from the lobby');
assert.match(net, /activeGameRoom && r\.closed === true\) r\.closed = false/,
  'joining a legacy active room must clear its stale closed flag without replacing the game');
assert.match(net, /throwOnFinalError: true/,
  'join transactions must surface their original Firebase errors');
assert.match(net, /joinFailureReason \|\|/,
  'join callback failures must expose a specific reason instead of a silent generic failure');
assert.match(net, /catch \(error\) \{\s*room = null;\s*throw error;/,
  'a failed join must clear the local room reference before showing the error');
const joinErrorHandler = body(home, '    } catch (e) {', '    } finally {');
assert.match(joinErrorHandler, /const raw = String\(e && \(e\.message \|\| e\.code\) \|\| e \|\| '未知錯誤'\)/,
  'the join UI must preserve the original exception message/code before categorizing it');
assert.match(joinErrorHandler, /MUSE \$\{source\}失敗（\$\{category\}）：\$\{raw\}/,
  'the MUSE join error notice must include the original error message');
assert.match(joinErrorHandler, /UI\.toast\('加入失敗：' \+ raw/,
  'the human join error notice must include the original error message');
assert.match(home, /enter\(el\.dataset\.mode === 'solo' \? 'solo' : 'online', false, el\.dataset\.mode !== 'solo'\)/,
  'joining from the lobby must require the existing room instead of silently creating a new host room');
assert.match(board, /else if \(room\.status === 'waiting'\)[\s\S]*?seat-state-label is-empty[^>]*>空/,
  'ordinary empty slots in a waiting room must render as indexed vacancies with the new centered transparent state label');
assert.match(board, /During an active game, a missing physical seat must have a trusted/,
  'active-game missing seats must retain the integrity warning unless a trusted seatBackup exists');
assert.match(board, /room\.currentTurnPlayerId/,
  'the active first player must not be marked complete before acting');
assert.match(consoleUi, /String\(Net\.myId \|\| ''\) !== String\(active\.hostId \|\| ''\)/,
  'only the actual room host may execute the online start action');
assert.match(board, /房主已批准你的接手申請/);
assert.match(board, /房主已拒絕申請，冷卻剩餘/);
assert.match(security, /async function rejectAuthorityTransferRequest/,
  'the trusted host must be able to reject a host handoff request');
assert.match(security, /authority\/reject-transfer[\s\S]*result\.status !== 'rejected'/,
  'host handoff rejection must be confirmed by the trusted Worker');
assert.match(worker, /hostTransferDecision[\s\S]*status: 'rejected'/,
  'the Worker must persist the rejection decision for the applicant');
assert.match(board, /data-act="reject-host-transfer"/,
  'the host must have an explicit reject control');
assert.match(board, /房主已拒絕你的接任申請/,
  'the host handoff applicant must receive a rejection notice');

assert.match(main, /VERSION\.txt\?check=/,
  'the client must compare its loaded version with an uncached release marker');
const appVersionMatch = config.match(/VERSION:\s*'([^']+)'/);
assert(appVersionMatch, 'application version must be declared in config.js');
assert(index.includes('v' + appVersionMatch[1]),
  'index.html must reflect the configured application version');
assert.match(home, /enterInFlight/,
  'duplicate join clicks must be serialized in the UI');
assert.match(home, /replace\(\/\\D\/g/,
  'room-code normalization must remove non-digits using a valid digit regex');
assert.match(home, /gudong:last-online-room-code:v1/,
  'the selected room code must survive reload instead of reverting to 8888');
assert.match(net, /active-room closed flag repair failed/,
  'legacy closed flags on active matches must be repaired without resetting the game');
assert.match(net, /pre-start departure releases its waiting seat completely/,
  'waiting-room leave must not leak a lobby-wanderer status');
assert.match(net, /pagehide spectator cleanup failed/,
  'window-close cleanup must attempt to remove that tab observer presence');
assert.match(net, /String\(s\.id\) !== leavingObserverId/,
  'closing one observer tab must not remove other observer sessions');



const GD = require('./harness')();

function makeOnlineStartRoom(code) {
  const room = GD.Engine.newRoom(code, 'online-host');
  room.mode = 'online';
  for (let i = 0; i < 8; i++) {
    const player = GD.Engine.addPlayer(room, { id: 'online-player-' + i, name: '真人' + i, isBot: false });
    player.seatStatus = 'active';
  }
  return room;
}
const onlineStartRoom = makeOnlineStartRoom('ONLINESTART');
onlineStartRoom.spectators = [
  { id: 'old-lobby-player', name: '已離席者', lobbyWander: true },
  { id: 'real-observer', name: '觀戰者', lastSeen: Date.now() }
];
assert.strictEqual(GD.Engine.start(onlineStartRoom), true,
  'eight active humans with stable physical indexes should start');
assert.strictEqual(onlineStartRoom.spectators.some(person => person.lobbyWander === true), false,
  'legacy pre-start lobby wanderers must not leak into the started match');
assert.strictEqual(onlineStartRoom.spectators.some(person => person.id === 'real-observer'), true,
  'real spectator sessions must remain visible after the match starts');

const awayStartRoom = makeOnlineStartRoom('ONLINEAWAY');
awayStartRoom.players[3].seatStatus = 'away';
assert.strictEqual(GD.Engine.start(awayStartRoom), false,
  'an away seat must prevent an online game from starting');
const duplicateIndexRoom = makeOnlineStartRoom('ONLINEDUPINDEX');
duplicateIndexRoom.players[7].seatIndex = duplicateIndexRoom.players[0].seatIndex;
assert.strictEqual(GD.Engine.start(duplicateIndexRoom), false,
  'duplicate physical seat indexes must block online start instead of being silently reindexed');

const seatRoom = GD.Engine.newRoom('SEATRETURN', 'host-player');
GD.Engine.addPlayer(seatRoom, { id: 'host-player', name: '房主', isBot: false });
seatRoom.seatReservations['guest-player'] = { seatIndex: 6, updatedAt: Date.now() };
const returningGuest = GD.Engine.addPlayer(seatRoom, { id: 'guest-player', name: 'Guest', isBot: false });
assert.strictEqual(returningGuest.seatIndex, 6, 'returning guest should reclaim their saved physical seat');
assert.strictEqual(Object.prototype.hasOwnProperty.call(seatRoom.seatReservations, 'guest-player'), false,
  'seat reservation must be consumed after reclaim');

const occupiedRoom = GD.Engine.newRoom('SEATOCCUPIED', 'host-player');
GD.Engine.addPlayer(occupiedRoom, { id: 'host-player', name: '房主', isBot: false });
GD.Engine.addPlayer(occupiedRoom, { id: 'other-player', name: '另一位玩家', isBot: false });
occupiedRoom.seatReservations['guest-player'] = { seatIndex: 1, updatedAt: Date.now() };
const movedGuest = GD.Engine.addPlayer(occupiedRoom, { id: 'guest-player', name: 'Guest', isBot: false });
assert.notStrictEqual(movedGuest.seatIndex, 1,
  'a returning Guest must not displace a player who already occupies the preferred seat');


// The room transaction must use the new empty room after a closed/stale room
// was rejected by the initial join read. A concurrent live replacement must win.
const transactionRunner = body(net, '  async function run(fn,', '  function subscribe(key) {');
assert(transactionRunner.includes('getRoomTransactionBase(snap, active, activeMode, options)'),
  'online room transaction must select its base through the guarded replacement helper');
const joinFlow = body(net, '    async join({ code, name, asMode, fillBots = false, spectatorOnly = false, requireExistingRoom = false, _workerFreshReservation = false }) {', '    leave(silent, hardStop = false, markLobbyWander = true) {');
assert(joinFlow.includes('const startFreshRoom = !existing || isClosedOrStaleRoom(existing) || workerFreshReservation;'),
  'join must honor a Worker fresh-lifecycle reservation even if a stale tab refreshed updatedAt');
assert(joinFlow.includes('requireFreshRoomReservation: workerFreshReservation'),
  'fresh-lifecycle replacement must require a transaction-time trusted Root check');
assert(joinFlow.includes('if (requireExistingRoom && !existing)') &&
  joinFlow.includes('if (requireExistingRoom && existing && isClosedOrStaleRoom(existing))'),
  'lobby joins must preserve the requested room and never create a replacement host room');
assert(joinFlow.includes("if (mode === 'online' && requireExistingRoom)") &&
  joinFlow.includes('擅自更換房主'),
  'an existing online room with an unresolved host identity must reject the join rather than promote the joining player');
assert(joinFlow.includes("replaceClosedOrStale: mode === 'online' && startFreshRoom"),
  'only fresh online joins may request closed-room replacement');
const secureJoinFlow = body(security, '  const wrappedJoin = async options => {', '  // Read-only, runs once after /v1/seat/activate');
assert(secureJoinFlow.indexOf('joined = await originalJoin(joinOptions)') <
  secureJoinFlow.indexOf('await Security.activateOwnSeat(joined)'),
  'seat activation must remain after the room write/join completes');
assert(secureJoinFlow.includes('waitForFirebaseUser(timeoutMs = 20000)') === false,
  'Firebase auth wait belongs to the shared helper, not the join wrapper');
assert(secureJoinFlow.includes('ownsCommittedSeat') && secureJoinFlow.includes('Net.leave(true, false, false)'),
  'failed join must roll back only its exact committed player ID without creating lobby presence');
assert(security.includes('async function waitForFirebaseUser(timeoutMs = 20000)'),
  'Firebase Auth state initialization must have a bounded 20-second join window');

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function xorRoomSecret(value, key) {
  let output = '';
  for (let i = 0; i < value.length; i++) {
    output += String.fromCharCode(value.charCodeAt(i) ^ key.charCodeAt(i % key.length));
  }
  return output;
}

function makeCloudRoom(options) {
  const players = cloneJson(options.players || []);
  const spectators = cloneJson(options.spectators || []);
  const room = {
    roomId: '8888',
    appVersion: options.appVersion === undefined ? fixtureAppVersion : String(options.appVersion),
    gameId: options.gameId || null,
    status: options.status || 'waiting',
    mode: 'online',
    closed: options.closed === true,
    rev: Number(options.rev || 0),
    updatedAt: Number(options.updatedAt || Date.now()),
    hostId: options.hostId || (players[0] && players[0].id) || null,
    hostAuthUid: (players.find(p => p.id === (options.hostId || (players[0] && players[0].id))) || {}).authUid || '',
    playerAuth: players.filter(p => p && !p.isBot && p.authUid).map(p => ({ id: p.id, uid: p.authUid })),
    currentRoundIdx: 0,
    voteSealRound: 0,
    personVoteSealGameId: '',
    playerIds: players.map(p => p.id),
    turnStartTime: Date.now(),
    spectators,
    voteProgress: null,
    lobbyPlayers: players.map(p => ({
      id: p.id, name: p.name, isBot: p.isBot === true,
      replacedHumanId: p.replacedHumanId || '', reclaimable: p.reclaimable === true
    }))
  };
  const secret = { players, seatReservations: {} };
  const salt = room.roomId + (room.gameId || 'v9');
  room._sealed = btoa(unescape(encodeURIComponent(
    xorRoomSecret(JSON.stringify(secret), salt)
  )));
  return room;
}

function createFakeFirestore(initialRoom, concurrentRoom, initialRoot = null, options = {}) {
  const roomPath = 'GudongOnlineGame/v9_room_8888';
  const rootPath = 'GudongRoomSecurity/v9_room_8888';
  const documents = new Map([[roomPath, cloneJson(initialRoom)]]);
  if (initialRoot) documents.set(rootPath, cloneJson(initialRoot));
  let injectRace = !!concurrentRoom;
  let transactionCount = 0;

  function snapshot(path) {
    const value = documents.get(path);
    return {
      exists: value !== undefined,
      data: () => value === undefined ? undefined : cloneJson(value)
    };
  }

  const db = {
    doc(path) {
      return {
        path,
        get: async () => snapshot(path),
        onSnapshot: callback => { if (path.startsWith('GudongOnlineGame/')) callback(snapshot(path)); return () => {}; },
        update: async patch => {
          const previous = documents.get(path) || {};
          documents.set(path, Object.assign({}, previous, cloneJson(patch)));
        }
      };
    },
    async runTransaction(callback) {
      transactionCount += 1;
      const currentTransaction = transactionCount;
      for (let attempt = 0; attempt < 3; attempt++) {
        let pendingWrite = null;
        const tx = {
          get: async ref => snapshot(ref.path),
          set: (ref, value) => { pendingWrite = { path: ref.path, value: cloneJson(value) }; },
          update: (ref, patch) => {
            const previous = pendingWrite && pendingWrite.path === ref.path
              ? pendingWrite.value
              : (documents.get(ref.path) || {});
            pendingWrite = {
              path: ref.path,
              value: Object.assign({}, cloneJson(previous), cloneJson(patch))
            };
          }
        };
        const result = await callback(tx);
        if (typeof options.beforeCommit === 'function') {
          await options.beforeCommit(currentTransaction, attempt);
        }
        if (injectRace && attempt === 0) {
          // Simulate Firestore retry after another client has committed a live room.
          documents.set(roomPath, cloneJson(concurrentRoom));
          injectRace = false;
          continue;
        }
        if (pendingWrite) documents.set(pendingWrite.path, pendingWrite.value);
        return result;
      }
      throw new Error('fake Firestore transaction exceeded its retry limit');
    }
  };

  return { db, documents, roomPath, rootPath };
}

async function joinCloudRoom(initialRoom, concurrentRoom = null, joinOptions = {}) {
  const testGD = require('./harness')();
  const fake = createFakeFirestore(initialRoom, concurrentRoom, joinOptions.root || null);
  const user = {
    uid: 'uid-regression-current',
    displayName: 'Regression Tester',
    email: 'regression@example.invalid',
    isAnonymous: false
  };
  const auth = {
    currentUser: user,
    onAuthStateChanged(callback) { callback(user); return () => {}; },
    signInAnonymously: async () => ({ user })
  };

  global.firebase = {
    apps: [{}],
    firestore: () => fake.db,
    auth: () => auth
  };
  if (joinOptions.addPlayerError) {
    testGD.Engine.addPlayer = () => { throw new Error(String(joinOptions.addPlayerError)); };
  }
  testGD.Net.init();
  testGD.Net.setMyId('p_regression_new_host');
  let joined = null;
  let error = null;
  try {
    joined = await testGD.Net.join({
      code: '8888',
      name: '新房主',
      asMode: 'online',
      fillBots: false,
      spectatorOnly: joinOptions.spectatorOnly === true,
      _workerFreshReservation: joinOptions.workerFreshReservation === true
    });
  } catch (caught) {
    error = caught;
  }

  return {
    joined,
    error,
    stored: fake.documents.get(fake.roomPath),
    roomAfterError: testGD.Net.room(),
    hadRace: !!concurrentRoom
  };
}

function oldFullRoom(closed, updatedAt, status = 'waiting', playerCount = 8) {
  const players = Array.from({ length: playerCount }, (_, index) => ({
    id: 'p_old_' + index,
    name: '舊玩家' + index,
    isBot: false,
    authUid: 'uid-old-' + index,
    seatIndex: index,
    colorId: 'color-' + index
  }));
  const spectators = Array.from({ length: 20 }, (_, index) => ({
    id: 'p_old_spectator_' + index,
    name: '舊觀戰者' + index
  }));
  return makeCloudRoom({
    players,
    spectators,
    closed,
    updatedAt,
    status,
    gameId: status === 'waiting' ? null : 'game-live-6334',
    rev: 72,
    hostId: players[0].id
  });
}

(async function runClosedRoomReplacementRegressions() {
  const newPlayerId = 'p_regression_new_host';
  const now = Date.now();

  const closedResult = await joinCloudRoom(oldFullRoom(true, now));
  assert.ifError(closedResult.error);
  assert.strictEqual(closedResult.joined.closed, false,
    'a closed room must be recreated as an open waiting room');
  assert.deepStrictEqual(closedResult.joined.players.map(p => p.id), [newPlayerId],
    'a closed room recreation must not carry old players into the new lifecycle');
  assert.deepStrictEqual(closedResult.joined.spectators, [],
    'a closed room recreation must not carry old spectators into the new lifecycle');
  assert.strictEqual(closedResult.stored.closed, false,
    'the Firestore document must be overwritten with the fresh open room');
  assert.strictEqual(closedResult.stored.hostId, newPlayerId,
    'the replacement room must publish the newly authorized host ID');
  assert.strictEqual(closedResult.stored.hostAuthUid, 'uid-regression-current',
    'the replacement room host must publish the matching authenticated UID');
  assert.deepStrictEqual(closedResult.stored.playerAuth, [
    { id: newPlayerId, uid: 'uid-regression-current' }
  ], 'the replacement room must publish the new player-to-UID binding');
  assert.strictEqual(closedResult.joined.players[0].authUid, 'uid-regression-current',
    'the committed human player must carry the same Firebase UID as the public binding');
  assert.deepStrictEqual(closedResult.stored.playerIds, [newPlayerId],
    'the new host must be present in the public playerIds list');
  assert.deepStrictEqual(closedResult.stored.lobbyPlayers.map(p => p.id), [newPlayerId],
    'the new host must be present in the public lobbyPlayers list');
  assert.deepStrictEqual(closedResult.stored.spectators, [],
    'old public spectator entries must be removed by the replacement write');

  const staleResult = await joinCloudRoom(oldFullRoom(false, now - 10 * 60 * 1000 - 1000));
  assert.strictEqual(staleResult.joined.closed, false,
    'a stale waiting room may be recreated as an open lobby');
  assert.deepStrictEqual(staleResult.joined.players.map(p => p.id), [newPlayerId],
    'a stale waiting room recreation must not reuse the old player list');
  assert.deepStrictEqual(staleResult.joined.spectators, [],
    'a stale waiting room recreation must not reuse old spectators');

  const staleLive = await joinCloudRoom(oldFullRoom(false, now - 10 * 60 * 1000 - 1000, 'playing'));
  assert.ifError(staleLive.error);
  assert.strictEqual(staleLive.joined.status, 'playing',
    'an inactive timestamp must never reset a game already in progress');
  assert.deepStrictEqual(staleLive.joined.players.map(p => p.id), oldFullRoom(false, now, 'playing').playerIds,
    'a stale active game must retain all original seats and player identities');
  assert.strictEqual(staleLive.stored.hostId, 'p_old_0',
    'a stale active game must not silently replace its host');
  assert.ok(staleLive.joined.spectators.some(person => person.id === newPlayerId),
    'a new account entering a stale active game may only appear as a spectator');

  const closedLive = await joinCloudRoom(oldFullRoom(true, now - 11 * 60 * 1000, 'playing'), null,
    { spectatorOnly: true });
  assert.ifError(closedLive.error);
  assert.strictEqual(closedLive.joined.closed, false,
    'a legacy active room incorrectly marked closed must be reopened, not replaced');
  assert.strictEqual(closedLive.joined.status, 'playing',
    'reopening a legacy active room must preserve its live status');
  assert.deepStrictEqual(closedLive.joined.players.map(p => p.id), oldFullRoom(false, now, 'playing').playerIds,
    'reopening a legacy active room must preserve every original player ID');

  const throwingJoin = await joinCloudRoom(oldFullRoom(false, now, 'waiting', 7), null,
    { addPlayerError: '原始加入錯誤' });
  assert.strictEqual(throwingJoin.error && throwingJoin.error.message, '原始加入錯誤',
    'the exact original join callback error must reach the caller');
  assert.strictEqual(throwingJoin.roomAfterError, null,
    'a failed join must not leave a stale local room active');

  // Worker rotates the trusted generation after deciding the old room is stale.
  // A stale tab can refresh the public updatedAt before Net.join starts; the
  // generation-bound reservation must still recreate the room, not add a spectator.
  const freshRoot = {
    roomId: '8888', schema: 2, generation: 'fresh-generation',
    hostPlayerId: newPlayerId, hostUid: 'uid-regression-current',
    reservationPlayerId: newPlayerId, reservationUid: 'uid-regression-current',
    activeSeats: 0, activePlayerIds: [], pendingSeats: 1,
    reservationExpiresAt: Date.now() + 120000
  };
  const refreshedOldRoom = await joinCloudRoom(oldFullRoom(false, now), null, {
    workerFreshReservation: true, root: freshRoot
  });
  assert.ifError(refreshedOldRoom.error);
  assert.deepStrictEqual(refreshedOldRoom.joined.players.map(p => p.id), [newPlayerId],
    'a Worker-authorized new generation must replace a recently refreshed stale public room');
  assert.deepStrictEqual(refreshedOldRoom.stored.playerIds, [newPlayerId],
    'the refreshed stale room must publish only the new generation host');
  assert.strictEqual(refreshedOldRoom.stored.hostId, newPlayerId,
    'the generation-bound replacement must not preserve the retired host');

  // A stale/mismatched Root must never authorize overwriting the public room.
  const mismatchedRoot = { ...freshRoot, hostPlayerId: 'p_someone_else', reservationPlayerId: 'p_someone_else' };
  const rejectedReplacement = await joinCloudRoom(oldFullRoom(false, now), null, {
    workerFreshReservation: true, root: mismatchedRoot
  });
  assert(rejectedReplacement.error, 'a mismatched trusted Root must abort fresh-room replacement');
  assert.deepStrictEqual(rejectedReplacement.stored.playerIds, oldFullRoom(false, now).playerIds,
    'an unverified reservation must leave the public room untouched');

  // Two tabs signed into the same account receive the same idempotent Worker
  // reservation. The first tab may commit the room while the second transaction
  // is retrying; the retry must reuse that exact seat, not duplicate it.
  const concurrentHost = {
    id: newPlayerId,
    name: '另一分頁先建立的房主',
    isBot: false,
    authUid: 'uid-regression-current',
    seatIndex: 0,
    colorId: 'color-concurrent'
  };
  const concurrentRoom = makeCloudRoom({
    players: [concurrentHost],
    spectators: [],
    closed: false,
    updatedAt: Date.now(),
    rev: 1,
    hostId: concurrentHost.id
  });
  const raceResult = await joinCloudRoom(oldFullRoom(true, now), concurrentRoom);
  const racePlayerIds = raceResult.stored.playerIds.slice().sort();
  assert.deepStrictEqual(racePlayerIds, [newPlayerId],
    'a transaction retry for the same Worker reservation must reuse one player ID, not duplicate it');
  assert.strictEqual(raceResult.stored.hostId, newPlayerId,
    'the same reserved player must remain the public host after transaction retry');
  assert.strictEqual(raceResult.stored.hostAuthUid, 'uid-regression-current',
    'the concurrent room host UID must remain paired with the reserved player ID');
  assert.ok(raceResult.stored.playerAuth.some(binding =>
    binding.id === newPlayerId && binding.uid === 'uid-regression-current'),
    'the retry must add the reserved player-to-UID binding to the live room');
  assert.strictEqual(raceResult.stored.closed, false,
    'a concurrent live room must remain open after transaction retry');
  assert.strictEqual(raceResult.stored.spectators.length, 0,
    'the transaction retry must not restore spectators from the retired room');


  // A transaction queued against the previous room may finish after a hard
  // leave. It must not replace the fresh room object merely because roomId is
  // unchanged. The fresh join drains the old queue and validates a pristine base.
  let releaseOldTransaction;
  let signalOldTransaction;
  const oldTransactionGate = new Promise(resolve => { releaseOldTransaction = resolve; });
  const oldTransactionReached = new Promise(resolve => { signalOldTransaction = resolve; });
  const queuedFreshRoot = {
    roomId: '8888', schema: 2, generation: 'queued-fresh-generation',
    hostPlayerId: newPlayerId, hostUid: 'uid-regression-current',
    reservationPlayerId: newPlayerId, reservationUid: 'uid-regression-current',
    activeSeats: 0, activePlayerIds: [], pendingSeats: 1,
    reservationExpiresAt: Date.now() + 120000
  };
  const queuedFake = createFakeFirestore(oldFullRoom(false, Date.now()), null, queuedFreshRoot, {
    beforeCommit: async transactionNumber => {
      if (transactionNumber === 2) {
        signalOldTransaction();
        await oldTransactionGate;
      }
    }
  });
  const queuedGD = require('./harness')();
  const queuedUser = {
    uid: 'uid-regression-current',
    displayName: 'Regression Tester',
    email: 'regression@example.invalid',
    isAnonymous: false
  };
  const queuedAuth = {
    currentUser: queuedUser,
    onAuthStateChanged(callback) { callback(queuedUser); return () => {}; },
    signInAnonymously: async () => ({ user: queuedUser })
  };
  global.firebase = {
    apps: [{}],
    firestore: () => queuedFake.db,
    auth: () => queuedAuth
  };
  queuedGD.Net.init();
  queuedGD.Net.setMyId('p_old_0');
  await queuedGD.Net.join({ code: '8888', name: '舊玩家', asMode: 'online' });
  const capturedOldRoom = queuedGD.Net.room();
  const pendingOldAction = queuedGD.Net.actOnRoom(capturedOldRoom, draft => {
    draft.updatedAt = Date.now();
    return true;
  }, 'online');
  await oldTransactionReached;

  queuedGD.Net.setMyId(newPlayerId);
  const queuedFreshJoin = queuedGD.Net.join({
    code: '8888', name: '新房主', asMode: 'online', _workerFreshReservation: true
  });
  // Let join enter its hard-leave/drain path before releasing the old write.
  await new Promise(resolve => setTimeout(resolve, 0));
  releaseOldTransaction();
  const [oldActionResult, queuedFreshRoom] = await Promise.all([pendingOldAction, queuedFreshJoin]);
  assert.strictEqual(oldActionResult, true, 'the prior queued room transaction should finish');
  assert.deepStrictEqual(queuedFreshRoom.players.map(player => player.id), [newPlayerId],
    'a queued old-room commit must not replace the pristine fresh room before its transaction');
  assert.deepStrictEqual(queuedFake.documents.get(queuedFake.roomPath).playerIds, [newPlayerId],
    'the Firestore document must contain only the newly reserved host after fresh replacement');
  assert.strictEqual(queuedFake.documents.get(queuedFake.roomPath).hostId, newPlayerId,
    'the fresh room host must not revert to the retired host after a queued action');
  queuedGD.Net.leave(true, true);

  // Execute the exact production roster helper so the v68 away-count
  // ReferenceError cannot regress behind a source-only assertion.
  const rosterSource = body(net, '  function summarizeLobbyRoster(data, source) {', '\n  const Net = {');
  const summarizeLobbyRoster = vm.runInNewContext('(' + rosterSource + ')');
  const rosterSummary = summarizeLobbyRoster({ players: [
    { id: 'a', name: 'A', seatIndex: 0, seatStatus: 'active' },
    { id: 'a2', name: 'A2', seatIndex: 0, seatStatus: 'active' },
    { id: 'b', name: 'B', seatIndex: 1, seatStatus: 'away' },
    { id: 'bot', name: 'Bot', seatIndex: 2, seatStatus: 'active', isBot: true },
    { id: 'vacant', name: '', seatIndex: 3, seatStatus: 'vacant' }
  ] }, 'online');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(rosterSummary)), {
    humans: ['A2'], away: ['B'], bots: 1, total: 1, vacancies: 6
  }, 'the live online roster path must calculate ready, away, bot and vacant counts without ReferenceError');

  const readRetrySource = body(net, '  async function readWithRetry(', '\n\n  // A spectator');
  const readWithRetry = vm.runInNewContext('(' + readRetrySource + ')', {
    withTimeout: promise => promise,
    FirestoreRetry: require('../js/core/firestore-retry.js'),
    AbortController: undefined,
    isFinalFirestoreError: error => String(error && error.code || '') === 'permission-denied',
    sleep: async () => {},
    console: { warn() {} }
  });
  let transientReadAttempts = 0;
  const recoveredRoom = await readWithRetry(() => {
    transientReadAttempts += 1;
    if (transientReadAttempts === 1) {
      const error = new Error('unavailable');
      error.code = 'unavailable';
      throw error;
    }
    return Promise.resolve({ roomId: '6337' });
  }, 15000, '房間');
  assert.strictEqual(transientReadAttempts, 2,
    'a transient unavailable room-read error must retry exactly once');
  assert.strictEqual(recoveredRoom.roomId, '6337',
    'a retried room read must keep the originally requested room identity');
  let deniedReadAttempts = 0;
  await assert.rejects(() => readWithRetry(() => {
    deniedReadAttempts += 1;
    const error = new Error('permission denied');
    error.code = 'permission-denied';
    throw error;
  }, 15000, '房間'), /permission denied/);
  assert.strictEqual(deniedReadAttempts, 1,
    'a permanent permission failure must not be retried');

  console.log('online room listener/lobby/leave-seat/closed-room-replacement/queued-action regression PASS');
  // The loaded game modules leave timers open; exit explicitly so CI cannot hang after PASS.
  process.exit(0);
})().catch(error => {
  console.error('online room closed-room-replacement regression FAIL', error);
  process.exit(1);
});
