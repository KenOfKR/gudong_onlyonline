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
for (const phrase of ['我被偷襲','我驗不到','號召大家投','牛真','牛假','老朝奉投…','許願投…','方震投…']) {
  assert.ok(speech.includes(phrase), 'missing quick phrase: ' + phrase);
}
assert.doesNotMatch(speech, /老朝奉是誰|許願是誰|方震是誰/,
  'obsolete identity-question shortcuts must stay removed');
assert.match(speech, /seenBeastNames/,
  'round-specific beast shortcut names must be deduplicated');
assert.match(speech, /fixedQuickPhrases/,
  'fixed quick phrases must render independently of round beast data');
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
console.log('v10.11.86 UI regression PASS');
