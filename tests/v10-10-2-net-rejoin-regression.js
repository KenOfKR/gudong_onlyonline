'use strict';
const assert = require('assert');
const GD = require('./harness')();
const { Engine, Net, CONFIG, store } = GD;

function makeRoom(code) {
  const room = Engine.newRoom(code, 'human-a');
  room.players = [
    { id: 'human-a', name: '真人甲', isBot: false, role: '許願', colorId: 'black', seatIndex: 0, voteBank: 2 },
    { id: 'human-b', name: '同名測試者', isBot: false, role: '姬雲浮', colorId: 'red', seatIndex: 1, voteBank: 2 },
    ...Array.from({ length: 6 }, (_, i) => ({ id: `bot-${i}`, name: `BOT${i}`, isBot: true,
      botId: `bot_${i}`, role: GD.ROLE_ORDER[i + 2], colorId: GD.SEAL_COLORS[i + 2].id, seatIndex: i + 2, voteBank: 2 }))
  ];
  room.status = 'discussion';
  room.gameId = 'net-rejoin-game';
  room.updatedAt = Date.now();
  room.currentRoundIdx = 0;
  room.currentSpeakerId = 'human-b';
  room.rounds = [{ roundNum: 1, beasts: ['鼠', '牛', '虎', '兔'].map((name, i) => ({ name, isReal: i < 2 })),
    passOrder: ['human-a', 'human-b'], speechOrder: ['human-a', 'human-b'], speechIndex: 1,
    turnLogs: {}, speeches: [], votes: {}, voteResults: null, mind: {} }];
  return room;
}

(async () => {
  try {
    const code = 'NETREJOIN';
    const room = makeRoom(code);
    assert(Engine.replaceWithBot(room, 'human-a', 'self-leave'));
    store.set(CONFIG.STORAGE.room + code, room);
    Net.myId = 'human-a';

    const joined = await Net.join({ code, name: '真人甲回來了', asMode: 'solo' });
    const reclaimed = joined.players.find(player => player.id === 'human-a');
    assert(reclaimed && !reclaimed.isBot, 'Net.join must reclaim the matching bot seat by persistent ID');
    assert.strictEqual(reclaimed.name, '真人甲回來了');
    assert.strictEqual(reclaimed.role, '許願');
    assert.strictEqual(reclaimed.seatIndex, 0);

    Net.leave(true, true);

    // Leave -> immediate rejoin must wait for the captured room's bot-takeover transaction.
    const raceCode = 'NETRACE';
    const raceRoom = makeRoom(raceCode);
    raceRoom.updatedAt = Date.now();
    store.set(CONFIG.STORAGE.room + raceCode, raceRoom);
    Net.myId = 'human-a';
    await Net.join({ code: raceCode, name: '真人甲', asMode: 'solo' });
    Net.leave(true);
    const racedRejoin = await Net.join({ code: raceCode, name: '真人甲再次回來', asMode: 'solo' });
    const racedSeat = racedRejoin.players.find(player => player.id === 'human-a');
    assert(racedSeat && !racedSeat.isBot,
      'immediate rejoin must not lose the bot takeover due to a stale pre-leave room snapshot');
    assert.strictEqual(racedSeat.name, '真人甲再次回來');
    Net.leave(true, true);

    const spoofCode = 'NETSPOOF';
    const spoofRoom = makeRoom(spoofCode);
    assert(Engine.replaceWithBot(spoofRoom, 'human-a', 'self-leave'));
    spoofRoom.updatedAt = Date.now();
    store.set(CONFIG.STORAGE.room + spoofCode, spoofRoom);
    Net.myId = 'impostor-id';
    const spoofJoin = await Net.join({ code: spoofCode, name: '同名測試者', asMode: 'solo' });
    assert(!spoofJoin.players.some(player => player.id === 'impostor-id'),
      'an active-game user must not take over a live human seat by matching only the display name');
    assert(spoofJoin.spectators.some(spectator => spectator.id === 'impostor-id'),
      'the unmatched identity should remain a spectator');

    Net.leave(true, true);
    console.log('v10.10.2 Net rejoin regression PASS: exact persistent-ID auto-reclaim and no in-game nickname impersonation.');
    process.exit(0);
  } catch (error) {
    console.error(error.stack || error);
    process.exit(1);
  }
})();
