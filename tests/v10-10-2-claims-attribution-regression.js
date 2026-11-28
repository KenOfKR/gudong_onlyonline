'use strict';
const assert = require('assert');
const GD = require('./harness')();

try {
  const room = GD.Engine.newRoom('CLAIMS102', 'a');
  room.players = [
    { id: 'a', name: '藍玩家', colorId: 'blue', role: '許願', isBot: false },
    { id: 'b', name: '紅玩家', colorId: 'red', role: '姬雲浮', isBot: false },
    { id: 'c', name: '黃玩家', colorId: 'yellow', role: '老朝奉', isBot: false },
    { id: 'd', name: '紫玩家', colorId: 'purple', role: '藥不然', isBot: false },
    { id: 'e', name: '橘玩家', colorId: 'orange', role: '方震', isBot: false }
  ];
  const rd = { roundNum: 2, beasts: ['龍','雞','猴','兔'].map(name => ({ name, isReal: true })),
    passOrder: ['a','b','c','d','e'], speechOrder: ['a','b','c','d','e'], votes: {}, speeches: [] };
  room.rounds = [rd];
  room.currentRoundIdx = 0;

  let parsed = GD.Claims.parse('藍色，【猴】真，紅色，猴雞雙真，黃色，【猴】假', room, rd, 'e');
  assert.strictEqual(parsed.selfContradictions.length, 0, 'attributed other-player speech must not create a self-contradiction');
  assert.strictEqual(parsed.claims.length, 0, 'colored claims must not remain attributed to the current speaker');
  assert(parsed.quotedClaims.some(c => c.beast === '猴' && c.real === true && c.sourcePlayerIds.includes('a')));
  assert(parsed.quotedClaims.some(c => c.beast === '猴' && c.real === false && c.sourcePlayerIds.includes('c')));
  assert(parsed.quotedClaims.some(c => c.beast === '雞' && c.real === true && c.sourcePlayerIds.includes('b')));

  parsed = GD.Claims.parse('投龍！', room, rd, 'e');
  assert.deepStrictEqual(parsed.callBeasts, ['龍']);
  assert.strictEqual(parsed.voteCommitments.length, 0, 'a short group call is not a personal vote commitment');

  parsed = GD.Claims.parse('投龍就是壞！', room, rd, 'e');
  assert.strictEqual(parsed.callBeasts.length, 0, 'conditional judgement should not be counted as a direct call');
  assert(parsed.conditionalVoteClaims.some(c => c.beast === '龍' && c.camp === 'evil'));
  assert.strictEqual(parsed.voteCommitments.length, 0);

  parsed = GD.Claims.parse('我建議大家投【龍】，我這輪會投【龍】。', room, rd, 'e');
  assert.deepStrictEqual(parsed.callBeasts, ['龍'], 'first-person public recommendation remains a group call');
  assert(parsed.voteCommitments.some(c => c.beast === '龍'), 'the same speech may separately record the speaker personal vote commitment');

  parsed = GD.Claims.parse('黃老，紫藥，橘老！', room, rd, 'a');
  assert(parsed.roleClaims.some(c => c.playerId === 'c' && c.role === '老朝奉'));
  assert(parsed.roleClaims.some(c => c.playerId === 'd' && c.role === '藥不然'));
  assert(parsed.roleClaims.some(c => c.playerId === 'e' && c.role === '老朝奉'));

  parsed = GD.Claims.parse('我被偷襲，黃藥不然，橘老', room, rd, 'a');
  assert.strictEqual(parsed.abilityReports.filter(c => c.kind === 'ambush').length, 1,
    'a self-reported ambush plus abbreviated role mentions must not duplicate the ability event');
  assert(parsed.roleClaims.some(c => c.playerId === 'c' && c.role === '藥不然'));
  assert(parsed.roleClaims.some(c => c.playerId === 'e' && c.role === '老朝奉'));

  parsed = GD.Claims.parse('我能確認，【鼠】本輪確實受到鄭國渠封印影響。', room, rd, 'a');
  assert.notStrictEqual(parsed.selfRole, '鄭國渠', 'an effect report must not be promoted to a self role claim');
  assert(parsed.abilityReports.every(c => c.verification === 'unverified'),
    'public skill descriptions remain unverified and are not treated as engine truth');

  console.log('v10.10.2 claims regression PASS: attributed/color claims, vote calls vs promises, conditional judgements, role shorthand, and deduplicated unverified skill events.');
  process.exit(0);
} catch (error) {
  console.error(error.stack || error);
  process.exit(1);
}
