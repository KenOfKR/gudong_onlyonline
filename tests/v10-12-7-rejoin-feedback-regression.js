'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const security = read('js/room-security.js');
const home = read('js/ui/home.js');

assert.match(security, /const WORKER_REQUEST_TIMEOUT_MS = 15000[\s\S]*new AbortController\(\)[\s\S]*controller\.abort\(\)[\s\S]*signal: controller\.signal/,
  'Worker ensure/activate requests must have a bounded abortable timeout');
assert.match(security, /房間授權服務連線逾時[\s\S]*回到牌桌[\s\S]*重試/,
  'a timed-out rebind must preserve the failure reason and tell the player how to retry');
assert.match(security, /房間授權服務連線失敗[\s\S]*原始錯誤[\s\S]*回到牌桌/,
  'a failed Worker transport must surface the original transport error and a retry path');
assert.match(security, /Net\.setMyId\(reservation\.playerId\)[\s\S]*originalJoin\(joinOptions\)[\s\S]*Security\.activateOwnSeat\(joined\)[\s\S]*Security\.afterJoin/,
  'rebind must use the Worker UID mapping, then complete the real Room, Seat and UID checks');

assert.match(home, /if \(firebaseStatus\.pending\) UI\.toast\('正在完成 Firebase 身分驗證並連線房間，請稍候…'/,
  'the baseline Join flow must show visible progress while Firebase authentication is pending');
assert.match(home, /UI\.toast\('加入失敗：' \+ raw, 'warn'\)/,
  'the baseline Join error UI must preserve the original failure reason');
assert.match(security, /房間授權服務連線失敗[\s\S]*原始錯誤[\s\S]*回到牌桌/,
  'the trusted rebind failure path must retain the original transport error and actionable retry path');
assert.match(home, /finally \{\s*enterInFlight = false;/,
  'failed or timed-out joins must release the in-flight lock so retry is possible');

console.log('v10.12.7 join/rebind feedback regression PASS: bounded Worker wait, visible progress, original error, retry path, and trusted UID-seat sequence.');
