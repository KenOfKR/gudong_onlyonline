'use strict';
// Round-view rules for the vote table and the speech log (owner spec 2026-12-12).
const assert = require('assert');
const P = require('../js/ui/round-pager-state.js');
const R = (speeches, results) => ({ speeches, results: !!results });
const F = (gameId, currentIdx, status, rounds) => ({ gameId, currentIdx, status, rounds });
const view = st => [st.vote.view, st.speech.view];

// 1. Brand-new game, round 1 in progress: both views on R1.
let st = P.create();
P.update(st, F('g1', 0, 'discussion', [R(0, false)]));
assert.deepStrictEqual(view(st), [0, 0]);

// 2. R1 speeches arrive: speech stays on R1; R1 vote opens: still R1.
P.update(st, F('g1', 0, 'discussion', [R(2, false)]));
P.update(st, F('g1', 0, 'voting', [R(2, true)]));
assert.deepStrictEqual(view(st), [0, 0]);

// 3. R2 starts: both return to R1 (NOT auto-jump to R2).
P.update(st, F('g1', 1, 'discussion', [R(2, true), R(0, false)]));
assert.deepStrictEqual(view(st), [0, 0], 'new round must show R1 first');

// 4. R2 gets its first speech: speech log switches to R2, vote table stays R1.
P.update(st, F('g1', 1, 'discussion', [R(2, true), R(1, false)]));
assert.deepStrictEqual(view(st), [0, 1], 'speech pager follows a new speech record');
// 4b. more R2 speeches keep R2.
P.update(st, F('g1', 1, 'discussion', [R(2, true), R(3, false)]));
assert.deepStrictEqual(view(st), [0, 1]);

// 5. R2 vote results appear: vote table switches to R2.
P.update(st, F('g1', 1, 'voting', [R(2, true), R(3, true)]));
assert.deepStrictEqual(view(st), [1, 1]);

// 6. R3 starts: back to R1 again.
P.update(st, F('g1', 2, 'discussion', [R(2, true), R(3, true), R(0, false)]));
assert.deepStrictEqual(view(st), [0, 0]);

// 7. Manual choice on the speech log is not overridden by a new R3 speech...
P.pick(st, 'speech', 1);
P.update(st, F('g1', 2, 'discussion', [R(2, true), R(3, true), R(1, false)]));
assert.deepStrictEqual(view(st), [0, 1], 'manual speech choice must not be pulled away');
// ...nor a vote pick by a new R2/R3 result mid-round, but R3 votes force R3 on both.
P.pick(st, 'vote', 0);
P.update(st, F('g1', 2, 'voting', [R(2, true), R(3, true), R(1, true)]));
assert.deepStrictEqual(view(st), [2, 2], 'R3 vote opening shows R3 on both, even over manual picks');

// 8. Person-identification phase and game over: R3 shown.
P.pick(st, 'vote', 0); P.pick(st, 'speech', 0);
P.update(st, F('g1', 2, 'person_voting', [R(2, true), R(3, true), R(1, true)]));
assert.deepStrictEqual(view(st), [2, 2], 'person phase shows R3');
P.pick(st, 'vote', 1);
P.update(st, F('g1', 2, 'person_voting', [R(2, true), R(3, true), R(1, true)]));
assert.deepStrictEqual(view(st), [1, 2], 'after entering person phase a manual vote pick is respected again');

// 9. Re-render with identical facts never moves the views.
const before = JSON.stringify(view(st));
for (let i = 0; i < 5; i++) P.update(st, F('g1', 2, 'person_voting', [R(2, true), R(3, true), R(1, true)]));
assert.strictEqual(JSON.stringify(view(st)), before);

// 10. Reload/reconnect in the middle of R2 (first sight of the game): latest round with data.
let r = P.create();
P.update(r, F('g2', 1, 'discussion', [R(2, true), R(2, false)]));
assert.deepStrictEqual(view(r), [0, 1], 'first sight shows latest round that has data');
// reload in the person phase: R3.
r = P.create();
P.update(r, F('g3', 2, 'person_voting', [R(2, true), R(2, true), R(2, true)]));
assert.deepStrictEqual(view(r), [2, 2]);

// 11. A new game id resets everything.
P.pick(st, 'vote', 1);
P.update(st, F('g9', 0, 'discussion', [R(0, false)]));
assert.deepStrictEqual(view(st), [0, 0]);
assert.strictEqual(st.vote.manual, false);

// 12. Views are clamped when rounds shrink.
P.update(st, F('g9', 0, 'discussion', [R(0, false)]));
st.vote.view = 5; P.update(st, F('g9', 0, 'discussion', [R(0, false)]));
assert.strictEqual(st.vote.view, 0);

// 13. factsOf maps a room object.
const facts = P.factsOf({ gameId: 'x', currentRoundIdx: 1, status: 'voting', rounds: [{ speeches: [1, 2], voteResults: {} }, { speeches: [] }] });
assert.deepStrictEqual(facts.rounds, [{ speeches: 2, results: true }, { speeches: 0, results: false }]);

// 14. board.js uses the module and no longer auto-jumps to the current round.
const fs = require('fs'), path = require('path');
const board = fs.readFileSync(path.join(__dirname, '..', 'js/ui/board.js'), 'utf8');
assert(!/S\.voteRound\s*=\s*S\.speechRound\s*=\s*room\.currentRoundIdx/.test(board), 'board.js must not auto-jump to the current round');
assert(board.includes('GD.RoundPager.update('), 'board.js must call the pager state machine');
assert(board.includes("pickRound('vote'") && board.includes("pickRound('speech'"), 'manual pager clicks must be recorded');
console.log('round-pager-state-regression: all checks passed');
