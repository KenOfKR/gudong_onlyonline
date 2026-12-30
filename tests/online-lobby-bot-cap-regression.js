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
assert.match(board, /const lobbyHumans = onlineLobby \? readySeatIndexes\.size/,
  'the online lobby must count unique ready human seats, not raw player rows');
assert.match(board, /const lobbyVacancies = onlineLobby\s*\? Math\.max\(0, 8 - onlineSeatIndexes\.size\)/,
  'the online lobby must count missing and released physical seat indexes as vacancies');
assert.match(board, /不能開始：缺/,
  'the MUSE todo gate must identify the exact missing seat or condition');
assert.match(board, /開局條件：8 位真人入座/,
  'the MUSE todo gate must retain the explicit eight-human start requirement without a player-count row');
assert.doesNotMatch(board, /真人 \$\{lobbyHumans\}\/8/,
  'the board header must not render a player-count row');

const GD = require('./harness')();
const Engine = GD.Engine;

function makeRoom(label, humans, bots, mode) {
  const room = Engine.newRoom(label, label + '-human-0');
  const requestedMode = mode || 'online';
  room.mode = 'solo'; // Build legacy Bot fixtures, then mark them as online.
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
  room.mode = requestedMode;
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
assert.equal(Engine.start(fourHumans), false);

const fourAndFour = makeRoom('FOURFOUR', 4, 4);
assert.equal(Engine.fillBots(fourAndFour), false);
assert.equal(Engine.start(fourAndFour), false);
assert.equal(fourAndFour.status, 'waiting');

for (const [label, humans] of [['FIVE', 5], ['SIX', 6], ['SEVEN', 7]]) {
  const room = makeRoom(label, humans, 0);
  assert.equal(Engine.fillBots(room), false, 'online rooms must never add Bots');
  assert.equal(room.players.length, humans);
  assert.equal(countBots(room), 0);
  assert.equal(Engine.start(room), false, 'fewer than eight humans must not start');
}

const eightHumans = makeRoom('EIGHT', 8, 0);
assert.equal(Engine.addPlayer(eightHumans, {
  id: 'forbidden-online-bot', name: '禁止電腦', isBot: true, botId: 'bot_001'
}), null, 'online rooms must reject direct Bot insertion, not just the fill button');
assert.equal(Engine.fillBots(eightHumans), false, 'online fill action must remain disabled even when eight humans are present');
assert.equal(countBots(eightHumans), 0);
assert.equal(Engine.start(eightHumans), true);
assert.equal(Engine.hasVacantOnlineSeats(eightHumans), false);

const missingSeat = JSON.parse(JSON.stringify(eightHumans));
missingSeat.players.pop();
assert.equal(Engine.hasVacantOnlineSeats(missingSeat), true,
  'a seven-player active table must be treated as a vacancy and pause');
const duplicateSeatIndex = JSON.parse(JSON.stringify(eightHumans));
duplicateSeatIndex.players[7].seatIndex = duplicateSeatIndex.players[6].seatIndex;
assert.equal(Engine.hasVacantOnlineSeats(duplicateSeatIndex), true,
  'duplicate physical seat indexes must pause the active match');

const vacancyRoom = makeRoom('VACANT', 8, 0);
vacancyRoom.players[3].seatStatus = 'vacant';
assert.equal(Engine.start(vacancyRoom), false, 'a vacancy must pause online game start');

const legacyWaiting = makeRoom('LEGACYWAIT', 5, 3);
assert.equal(Engine.normalizeOnlineSeats(legacyWaiting), true);
assert.equal(legacyWaiting.players.length, 5, 'legacy waiting-room Bots must be removed to free human seats');
assert.equal(countBots(legacyWaiting), 0);

const legacyActive = makeRoom('LEGACYACTIVE', 5, 3);
legacyActive.status = 'discussion';
legacyActive.gameId = 'legacy-active-game';
legacyActive.players[5].role = '老朝奉';
legacyActive.players[5].voteBank = 4;
assert.equal(Engine.normalizeOnlineSeats(legacyActive), true);
assert.equal(countBots(legacyActive), 0, 'legacy active-game Bots must become vacant human seats');
assert.equal(legacyActive.players.length, 8, 'active-game seat state must remain in the room');
assert.equal(legacyActive.players[5].seatStatus, 'vacant');
assert.equal(legacyActive.players[5].role, '老朝奉', 'legacy Bot role must be preserved for the new human');
assert.equal(legacyActive.players[5].voteBank, 4, 'legacy Bot chips must be preserved');
assert.equal(Engine.hasVacantOnlineSeats(legacyActive), true);
assert.equal(Engine.kickPlayer(legacyActive, legacyActive.hostId, legacyActive.players[6].id), false,
  'online active-game seat release must use the trusted Worker, not a client-only mutation');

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