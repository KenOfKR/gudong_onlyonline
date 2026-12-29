'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const css = read('css/style.css');
const speech = read('js/ui/speech.js');
const consoleUi = read('js/ui/console.js');
const index = read('index.html');
const sw = read('sw.js');
const config = read('js/config.js');

assert.match(css, /\.seat \.seat-state-label[\s\S]*font-family:ui-monospace,Consolas,monospace;[\s\S]*font-weight:800;/,
  'seat labels must match room header monospace family and 800 weight');
assert.match(css, /border:2px solid var\(--seat-state-border, #fff\);[\s\S]*background:transparent !important;/,
  'state labels need a colored outline frame but no solid background');
assert.match(css, /-webkit-text-stroke:\.8px #000;/,
  'seat label text must have a black outline');
assert.match(css, /\.seat \.seat-state-label\.is-empty \{ --seat-state-border:#ef4444;/,
  'empty label has a distinct red frame');
assert.match(css, /\.seat \.seat-state-label\.is-request \{[\s\S]*--seat-state-border:#f59e0b;/,
  '坐下 application label has a distinct amber frame');
assert.match(css, /\.seat \.seat-state-label\.is-away \{ --seat-state-border:#3b82f6;/,
  '暫離 label has a distinct blue frame');

assert.match(speech, /data-arg="老朝奉本人大家一起投">老朝奉本人投…/,
  'mobile quick phrase typo 部分 must be corrected to 本人');
assert.doesNotMatch(speech, /老朝奉部分大家一起投/,
  'old malformed quick phrase must not remain');
assert.match(consoleUi, /調整發言順序，並選擇印章顏色/,
  'mobile room instruction must say 發言順序');
assert.doesNotMatch(consoleUi, /調整發言序，/,
  'old truncated wording 發言序 must not remain');

assert.match(index, /v10\.11\.77/);
assert.match(config, /VERSION: '10\.11\.77'/);
assert.match(sw, /gudong-v10\.11\.77-shell/);
console.log('PASS v10.11.77 seat label typography/frame and mobile copy regression.');
