import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../src/index.js';

test('room code accepts exactly four numeric digits after normalization', () => {
  assert.equal(__test.validateRoomCode('4536'), '4536');
  assert.equal(__test.validateRoomCode('45a36'), '4536');
  assert.throws(() => __test.validateRoomCode('123'));
  assert.throws(() => __test.validateRoomCode('abcd'));
});

test('Firestore values round-trip nested data and timestamp markers', () => {
  const sample = {
    roomId: '4536',
    active: true,
    count: 7,
    ratio: 1.25,
    pending: null,
    ids: ['p_a', 'p_b'],
    nested: { host: 'p_a', seen: { __timestamp: '2026-12-01T10:00:00.000Z' } }
  };
  assert.deepEqual(__test.decodeFields(__test.encodeFields(sample)), {
    roomId: '4536',
    active: true,
    count: 7,
    ratio: 1.25,
    pending: null,
    ids: ['p_a', 'p_b'],
    nested: { host: 'p_a', seen: '2026-12-01T10:00:00.000Z' }
  });
});

test('available slots support one through eight human players and bot replacement', () => {
  for (let humans = 1; humans <= 8; humans += 1) {
    assert.equal(__test.availableSlots({
      lobbyPlayers: Array.from({ length: humans }, (_, i) => ({ id: 'p_' + i, isBot: false }))
    }), 8 - humans);
  }
  assert.equal(__test.availableSlots({
    lobbyPlayers: [
      { id: 'p_1', isBot: false },
      { id: 'bot_1', isBot: true },
      { id: 'bot_2', isBot: true },
      { id: 'bot_3', isBot: true }
    ]
  }), 7);
  assert.equal(__test.availableSlots({ lobbyPlayers: Array.from({ length: 8 }, (_, i) => ({ id: 'p_' + i, isBot: false })) }), 0);
});

test('bot identity is never treated as a human seat', () => {
  const room = { lobbyPlayers: [
    { id: 'p_owner', name: 'A', isBot: false },
    { id: 'bot_1', name: 'B', isBot: true, replacedHumanId: 'p_former', reclaimable: true }
  ] };
  assert.equal(__test.isHumanPlayer(room, 'p_owner'), true);
  assert.equal(__test.isHumanPlayer(room, 'bot_1'), false);
  assert.equal(__test.hasReclaimableBot(room, 'p_former'), true);
  assert.equal(__test.hasReclaimableBot(room, 'p_unknown'), false);
});

test('seat activation enforces waiting rejoin vs in-game bot reclaim permissions', () => {
  const waitingRoom = {
    status: 'waiting',
    lobbyPlayers: [{ id: 'p_wait', isBot: false }]
  };
  assert.equal(__test.canActivateSeat({ rejoinAllowed: true }, false, waitingRoom, 'p_wait'), true);
  assert.equal(__test.canActivateSeat({ rejoinAllowed: false }, false, waitingRoom, 'p_wait'), false);

  const gameRoom = {
    status: 'discussion',
    lobbyPlayers: [
      { id: 'bot_replaced', isBot: true, replacedHumanId: 'p_return', reclaimable: true }
    ]
  };
  assert.equal(__test.canActivateSeat({ rejoinAllowed: true }, false, gameRoom, 'p_return'), false,
    'waiting-room rejoin permission cannot be used to join an already-running game');
  assert.equal(__test.canActivateSeat({ reclaimable: true }, false, gameRoom, 'p_return'), true,
    'in-game reclaim requires the matching reclaimable bot');
  assert.equal(__test.canActivateSeat({ reclaimable: true }, false, gameRoom, 'p_other'), false,
    'a reclaimable flag alone is insufficient without the matching bot seat');
  assert.equal(__test.canActivateSeat({ rejoinAllowed: false, reclaimable: false }, false, gameRoom, 'p_return'), false,
    'a kicked player cannot reactivate a disabled seat');
  assert.equal(__test.canActivateSeat({ active: true }, true, gameRoom, 'p_alive'), true,
    'an already-active seat remains active');
});
