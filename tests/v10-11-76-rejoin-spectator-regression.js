'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const security = read('js/room-security.js');
const board = read('js/ui/board.js');
const css = read('css/style.css');

assert.match(security, /function isNewMidGameJoinRejection\(error\)[\s\S]*status === 403 \|\| status === 409[\s\S]*path === '\/v1\/seat\/ensure'/,
  'known revoked-seat and stale UID authorization denials must permit observer fallback');
assert.match(security, /'原座位目前無法恢復，改以唯讀觀戰身分重新加入。'/,
  'a kicked former player must not be stranded by the exact Worker ensure-seat denial');
assert.match(security, /'此座位目前沒有有效的重新加入或 Bot 取回授權。'/,
  'a revoked seat must have a safe read-only observer fallback');
assert.match(security, /'Firebase UID 與座位綁定不一致，已拒絕使用此座位。'/,
  'stale UID binding mismatch must not block read-only observation');
assert.match(security, /pageObserverId = String\(id\) \+ '_' \+ PAGE_OBSERVER_NONCE\.slice\(0, 12\)/,
  'each old/new tab must receive an independent observer session ID');
assert.match(security, /spectatorOnly: true/,
  'observer fallback must enter the existing read-only spectator join path');

assert.match(board, /const canRequestVacantSeat = Net\.mode\(\) === 'online'[\s\S]*seatStatus === 'vacant' && !isPlayer/,
  'any non-seated room visitor can request a released seat');
assert.match(board, /seatStatus === 'vacant' && !canRequestVacantSeat[\s\S]*is-empty/,
  'vacant label is suppressed whenever the actionable 坐下 label is shown');
assert.match(board, /class="seat-state-label is-request gd-seat-request-btn"[^>]*>坐下<\/button>/,
  'the seat request control itself is the single visible 坐下 state label');
assert.match(board, /seatStatus === 'away'[\s\S]*is-away/,
  'away seats render exactly the 暫離 state label');
assert.match(css, /\.seat \.seat-state-label[\s\S]*top:50%;[\s\S]*left:50%;[\s\S]*background:transparent/,
  'seat state labels are centered and have no background plate');
assert.match(css, /\.seat \.seat-state-label\.is-request[\s\S]*pointer-events:auto/,
  'the centered 坐下 label remains clickable');

console.log('PASS v10.11.76 rejoin/spectator regression: kicked-seat observer fallback, UID mismatch fallback, per-tab observer identity, any visitor seat application, exclusive centered seat labels.');
