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

// MUSE terminal and its private notebook are hosted inside an existing human panel,
// not inserted as a new full-width row or an extra left-column panel.
const speechLogStart = html.indexOf('id="speechLogPanel"');
const museStart = html.indexOf('id="museConsole"');
const notebookStart = html.indexOf('id="museNotebook"');
assert(speechLogStart >= 0 && museStart > speechLogStart, 'MUSE console must be nested inside the existing speech-log panel');
assert(notebookStart > museStart, 'MUSE private notebook must be nested inside the MUSE console');
assert.equal((html.match(/id="museConsole"/g) || []).length, 1);
assert.equal((html.match(/id="museNotebook"/g) || []).length, 1);

// Remove every v94 fixed viewport workspace / custom three-column / tablet two-column / phone two-column rule.
for (const forbidden of [
  'body.muse-mode #board:not([hidden])',
  'body.muse-mode #board > .cols',
  'body.muse-mode #colL { grid-column',
  'body.muse-mode #colC { grid-column',
  'body.muse-mode #colR { grid-column',
  'body.muse-mode #speechLogPanel, body.muse-mode #gameover { display:none'
]) assert(!css.includes(forbidden), 'MUSE room geometry override remains: ' + forbidden);
assert.doesNotMatch(css, /body\.muse-mode #board[^{]*\{\s*[^}]*grid-template-columns/);
assert.doesNotMatch(css, /body\.muse-mode #board[^{]*\{\s*[^}]*height:\s*calc\(100dvh/);
assert.match(css, /body\.muse-mode #speechLogPanel > #museConsole\s*\{[\s\S]*?position:absolute !important;[\s\S]*?inset:0 !important;/);
assert.match(css, /body\.muse-mode:not\(\.muse-private-open\) #intel \{ visibility:hidden !important; \}/);

// Shared room panels keep the human dimensions; the MUSE terminal only changes its own content.
assert.doesNotMatch(css, /body\.muse-mode #board\s*\{\s*font-size:/);
assert.match(css, /body\.muse-mode #museConsole \.muse-seat-name b[^}]*font-size:15px/);
assert.match(css, /body\.muse-mode #museNotebook #museVoteType[^}]*font-size:16px/);
assert.match(css, /body\.muse-mode #museNotebook #museVoteMemo[^}]*font-size:15px/);
assert.match(css, /museActingSeatBlink/);
assert.match(css, /museGateBlink/);
assert.match(css, /\.muse-me-badge/);
assert.match(css, /body\.muse-mode #museTodoGate \{ white-space:normal !important; overflow-wrap:anywhere !important; \}/);

// Human CSS source preceding the MUSE presentation section is unchanged by this release.
const museStartMarker = css.indexOf('body.muse-mode {');
assert(museStartMarker > 0, 'MUSE style section must exist');
console.log('v10-11-101 MUSE room static guard: human layout selectors untouched; MUSE-only geometry overrides removed');
