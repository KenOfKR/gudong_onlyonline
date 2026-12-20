'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const read = relative => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const home = read('js/ui/home.js');
const index = read('index.html');
const net = read('js/net.js');

assert.match(home, /UI\.on\('lobby',\s*renderLobby\)/,
  'the explicit lobby refresh action must remain wired');
assert.match(home, /renderGallery\(\);\s*renderHints\(\);\s*renderLobby\(\)/,
  'the lobby must still load once during home initialization');
assert.match(index, /data-act="lobby"[^>]*title="重新整理"/,
  'the manual refresh button must remain available');
assert.doesNotMatch(home, /setInterval\s*\([\s\S]{0,240}?renderLobby\s*\(/,
  'the home page must not periodically poll Firestore while idle');

const lobbyStart = net.indexOf('async lobby() {');
assert.notEqual(lobbyStart, -1, 'Net.lobby must exist');
const lobbyEnd = net.indexOf('\n    }\n  };', lobbyStart);
assert.notEqual(lobbyEnd, -1, 'Net.lobby must have a detectable end');
const lobbySource = net.slice(lobbyStart, lobbyEnd);
assert.match(lobbySource, /\.limit\(40\)\.get\(\)/,
  'the Firestore lobby query must keep its result limit');

console.log('Firebase idle-lobby cost regression PASS: no periodic home polling; initial and manual refresh retained; lobby query capped at 40.');
