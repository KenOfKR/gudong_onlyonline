'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const css = read('css/style.css');
const speech = read('js/ui/speech.js');
const consoleUi = read('js/ui/console.js');
const index = read('index.html');
const sw = read('sw.js');
const config = read('js/config.js');

assert.match(css, /\.seat \.seat-state-label[\s\S]*font-family:ui-monospace,Consolas,monospace;[\s\S]*font-weight:800;/,
  'seat labels must match room header monospace family and 800 weight');

assert.match(speech, /data-arg="老朝奉大家一起投">老朝奉投…/,
  'the 老朝奉 quick phrase must use the current concise 投… label and insertion text');
assert.doesNotMatch(speech, /老朝奉本人大家一起投|老朝奉本人投…|老朝奉部分大家一起投/,
  'obsolete 老朝奉 identity wording must not remain');
assert.match(consoleUi, /調整發言順序，並選擇印章顏色/,
  'mobile room instruction must say 發言順序');
assert.doesNotMatch(consoleUi, /調整發言序，/,
  'old truncated wording 發言序 must not remain');

const versionMatch = config.match(/VERSION:\s*'([^']+)'/);
assert.ok(versionMatch, 'application version must be declared in config.js');
const version = versionMatch[1];
assert.ok(index.includes('v' + version), 'index.html must display and load the configured version');
assert.strictEqual(version, '10.11.101', 'configured version must match the current MUSE-only release');
assert.ok(sw.includes('gudong-v' + version + '-shell'), 'service worker cache must use the configured version');
console.log('PASS borderless seat label typography and mobile copy regression for ' + version + '.');
