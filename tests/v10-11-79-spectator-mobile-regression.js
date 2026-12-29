'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const net = read('js/net.js');
const security = read('js/room-security.js');
const html = read('index.html');
const config = read('js/config.js');
const sw = read('sw.js');

if (!net.includes('verifySpectatorRegistration')) throw new Error('spectator registration verification missing');
if (!net.includes('SPECTATOR_PRESENCE_UNCONFIRMED')) throw new Error('actionable spectator failure code missing');
if (!net.includes('SPECTATOR_UID_STILL_SEATED')) throw new Error('active UID seat collision guard missing');
if (!net.includes("String(item.uid || '') !== spectatorUid")) throw new Error('spectator UID dedupe missing');
if (!net.includes("GD.bus.emit('spectatorJoined', room)")) throw new Error('spectator success event missing');
if (!security.includes('hasOwnPublicHumanSeat')) throw new Error('v10.11.78 false-downgrade guard was removed');
if (!html.includes('打字／快捷詞(手機版)') || html.includes('打字／快捷詞(手機板)')) throw new Error('mobile label must use 版');
if (!html.includes('10.11.79') || !config.includes("VERSION: '10.11.79'") || !sw.includes('gudong-v10.11.79-shell')) {
  throw new Error('release version/cache markers are inconsistent');
}
console.log('v10.11.79 spectator registration/mobile copy regression: PASS');
