'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const css = read('css/style.css');
const html = read('index.html');
const home = read('js/ui/home.js');

const renderedParity = read('tests/v10-12-1-muse-rendered-parity-regression.js');
const packageScripts = JSON.parse(read('package.json')).scripts;
assert.ok(packageScripts.test.includes('node tests/v10-12-1-muse-rendered-parity-regression.js'),
  'release gate must execute real Chromium two-state MUSE visibility checks');
assert.ok(renderedParity.includes("await page.locator('#btnMuseMode').click()") &&
  renderedParity.includes('formal applyMuseMode(true) must reveal all MUSE nodes in Chromium') &&
  renderedParity.includes("detail.position,'relative'") &&
  renderedParity.includes('x.width>0&&x.height>0'),
  'Chromium must verify official MUSE reveal, positive geometry and non-drawer normal flow');
assert.ok(renderedParity.includes('formal human-mode transition must fail-closed hide MUSE nodes:') &&
  renderedParity.includes('stylesheet failure must keep every MUSE DOM node hidden and out of flow:') &&
  renderedParity.includes('CSS display override must not reveal MUSE DOM:'),
  'Chromium must retain human-mode hiding and CSS failure/override fault injection');
const board = read('js/ui/board.js');

assert.match(html, /<main id="home">/);
assert.match(html, /<section id="board" hidden/);
for (const [selector, marker] of [['.muse-frame', 'class="muse-frame"'], ['#museConsole', 'id="museConsole"'], ['#museTerminalTop', 'id="museTerminalTop"']]) {
  const node = html.match(new RegExp('<[^>]*' + marker + '[^>]*>'));
  assert.ok(node && /\bhidden(?:\s|=|>)/.test(node[0]) && /style="display:none!important;"/.test(node[0]),
    selector + ' must start fail-closed with hidden and inline display:none!important');
}
assert(!html.includes('id="museConsoleToggle"'), 'MUSE drawer control must not exist in the human DOM');

const start = home.indexOf('const applyMuseMode = enabled => {');
const end = home.indexOf("\n  const syncMuseDrawerButton", start);
assert(start >= 0 && end > start, 'mode applier must exist');

const names = new Set();
const body = {
  classList: {
    toggle(name, enabled) { enabled ? names.add(name) : names.delete(name); },
    remove(name) { names.delete(name); },
    contains(name) { return names.has(name); }
  }
};

// Keep every DOM stub used by the MUSE VM in one fixture. The VM probe
// reads portraitNode directly, so it must also be an explicit context global.
const makeHiddenNode = () => ({
  hidden: true,
  style: {
    value: 'display:none!important;',
    removeProperty(name) { if (name === 'display') this.value = ''; },
    setProperty(name, value, priority) { if (name === 'display') this.value = value + (priority === 'important' ? '!important;' : ';'); }
  }
});
const museFixture = {
  frame: makeHiddenNode(),
  terminal: makeHiddenNode(),
  terminalTop: makeHiddenNode(),
  modeButton: { textContent: '', setAttribute() {} },
  drawerButton: { hidden: true },
  homeNode: { hidden: false },
  portraitNode: {
    child: null,
    appendChild(node) {
      this.child = node;
      museFixture.galleryToggle = node;
    }
  },
  galleryToggle: null
};
const document = {
  title: '古董局中局',
  documentElement: { dataset: {} },
  body,
  querySelectorAll() { return []; },
  querySelector(selector) {
    if (selector === '.muse-frame') return museFixture.frame;
    if (selector === '#museConsole') return museFixture.terminal;
    if (selector === '#museTerminalTop') return museFixture.terminalTop;
    return null;
  },
  createElement() {
    return {
      dataset: {},
      setAttribute() {},
      remove() { this.removed = true; }
    };
  }
};
const result = {};
const GD = {
  CONFIG: { VERSION: '10.12.4' },
  store: { get() { return ''; } }
};
const UI = {
  on() {},
  setGalleryAutoPlayPaused() { return false; },
  isGalleryAutoPlayPaused() { return false; },
  byId(id) {
    if (id === 'museConsole') return museFixture.terminal;
    if (id === 'btnMuseMode') return museFixture.modeButton;
    if (id === 'museConsoleToggle') return museFixture.drawerButton;
    if (id === 'museGalleryToggle') return museFixture.galleryToggle;
    if (id === 'home') return museFixture.homeNode;
    if (id === 'gPortrait') return museFixture.portraitNode;
    return null;
  }
};
const museContext = {
  document,
  GD,
  UI,
  names,
  result,
  museFixture,
  portraitNode: museFixture.portraitNode,
  syncMusePlayerMode() {},
  loadMuseSpeechModule() { result.museSpeechLoadRequested = true; }
};
const museProbe = [
  'applyMuseMode(true);',
  "result.enabled = names.has('muse-mode');",
  'result.panelVisible = museFixture.terminal.hidden === false;',
  'result.galleryText = portraitNode.child && portraitNode.child.textContent;',
  'applyMuseMode(false);',
  'result.removed = portraitNode.child && portraitNode.child.removed;'
].join('\n');
vm.runInNewContext('const setMuseLegacySpeechControlsBlocked = blocked => { result.speechControlsRestoreCalled = !blocked; };' + '\n' + home.slice(start, end) + '\n' + museProbe, museContext);

assert.equal(result.enabled, true);
assert.equal(result.museSpeechLoadRequested, true, 'MUSE mode must request the MUSE-only speech module');
assert.equal(result.speechControlsRestoreCalled, true, 'leaving MUSE mode must restore the prior speech control state');
assert.equal(result.panelVisible, true, 'MUSE mode must show retained panels in normal document flow');
for (const [name, node] of Object.entries({frame:museFixture.frame, console:museFixture.terminal, terminalTop:museFixture.terminalTop})) {
  assert.equal(node.hidden, true, name + ' must be hidden again when returning to human mode');
  assert.equal(node.style.value, 'none!important;', name + ' must restore inline fail-closed display:none!important in human mode');
}
assert.ok(museFixture.galleryToggle, 'MUSE lobby pause control is created only when MUSE mode is enabled');
assert.equal(result.galleryText, '暫停輪播');
assert.equal(result.removed, true, 'MUSE-only gallery control is removed in human mode');
assert.match(css, /body\.muse-mode #museConsole:not\(\[hidden\]\)\s*\{[\s\S]*?position:relative/);
assert.doesNotMatch(css, /body\.muse-mode #museConsole:not\(\[hidden\]\)\s*\{[^}]*position:fixed/);
assert.doesNotMatch(home, /UI\.on\('museConsoleToggle'/, 'drawer toggle action must be removed');
assert.match(home, /terminal\.hidden = !active/);
assert.match(home, /legacyDrawerButton\.remove\(\)/);
assert.match(home, /GD\.bus\.on\('room', syncMuseDrawerButton\)/);

const boardStart = board.indexOf('UI.showBoard = () => {');
const boardEnd = board.indexOf('UI.showHome = () => {', boardStart);
assert(boardStart >= 0 && boardEnd > boardStart);
const nodes = { home: { hidden: false }, board: { hidden: true } };
const boardContext = {
  UI: {
    show(id, visible) { nodes[id].hidden = !visible; },
    render() {}
  },
  S: { lastGame: null }
};
vm.runInNewContext(board.slice(boardStart, boardEnd) + '\nUI.showBoard();', boardContext);
assert.equal(nodes.home.hidden, true);
assert.equal(nodes.board.hidden, false);

console.log('v10-11-98 MUSE retained panels normal-flow visibility and human-mode isolation: PASS');
