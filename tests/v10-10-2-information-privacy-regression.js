'use strict';
const assert = require('assert');
const GD = require('./harness')();

try {
  const room = GD.Engine.newRoom('PRIVACY', 'human-ray');
  const colors = GD.SEAL_COLORS;
  const players = [
    { id: 'human-ray', name: 'RAY', isBot: false, colorId: 'white', seatIndex: 0, role: '鄭國渠' },
    { id: 'bot-xu', name: '漢傑', isBot: true, botId: 'bot_009', colorId: 'orange', seatIndex: 1, role: '許願' },
    { id: 'human-bao', name: '包龍星', isBot: false, colorId: 'purple', seatIndex: 2, role: '方震' }
  ];
  room.players = players;
  room.rounds = [{ roundNum: 3, beasts: [
    { name: '鼠', isReal: false }, { name: '虎', isReal: true },
    { name: '兔', isReal: false }, { name: '猴', isReal: true }
  ], passOrder: ['human-ray', 'bot-xu', 'human-bao'], speechOrder: ['human-ray', 'bot-xu', 'human-bao'],
  speeches: [{ playerId: 'human-ray', speakerName: 'RAY', source: 'human', text: '我驗不到！' }],
  turnLogs: {}, votes: {}, voteResults: null, mind: {} }];
  room.currentRoundIdx = 0;
  const bot = players[1];
  const plan = {
    withholdInfo: true,
    claims: [{ beast: '虎', real: true }],
    withheldClaims: [{ beast: '鼠', real: false, source: 'private-xu-inspection' }]
  };

  let audit = GD.Speech.auditInformationDisclosure(
    '我在第四位查驗，看到【鼠】是贗品、【虎】是真品，提供給大家參考。', bot, room, plan);
  assert.strictEqual(audit.ok, false, 'the room 7734 double-inspection disclosure must be rejected');
  assert.match(audit.why, /保留|許願身份保護/);

  audit = GD.Speech.auditInformationDisclosure('【鼠】是真品。', bot, room, plan);
  assert.strictEqual(audit.ok, false, 'a hidden beast must remain hidden even when the claimed polarity is changed');

  audit = GD.Speech.auditInformationDisclosure('我先只說：【虎】是真品。', bot, room, plan);
  assert.strictEqual(audit.ok, true, 'the approved single public claim is allowed');

  audit = GD.Speech.auditInformationDisclosure('【虎】是假品。', bot, room, plan);
  assert.strictEqual(audit.ok, false, 'a public claim may not reverse the approved polarity');

  audit = GD.Speech.auditInformationDisclosure('我在第四位查驗，這輪只公開【虎】是真品。', bot, room,
    { withholdInfo: false, claims: [{ beast: '虎', real: true }], withheldClaims: [] });
  assert.strictEqual(audit.ok, false, 'Xu must not disclose pass position even when the strategy permits multiple results');
  audit = GD.Speech.auditInformationDisclosure('我這次做了雙查驗，結果是【虎】真品。', bot, room,
    { withholdInfo: false, claims: [{ beast: '虎', real: true }], withheldClaims: [] });
  assert.strictEqual(audit.ok, false, 'Xu must not explicitly reveal the double-inspection ability');
  audit = GD.Speech.auditInformationDisclosure('鼠，這尊其實是贗品。', bot, room, plan);
  assert.strictEqual(audit.ok, false, 'punctuation must not bypass withheld-beast detection');

  const promptA = {
    ctx: { rd: room.rounds[0], t: 2, myPos: 3, isGood: true, genes: {} },
    prof: {}, post: [], publicCandidateGroups: [], publicReportedFlipPools: [],
    publicCountConstraints: [], uncertaintyReports: []
  };
  const prompt = GD.Speech.buildPrompt(bot, room, {
    beast: '虎', claims: [{ beast: '虎', real: true }], withholdInfo: true,
    withheldClaims: [{ beast: '鼠', real: false }], dialogueFocus: { type: 'vote', label: '交代本輪票向' }
  }, promptA);
  assert(!prompt.includes('第四位') && !prompt.includes('傳遞順位：第'),
    'the generation prompt must not disclose or invite the model to repeat the bot’s pass position');

  const fallback = GD.Speech.safeFallbackSpeech(bot, room, plan);
  assert(fallback.includes('RAY'), 'fallback should acknowledge the immediate public speaker');
  assert(!/[【]?鼠[】]?.{0,10}(?:真品|贗品|假品|真|假)/.test(fallback), 'fallback must not leak the hidden inspection');
  assert(!/(?:第四位|第4位|雙查驗|兩次查驗)/.test(fallback), 'fallback must not disclose pass position or double-inspection ability');
  assert.strictEqual(GD.Speech.auditInformationDisclosure(fallback, bot, room, plan).ok, true);

  const focusPlan = { dialogueFocus: { type: 'challenge', targetId: 'human-bao', targetTag: '紫色【包龍星】' } };
  const focusAudit = GD.Speech.auditActionConsistency(
    'RAY剛才說驗不到，我先保留這項資訊。', bot, room, focusPlan,
    { ctx: { isGood: true, genes: {} } });
  assert.strictEqual(focusAudit.ok, false, 'the generated speech must not silently ignore its chosen dialogue target');

  console.log('v10.10.2 privacy regression PASS: Xu hidden inspection, pass position, fallback leakage, approved claim polarity, and dialogue-focus targeting.');
  process.exit(0);
} catch (error) {
  console.error(error.stack || error);
  process.exit(1);
}
