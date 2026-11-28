'use strict';
const assert = require('assert');
const GD = require('./harness')();
const { Strategy, Speech, Engine, Rules } = GD;

function makeFixture({ round = 2, triggerFakeVote = true, triggerPass = true,
  triggerStanding = true, triggerFailedCall = true, triggerAccusations = true,
  safeFake = true } = {}) {
  const players = [
    { id: 'bot', name: '老朝奉AI', role: '老朝奉', botId: 'bot', isBot: true },
    { id: 'partner', name: '藥不然隊友', role: '藥不然', botId: 'partner', isBot: true },
    { id: 'good1', name: '好人甲', role: '姬雲浮', botId: 'good1', isBot: true },
    { id: 'good2', name: '好人乙', role: '許願', botId: 'good2', isBot: true },
    { id: 'good3', name: '好人丙', role: '方震', botId: 'good3', isBot: true },
    { id: 'good4', name: '好人丁', role: '黃煙煙', botId: 'good4', isBot: true },
    { id: 'good5', name: '好人戊', role: '木戶加奈', botId: 'good5', isBot: true },
    { id: 'zheng', name: '鄭國渠', role: '鄭國渠', botId: 'zheng', isBot: true }
  ];
  const beasts = ['鼠', '牛', '虎', '兔'].map(name => ({ name }));
  const profile = {};
  players.forEach(player => {
    profile[player.id] = {
      player, ally: player.id === 'good2' && triggerPass ? 100 : 4,
      evil: 0, knownGood: player.id === 'good2' && triggerPass,
      knownEvil: false, knownCamp: null, isPartner: false,
      probs: {}, reasons: [], said: [], logits: {}, conflicts: [], voteDissonance: []
    };
  });
  const rd1 = {
    roundNum: 1, beasts, speeches: [], speechOrder: ['bot', 'good1', 'good2', 'good3', 'good4', 'good5', 'zheng', 'partner'],
    passOrder: players.map(player => player.id), votes: {}, voteResults: null, turnLogs: {}, mind: {}
  };
  players.forEach(player => { rd1.votes[player.id] = { 牛: 1 }; });
  rd1.votes.bot = { 虎: 2 };
  if (triggerFakeVote) {
    rd1.voteResults = { rank1: { name: '鼠', isReal: true, hidden: true },
      rank2: { name: '虎', isReal: false, hidden: false } };
  } else {
    rd1.voteResults = { rank1: { name: '鼠', isReal: true, hidden: true },
      rank2: { name: '虎', isReal: true, hidden: false } };
  }
  if (triggerFailedCall) {
    rd1.speeches.push({ playerId: 'bot', speakerName: '老朝奉AI', text: '', p: { speakerCalls: ['鼠'], callBeasts: ['鼠'], voteCommitments: [] } });
  }
  if (triggerStanding || triggerAccusations) {
    const supports = [
      ['good1', 'good2'], ['good2', 'good3'], ['good3', 'good4'],
      ['good4', 'good5'], ['good5', 'good1']
    ];
    supports.forEach(([speaker, target]) => {
      if (!triggerStanding) return;
      rd1.speeches.push({ playerId: speaker, speakerName: speaker, text: '', p: {
        playerStances: [{ targetId: target, camp: 'good', evidence: { type: 'direct-public-stance' } }]
      } });
    });
    if (triggerAccusations) {
      ['good1', 'good2', 'good3'].forEach(speaker => {
        rd1.speeches.push({ playerId: speaker, speakerName: speaker, text: '', p: {
          playerStances: [{ targetId: 'bot', camp: 'evil', evidence: { type: 'direct-public-stance' } }],
          callSuspectId: 'bot'
        } });
      });
    }
  }
  const rd2 = {
    roundNum: 2, beasts, speeches: [], speechOrder: players.map(player => player.id),
    passOrder: triggerPass
      ? ['good1', 'good2', 'bot', 'good3', 'good4', 'good5', 'zheng', 'partner']
      : ['good1', 'bot', 'good2', 'good3', 'good4', 'good5', 'zheng', 'partner'],
    votes: {}, voteResults: null, turnLogs: {}, mind: {}
  };
  const rounds = round >= 3 ? [rd1, rd2, {
    roundNum: 3, beasts, speeches: [], speechOrder: ['good1', 'bot', 'good2', 'good3', 'good4', 'good5', 'zheng', 'partner'],
    passOrder: players.map(player => player.id), votes: {}, voteResults: null, turnLogs: {}, mind: {}
  }] : [rd1, rd2];
  const room = { players, rounds, currentRoundIdx: round - 1, gameId: 'trust-disadvantage-test' };
  const A = {
    ctx: { isGood: false, t: round - 1, rd: rounds[round - 1], partner: players[1], myPos: 1, myIns: [] },
    prof: profile, inferredPartners: [], post: [
      { name: safeFake ? '虎' : '鼠', pReal: safeFake ? 0.05 : 0.95 },
      { name: '牛', pReal: 0.45 }, { name: '兔', pReal: 0.55 }
    ],
    myFake: []
  };
  const myIns = safeFake
    ? [{ beastName: '虎', displayedReal: false, kind: 'ok' }]
    : [{ beastName: '鼠', displayedReal: true, kind: 'ok' }];
  A.ctx.myIns = myIns;
  const ranked = safeFake
    ? [{ name: '虎', pReal: 0.05 }, { name: '牛', pReal: 0.45 }, { name: '兔', pReal: 0.55 }]
    : [{ name: '鼠', pReal: 0.95 }];
  return { room, A, bot: players[0], myIns, ranked, rounds, players };
}

// 1. Five user-defined signals are independently collected from public ballots/speech and own role context.
{
  const f = makeFixture({ round: 3 });
  const assessment = Strategy.assessTrustDisadvantage(f.bot, f.room, f.A);
  assert.strictEqual(assessment.active, true);
  assert.strictEqual(assessment.triggerCount, 5);
  assert(assessment.criteria.every(item => item.met), 'all five criteria should be met in this fixture');
  assert.strictEqual(assessment.criteria[0].evidence.threshold, 2, 'two of two available chips is a strong fake-vote signal');
  assert.strictEqual(assessment.criteria[1].evidence.position, 3, 'second-round pass position should be 3');
  assert.strictEqual(assessment.criteria[3].evidence.nonTeamBallotsChecked, 6,
    'the no-follow signal must verify every non-teammate ballot');
  assert.strictEqual(assessment.directAccuserCount, 3, 'three different non-teammates must count as three accusations');
  assert(assessment.provenance.includes('public-speech-ballot-only'));
}

// 2. Three signals in round 2: defend first, explain specific blind spots, do not auto-confess too early.
{
  const f = makeFixture({ round: 2, triggerFakeVote: false, triggerPass: true,
    triggerStanding: true, triggerFailedCall: true, triggerAccusations: false });
  const assessment = Strategy.applyTrustDisadvantage({ mode: 'lie', beast: '虎', claims: [], why: [] },
    f.bot, f.room, f.A.ctx, f.A, f.myIns, f.ranked);
  assert.strictEqual(assessment.triggerCount, 3);
  assert.strictEqual(assessment.decision, 'explain-attack-blind-spots');
  const plan = { mode: 'lie', beast: '虎', claims: [], avoid: [], why: [] };
  Strategy.applyTrustDisadvantage(plan, f.bot, f.room, f.A.ctx, f.A, f.myIns, f.ranked);
  assert(plan.trustDefense && plan.trustDefense.lines.length > 0);
  const line = Speech.localSpeech(f.bot, f.room, plan, f.A);
  assert(/信任|懷疑|核對|回頭看/.test(line), 'defense mode should generate a natural response to the public attacks');
}

// 3. Third-round three-or-more signals trigger an active confession, same counterfeit target and all-in tactic.
{
  const f = makeFixture({ round: 3, triggerPass: false, triggerStanding: true,
    triggerFailedCall: false, triggerAccusations: true });
  const plan = { mode: 'lie', beast: '牛', claims: [{ beast: '牛', real: true }],
    roleBluff: { role: '許願', persist: true }, why: [] };
  const assessment = Strategy.applyTrustDisadvantage(plan, f.bot, f.room, f.A.ctx, f.A, f.myIns, f.ranked);
  assert.strictEqual(assessment.triggerCount, 3, 'the minimum three of five signals should be enough in the final round');
  assert.strictEqual(assessment.decision, 'jump-bad');
  assert.strictEqual(plan.mode, 'confess');
  assert.strictEqual(plan.confess, true);
  assert.strictEqual(plan.beast, '虎', 'prefer the privately verified counterfeit, never verified real');
  assert.deepStrictEqual(plan.claims, [{ beast: '虎', real: false }]);
  assert.strictEqual(plan.roleBluff, null, 'desperate confession supersedes persistent fake-good role bluff');
}

// 4. Without any safe counterfeit target, even a round-3 bot must not fabricate a confession on a verified real.
{
  const f = makeFixture({ round: 3, safeFake: false });
  const plan = { mode: 'lie', beast: '鼠', claims: [{ beast: '鼠', real: true }], why: [] };
  const assessment = Strategy.applyTrustDisadvantage(plan, f.bot, f.room, f.A.ctx, f.A, f.myIns, f.ranked);
  assert.strictEqual(assessment.active, true);
  assert.strictEqual(assessment.decision, 'explain-attack-blind-spots');
  assert.strictEqual(plan.confess, undefined);
  assert(plan.trustDefense, 'if there is no safe counterfeit, explain rather than falsely label a verified real');
}

// 5. Accusations from the known partner must not inflate the count of independent non-teammate accusers.
{
  const f = makeFixture({ round: 2, triggerFakeVote: false, triggerPass: false,
    triggerStanding: false, triggerFailedCall: false, triggerAccusations: false });
  f.rounds[0].speeches.push({ playerId: 'partner', speakerName: '藥不然隊友', text: '', p: {
    playerStances: [{ targetId: 'bot', camp: 'evil' }], callSuspectId: 'bot'
  } });
  f.rounds[0].speeches.push(...['good1', 'good2'].map(playerId => ({
    playerId, speakerName: playerId, text: '', p: {
      playerStances: [{ targetId: 'bot', camp: 'evil' }], callSuspectId: 'bot'
    }
  })));
  const assessment = Strategy.assessTrustDisadvantage(f.bot, f.room, f.A);
  assert.strictEqual(assessment.directAccuserCount, 2, 'known teammate must be excluded from the direct-accuser count');
  assert.strictEqual(assessment.criteria[4].met, false, 'two independent accusers do not satisfy the three-person threshold');
}

// 6. A caller is only marked abandoned when every non-teammate ballot is observable.
{
  const f = makeFixture({ round: 2, triggerFakeVote: false, triggerPass: false,
    triggerStanding: false, triggerFailedCall: true, triggerAccusations: false });
  delete f.rounds[0].votes.good5;
  const assessment = Strategy.assessTrustDisadvantage(f.bot, f.room, f.A);
  assert.strictEqual(assessment.criteria[3].met, false,
    'a missing non-teammate ballot must not be mistaken for proof nobody followed the call');
}



// 9. Full Engine -> Strategy.plan -> public confession -> vote pipeline must turn disadvantage into an all-in bad-camp score attempt.
{
  const room = Engine.newRoom('V1093_TRUST_DISADVANTAGE_INTEGRATION', 'host');
  Engine.fillBots(room);
  assert(Engine.start(room));
  const roleOrder = ['老朝奉', '藥不然', '鄭國渠', '許願', '方震', '姬雲浮', '黃煙煙', '木戶加奈'];
  room.players.forEach((player, index) => { player.role = roleOrder[index]; player.name = `信任劣勢測試${index + 1}`; });
  const bot = room.players.find(player => player.role === '老朝奉');
  const goodPlayers = room.players.filter(player => GD.isGood(player.role));
  const rd1 = room.rounds[0];
  const rd2 = Engine.drawRound(room, 2);
  const rd3 = Engine.drawRound(room, 3);
  room.rounds = [rd1, rd2, rd3];
  room.currentRoundIdx = 2;
  room.status = 'playing';
  const names = rd1.beasts.map(item => item.name);
  const publicConsensus = names[0], fake = names[1], abandonedCall = names[2];
  rd1.beasts.forEach(item => { item.isReal = true; });
  rd1.beasts.find(item => item.name === fake).isReal = false;
  rd1.speechOrder = [bot.id, ...room.players.filter(player => player.id !== bot.id).map(player => player.id)];
  rd1.passOrder = room.players.map(player => player.id);
  rd1.votes = {};
  room.players.forEach(player => { rd1.votes[player.id] = { [publicConsensus]: 1 }; });
  rd1.votes[bot.id] = { [fake]: 2 };
  rd1.voteResults = Rules.tally(room, rd1);
  rd1.speeches = [{ playerId: bot.id, speakerName: bot.name, text: '', p: {
    speakerCalls: [abandonedCall], callBeasts: [abandonedCall]
  } }];
  goodPlayers.slice(0, 3).forEach(player => rd1.speeches.push({
    playerId: player.id, speakerName: player.name, text: '', p: {
      playerStances: [{ targetId: bot.id, camp: 'evil' }], callSuspectId: bot.id
    }
  }));
  rd2.passOrder = room.players.map(player => player.id);
  rd2.speeches = []; rd2.votes = {}; rd2.voteResults = null;
  rd3.speechOrder = room.players.map(player => player.id);
  rd3.passOrder = room.players.map(player => player.id);
  rd3.speeches = []; rd3.votes = {};
  rd3.turnLogs[bot.id] = { inspect: [] };
  const oldRandom = Math.random;
  let output;
  try {
    Math.random = () => 0.5;
    output = Strategy.plan(bot, room);
    assert(output && output.plan && output.plan.trustDisadvantage && output.plan.trustDisadvantage.active,
      'the complete strategy pipeline must run the self-awareness evaluator');
    assert(output.plan.trustDisadvantage.triggerCount >= 3);
    assert.strictEqual(output.plan.confess, true, 'round three at three or more signals should decisively jump bad');
    assert.strictEqual(output.plan.socialTactic.mode, 'all-in', 'confession must prioritize evil-side scoring');
    assert.strictEqual(output.plan.socialTactic.ballotBeast, output.plan.beast,
      'the tactic target and false-real claim must use the same beast');
    const speech = Speech.localSpeech(bot, room, output.plan, output.A);
    assert(/認壞/.test(speech) && speech.includes(`【${output.plan.beast}】`));
    rd3.speeches.push({ playerId: bot.id, speakerName: bot.name, text: speech });
    const audit = Speech.auditActionConsistency(speech, bot, room, output.plan, output.A);
    assert.strictEqual(audit.ok, true, audit.why || 'the confession speech must pass its action audit');
    const ballot = Strategy.ballot(bot, room);
    const spend = Object.values(ballot).reduce((sum, value) => sum + Number(value || 0), 0);
    assert.strictEqual(spend, Engine.availableChips(room, bot.id), 'a desperate bad-camp confession should spend its available chip bank');
    assert.strictEqual(Object.keys(ballot).filter(name => Number(ballot[name]) > 0).length, 1,
      'the all-in tactic must concentrate on one target');
    assert.strictEqual(Number(ballot[output.plan.beast]), spend,
      'the actual ballot must align with the publicly confessed counterfeit');
    assert.strictEqual(rd3.mind[bot.id].trustDisadvantage.decision, 'jump-bad');
  } finally {
    Math.random = oldRandom;
  }
}

// 7. Exactly two conditions must not activate the disadvantaged posture.
{
  const f = makeFixture({ round: 2, triggerFakeVote: false, triggerPass: true,
    triggerStanding: true, triggerFailedCall: false, triggerAccusations: false });
  const assessment = Strategy.assessTrustDisadvantage(f.bot, f.room, f.A);
  assert.strictEqual(assessment.triggerCount, 2);
  assert.strictEqual(assessment.active, false, 'the minimum threshold is exactly three conditions');
}

// 8. Vote-count severity scales with chips available in that round; rank1 remains sealed and cannot trigger this signal.
{
  const f = makeFixture({ round: 3, triggerPass: false, triggerStanding: false,
    triggerFailedCall: false, triggerAccusations: false });
  f.rounds[0].votes.bot = {};
  f.rounds[0].voteResults.rank2 = { name: '虎', isReal: true, hidden: false };
  f.rounds[1].votes.bot = { 虎: 2 };
  f.rounds[1].voteResults = { rank1: { name: '鼠', isReal: false, hidden: true },
    rank2: { name: '虎', isReal: false, hidden: false } };
  const scaled = Strategy.assessTrustDisadvantage(f.bot, f.room, f.A);
  assert.strictEqual(scaled.criteria[0].met, true);
  assert.strictEqual(scaled.criteria[0].evidence.availableAtRoundStart, 4);
  assert.strictEqual(scaled.criteria[0].evidence.threshold, 2,
    'two of four available chips is half the available bank and counts as a substantial commitment');
  f.rounds[1].voteResults.rank2 = { name: '虎', isReal: true, hidden: false };
  f.rounds[1].voteResults.rank1 = { name: '鼠', isReal: false, hidden: true };
  f.rounds[1].votes.bot = { 鼠: 2 };
  const sealedOnly = Strategy.assessTrustDisadvantage(f.bot, f.room, f.A);
  assert.strictEqual(sealedOnly.criteria[0].met, false,
    'a fake result hidden as rank1 is not a publicly revealed counterfeit');
}

console.log('PASS v10.9.3 trust disadvantage: 3-of-5 threshold, fake-vote proportion, best-good pass slot, standing comparison, failed early call audit, independent accusers, defense speech, and safe bad-camp confession.');
process.exit(0);
