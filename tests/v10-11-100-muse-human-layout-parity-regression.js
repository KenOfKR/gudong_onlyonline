'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const read=file=>fs.readFileSync(path.join(__dirname,'..',file),'utf8');
const css=read('css/style.css'),html=read('index.html'),config=read('js/config.js'),sw=read('sw.js');
assert.equal(read('VERSION.txt').trim(),'10.12.2');
assert.match(config,/VERSION:\s*'10\.12\.1'/);
assert.match(html,/css\/style\.css\?v=10\.12\.1/);
assert.match(sw,/gudong-v10\.12\.1-shell/);
const humanBase=css.slice(0,css.indexOf('/* v10.12.1 MUSE rebuild'));
assert.match(humanBase,/\.cols \{[^}]*grid-template-columns:\s*3fr\s+5fr\s+4fr/s);
assert.match(humanBase,/#home \{ grid-template-columns:minmax\(0,5fr\) minmax\(0,7fr\); \}/);
const muse=css.slice(css.indexOf('/* v10.12.1 MUSE rebuild'));
assert(muse.length>0);
for(const forbidden of ['body.muse-mode #board > .cols','body.muse-mode #colL','body.muse-mode #colC','body.muse-mode #colR','body.muse-mode #home:not([hidden])','body.muse-mode #home:not([hidden])'])
 assert(!muse.includes(forbidden),'MUSE theme must not customize room/lobby geometry: '+forbidden);
assert.match(muse,/background-image:[\s\S]*repeating-linear-gradient/);
assert(muse.includes('body.muse-mode #home #gPortrait { background-size:contain'));
assert(muse.includes('body.muse-mode #intel img { object-fit:contain'));

assert.match(html,/class="muse-frame-edge muse-frame-top"/);
assert.match(html,/class="muse-frame-edge muse-frame-bottom"/);
assert.match(html,/class="muse-frame-edge muse-frame-left"/);
assert.match(html,/class="muse-frame-edge muse-frame-right"/);
assert(muse.includes('body.muse-mode:has(#board[data-my-turn="1"]) .muse-frame-edge'));
assert.match(muse,/border-radius:8px/);
assert.match(muse,/musePerimeterAlert/);
assert.match(muse,/position:fixed !important/);
assert.match(html,/data-act="museConsoleToggle"/,"MUSE drawer close control uses delegated data-act binding");
console.log('v10-12-1-muse-human-layout-parity-regression: static shared-skeleton guards PASS');
