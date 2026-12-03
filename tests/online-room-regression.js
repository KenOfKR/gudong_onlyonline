'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const net = fs.readFileSync(path.join(root, 'js/net.js'), 'utf8');
const security = fs.readFileSync(path.join(root, 'js/room-security.js'), 'utf8');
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
assert(!/watchOwnBinding\\(room\\);\\s*watchActiveSeals/.test(refresh),
  'refresh must not start the binding listener before the seat check');

// A closed cloud room must never be presented as a local Solo fallback.
const lobby = body(net, '    async lobby() {', '\\n  };');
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

// A remote close event must invalidate local copies and active listeners.
const subscribe = body(net, '  function subscribe(key) {', '  GD.Net = Net;');
assert(subscribe.includes('GD.store.remove(C.STORAGE.room + closedRoomId);'),
  'a cloud close must remove the local room copy');
assert(subscribe.includes('if (room && String(room.roomId) === closedRoomId) room = null;'),
  'a cloud close must clear the foreground room');
assert(subscribe.includes('if (bgRoom && String(bgRoom.roomId) === closedRoomId) bgRoom = null;'),
  'a cloud close must clear the background room');

// Both the regular page and the Service Worker must fetch the patched assets.
assert(index.includes('js/net.js?v=10.11.15') && index.includes('js/room-security.js?v=10.11.15'));
assert(sw.includes("gudong-v10.11.15-shell"));
assert(sw.includes('js/net.js?v=10.11.15') && sw.includes('js/room-security.js?v=10.11.15'));

console.log('online room listener/lobby ghost regression PASS');
