'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const security = read('js/room-security.js');
const css = read('css/style.css');

assert.match(security, /function hasOwnPublicHumanSeat\(roomData, uid\)[\s\S]*roomData\.playerAuth[\s\S]*player\.isBot === true[\s\S]*seatStatus[\s\S]*bindings\.get\(playerId\) === wantedUid/,
  'the fallback guard must identify a non-vacant, non-bot public seat bound to the current Firebase UID');
assert.match(security, /const publicRoom = await readRoomForSpectating\(targetRoomCode\);[\s\S]*hasOwnPublicHumanSeat\(publicRoom, nowUid\(\)\)[\s\S]*setTimeout\(resolve, 200\)[\s\S]*workerRequest\('\/v1\/seat\/ensure'/,
  'a still-listed UID-matched human must get one ensure retry before any observer fallback');
assert.match(security, /console\.error\('\[room-security\] observer fallback blocked', \{[\s\S]*code: String\(retryError && retryError\.code \|\| 'SEAT_RESTORE_DENIED'\)/,
  'if the retry still fails, fail closed and log only the denial code without exposing player or UID values');
assert.doesNotMatch(security, /UID-matched human seat remains in room; observer fallback blocked/,
  'the former diagnostic containing identity details must not remain in production logs');
assert.match(security, /if \(hasOwnPublicHumanSeat\(publicRoom, nowUid\(\)\)\) \{[\s\S]*reservation = await workerRequest[\s\S]*\} else \{[\s\S]*const spectatorId = getObserverId\(\)/,
  'observer fallback is only reachable when no matching human seat remains in the public roster');

assert.match(css, /\.seat \.seat-state-label[\s\S]*top:50%;[\s\S]*left:50%;[\s\S]*border:0;[\s\S]*background:transparent !important;[\s\S]*box-shadow:none;[\s\S]*font-family:ui-monospace,Consolas,monospace;[\s\S]*font-size:18px;[\s\S]*font-weight:800;[\s\S]*-webkit-text-stroke:\.8px #000;/,
  'seat labels remain centered, transparent, borderless, large, header-matched and black-stroked');
assert.doesNotMatch(css, /seat-state-border|border:\s*2px solid var\(--seat-state-border/,
  'colored state frames must be removed');
assert.match(css, /\.seat \.seat-state-label\.is-request[\s\S]*pointer-events:auto/,
  'the borderless 坐下 label remains actionable');

console.log('PASS v10.11.78 seat rejoin protection and borderless label regression.');
