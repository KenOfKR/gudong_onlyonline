'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const consoleUi = fs.readFileSync(path.join(root, 'js/ui/console.js'), 'utf8');
const boardUi = fs.readFileSync(path.join(root, 'js/ui/board.js'), 'utf8');
const security = fs.readFileSync(path.join(root, 'js/room-security.js'), 'utf8');
const net = fs.readFileSync(path.join(root, 'js/net.js'), 'utf8');
const engine = fs.readFileSync(path.join(root, 'js/core/engine.js'), 'utf8');

const startHandler = consoleUi.slice(
  consoleUi.indexOf("UI.on('startNow'"),
  consoleUi.indexOf("UI.on('skill',")
);
assert.ok(startHandler.includes('reportStartFailure('),
  'every start preflight/guard failure must use the visible error reporter');
assert.ok(startHandler.includes('throwOnFinalError: true'),
  'online start must propagate final Firestore transaction errors to the handler');
assert.ok(startHandler.includes("if (!started)"),
  'both online and offline false results must be surfaced');
assert.ok(startHandler.includes("error.code"),
  'the visible start error must retain the original Firestore/Worker error code');
assert.ok(consoleUi.includes('role="alert"') && consoleUi.includes('startFailureMessage'),
  'the start error must remain visible in the waiting-room panel, not only a transient toast');
assert.ok(!startHandler.includes('if (!started && !onlineRoom)'),
  'online false results must never be silently ignored');

const shiftHandler = boardUi.slice(
  boardUi.indexOf("UI.on('shift',"),
  boardUi.indexOf("UI.on('color',")
);
assert.ok(shiftHandler.includes('throwOnFinalError: true'),
  'seat-shift transaction errors must reach the UI handler');
assert.ok(shiftHandler.includes('GD.RoomSecurity.refreshRoomPresence'),
  'a successful online seat shift must immediately refresh Worker-owned room activity');
assert.ok(shiftHandler.indexOf('refreshRoomPresence') < shiftHandler.indexOf('Net.act('),
  'Worker-owned room activity must be confirmed before committing the seat shift');
assert.ok(shiftHandler.indexOf('if (!refreshed)') < shiftHandler.indexOf('Net.act('),
  'a failed Worker presence check must stop the seat-shift transaction');
assert.ok(shiftHandler.includes('換座失敗：'),
  'seat-shift errors must be visible to the player');

assert.ok(security.includes('refreshRoomPresence(room)') &&
  security.includes('return sendRoomPresence(room)'),
  'the public refresh API must delegate to the existing authenticated Worker presence route');

assert.ok(net.includes('const publicRoster =') &&
  net.includes('.slice().sort((a, b) => Number(a && a.seatIndex) - Number(b && b.seatIndex))'),
  'public playerIds/playerAuth/lobbyPlayers must serialize in physical seat order after Engine.shiftSeat');
assert.ok(engine.includes('Number(p && p.seatIndex) === target'),
  'seat swapping must compare normalized numeric seat indexes from legacy snapshots');
assert.ok(security.includes('.slice().sort((a, b) => Number(a && a.seatIndex) - Number(b && b.seatIndex))'),
  'client start permit projection must use the same physical-seat order as Firestore Rules');
assert.ok(security.includes('房間真人在席更新失敗（'),
  'Worker presence failures must be visible instead of console-only');
assert.ok(net.includes("Net.commit(result.clean)") &&
  net.includes('activeWasForeground && room === active'),
  'a successful room mutation must retain the active foreground room object');

console.log('Online start error visibility + seat-shift room-presence regression: PASS');
