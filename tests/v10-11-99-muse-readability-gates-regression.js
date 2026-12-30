'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const css = read('css/style.css');
const board = read('js/ui/board.js');
const html = read('index.html');
const config = read('js/config.js');
const sw = read('sw.js');
assert.equal(read('VERSION.txt').trim(), '10.11.101');
assert.match(config, /VERSION:\s*'10\.11\.101'/);
assert.match(html, /css\/style\.css\?v=10\.11\.101/);
assert.match(sw, /gudong-v10\.11\.101-shell/);
const muse = css.slice(css.indexOf('/* v10.11.99 — MUSE readability'));
assert(muse.length > 0, 'v99 MUSE-only visual rules must exist');
assert(!/(^|\n)\s*(?!body\.muse-mode)(?:#muse|\.muse-seat|\.muse-beast|\.muse-claim|\.muse-vote|\.muse-effect)/.test(muse),
  'new dashboard selectors must remain MUSE-only');

// 1. Main Chinese text is legible, not 7–10px microcopy.
assert.match(muse, /#museConsole \.muse-cell > div \{ font-size:14px/);
assert.match(muse, /#museConsole \.muse-cell h3 \{ font-size:14px/);
assert.match(muse, /#museConsole \.muse-action-strip strong \{ font-size:16px/);
assert.match(muse, /#home \.panel-h \{ font-size:15px/);
assert.match(muse, /#home \.btn \{ min-height:34px[\s\S]*?font-size:13px/);

// 2. Eight seats are larger and the local player's own seat is explicitly tagged.
assert.match(board, /Array\.from\(\{length:8\}/);
assert.match(board, /const isMe = String\(player\.id\) === viewerId/);
assert.match(board, /muse-me-badge">我/);
assert.match(board, /\$\{isMe \? 'is-me' : ''\}/);
assert.match(muse, /\.muse-seat-name b \{[\s\S]*?font-size:15px/);
assert.doesNotMatch(muse, /\.muse-seat-card \{[^}]*min-height:/, 'seat cards must not impose a MUSE-only fixed row height');
assert.match(muse, /\.muse-seat-name b \{[\s\S]*?font-size:15px/);

// 3. Content wraps within bounds and active turn is visibly red/blinking.
assert.match(muse, /overflow-wrap:anywhere/);
assert.match(muse, /white-space:normal/);
assert.match(muse, /@keyframes museActingSeatBlink/);
assert.match(muse, /\.muse-seat-card\.is-current[\s\S]*?animation:museActingSeatBlink/);
assert.match(muse, /\.muse-gate strong\.is-blocked[\s\S]*?museGateBlink/);

// 4. Private vote notebook and vote type are enlarged and visually emphasized.
assert.match(muse, /#museVoteType \{ font-size:16px/);
assert.doesNotMatch(muse, /#museVoteType \{[^}]*min-height:/, 'vote type emphasis must use typography, not a custom panel height');
assert.match(muse, /#museVoteMemo \{ font-size:15px/);
assert.doesNotMatch(muse, /#museVoteMemo \{[^}]*min-height:/, 'private notes must not impose a custom panel height');
assert.match(muse, /\.muse-vote-summary strong \{ font-size:16px/);
assert.match(muse, /\.muse-vote-counts strong \{ font-size:16px/);

// 5. Decorative frame and neon borders are deliberately subdued.
assert.match(muse, /\.muse-frame::before \{ border:1px solid rgba\(150,190,190,\.22\)[\s\S]*?box-shadow:none/);
assert.match(muse, /\.muse-frame-edge \{ color:rgba\(174,205,202,\.28\)/);
assert.match(muse, /\.muse-console \{ border:1px solid rgba\(150,190,190,\.42\)/);

// 6. Every waiting state names the missing seats/condition instead of a generic wait.
const renderer = board.slice(board.indexOf('function renderMuseTerminal'), board.indexOf('function renderIntel'));
assert.match(renderer, /const missingSeatLabels = Array\.from\(\{length:8\}/);
assert.match(renderer, /目前是電腦玩家，缺真人/);
assert.match(renderer, /不能開始：缺/);
assert.match(renderer, /activeHumanCount/);
assert.match(renderer, /缺操作人：本回合尚未指定玩家/);
assert.match(renderer, /缺發言者：本輪尚未指定玩家/);
assert.match(renderer, /尚缺 \$\{Number\(progress\.pendingCount\)\} 位玩家提交/);
assert.match(renderer, /缺提交進度：尚未取得本階段有效的全員提交狀態/);
assert.match(renderer, /classList\.toggle\('is-blocked', gateBlocked\)/);
assert.match(html, /id="museTodoGate"/);
assert.match(html, /class="muse-gate"/);

// The new styles must not introduce any non-MUSE global selector outside keyframes/media.
for (const line of muse.split('\n')) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('/*') || trimmed.startsWith('*') ||
      trimmed.startsWith('@') || trimmed.startsWith('}') || trimmed.startsWith('{') ||
      trimmed.startsWith('0%') || trimmed.startsWith('50%') || trimmed.startsWith('100%')) continue;
  if (trimmed.includes('{')) assert.match(trimmed, /^body\.muse-mode/, 'new style selector must be scoped: ' + trimmed);
}
console.log('v10-11-99-muse-readability-gates-regression: all six requirements passed');
