'use strict';
const assert = require('assert');
const GD = require('./harness')();
const { Engine, Net, Driver } = GD;
function makeRoom() {
  const room = Engine.newRoom('MANUAL1', 'human-a');
  const specs = [
    ['human-a', '真人甲', false], ['human-b', '真人乙', false],
    ['bot-1', 'BOT1', true], ['bot-2', 'BOT2', true], ['bot-3', 'BOT3', true],
    ['bot-4', 'BOT4', true], ['bot-5', 'BOT5', true], ['bot-6', 'BOT6', true]
  ];
  room.players = specs.map(([id, name, isBot], seatIndex) => ({
    id, name, isBot, botId: isBot ? 'bot_001' : undefined,
    colorId: GD.SEAL_COLORS[seatIndex].id, seatIndex, role: isBot ? '老朝奉' : '許願', voteBank: 6
  }));
  room.status = 'discussion'; room.gameId = 'manual-seat-game'; room.currentRoundIdx = 0;
  room.rounds = [{ roundNum: 1, beasts: [], passOrder: ['human-a'], speechOrder: ['human-a'],
    speechIndex: 0, speeches: [], votes: {}, voteResults: null, turnLogs: {}, mind: {} }];
  room.currentSpeakerId = 'human-a';
  return room;
}
try {
  assert.strictEqual(Engine.afkContext, undefined, 'automatic AFK state detection is removed');
  assert.strictEqual(Engine.beginAfkRescue, undefined, 'automatic AFK rescue timer is removed');
  assert.strictEqual(Engine.finishAfkTakeover, undefined, 'automatic AFK takeover is removed');
  const room = makeRoom();
  assert.strictEqual(Engine.kickPlayer(room, 'human-a', 'human-b'), true);
  const bot = room.players.find(player => player && player.isBot && player.replacedHumanId === 'human-b');
  assert(bot && bot.reclaimable === true, 'manual kick leaves a reclaimable Bot in the physical seat');
  assert.strictEqual(Engine.reclaimBotSeat(room, 'human-b', '真人乙回來了'), true);
  assert.strictEqual(room.players.some(player => player.id === 'human-b' && !player.isBot), true);
  const hostRoom = makeRoom(); hostRoom.hostBeat = Date.now() - 86400000;
  Net.setMyId('human-b'); Net.mode = () => 'online';
  let takeoverApproved = false;
  GD.RoomSecurity = {
    isCoordinator: r => String(r.hostId) === String(Net.myId) && r.trusted === true,
    isBotTakeoverApproved: (r, player) => takeoverApproved &&
      String(player.replacedHumanId || '') === 'human-b' && String(r.gameId) === 'manual-seat-game'
  };
  assert.strictEqual(Driver.mayBotAct(room, bot), false,
    'a Bot replacing a departed human cannot act before host approval');
  const ordinaryBot = room.players.find(player => player && player.isBot && !player.replacedHumanId);
  assert(ordinaryBot && Driver.mayBotAct(room, ordinaryBot),
    'ordinary pre-filled Bots are not affected by host takeover approval');
  takeoverApproved = true;
  assert.strictEqual(Driver.mayBotAct(room, bot), true,
    'the exact reclaimable Bot can act after trusted host approval');
  assert.strictEqual(Engine.reclaimBotSeat(room, 'human-b', '真人乙回來了'), true,
    'the original human can reclaim the same physical seat');
  assert.strictEqual(Driver.mayBotAct(room, bot), false,
    'the Bot loses the ability to act immediately when the human reclaims the seat');
  assert.strictEqual(room.players.some(player => player.id === 'human-b' && !player.isBot), true);
  assert.strictEqual(Driver.isDriver(hostRoom), false, 'legacy hostBeat never auto-elects a coordinator');
  hostRoom.hostId = 'human-b'; hostRoom.trusted = true;
  assert.strictEqual(Driver.isDriver(hostRoom), true, 'only the explicitly trusted human coordinator runs online Bots');
  console.log('Manual seat-management regression PASS: no AFK monitoring, explicit kick, exact-identity Bot reclaim, no heartbeat-based election.');
  process.exit(0);
} catch (error) { console.error(error.stack || error); process.exit(1); }
