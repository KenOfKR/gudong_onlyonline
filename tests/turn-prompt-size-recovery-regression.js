'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const speech = fs.readFileSync('js/bot/speech.js', 'utf8');
const driver = fs.readFileSync('js/bot/driver.js', 'utf8');
const workerNote = [
  'Turn prompt builder must support compact retry mode.',
  'Normal and compact turn contexts must be bounded.',
  'The first HTTP 413 must switch to compact mode without exhausting the turn.',
  'A second HTTP 413 must stop rather than loop.',
  'A 413 retry must not append the previous oversized error text.',
  'This regression must not alter game rules, role strategy, pass order, or voting.'
].join('\n');
assert.match(speech, /function boundTurnPromptSection\(/, workerNote);
assert.match(speech, /buildTurnAutonomyPrompt\(bot, room, plan, A, options = \{\}\)/);
assert.match(speech, /compact \? 10500 : 17500/);
assert.match(speech, /slice\(-\(compact \? 24 : 48\)\)/);
assert.match(speech, /ownPrivateHistory: collectOwnPrivateHistory\(room, bot\)\.slice\(-\(compact \? 2 : 3\)\)/);
assert.match(driver, /buildTurnAutonomyPrompt\(bot, snap, plan, A, \{ compact: !!prior\.compactPrompt \}\)/);
assert.match(driver, /if \(requestTooLarge && !wasCompactPrompt\) prior\.compactPrompt = true/);
assert.match(driver, /\(requestTooLarge && wasCompactPrompt\) \|\| budgetBlocked/);
assert.match(driver, /prior\.lastFailure && !isRequestTooLarge\(prior\.lastFailure\)/);
assert.doesNotMatch(driver, /const exhausted = requestTooLarge \|\| budgetBlocked/);
console.log('PASS: turn prompt size bounds and one-shot compact recovery regression');
