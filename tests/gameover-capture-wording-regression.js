'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js/ui/gameover.js'), 'utf8');
const GD = {
  U: { esc: value => String(value) },
  UI: { byId: () => ({}) },
  Net: {},
  Roster: { GENE_LABELS: {} },
  Genes: { KEYS: [] }
};
vm.runInNewContext(source, { window: { GD } });
assert.strictEqual(typeof GD.UI.gameOverScoreBreakdownHtml, 'function', 'score breakdown formatter must be exposed for regression tests');

const caught = GD.UI.gameOverScoreBreakdownHtml({
  savedReal: 2, laoCaught: true, votesForLao: 3, goodCount: 5,
  fangCaught: true, xuCaught: true
});
assert.match(caught, /抓到老朝奉（3\/5）[\s\S]*\+1/, 'a caught Lao Chaofeng must say caught and award +1');
assert.match(caught, /方震被抓[\s\S]*\+0/, 'a caught Fang Zhen must say caught and award +0');
assert.match(caught, /許願被抓[\s\S]*\+0/, 'a caught Xu Yuan must say caught and award +0');

const notCaught = GD.UI.gameOverScoreBreakdownHtml({
  savedReal: 2, laoCaught: false, votesForLao: 2, goodCount: 5,
  fangCaught: false, xuCaught: false
});
assert.match(notCaught, /老朝奉未被抓（2\/5）[\s\S]*\+0/, 'an uncaught Lao Chaofeng must say not caught and award +0');
assert.doesNotMatch(notCaught, /抓到老朝奉/, 'an uncaught Lao Chaofeng must never be described as caught');
assert.match(notCaught, /方震未被抓[\s\S]*\+1/, 'an uncaught Fang Zhen must say not caught and award +1');
assert.match(notCaught, /許願未被抓[\s\S]*\+2/, 'an uncaught Xu Yuan must say not caught and award +2');

console.log('gameover capture wording and score regression: PASS');
