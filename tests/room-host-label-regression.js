'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const html = read('index.html');
const board = read('js/ui/board.js');
const css = read('css/style.css');

assert.match(html, /<span class="pill mono" id="bRoom"><\/span>\s*<strong class="room-host-label" id="bHostName" role="status" aria-live="polite" hidden><\/strong>/,
  'host name must sit in the top-left board status row immediately beside the room identity');
assert.match(board, /const currentHost = \(room\.players \|\| \[\]\)\.find\(player =>[\s\S]*?String\(player\.id \|\| ''\) === String\(room\.hostId \|\| ''\'\)\);/,
  'host display must resolve the current host from the latest Room.hostId, not a cached host');
assert.match(board, /UI\.text\('bHostName', currentHost \? '房主：' \+ String\(currentHost\.name \|\| '未命名'\) : '房主：同步中'\);/,
  'host label must display 房主：暱稱 and a safe syncing fallback');
assert.match(board, /UI\.show\('bHostName', Net\.mode\(\) === 'online' \|\| String\(room\.mode \|\| ''\)\.toLowerCase\(\) === 'online'\);/,
  'host label must appear in online human and MUSE rooms and stay out of offline rooms');
const hostCssStart = css.indexOf('.room-host-label {');
const hostCssEnd = css.indexOf('/* ---------- 牌桌版面 ---------- */', hostCssStart);
assert.ok(hostCssStart >= 0 && hostCssEnd > hostCssStart, 'host label must have a self-contained style block');
const hostCss = css.slice(hostCssStart, hostCssEnd);
assert.match(hostCss, /max-width:min\(42vw, 260px\)/);
assert.match(hostCss, /overflow-wrap:anywhere/);
assert.doesNotMatch(hostCss, /grid-template-columns|width:\s*100%|position:\s*(fixed|absolute)/,
  'host label must not change the board grid proportions or overlay controls');
assert.doesNotMatch(html.slice(html.indexOf('id="bHostName"') - 80, html.indexOf('id="bHostName"') + 180), /MUSE/i,
  'the shared human host label must not contain MUSE wording');
console.log('Room host label regression (live Room.hostId, succession-safe text, shared Human/MUSE header, no layout changes): PASS');
