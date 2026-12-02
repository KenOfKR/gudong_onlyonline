'use strict';
const assert = require('assert');
const GD = require('./harness')();
const { Engine } = GD;

function makeRoom() {
  const room = Engine.newRoom('RECLAIM', 'human-a');
  const specs = [
    ['human-a', '真人甲', false, '許願'], ['human-b', '真人乙', false, '姬雲浮'],
    ['bot-1', 'BOT1', true, '老朝奉'], ['bot-2', 'BOT2', true, '藥不然'],
    ['bot-3', 'BOT3', true, '鄭國渠'], ['bot-4', 'BOT4', true, '方震'],
    ['bot-5', 'BOT5', true, '黃煙煙'], ['bot-6', 'BOT6', true, '木戶加奈']
  ];
  room.players = specs.map(([id, name, isBot, role], index) => ({ id, name, isBot,
    botId: isBot ? `bot_${index}` : undefined, colorId: GD.SEAL_COLORS[index].id,
    seatIndex: index, role, voteBank: 4, isAmbushed: false, isPermanentlyAmbushed: false,
    pendingAmbush: false, pendingImmediateAmbush: false, pendingPermanentAmbush: false,
    pendingAmbushTiming: null, pendingAmbushSourceRound: null, activeAmbushTiming: null,
    activeAmbushSourceRound: null, confusedRound: -1 }));
  room.status = 'discussion';
  room.gameId = 'reclaim-game';
  room.currentRoundIdx = 0;
  room.currentSpeakerId = 'human-a';
  room.currentTurnPlayerId = 'human-a';
  room.rounds = [{ roundNum: 1,
    beasts: ['鼠', '牛', '虎', '兔'].map((name, i) => ({ name, isReal: i < 2 })),
    passOrder: ['human-a', 'human-b'], speechOrder: ['human-a', 'human-b'], speechIndex: 1,
    turnLogs: { 'human-a': { inspect: [{ beastName: '鼠', displayedReal: true }], step: 'c', blind: false } },
    speeches: [{ playerId: 'human-a', speakerName: '真人甲', colorId: 'black', source: 'human',
      text: '真人甲的歷史發言', actorNameAtTime: '真人甲', actorIsBotAtTime: false, actorSourceAtTime: 'human', actorColorAtTime: 'black',
      p: { playerStances: [{ targetId: 'human-b', camp: 'evil' }],
        quotedClaims: [{ beast: '鼠', real: true, sourcePlayerIds: ['human-a'] }],
        intentTags: [{ type: 'hostility', targetIds: ['human-b'], sourcePlayerId: 'human-a' }] } }],
    votes: { 'human-a': { 鼠: 1 } }, voteAudit: { 'human-a': { publicCalls: ['鼠'], actualBallot: { 鼠: 1 } } },
    voteResults: { chips: { 鼠: [{ voterId: 'human-a', voterName: '真人甲', colorId: 'black' }] } }, mind: {
      'human-a': { beliefProfile: { 'human-b': { pEvil: 0.8 } } },
      'human-b': { suspects: [{ id: 'human-a', evil: 50 }] }
    } }];
  room.personVotes = { 'human-b': 'human-a' };
  room.spectators = [];
  return room;
}

try {
  const room = makeRoom();
  const seatBefore = room.players.find(p => p.id === 'human-a');
  const roleBefore = seatBefore.role;
  const seatIndexBefore = seatBefore.seatIndex;
  const chipsBefore = seatBefore.voteBank;

  assert.strictEqual(Engine.replaceWithBot(room, 'human-a', 'self-leave'), true);
  const takeover = room.players.find(p => p.seatIndex === seatIndexBefore);
  const botId = takeover.id;
  const botNameDuringTakeover = takeover.name;
  assert(takeover.isBot && takeover.reclaimable, 'self-leave takeover should remain reclaimable');
  assert.strictEqual(takeover.replacedHumanId, 'human-a');
  assert.strictEqual(takeover.replaceReason, 'self-leave');
  assert(room.seatTakeoverAudit.some(item => item.oldId === 'human-a' && item.reason === 'self-leave'));
  assert(room.rounds[0].passOrder.includes(botId) && !room.rounds[0].passOrder.includes('human-a'));
  assert(room.rounds[0].turnLogs[botId], 'turn logs should follow the current seat owner ID');
  assert(room.rounds[0].voteAudit[botId], 'vote audits should follow the current seat owner ID');
  assert(room.rounds[0].mind[botId], 'mind record should follow the current seat owner ID');
  assert.strictEqual(room.rounds[0].speeches[0].actorNameAtTime, '真人甲');
  assert.strictEqual(room.rounds[0].speeches[0].actorIsBotAtTime, false, 'human-authored history must remain human-authored');
  assert.strictEqual(room.rounds[0].speeches[0].p.playerStances[0].targetId, 'human-b');
  assert.strictEqual(room.rounds[0].speeches[0].p.quotedClaims[0].sourcePlayerIds[0], botId,
    'structured attribution should follow the seat identity');
  assert.strictEqual(room.personVotes['human-b'], botId, 'existing person votes must follow seat identity');

  room.rounds[0].speeches.push({ playerId: botId, speakerName: takeover.name, source: 'bot',
    actorNameAtTime: takeover.name, actorIsBotAtTime: true, actorSourceAtTime: 'bot', text: '接管期間的電腦發言' });
  const chips = room.rounds[0].voteResults.chips['鼠'][0];
  assert.strictEqual(chips.voterName, '真人甲', 'historical voter label is retained through takeover');

  assert.strictEqual(Engine.reclaimBotSeat(room, 'somebody-else', '真人甲'), false,
    'same display name must not allow someone else to reclaim the seat');
  assert.strictEqual(Engine.reclaimBotSeat(room, 'human-a', '真人甲新名稱'), true,
    'the original persistent player ID should reclaim their own seat');
  const recovered = room.players.find(p => p.id === 'human-a');
  assert(recovered && !recovered.isBot);
  assert.strictEqual(recovered.name, '真人甲新名稱');
  assert.strictEqual(recovered.role, roleBefore, 'role is unchanged');
  assert.strictEqual(recovered.seatIndex, seatIndexBefore, 'seat order/index is unchanged');
  assert.strictEqual(recovered.voteBank, chipsBefore, 'remaining voting chips are unchanged');
  assert.strictEqual(room.rounds[0].turnLogs['human-a'].step, 'c');
  assert(room.rounds[0].voteAudit['human-a']);
  assert(room.rounds[0].mind['human-a']);
  assert.strictEqual(room.rounds[0].speeches[0].actorIsBotAtTime, false);
  assert.strictEqual(room.rounds[0].speeches[0].actorNameAtTime, '真人甲');
  const botSpeech = room.rounds[0].speeches[1];
  assert.strictEqual(botSpeech.playerId, 'human-a');
  assert.strictEqual(botSpeech.actorIsBotAtTime, true, 'AI-authored history must remain AI-authored after reclaim');
  assert.strictEqual(botSpeech.actorNameAtTime, botNameDuringTakeover);
  assert.strictEqual(room.personVotes['human-b'], 'human-a');
  assert.strictEqual(room.rounds[0].voteResults.chips['鼠'][0].voterName, '真人甲', 'historical ballot names must not be rewritten');
  assert(room.seatTakeoverAudit.some(item => item.action === 'reclaimed' && item.humanId === 'human-a'));

  const kickAuthorization = makeRoom();
  assert.strictEqual(Engine.kickPlayer(kickAuthorization, 'human-b', 'human-a'), false,
    'a non-host cannot manually eject another participant during an active game');
  assert.strictEqual(kickAuthorization.players.find(p => p.id === 'human-a').isBot, false);
  assert.strictEqual(Engine.kickPlayer(kickAuthorization, 'human-a', 'human-a'), false,
    'the host cannot use the kick action to eject their own active seat');
  // A host's explicit manual kick replaces the player with a Bot but preserves the original UID-bound reclaim path.
  assert.strictEqual(Engine.kickPlayer(kickAuthorization, 'human-a', 'human-b'), true);
  const kickedByHost = kickAuthorization.players.find(p => p.replacedHumanId === 'human-b');
  assert(kickedByHost && kickedByHost.reclaimable === true && kickedByHost.replaceReason === 'manual-kick');
  assert.strictEqual(Engine.reclaimBotSeat(kickAuthorization, 'human-b', '真人乙回來了'), true,
    'the exact original player may reclaim the Bot after a manual kick');

  const kicked = makeRoom();
  assert(Engine.replaceWithBot(kicked, 'human-a', 'manual-kick'));
  const kickedBot = kicked.players.find(p => p.seatIndex === 0);
  assert.strictEqual(kickedBot.reclaimable, true, 'manual kick preserves explicit reclaim eligibility');
  assert.strictEqual(Engine.reclaimBotSeat(kicked, 'human-a', '真人甲'), true,
    'manual-kicked player can reclaim only their own Bot seat');

  const afk = makeRoom();
  assert(Engine.replaceWithBot(afk, 'human-a', 'afk-timeout'));
  assert.strictEqual(afk.players.find(p => p.seatIndex === 0).reclaimable, true);
  assert.strictEqual(afk.players.find(p => p.seatIndex === 0).replaceReason, 'afk-timeout');

  const staleBlind = makeRoom();
  const stalePlayer = staleBlind.players[0];
  stalePlayer.isAmbushed = true;
  stalePlayer.activeAmbushTiming = 'immediate';
  stalePlayer.activeAmbushSourceRound = 1;
  staleBlind.status = 'playing';
  staleBlind.currentTurnPlayerId = 'human-a';
  staleBlind.rounds[0].passOrder = staleBlind.players.filter(p => p.id !== 'human-a').map(p => p.id);
  staleBlind.rounds[0].turnLogs['human-a'] = { inspect: [], step: 'c', blind: true,
    blindTiming: 'immediate', blindSourceRound: 1 };
  assert(Engine.pass(staleBlind, 'human-a', null), 'the affected player can complete the turn');
  assert.strictEqual(stalePlayer.activeAmbushTiming, null, 'active timing must not leak into the next round');
  assert.strictEqual(stalePlayer.activeAmbushSourceRound, null, 'active source round must not leak into the next round');
  assert.strictEqual(staleBlind.rounds[0].turnLogs['human-a'].blindTiming, 'immediate',
    'historical turn log retains the actual timing for audit');

  console.log('v10.11.13 seat-management regression PASS: exact-ID reclaim, action-state migration, host metadata, immutable speech/ballot history, host-only manual kick, and per-turn blind-state cleanup.');
  process.exit(0);
} catch (error) {
  console.error(error.stack || error);
  process.exit(1);
}
