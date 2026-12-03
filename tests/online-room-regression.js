'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const net = fs.readFileSync(path.join(root, 'js/net.js'), 'utf8');
const security = fs.readFileSync(path.join(root, 'js/room-security.js'), 'utf8');
const engine = fs.readFileSync(path.join(root, 'js/core/engine.js'), 'utf8');
const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');

function body(source, start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + start.length);
  assert(a >= 0 && b > a, 'missing source region: ' + start);
  return source.slice(a, b);
}

// Seat/UID listeners must not be installed before trusted registration.
const watcher = body(security, '  function watchOwnBinding(room) {', '  async function registerOwnSeat(room)');
assert(watcher.includes('if (!boundKeys.has(key) || bindingWatchers.has(key)) return;'),
  'watchOwnBinding must require a verified binding before creating listeners');
assert(watcher.includes('if (bindingWatchers.get(key) === stop) bindingWatchers.delete(key);'),
  'terminal listener failures must remove their watcher key');
assert(watcher.includes('if (stopped) return; // Ignore a terminal callback'),
  'a queued listener error after intentional unsubscribe must be ignored');
assert(watcher.includes('boundKeys.delete(key);\n      stop();'),
  'terminal listener failures must clear local authorization');
assert(watcher.includes('if (offSeat) offSeat()') && watcher.includes('if (offUid) offUid()'),
  'terminal listener failures must unsubscribe both listeners');

const afterJoin = body(security, '    async afterJoin(room) {', '    registerOwnSeat,');
assert(afterJoin.indexOf('await registerOwnSeat(room)') >= 0,
  'afterJoin must run trusted registration');
assert(afterJoin.indexOf('watchOwnBinding(room)') > afterJoin.indexOf('await registerOwnSeat(room)'),
  'afterJoin must create own-binding listeners only after registration');
const ensureAuthority = body(security, '  async function ensureAuthority(room) {', '  async function hasBeastSeal(');
assert(!ensureAuthority.includes('watchOwnBinding(room)'),
  'ensureAuthority must not create a seat listener before registerOwnSeat');

const refresh = body(security, '    refresh(room) {', '    stop() {');
assert(refresh.indexOf('watchOwnBinding(room)') > refresh.indexOf('registerOwnSeat(room)'),
  'refresh must create own-binding listeners only after registerOwnSeat');

// A closed cloud room must never be presented as a local Solo fallback.
const lobby = body(net, '    async lobby() {', '\n  };');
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

// Normal human leave must stop binding listeners before Room.playerIds changes.
const leaveSection = body(net, '    leave(silent, hardStop = false) {', '    adoptInBackground(data, srcMode) {');
const activeLeaveBranch = leaveSection.slice(leaveSection.indexOf("if (!hardStop && room && room.status !== 'waiting' && room.status !== 'gameover')"));
assert(activeLeaveBranch.indexOf('prepareOwnSeatLeave(leavingRoom)') >= 0,
  'active-game leave must stop Seat/UID listeners');
assert(activeLeaveBranch.indexOf('prepareOwnSeatLeave(leavingRoom)') < activeLeaveBranch.indexOf('Net.actOnRoom(leavingRoom'),
  'active-game listener cleanup must precede Room transaction');

const waitingLeaveBranch = leaveSection.slice(leaveSection.indexOf("if (!hardStop && room && (room.status === 'waiting' || room.status === 'gameover'))"));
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

// A remote close event must invalidate local copies and active listeners.
const subscribe = body(net, '  function subscribe(key) {', '  GD.Net = Net;');
assert(subscribe.includes('GD.store.remove(C.STORAGE.room + closedRoomId);'),
  'a cloud close must remove the local room copy');
assert(subscribe.includes('if (room && String(room.roomId) === closedRoomId) room = null;'),
  'a cloud close must clear the foreground room');
assert(subscribe.includes('if (bgRoom && String(bgRoom.roomId) === closedRoomId) bgRoom = null;'),
  'a cloud close must clear the background room');

// Both the regular page and the Service Worker must fetch the patched assets.
const assetVersion = (text, file) => { const m = text.match(new RegExp(file.replace(/[.]/g, '\\.') + '\\?v=([0-9.]+)')); return m && m[1]; };
for (const file of ['js/net.js', 'js/room-security.js', 'js/core/engine.js']) {
  assert(assetVersion(index, file) && assetVersion(index, file) === assetVersion(sw, file), file + ' version differs between index.html and sw.js');
}
assert(sw.includes('gudong-v' + assetVersion(index, 'js/room-security.js') + '-shell'), 'sw cache name must match room-security.js version');

const GD = require('./harness')();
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

console.log('online room listener/lobby/leave-seat regression PASS');
// The loaded game modules leave timers open; exit explicitly so CI cannot hang after PASS.
process.exit(0);
