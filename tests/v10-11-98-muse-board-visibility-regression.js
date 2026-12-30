'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const css = read('css/style.css');
const html = read('index.html');
const homeSource = read('js/ui/home.js');
const boardSource = read('js/ui/board.js');

assert.match(css, /body\\.muse-mode #home:not\\(\\[hidden\\]\\)\\s*\\{[^}]*display:grid !important;/s,
  'MUSE lobby grid must apply only while the lobby is not hidden');
assert.doesNotMatch(css, /body\\.muse-mode #home\\s*\\{[^}]*display:grid !important;/s,
  'unconditional !important grid must not override the hidden attribute');
assert.match(html, /<main id="home">/);
assert.match(html, /<section id="board" hidden/);

// Reproduce the real transition: enter the board, then toggle MUSE on.
const boardStart = boardSource.indexOf('UI.showBoard = () => {');
const boardEnd = boardSource.indexOf('UI.showHome = () => {', boardStart);
assert(boardStart >= 0 && boardEnd > boardStart, 'board transition implementation must exist');
const boardTransition = boardSource.slice(boardStart, boardEnd);
const nodes = { home:{hidden:false}, board:{hidden:true} };
const fakeUI = {
  show(id, visible) { nodes[id].hidden = !visible; },
  render() {}
};
vm.runInNewContext(boardTransition + '\nUI.showBoard();', { UI:fakeUI, S:{lastGame:null} });
assert.equal(nodes.home.hidden, true, 'entering a room must hide the lobby');
assert.equal(nodes.board.hidden, false, 'entering a room must show the board');

const applyStart = homeSource.indexOf('const applyMuseMode = enabled => {');
const applyEnd = homeSource.indexOf("\\n  UI.on('museMode'", applyStart);
assert(applyStart >= 0 && applyEnd > applyStart, 'actual MUSE mode applier must exist');
const classNames = new Set();
const body = { classList:{
  toggle(name, enabled){ if(enabled) classNames.add(name); else classNames.delete(name); },
  remove(name){ classNames.delete(name); },
  contains(name){ return classNames.has(name); }
}};
const terminal = {hidden:true};
const button = {textContent:'',setAttribute(){}};
const fakeDocument = {body,querySelectorAll(){return [];}};
const applyCode = homeSource.slice(applyStart,applyEnd) + '\napplyMuseMode(true);';
vm.runInNewContext(applyCode, {
  document:fakeDocument,
  GD:{store:{get(){return '';}}},
  UI:{byId(id){return id==='museConsole'?terminal:id==='btnMuseMode'?button:null;}}
});
assert.equal(body.classList.contains('muse-mode'), true, 'MUSE mode must activate');
assert.equal(nodes.home.hidden, true, 'MUSE mode switch must not unhide the lobby');
assert.equal(nodes.board.hidden, false, 'MUSE mode switch must leave the player in the room');
assert.equal(terminal.hidden, false, 'MUSE terminal must appear on the board');
console.log('v10-11-98-muse-board-visibility-regression: passed');
