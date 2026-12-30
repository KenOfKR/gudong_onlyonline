'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const css = read('css/style.css');
const html = read('index.html');
const config = read('js/config.js');
const sw = read('sw.js');
assert.equal(read('VERSION.txt').trim(), '10.11.101');
assert.match(config, /VERSION:\s*'10\.11\.101'/);
assert.match(html, /css\/style\.css\?v=10\.11\.101/);
assert.match(sw, /gudong-v10\.11\.101-shell/);

// Preserve v100's complete character portrait rendering while v101 corrects the in-room grid.
assert.match(css, /#home #gPortrait \{[\s\S]*?aspect-ratio:960 \/ 1050 !important;[\s\S]*?background-size:contain !important;[\s\S]*?background-position:center center !important;/);
assert.doesNotMatch(css, /#home #gPortrait \{[^}]*background-size:cover/);
assert.match(css, /#intel img,[\s\S]*?object-fit:contain !important;[\s\S]*?object-position:center center !important;/);
assert.match(css, /body\.muse-mode \.zodiac-art \{[\s\S]*?object-fit:contain !important;/);

// Preserve the earlier MUSE readability, identity, vote and gate requirements.
const readability = read('tests/v10-11-99-muse-readability-gates-regression.js');
assert.match(readability, /muse-seat-card/);
assert.match(readability, /museActingSeatBlink/);
assert.match(readability, /museVoteType/);
assert.match(readability, /museGateBlink/);
assert.match(html, /id="museNotebook"/);
assert.match(html, /id="museConsole"/);
console.log('v10-11-100 portrait and MUSE readability safeguards: PASS');
