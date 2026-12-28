'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const home = fs.readFileSync(path.join(root, 'js/ui/home.js'), 'utf8');
const board = fs.readFileSync(path.join(root, 'js/ui/board.js'), 'utf8');

assert.match(index, /href="https:\/\/kenofkr\.github\.io\/gudong_online\//,
  'the former solo entry must link directly to the helper');
assert.doesNotMatch(index, /data-act="solo"|單人秒開/,
  'the single-player seven-Bot quick-start control must be removed');
assert.doesNotMatch(home, /UI\.on\('solo'/,
  'the former solo quick-start event must no longer be registered');
assert.match(board, /等待 8 位真人/,
  'the lobby must require all eight human seats');
assert.match(board, /電腦玩家 0 位/,
  'the lobby must explicitly prohibit online Bot fill');

const GD = require('./harness')();
const Engine = GD.Engine;

function makeRoom(label, humans, bots, mode) {
  const room = Engine.newRoom(label, label + '-human-0');
  room.mode = mode || 'online';
  for (let i = 0; i < humans; i++) {
    const player = Engine.addPlayer(room, {
      id: label + '-human-' + i,
      name: '真人' + label + i,
      isBot: false
    });
    assert.ok(player, 'failed to add human ' + i);
  }
  for (let i = 0; i < bots; i++) {
    const bot = GD.Roster.list[i];
    const player = Engine.addPlayer(room, {
      id: label + '-bot-' + i,
      name: bot.name,
      isBot: true,
      botId: bot.id
    });
    assert.ok(player, 'failed to add Bot ' + i);
  }
  return room;
}

function countBots(room) {
  return room.players.filter(player => player && player.isBot).length;
}
function countHumans(room) {
  return room.players.filter(player => player && !player.isBot).length;
}

const fourHumans = makeRoom('FOUR', 4, 0);
assert.equal(Engine.fillBots(fourHumans), false);
assert.equal(fourHumans.players.length, 4);
assert.equal(countBots(fourHumans), 0);

const fourAndFour = makeRoom('FOURFOUR', 4, 4);
assert.equal(Engine.fillBots(fourAndFour), false);
assert.equal(Engine.start(fourAndFour), false);
assert.equal(fourAndFour.status, 'waiting');

const fiveHumans = makeRoom('FIVE', 5, 0);
assert.equal(Engine.fillBots(fiveHumans), false);
assert.equal(fiveHumans.players.length, 5);
assert.equal(countBots(fiveHumans), 0);
assert.equal(Engine.start(fiveHumans), false);

const sixHumans = makeRoom('SIX', 6, 0);
assert.equal(Engine.fillBots(sixHumans), false);
assert.equal(countBots(sixHumans), 0);
assert.equal(Engine.start(sixHumans), false);

const sevenHumans = makeRoom('SEVEN', 7, 0);
assert.equal(Engine.fillBots(sevenHumans), false);
assert.equal(countBots(sevenHumans), 0);
assert.equal(Engine.start(sevenHumans), false);

const sevenAndOneBot = makeRoom('SEVENONE', 7, 1);
assert.equal(Engine.fillBots(sevenAndOneBot), false);
assert.equal(countHumans(sevenAndOneBot), 7);
assert.equal(countBots(sevenAndOneBot), 1);
assert.equal(Engine.start(sevenAndOneBot), false);

const fiveAndThreeBots = makeRoom('FIVETHREE', 5, 3);
assert.equal(Engine.fillBots(fiveAndThreeBots), false);
assert.equal(Engine.start(fiveAndThreeBots), false);

const eightHumans = makeRoom('EIGHT', 8, 0);
assert.equal(Engine.fillBots(eightHumans), true);
assert.equal(eightHumans.players.length, 8);
assert.equal(countHumans(eightHumans), 8);
assert.equal(countBots(eightHumans), 0);
assert.equal(Engine.start(eightHumans), true);
assert.equal(eightHumans.status, 'playing');

const legacySolo = makeRoom('LEGACYSOLO', 1, 0, 'solo');
assert.equal(Engine.fillBots(legacySolo), true);
assert.equal(legacySolo.players.length, 8);
assert.equal(countBots(legacySolo), 7);
assert.equal(Engine.start(legacySolo), true);

// Internal offline simulations historically allow eight Bot-only seats.
const botOnlySolo = makeRoom('BOTONLY', 0, 0, 'solo');
assert.equal(Engine.fillBots(botOnlySolo), true);
assert.equal(botOnlySolo.players.length, 8);
assert.equal(countBots(botOnlySolo), 8);
assert.equal(Engine.start(botOnlySolo), true);

console.log('online lobby eight-human / zero-Bot regression PASS');
process.exit(0);