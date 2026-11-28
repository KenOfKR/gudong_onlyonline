'use strict';
const assert = require('assert');
const GD = require('./harness')();
const { Engine, Strategy, Speech, Claims } = GD;

function makePlan() {
  return { mode: 'camouflage', beast: '龍', claims: [{ beast: '龍', real: true }],
    avoid: [], why: [], padBeast: null, partnerBeast: null, withholdInfo: false };
}
const bot = { id: 'zheng', name: '鄭國渠AI', role: '鄭國渠', botId: 'zheng' };
const rd = { roundNum: 3, beasts: ['龍', '虎', '牛', '羊'].map(name => ({ name })),
  // Public speech start is selected separately from the pass order; the policy must respect speechOrder.
  speechOrder: ['zheng', 'good', 'evil'], passOrder: ['good', 'evil', 'zheng'], speeches: [] };
const ctx = { t: 2, rd, myIns: [
  { beastName: '龍', displayedReal: true },
  { beastName: '虎', displayedReal: false }
] };
const A = { post: [
  { name: '龍', pReal: 0.91 }, { name: '虎', pReal: 0.08 },
  { name: '牛', pReal: 0.36 }, { name: '羊', pReal: 0.64 }
] };

// 1. Third-round first speaker uses a false lead, even if the baseline branch chose to report a verified real.
const plan = makePlan();
const policy = Strategy.applyZhengThirdRoundOpeningPolicy(plan, bot, ctx, A);
assert(policy && policy.applied, 'the actual first public speaker in round 3 must trigger the policy');
assert.strictEqual(policy.target, '虎', 'prefer a personally confirmed counterfeit as the fake-real cover');
assert.deepStrictEqual(plan.claims, [{ beast: '虎', real: true }]);
assert(!plan.claims.some(claim => claim.real === true && claim.beast === '龍'), 'a verified real must never be publicly leaked');
assert(plan.avoid.includes('龍'), 'privately confirmed real is protected from becoming the public target');
assert.strictEqual(plan.mode, 'lie');

// 2. When there is no confirmed counterfeit, use the lowest-posterior unverified item, not the known real.
const fallbackPlan = makePlan();
const fallbackPolicy = Strategy.applyZhengThirdRoundOpeningPolicy(fallbackPlan, bot, { ...ctx, myIns: [ctx.myIns[0]] }, A);
assert.strictEqual(fallbackPolicy.source, 'lowest-unverified-posterior');
assert.strictEqual(fallbackPolicy.target, '虎');
assert(!fallbackPlan.claims.some(claim => claim.real === true && claim.beast === '龍'));

// 3. It must honor the selected public speech start, not assume passOrder[0] speaks first.
const notFirstPlan = makePlan();
const notFirstPolicy = Strategy.applyZhengThirdRoundOpeningPolicy(notFirstPlan, bot, {
  ...ctx, rd: { ...rd, speechOrder: ['good', 'zheng', 'evil'] }
}, A);
assert.strictEqual(notFirstPolicy, null);
assert.strictEqual(notFirstPlan.beast, '龍');

// 4. A player who is not the first speaker, or a round with an earlier public speech, is unaffected.
const alreadySpokenPlan = makePlan();
assert.strictEqual(Strategy.applyZhengThirdRoundOpeningPolicy(alreadySpokenPlan, bot, {
  ...ctx, rd: { ...rd, speeches: [{ playerId: 'good', text: '我先說' }] }
}, A), null);
assert.strictEqual(Strategy.applyZhengThirdRoundOpeningPolicy(makePlan(), bot, { ...ctx, t: 1 }, A), null);

// 5. Full Strategy.plan integration: the policy is applied after the baseline camouflage branch.
{
  const room = Engine.newRoom('V1092_ZHENG_OPENING_INTEGRATION', 'host');
  Engine.fillBots(room);
  assert(Engine.start(room));
  const roleOrder = ['鄭國渠', '藥不然', '方震', '老朝奉', '許願', '木戶加奈', '姬雲浮', '黃煙煙'];
  room.players.forEach((player, index) => { player.role = roleOrder[index]; player.name = `整合測試${index + 1}`; });
  const r1 = room.rounds[0];
  const r2 = Engine.drawRound(room, 2);
  const r3 = Engine.drawRound(room, 3);
  room.rounds = [r1, r2, r3];
  room.currentRoundIdx = 2;
  room.status = 'playing';
  const zheng = room.players.find(player => player.role === '鄭國渠');
  r3.passOrder = room.players.map(player => player.id);
  r3.speechOrder = [zheng.id, ...room.players.filter(player => player.id !== zheng.id).map(player => player.id)];
  r3.speeches = [];
  const privatelyConfirmedReal = r3.beasts[0].name;
  r3.turnLogs[zheng.id] = { inspect: [{ beastName: privatelyConfirmedReal, displayedReal: true, kind: 'ok' }], blind: false, step: 'c' };
  const oldRandom = Math.random;
  let planned;
  try {
    Math.random = () => 0.99; // Baseline branch prefers camouflage; the round-3 opening policy must override it.
    planned = Strategy.plan(zheng, room);
  } finally {
    Math.random = oldRandom;
  }
  assert(planned && planned.plan.zhengOpeningConcealment && planned.plan.zhengOpeningConcealment.applied,
    'Strategy.plan must apply the policy after its normal role-strategy selection');
  assert(!planned.plan.claims.some(claim => claim.real === true && claim.beast === privatelyConfirmedReal),
    'the integrated plan must not expose the privately confirmed real');
  assert(!JSON.stringify(r3.mind[zheng.id].zhengOpeningConcealment).includes(privatelyConfirmedReal),
    'persisted diagnostic must not contain private confirmed-real names');
  const generatedSpeech = Speech.localSpeech(zheng, room, planned.plan, planned.A);
  const parsedSpeech = Claims.parse(generatedSpeech, room, r3, zheng.id);
  assert(!parsedSpeech.claims.some(claim => claim.real === true && claim.beast === privatelyConfirmedReal),
    'generated first speech must not restore the protected true claim');
  const actionAudit = Speech.auditActionConsistency(generatedSpeech, zheng, room, planned.plan, planned.A);
  assert.strictEqual(actionAudit.ok, true, actionAudit.why || 'generated speech must honor the concealed opening target');
}

// 6. Speech audit blocks a fallback/Gemini line that reintroduces the protected true item.
const room = { players: [bot], rounds: [rd], currentRoundIdx: 0 };
const auditPlan = { zhengOpeningConcealment: { applied: true, protectedRealBeasts: ['龍'] } };
const audit = Speech.auditActionConsistency('【龍】是真品，我認為應該投【龍】。', bot, room, auditPlan, { ctx: { rd } });
assert.strictEqual(audit.ok, false);
assert(/禁止公開洩漏/.test(audit.why));

console.log('PASS v10.9.2 Zheng round-3 opening policy: confirmed-real protection, counterfeit/low-posterior decoy, speech-order compliance, and speech audit guard.');
process.exit(0);
