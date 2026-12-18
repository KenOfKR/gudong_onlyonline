'use strict';

const assert = require('node:assert/strict');
const GD = require('./harness')();
const { Engine, U } = GD;

const COLORS = GD.SEAL_COLORS.map(color => color.id);
assert.strictEqual(COLORS.length, 8, 'the table must expose eight distinct seal colors');
assert.strictEqual(new Set(COLORS).size, 8, 'seal colors must be unique');

function makeRoom() {
  return {
    players: COLORS.map((colorId, index) => ({
      id: `player-${index + 1}`,
      colorId,
      seatIndex: index,
      role: ''
    }))
  };
}

function makeRandomInt(seed) {
  const rng = U.rngStream(`role-deal-regression-${seed}`);
  return maxExclusive => Math.floor(rng() * maxExclusive);
}

function evilColorKey(room) {
  return room.players
    .filter(player => !GD.isGood(player.role))
    .map(player => player.colorId)
    .sort()
    .join('|');
}

function assertValidDeal(room) {
  const roles = room.players.map(player => player.role);
  assert.strictEqual(roles.length, 8);
  assert.strictEqual(new Set(roles).size, 8, 'every role must be assigned exactly once');
  assert.strictEqual(roles.filter(role => GD.isGood(role)).length, 5, 'every game must contain five good roles');
  assert.strictEqual(roles.filter(role => !GD.isGood(role)).length, 3, 'every game must contain three evil roles');
  assert.deepStrictEqual(roles.slice().sort(), GD.ROLE_ORDER.slice().sort(), 'the complete role set must be preserved');
}

function combinationsOfThree(values) {
  const result = [];
  for (let a = 0; a < values.length; a++) {
    for (let b = a + 1; b < values.length; b++) {
      for (let c = b + 1; c < values.length; c++) {
        result.push([values[a], values[b], values[c]].sort().join('|'));
      }
    }
  }
  return result;
}

// The faction draw must be a true three-player sample without replacement,
// followed by a separate random role shuffle inside each faction.
const expectedCombinations = combinationsOfThree(COLORS);
assert.strictEqual(expectedCombinations.length, 56, '8 choose 3 must produce 56 faction combinations');

const COMBINATION_RUNS = 24000;
const combinationCounts = new Map(expectedCombinations.map(key => [key, 0]));
const evilSeatCounts = new Map(COLORS.map(color => [color, 0]));
const roleByColorCounts = new Map(COLORS.flatMap(color => GD.ROLE_ORDER.map(role => [color + '|' + role, 0])));
const originalPlayerOrder = COLORS.map((_, index) => `player-${index + 1}`);

for (let seed = 1; seed <= COMBINATION_RUNS; seed++) {
  const room = makeRoom();
  const before = room.players.map(player => ({
    id: player.id,
    colorId: player.colorId,
    seatIndex: player.seatIndex
  }));

  assert.strictEqual(Engine.assignRoles(room, makeRandomInt(seed)), true, 'role assignment should succeed');
  assertValidDeal(room);

  assert.deepStrictEqual(
    room.players.map(player => player.id),
    originalPlayerOrder,
    'role dealing must not reorder player seats'
  );
  assert.deepStrictEqual(
    room.players.map(({ id, colorId, seatIndex }) => ({ id, colorId, seatIndex })),
    before,
    'role dealing must not modify player identity, color or seat'
  );

  const key = evilColorKey(room);
  combinationCounts.set(key, (combinationCounts.get(key) || 0) + 1);
  room.players.filter(player => !GD.isGood(player.role))
    .forEach(player => evilSeatCounts.set(player.colorId, evilSeatCounts.get(player.colorId) + 1));
  room.players.forEach(player => {
    const key = player.colorId + '|' + player.role;
    roleByColorCounts.set(key, roleByColorCounts.get(key) + 1);
  });
}

assert.strictEqual(
  [...combinationCounts.values()].filter(count => count > 0).length,
  56,
  'all 56 possible evil color combinations must be reachable'
);

// At 24,000 runs the expected count per combination is about 429.
// These broad bounds catch a fixed/biased draw without making the test flaky.
for (const [combination, count] of combinationCounts) {
  assert(
    count >= 300 && count <= 560,
    `combination ${combination} is suspiciously imbalanced: ${count}/${COMBINATION_RUNS}`
  );
}

// Each fixed color should be evil in about 3/8 of games. This detects
// accidental coupling between role assignment and player/color order.
for (const [colorId, count] of evilSeatCounts) {
  assert(
    count >= 8500 && count <= 9500,
    `color ${colorId} has suspicious evil frequency: ${count}/${COMBINATION_RUNS}`
  );
}

// No particular color/seat should be permanently coupled to a specific role.
// Every fixed player has an expected 1/8 share of each role over many deals.
for (const [colorRole, count] of roleByColorCounts) {
  assert(
    count >= 2700 && count <= 3300,
    `color/role pair ${colorRole} is suspiciously imbalanced: ${count}/${COMBINATION_RUNS}`
  );
}

// The production path must work without a test random source (Web Crypto on
// HTTPS; Math.random fallback only for legacy/offline environments).
const productionRoom = makeRoom();
assert.strictEqual(Engine.assignRoles(productionRoom), true, 'production random source must assign roles');
assertValidDeal(productionRoom);

// Verify that Engine.start is wired to the same faction-first assignment path.
const startedRoom = Engine.newRoom('ROLE_DEAL_START_REGRESSION', 'human-1');
for (let i = 0; i < 8; i++) {
  assert(Engine.addPlayer(startedRoom, {
    id: `human-${i + 1}`,
    name: `真人玩家${i + 1}`,
    isBot: false
  }), `player ${i + 1} should join`);
}
assert.strictEqual(Engine.start(startedRoom), true, 'a full eight-player room should start');
assertValidDeal(startedRoom);

console.log(
  `PASS v10.11.58 random role deal regression: ${COMBINATION_RUNS} seeded deals covered all 56 evil color combinations with balanced frequencies`
);
