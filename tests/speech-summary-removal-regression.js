/* Speech summary removal regression: keep the real speech and parsed evidence, remove only the extra summary layer. */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const GD = require('./harness')();
const { Engine, U, Claims, Voice } = GD;

const room = Engine.newRoom('SPEECH_SUMMARY_REMOVAL', 'human');
Engine.addPlayer(room, { id: 'human', name: '真人玩家', colorId: 'black' });
Engine.fillBots(room);
assert.strictEqual(room.players.length, 8, 'fixture must contain all eight seats');
assert.strictEqual(Engine.start(room), true, 'fixture game must start');

const rd = U.curRound(room);
room.status = 'discussion';
room.currentSpeakerId = 'human';
rd.speechOrder = ['human', ...room.players.filter(player => player.id !== 'human').map(player => player.id)];
rd.speechIndex = 0;

const speechText = '我親自查驗【狗】是真品，這是我目前的公開判斷。';
const originalSummarize = Claims.summarize;
Claims.summarize = () => { throw new Error('formal speech must not generate a separate summary'); };
try {
  const prepared = Voice.prepare(speechText, room);
  assert.strictEqual(prepared.text, speechText, 'voice preparation still returns the normalized transcript');
  assert(prepared.parsed && typeof prepared.parsed === 'object', 'voice preparation still returns structured claims parsing');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(prepared, 'summary'), false,
    'voice preparation no longer creates a display summary');

  assert.strictEqual(Engine.speak(room, 'human', {
    text: prepared.text,
    summary: 'legacy caller summary must be ignored',
    source: 'human'
  }), true, 'formal speech should still be accepted');

  const saved = rd.speeches[0];
  assert.strictEqual(saved.text, speechText, 'the original speech remains stored');
  assert(saved.p && typeof saved.p === 'object', 'parsed evidence remains stored for AI reasoning');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(saved, 'summary'), false,
    'new formal speech records no longer store a summary field');
} finally {
  Claims.summarize = originalSummarize;
}

const boardSource = fs.readFileSync(path.join(__dirname, '../js/ui/board.js'), 'utf8');
const rendererStart = boardSource.indexOf('function renderSpeeches(room)');
const rendererEnd = boardSource.indexOf('GD.ChainMarkers', rendererStart);
assert(rendererStart >= 0 && rendererEnd > rendererStart, 'speech renderer must be found');
const renderer = boardSource.slice(rendererStart, rendererEnd);
assert(!renderer.includes('sp.summary') && !renderer.includes('fixedSummary'),
  'legacy summary fields must not be read by the speech renderer');
assert(!renderer.includes('class="sum"') && !renderer.includes('📌'),
  'the summary column must be fully removed from the speech renderer');
assert(renderer.includes('sp.text'), 'the original spoken text must remain visible');
assert(!renderer.includes('系統摘要'), 'empty-state hint must no longer promise a system summary');

const css = fs.readFileSync(path.join(__dirname, '../css/style.css'), 'utf8');
assert(!/\.say(?:\.human)? \.sum\s*\{/.test(css), 'unused speech summary styles must be removed');

console.log('PASS speech summary removal regression: no summary generation/storage/rendering; original text and parsed AI evidence preserved');
