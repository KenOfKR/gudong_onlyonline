/* v10.11.13: online coordinator ownership is explicit; stale heartbeats never auto-elect. */
'use strict';
const assert = require('assert');
const GD = require('./harness')();
const { Engine, Net, Driver } = GD;
const room = Engine.newRoom('MANUALHOST', 'human_1');
Engine.addPlayer(room, { id: 'human_1', name: '真人一', isBot: false });
Engine.addPlayer(room, { id: 'human_2', name: '真人二', isBot: false });
room.status = 'discussion'; room.hostBeat = Date.now() - 86400000;
Net.mode = () => 'online'; Net.setMyId('human_2');
GD.RoomSecurity = { isCoordinator: r => String(r.hostId) === String(Net.myId) && r.trusted === true };
assert.strictEqual(Driver.isDriver(room), false, 'stale hostBeat cannot auto-elect a coordinator');
room.hostId = 'human_2'; room.trusted = true;
assert.strictEqual(Driver.isDriver(room), true, 'explicit trusted host assignment selects the coordinator');
console.log('manual coordinator regression PASS'); process.exit(0);
