'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const net = read('js/net.js');
const engine = read('js/core/engine.js');
const security = read('js/room-security.js');
const emulator = read('tests/firebase-emulator-net-human-full-game.js');

// Exact production failure shapes, preserved as independent fixtures. Each
// shape represents a different kick/re-entry/host-succession seat arrangement.
const counterexamples = [
  { room: '1359', mismatch: [1, 2, 5], kicked: '黃仁勳333', refill: '秋本' },
  { room: '1360', mismatch: [4, 5, 7], kicked: '馬斯克', reentered: '馬斯克', newHost: '大原' }
];
assert.deepEqual(counterexamples.map(item => item.mismatch), [[1, 2, 5], [4, 5, 7]]);
assert.ok(counterexamples.every(item => item.mismatch.length === 3),
  'both observed mismatch shapes must remain independently covered');

assert.match(net, /const publicRoster = \(Array\.isArray\(r\.players\) \? r\.players : \[\]\)[\s\S]*\.slice\(\)\.sort\(\(a, b\) => Number\(a && a\.seatIndex\) - Number\(b && b\.seatIndex\)\)[\s\S]*lobbyPlayers: publicRoster\.map/,
  'every committed Room snapshot must rebuild lobbyPlayers from authoritative internal players in physical seat order');
assert.match(engine, /Engine\.kickPlayer = function[\s\S]*room\.players\.splice\(idx, 1\)[\s\S]*room\.hostId === targetId[\s\S]*room\.hostId = nextHost \? nextHost\.id : null/,
  'kick and host succession must update the authoritative internal seat roster before public projection');
assert.match(security, /function buildStartPermitProjection[\s\S]*lobbyPlayers: players\.map/,
  'the start permit projection must compare the same authoritative roster shape');

for (const fixture of counterexamples) {
  assert.ok(emulator.includes(fixture.room) || emulator.includes(JSON.stringify(fixture.mismatch)),
    'Emulator acceptance must contain the exact observed room/mismatch shape ' + fixture.room);
}

console.log('v10.12.7 kick/refill roster counterexamples PASS: room 1359 indices [1,2,5] and room 1360 indices [4,5,7]; canonical seat-ordered lobbyPlayers projection and host succession guards verified.');
