'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '..', 'js/ui/gameover.js'), 'utf8');

// S5 keeps all human UI files byte-for-byte aligned with main. Verify the
// existing baseline score wording/conditions without adding a UI formatter.
assert.match(source, /抓到老朝奉（\$\{g\.votesForLao\}\/\$\{g\.goodCount\}）/);
assert.match(source, /g\.laoCaught \? '\+1' : '\+0'/,
  'the baseline Lao Chaofeng capture score must remain +1 when caught and +0 otherwise');
assert.match(source, /方震\$\{g\.fangCaught \? '被抓 <b style="color:#b91c1c">\+0<\/b>' : '未被抓 <b style="color:#15803d">\+1<\/b>'\}/,
  'the baseline Fang Zhen wording and score must remain unchanged');
assert.match(source, /許願\$\{g\.xuCaught \? '被抓 <b style="color:#b91c1c">\+0<\/b>' : '未被抓 <b style="color:#15803d">\+2<\/b>'\}/,
  'the baseline Xu Yuan wording and score must remain unchanged');
assert.doesNotMatch(source, /gameOverScoreBreakdownHtml/,
  'no new game-over UI formatter may be introduced under the no-UI-diff requirement');

console.log('gameover baseline wording and no-UI-diff regression: PASS');
