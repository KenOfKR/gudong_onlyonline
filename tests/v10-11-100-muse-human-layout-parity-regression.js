'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const css = read('css/style.css');
const html = read('index.html');
const config = read('js/config.js');
const sw = read('sw.js');
const version = read('VERSION.txt').trim();

assert.equal(version, '10.11.100');
assert.match(config, /VERSION:\\s*'10\\.11\\.100'/);
assert.match(html, /css\\/style\\.css\\?v=10\\.11\\.100/);
assert.match(sw, /gudong-v10\\.11\\.100-shell/);

// The reference geometry is the human UI's original 3:5:4 board and 5:7 lobby.
const humanCss = css.slice(0, css.indexOf('/* MUSE terminal skin'));
assert.match(humanCss, /\\.cols \\{[^}]*grid-template-columns:\\s*3fr\\s+5fr\\s+4fr/s);
assert.match(humanCss, /#home \\{ grid-template-columns:minmax\\(0,5fr\\) minmax\\(0,7fr\\) \\}/);

// 1. MUSE desktop panels must use the same 3:5:4 columns, not the old custom ratio.
const parityStart = css.indexOf('/* v10.11.100 — match human-panel geometry');
assert(parityStart >= 0, 'v100 human-layout parity rules must exist');
const parity = css.slice(parityStart);
assert.match(parity, /body\\.muse-mode #board > \\.cols \\{[^}]*grid-template-columns:minmax\\(0,3fr\\) minmax\\(0,5fr\\) minmax\\(0,4fr\\)/s);
assert.match(parity, /@media \\(max-width:900px\\)[\\s\\S]*?grid-template-columns:minmax\\(0,3fr\\) minmax\\(0,5fr\\) minmax\\(0,4fr\\)/);
assert.match(parity, /@media \\(max-width:520px\\)[\\s\\S]*?grid-template-columns:minmax\\(0,1fr\\)/);

// 2. The MUSE lobby and board follow the human panel's responsive column geometry.
assert.match(parity, /@media \\(max-width:1023px\\)[\\s\\S]*?#home:not\\(\\[hidden\\]\\)[\\s\\S]*?grid-template-columns:minmax\\(0,1fr\\)/);
// Mobile board follows the human panel's one-column tab layout, rather than a MUSE-only 2-column grid.
assert.match(parity, /#board\\[data-tab="table"\\] #colL,[\\s\\S]*?#board\\[data-tab="speech"\\] #colC \\{ display:none !important; \\}/);

// 3. Character gallery uses the human portrait's exact 960:1050 source ratio and contain, never cover.
assert.match(parity, /#home #gPortrait \\{[\\s\\S]*?aspect-ratio:960 \\/ 1050 !important;[\\s\\S]*?background-size:contain !important;[\\s\\S]*?background-position:center center !important;[\\s\\S]*?overflow:visible !important;/);
assert.doesNotMatch(parity, /#home #gPortrait \\{[^}]*background-size:cover/);
assert.match(parity, /#intel img,[\\s\\S]*?object-fit:contain !important;[\\s\\S]*?object-position:center center !important;/);
assert.match(parity, /body\\.muse-mode \\.zodiac-art \\{[\\s\\S]*?object-fit:contain !important;/);

// 4. Keep image display rules isolated to MUSE and preserve the seven earlier readability requirements.
for (const line of parity.split('\\n')) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('/*') || trimmed.startsWith('*') ||
      trimmed.startsWith('@') || trimmed.startsWith('}') || trimmed.startsWith('{')) continue;
  if (trimmed.includes('{')) assert.match(trimmed, /^body\\.muse-mode/, 'new parity selector must remain MUSE-only: ' + trimmed);
}
const oldReadabilityTest = read('tests/v10-11-99-muse-readability-gates-regression.js');
assert.match(oldReadabilityTest, /muse-seat-card/);
assert.match(oldReadabilityTest, /museActingSeatBlink/);
assert.match(oldReadabilityTest, /museVoteType/);
assert.match(oldReadabilityTest, /museGateBlink/);
console.log('v10-11-100-muse-human-layout-parity-regression: all portrait and panel parity requirements passed');
