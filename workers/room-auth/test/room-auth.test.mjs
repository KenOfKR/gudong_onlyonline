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
