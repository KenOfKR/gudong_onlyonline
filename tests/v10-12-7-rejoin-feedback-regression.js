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

assert.match(home, /正在連線並恢復原本的真人座位/,
  'the Join click must immediately produce visible progress feedback');
assert.match(home, /加入失敗：' \+ raw \+ '。請確認網路／登入狀態後，點擊「回到牌桌」重試。/,
  'the normal Join error UI must show the original error and an actionable retry instruction');
assert.match(home, /finally \{\s*enterInFlight = false;/,
  'failed or timed-out joins must release the in-flight lock so retry is possible');

console.log('v10.12.7 join/rebind feedback regression PASS: bounded Worker wait, visible progress, original error, retry path, and trusted UID-seat sequence.');
