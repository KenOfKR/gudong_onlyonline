'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const css = read('css/style.css');
const html = read('index.html');
const homeSource = read('js/ui/home.js');
const boardSource = read('js/ui/board.js');
const version = read('VERSION.txt').trim();

assert.strictEqual(version, '10.11.101', 'release version must be v10.11.101');
assert(/VERSION:\s*'10\.11\.101'/.test(read('js/config.js')), 'runtime version must match release');
assert(html.includes('v10.11.101') && html.includes('css/style.css?v=10.11.101'), 'HTML and stylesheet cache key must match release');

// Both modes use the same lobby markup; the MUSE class must style it, never remove it.
const requiredIds = ['home','gPortrait','gTitle','inName','inRoom','btnOnline','lobbyList'];
for (const id of requiredIds) {
  assert(new RegExp('id="' + id + '"').test(html), 'lobby must contain #' + id);
}
const lobbyMarkup = html.slice(html.indexOf('<main id="home">'), html.indexOf('</main>', html.indexOf('<main id="home">')) + 7);
assert(!/補滿電腦|需要五位真人|代房主/.test(lobbyMarkup), 'MUSE lobby must not show computer-fill, player-count or deputy-host controls');
for (const action of ['roll','online','lobby','gal']) {
  assert(new RegExp('data-act="' + action + '"').test(html), 'lobby action ' + action + ' must remain operable');
}
assert(/body\.muse-mode #home:not\(\[hidden\]\)\s*\{[^}]*display:grid !important;/s.test(css),
  'MUSE mode must explicitly display the lobby as a grid');
assert(!/body\.muse-mode #home:not\(\[hidden\]\)\s*\{[^}]*display:none\s*!important/s.test(css),
  'MUSE mode must not hide the lobby');
assert(/body\.muse-mode #home:not\(\[hidden\]\)\s*\{[^}]*height:calc\(100dvh/s.test(css),
  'MUSE lobby must fit a fixed viewport');
assert(/body\.muse-mode #home:not\(\[hidden\]\)\s*\{[^}]*overflow:hidden/s.test(css),
  'MUSE lobby must not create a page-level scroll area');
assert(/body\.muse-mode #home > \.col\s*\{[^}]*grid-template-rows:auto auto minmax\(0,1fr\)/s.test(css),
  'MUSE lobby must allocate a bounded room-list panel');
assert(/body\.muse-mode \.muse-frame\s*\{[^}]*pointer-events:none/s.test(css),
  'decorative frame must not intercept controls');
assert(/body\.muse-mode:has\(#home:not\(\[hidden\]\)\)\s*\{[^}]*overflow:hidden/s.test(css),
  'MUSE lobby alone must keep its fixed viewport');
assert(!/body\.muse-mode:has\(#board:not\(\[hidden\]\)\)\s*\{[^}]*overflow:hidden/s.test(css),
  'MUSE active rooms must keep the same natural page flow as human rooms');
assert(!/body:not\(\.muse-mode\)[^{}]*#home[^{}]*display\s*:\s*none/i.test(css),
  'human lobby must not be hidden by a non-MUSE selector');

// MUSE-specific lobby declarations must be scoped to MUSE mode; human styles are unchanged.
const museLobbyBlock = css.match(/body\.muse-mode #home:not\(\[hidden\]\)\s*\{[^}]*\}/s);
assert(museLobbyBlock, 'MUSE lobby layout block must exist');
assert(!/body\.muse-mode #home:not\(\[hidden\]\)\s*\{[^}]*display:none/s.test(css), 'no MUSE lobby hide rule may remain');

// Execute the actual mode applier with a tiny DOM harness and verify both transitions.
const start = homeSource.indexOf('const applyMuseMode = enabled => {');
const end = homeSource.indexOf("\n  UI.on('museMode'", start);
assert(start >= 0 && end > start, 'actual applyMuseMode implementation must exist');
const classNames = new Set();
const body = { classList: {
  toggle(name, enabled) { if (enabled) classNames.add(name); else classNames.delete(name); },
  remove(name) { classNames.delete(name); },
  contains(name) { return classNames.has(name); }
}};
const button = { textContent:'', attrs:{}, setAttribute(k,v){this.attrs[k]=v;} };
const terminal = { hidden:true };
const fakeDocument = { body, querySelectorAll(){ return []; } };
const fakeGD = { store:{ get(){ return ''; } } };
const fakeUI = { byId(id){ return id==='btnMuseMode' ? button : id==='museConsole' ? terminal : null; } };
const modeCode = homeSource.slice(start,end) + `
applyMuseMode(true);
if (!document.body.classList.contains('muse-mode')) throw new Error('MUSE mode did not activate');
if (terminal.hidden !== false) throw new Error('MUSE terminal should be visible in MUSE mode');
if (button.textContent !== '我是人類' || button.attrs['aria-pressed'] !== 'true') throw new Error('MUSE toggle state incorrect');
applyMuseMode(false);
if (document.body.classList.contains('muse-mode')) throw new Error('human mode did not restore');
if (button.textContent !== '我是 MUSE' || button.attrs['aria-pressed'] !== 'false') throw new Error('human toggle state incorrect');
if (terminal.hidden !== true) throw new Error('MUSE terminal should be hidden in human mode');
`;
vm.runInNewContext(modeCode, { document:fakeDocument, GD:fakeGD, UI:fakeUI, button, terminal });

// Returning to the lobby clears the mode; the home node is never hidden by the mode switch.
const showHomeStart = boardSource.indexOf('UI.showHome = () => {');
const showHomeEnd = boardSource.indexOf("\n  UI.on('home'", showHomeStart);
const showHome = boardSource.slice(showHomeStart,showHomeEnd);
assert(showHome.includes("document.body.classList.remove('muse-mode', 'muse-private-open')"), 'return to home must clear MUSE classes');
assert(showHome.includes("GD.store.set('gudong:muse-mode:v1', false)"), 'return to home must clear saved MUSE preference');
assert(showHome.includes("UI.show('home', true)") && showHome.includes('UI.initHome()'), 'return to home must render the lobby');

console.log('v10-11-97-muse-lobby-smoke: passed');
