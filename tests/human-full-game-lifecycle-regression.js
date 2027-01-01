'use strict';

// End-to-end Engine lifecycle guard for the normal human game path.
// No MUSE flags, projection adapters, or modified network serializers are loaded.
const assert = require('node:assert/strict');
const GD = require('./harness')();
const { Engine, U, Rules } = GD;

const room = Engine.newRoom('HUMAN_FULL_GAME_CI', 'human-1');
for (let i = 0; i < 8; i++) {
  assert.ok(Engine.addPlayer(room, {
    id: 'human-' + (i + 1),
    name: '真人玩家' + (i + 1),
    isBot: false
  }), 'human seat ' + (i + 1) + ' must be admitted');
}
assert.strictEqual(room.players.length, 8);
assert.ok(room.players.every(player => !player.isBot), 'fixture must contain eight real human seats');
assert.strictEqual(Engine.start(room), true, 'normal human game must start');

for (let round = 1; round <= 3; round++) {
  assert.strictEqual(room.status, 'playing', 'round ' + round + ' must enter inspection/action');
  const rd = U.curRound(room);
  assert.strictEqual(rd.roundNum, round);

  let safety = 0;
  while (room.status === 'playing') {
    assert.ok(++safety <= 8, 'inspection/action loop must terminate');
    const pid = room.currentTurnPlayerId;
    assert.ok(pid, 'current human turn must be assigned');
    const player = U.byId(room, pid);
    const quota = Rules.inspectQuota(player);
    const turnLog = Engine.log(room, pid);
    for (const beast of rd.beasts) {
      if (turnLog.inspect.length >= quota) break;
      const result = Engine.inspect(room, pid, beast.name);
      assert.ok(result, 'human inspection must resolve for ' + player.name);
    }
    turnLog.step = 'c';
    const next = room.players.find(candidate => !rd.passOrder.includes(candidate.id));
    assert.strictEqual(Engine.pass(room, pid, next && next.id), true,
      'human action must pass to the next seat');
  }

  assert.strictEqual(room.status, 'discussion', 'all human actions must open discussion');
  assert.strictEqual(rd.speechOrder.length, 8, 'all eight human seats must receive a speech slot');
  for (const pid of [...rd.speechOrder]) {
    assert.strictEqual(room.currentSpeakerId, pid);
    assert.strictEqual(Engine.speak(room, pid, { text: '我已完成本輪查驗，提出我的公開觀察。', source: 'human' }), true,
      'human speech must be accepted');
  }

  assert.strictEqual(room.status, 'voting', 'all speeches must open voting');
  for (const player of room.players) {
    const ballot = { [rd.beasts[0].name]: 1 };
    assert.strictEqual(Engine.vote(room, player.id, ballot), true,
      'human vote must be accepted for ' + player.name);
  }
  assert.ok(rd.voteResults, 'eight human ballots must settle the beast vote');
  assert.strictEqual(Object.keys(rd.votes).length, 8);
  assert.strictEqual(rd.votePhaseAudit.status, 'tallied');

  assert.strictEqual(Engine.advance(room), true, 'settled round must advance');
  if (round < 3) {
    assert.strictEqual(room.status, 'playing');
    assert.strictEqual(room.currentRoundIdx, round);
  } else {
    assert.strictEqual(room.status, 'person_voting', 'third beast-vote round must open final person vote');
  }
}

for (let i = 0; i < 8; i++) {
  const voter = room.players[i];
  const target = room.players[(i + 1) % 8];
  assert.strictEqual(Engine.personVote(room, voter.id, target.id), true,
    'final person vote must be accepted for ' + voter.name);
}
assert.strictEqual(room.status, 'gameover', 'eight final votes must complete the human game');
assert.ok(room.gameOver, 'final score must be calculated');
console.log('Engine harness human full-game lifecycle (start → inspect → speech → vote → settlement): PASS');
