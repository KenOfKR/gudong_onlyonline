'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const html = read('index.html');
const board = read('js/ui/board.js');
const consoleUi = read('js/ui/console.js');
const speech = read('js/ui/speech.js');
const css = read('css/style.css');

assert.doesNotMatch(html, /id="bFill"|data-act="fill"|quickPhraseCard|quickPhraseSlot/,
  'remove Bot-fill controls and the detached shortcut slot');
assert.doesNotMatch(board, /UI\.on\('fill'|bFill|data-act="fill"/,
  'remove the obsolete Bot-fill action and board render logic');
assert.doesNotMatch(consoleUi, /data-act="fill"|補滿電腦玩家並立即開局/,
  'the waiting console must never render the Bot-fill button');
assert.match(consoleUi, /真人入座 \$\{humanSeats\} \/ 8/,
  'the waiting console must report unique human seat count');
assert.match(board, /\? '等待真人入座'/,
  'top bar must not duplicate the human/vacancy statistics');
for (const phrase of ['我被偷襲','我驗不到','號召大家投','老朝奉投…','許願投…','方震投…']) {
  assert.ok(speech.includes(phrase), 'missing quick phrase: ' + phrase);
}
assert.doesNotMatch(speech, /老朝奉是誰|許願是誰|方震是誰/,
  'obsolete identity-question shortcuts must stay removed');
assert.match(speech, /seenBeastNames/,
  'round-specific beast shortcut names must be deduplicated');
assert.match(speech, /gameHasStarted && curRd && Array\.isArray\(curRd\.beasts\)/,
  'beast shortcuts must only render after a game has started and actual round beasts exist');
assert.match(speech, /\.map\(beast => String\(beast && beast\.name \|\| ''\)\.trim\(\)\)/,
  'beast shortcuts must follow the actual round array order, not a hardcoded zodiac order');
assert.doesNotMatch(speech, /name === '牛'|【牛】真|【牛】假/,
  '牛 must not be hardcoded; it appears only when present in the current round');
assert.match(speech, /fixedQuickPhrases/,
  'non-beast fixed phrases remain available independently of round beast data');
assert.match(speech, /data-arg="許願投【"/,
  '許願 quick phrase must insert 許願投, not 大家一起投');
assert.match(speech, /data-arg="方震投【"/,
  '方震 quick phrase must insert 方震投, not 大家一起投');
assert.doesNotMatch(speech, /許願大家一起投|方震大家一起投/,
  '許願 and 方震 shortcuts must not append 大家一起投');
assert.match(speech, /Shortcuts stay inside the speech composer/,
  'quick phrases must remain in the speech composer');

// v10.11.86 layout: intel -> marker card (R1/R2/R3 first, tools below) -> vote card.
const intelAt = html.indexOf('id="intel"');
const markerAt = html.indexOf('id="chainMarkerCard"');
const chainsAt = html.indexOf('id="chains"');
const toolsAt = html.indexOf('id="chainMarkerTools"');
const voteAt = html.indexOf('id="voteCard"');
assert.ok(intelAt >= 0 && intelAt < markerAt && markerAt < voteAt,
  'left column must order personal notes, marker card, then beast vote card');
assert.ok(markerAt < chainsAt && chainsAt < toolsAt && toolsAt < voteAt,
  'R1/R2/R3 cards must appear above marker tools inside the marker card');
assert.match(css, /#board\[data-tab="markers"\] #colC \{ display:none !important; \}/,
  'mobile marker tab must hide the center column');
assert.match(css, /#board\[data-tab="markers"\] #colL \{ display:flex !important; \}/,
  'mobile marker tab must expose the left column');
assert.match(css, /#board\[data-tab="markers"\] #colL > #chainMarkerCard \{[\s\S]*display:flex !important;/,
  'moved personal marker panel must remain accessible in mobile marker tab');
console.log('v10.11.87 UI regression PASS');
