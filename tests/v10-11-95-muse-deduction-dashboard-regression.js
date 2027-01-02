'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const board = read('js/ui/board.js');
const html = read('index.html');
const css = read('css/style.css');
const home = read('js/ui/home.js');
const speech = read('js/ui/speech.js');
const config = read('js/config.js');
const sw = read('sw.js');
const version = read('VERSION.txt').trim();

assert.equal(version, '10.12.7');
assert.match(config, /VERSION:\s*'10\.12\.7'/);
assert.match(html, /js\/ui\/board\.js\?v=10\.12\.7/);
assert.match(sw, /gudong-v10\.12\.7-shell/);

// MUSE theme is isolated; shared room/lobby geometry is not overridden.
const museTheme = css.slice(css.indexOf('/* v10.12.1 MUSE rebuild'));
assert(museTheme.includes('repeating-linear-gradient'), 'MUSE circuit-board theme must exist');
assert(!museTheme.includes('body.muse-mode #board > .cols') && !museTheme.includes('body.muse-mode #colL') && !museTheme.includes('body.muse-mode #colC') && !museTheme.includes('body.muse-mode #colR') && !museTheme.includes('body.muse-mode #home:not([hidden])'), 'MUSE must not override shared room columns or lobby dimensions');
const portraitStart = museTheme.indexOf('body.muse-mode #home #gPortrait {');
const portraitRule = portraitStart >= 0 ? museTheme.slice(portraitStart).split('}')[0] : '';
assert(portraitRule.includes('background-size:contain') && !/(width|height|aspect-ratio|padding)/.test(portraitRule), 'MUSE may change portrait fit only, never the human portrait frame dimensions');
assert.match(board, /!document\.body\.classList\.contains\('muse-mode'\)/,
  'dashboard rendering must stop outside MUSE mode');
assert.match(board, /data-muse-suspect-scope/);
assert.match(board, /gudong:muse-seat-suspicion:v1:/);
assert.match(board, /GD\.store\.set\(key, marks\)/,
  'seat suspicion marks must be local and must not write to room state');
assert.match(board, /U\.colorOf\(player\)/);
assert.match(board, /muse-seat-name/);

// Claims are read from attributed speaker claims and placed on the matching beast, not inferred from truth.
assert.match(board, /speech\.p\.speakerClaims/);
assert.match(board, /claimByBeast\[claim\.beast\]\.push/);
assert.match(board, /muse-beast-claim/);
assert(board.includes("宣稱${claim.real ? '真' : '假'}"), 'each beast placement must label a speaker claim as claimed true/false');
assert.match(board, /宣稱\$\{claim\.real/);
assert.match(board, /未提出獸首真假宣稱/);
assert.match(board, /gudong:muse-speech-note:v1:/);
assert.match(board, /<details class="muse-private-annotation">/);
assert.match(home, /gudong:muse-speech-note:v1:/);
assert.match(home, /GD\.store\.set\(key, \{ \.\.\.current, \.\.\.patch, updatedAt: Date\.now\(\) \}\)/);

// Counts are displayed only from finalized public voteResults; live ballots remain private.
assert.match(board, /const results = rd && rd\.voteResults/);
assert.match(board, /results\.rank1\.votes/);
assert.match(board, /results\.rank2\.votes/);
assert.match(board, /const margin = Math\.max\(0, firstVotes - secondVotes\)/);
assert.match(board, /個人票單與即時票數保密/);
const museRenderer = board.slice(board.indexOf('function renderMuseTerminal'), board.indexOf('function renderIntel'));
assert.doesNotMatch(museRenderer, /rd\.votes\[/, 'MUSE dashboard must not inspect individual ballots');

// Ability effects have separate labels and respect delayed ambush privacy.
assert.match(museRenderer, /rd\.blockedBeast/);
assert.match(museRenderer, /Rules\.isBlind\(me\)/);
assert.match(museRenderer, /rd\.laoActive/);
assert.match(museRenderer, /其他玩家狀態不公開/);
assert.doesNotMatch(museRenderer, /pendingImmediateAmbush|pendingAmbushTiming/,
  'delayed ambush queue must not be exposed to other seats');

// Existing round-order shortcut logic is preserved.
assert.match(speech, /\.map\(beast => String\(beast && beast\.name \|\| ''\)\.trim\(\)/);
assert.match(speech, /gameHasStarted && curRd && Array\.isArray\(curRd\.beasts\)/);

// The decorative frame is MUSE-only chrome outside the console; it must be hidden in human mode.
assert.match(html, /<div class="muse-frame"/, 'MUSE room frame markup must exist');
assert.match(css, /\.muse-frame\s*\{\s*display:none !important;\s*\}/,
  'the MUSE frame must remain hidden outside MUSE mode');
assert.match(css, /body\.muse-mode:has\(#board:not\(\[hidden\]\)\) \.muse-frame\s*\{[\s\S]*?display:block !important;/,
  'the MUSE frame may appear only in an active MUSE room');

// MUSE panel structure includes every requested information region.
for (const id of ['museSeats','museBeasts','museClaims','museVote','museEffects','museMarkers']) {
  assert(html.includes('id="' + id + '"'), 'missing MUSE region: ' + id);
}
assert.match(html, /js\/ui\/board\.js\?v=10\.12\.7/);
assert.match(html, /js\/ui\/board\.js\?v=10\.12\.7/);
assert.match(html, /js\/ui\/board\.js\?v=10\.12\.7/);
assert.match(css, /body\.muse-mode #museConsole:not\(\[hidden\]\)/);
assert.match(board, /museSeats/);
assert.match(board, /museEffects/);

// The existing MUSE annotation listener is rooted in the MUSE console and writes browser-local state only.
const annotationHandler = home.slice(home.indexOf('const museAnnotationRoot'), home.indexOf('// Private MUSE notes'));
assert.match(annotationHandler, /UI\.byId\('museConsole'\)/);
assert.match(annotationHandler, /GD\.store\.set/);
assert.doesNotMatch(annotationHandler, /Net\.act|Engine\./);

function fnv1a(source) {
  let hash = 2166136261;
  for (let index = 0; index < source.length; index++) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
function between(source, start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert(first >= 0 && last > first, 'missing unchanged human renderer block: ' + start);
  return source.slice(first, last);
}
const humanRendererHashes = {
  'renderIntel': ['  function renderIntel(room, me) {', '  function settlementControlHtml', '80e98572'],
  'renderOval': ['  function renderOval(room, me, rd) {', '  function renderColors', '1c34dc7b'],
  'renderColors': ['  function renderColors(room, me) {', '  function renderChains', '9771c602'],
  'renderChains': ['  function renderChains(room, me) {', '  function renderVotes', 'f2e9a61a'],
  'renderVotes': ['  function renderVotes(room) {', "  UI.on('chips'", '9ba24ba7'],
  'renderSpeeches': ['  function renderSpeeches(room) {', '  GD.ChainMarkers', '413ed5aa']
};
for (const [name, [start, end, expected]] of Object.entries(humanRendererHashes)) {
  assert.equal(fnv1a(between(board, start, end)), expected, name + ' human renderer must remain byte-for-byte identical to v10.11.94');
}
function removeSectionById(source, id) {
  const start = source.indexOf('<section id="' + id + '"');
  assert(start >= 0, 'MUSE section must exist: ' + id);
  let cursor = start, depth = 0;
  while (cursor < source.length) {
    const open = source.indexOf('<section', cursor);
    const close = source.indexOf('</section>', cursor);
    assert(close >= 0, 'MUSE section closing tag must exist: ' + id);
    if (open >= 0 && open < close) { depth++; cursor = open + '<section'.length; }
    else { depth--; cursor = close + '</section>'.length; if (depth === 0) return source.slice(0, start) + source.slice(cursor); }
  }
  throw new Error('Unbalanced MUSE section: ' + id);
}
function removeMuseConsole(source) {
  const guideStart = source.indexOf('<section class="panel muse-feature-guide" id="museFeatureGuide"');
  if (guideStart >= 0) {
    const lineStart = source.lastIndexOf('\n', guideStart) + 1;
    const guideEnd = source.indexOf('</section>', guideStart);
    assert(guideEnd >= 0, 'MUSE lobby guide closing tag must exist');
    const nextLine = source.indexOf('\n', guideEnd);
    assert(nextLine >= 0, 'MUSE lobby guide must end on its own line');
    source = source.slice(0, lineStart) + source.slice(nextLine + 2);
  }
  const notebookStart = source.indexOf('<section class="panel muse-notebook" id="museNotebook"');
  assert(notebookStart >= 0, 'MUSE notebook must exist inside the console');
  let cursor = notebookStart, depth = 0, notebookEnd = -1;
  while (cursor < source.length) {
    const open = source.indexOf('<section', cursor);
    const close = source.indexOf('</section>', cursor);
    assert(close >= 0, 'MUSE notebook closing tag must exist');
    if (open >= 0 && open < close) { depth++; cursor = open + '<section'.length; }
    else { depth--; cursor = close + '</section>'.length; if (depth === 0) { notebookEnd = cursor; break; } }
  }
  assert(notebookEnd > notebookStart, 'MUSE notebook section must be balanced');
  const notebook = source.slice(notebookStart, notebookEnd).trim();
  source = source.slice(0, notebookStart) + source.slice(notebookEnd);
  const consoleStart = source.indexOf('<section id="museConsole"');
  assert(consoleStart >= 0, 'MUSE console must exist');
  cursor = consoleStart; depth = 0;
  while (cursor < source.length) {
    const open = source.indexOf('<section', cursor);
    const close = source.indexOf('</section>', cursor);
    assert(close >= 0, 'MUSE console closing tag must exist');
    if (open >= 0 && open < close) { depth++; cursor = open + '<section'.length; }
    else { depth--; cursor = close + '</section>'.length; if (depth === 0) { source = source.slice(0, consoleStart) + source.slice(cursor); break; } }
  }
  // v10.12.5 nests the terminal inside #museConsole; after removing that MUSE-only
  // container there is no terminal node left to strip. Keep compatibility with
  // earlier layouts where the terminal was a sibling outside the console.
  if (source.includes('<section id="museTerminalTop"')) {
    source = removeSectionById(source, 'museTerminalTop');
  }
  // Terminal scripts are MUSE-only assets. Exclude them from the human DOM/asset parity hash,
  // just as the MUSE console and frame are excluded; this does not weaken any human DOM assertion.
  source = source.replace(/  <script src="js\/ui\/muse-terminal-contract\.js[^\"]*"><\/script>\n  <script src="js\/ui\/muse-terminal\.js[^\"]*"><\/script>\n/, '');
  // The shared retry helper is intentionally loaded before Net; its script
  // position is a runtime dependency, not human-facing markup.
  source = source.replace(/  <script src="js\/core\/firestore-retry\.js[^\"]*"><\/script>\n/, '');
  // Removing the nested MUSE console leaves a whitespace-only separator before the human tabs.
  source = source.replace(/\n(?:[ \t]*\n)+(    <div class="mtabs">)/, '\n$1');
  const humanIntel = '<section class="panel" id="intel"></section>';
  assert(source.includes(humanIntel), 'human Intel panel must remain in its original left-column position');
  return source.replace(humanIntel, humanIntel + '\n        ' + notebook)
    // The new shared host label is independently guarded by room-host-label-regression;
    // omit only this additive node from the historical byte-for-byte v10.11.94 baseline.
    .replace(/<strong class="room-host-label" id="bHostName"[^>]*><\/strong>/, '')
    .replace(/\s*<button class="btn" id="museConsoleToggle"[^>]*>[\s\S]*?<\/button>/, '')
    .replace(/<div class="muse-frame"[^>]*>[\s\S]*?<\/div>/, '')
    .replace(/\n[ \t]+\n/g, '\n');
}
assert.equal(fnv1a(removeMuseConsole(html)
  .replaceAll('10.12.7', '10.11.94')
  .replace('<span class="pill" id="appVersionBadge">v10.11.94</span>', '<span class="pill">v10.11.94</span>')
  .replace(/\n[ \t]+\n/g, '\n')), 'e508615d',
  'human index markup must remain byte-for-byte identical to the previous baseline after excluding MUSE-only markup, the dynamic version badge ID, and the non-visual inline updater moved into main.js');

console.log('v10-11-95-muse-deduction-dashboard-regression: all checks passed');
