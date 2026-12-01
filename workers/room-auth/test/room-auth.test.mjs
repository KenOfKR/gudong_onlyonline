import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../src/index.js';

test('room code accepts exactly four numeric digits after normalization', () => {
  assert.equal(__test.validateRoomCode('4536'), '4536');
  assert.equal(__test.validateRoomCode('45a36'), '4536');
  assert.throws(() => __test.validateRoomCode('123'));
  assert.throws(() => __test.validateRoomCode('abcd'));
});

test('Firestore commit writes use resource names rather than full REST URLs', () => {
  const env = { FIREBASE_PROJECT_ID: 'gudong-787878' };
  const path = 'GudongRoomSecurity/v9_room_3660/seats/p_test';
  const expectedName = 'projects/gudong-787878/databases/(default)/documents/GudongRoomSecurity/v9_room_3660/seats/p_test';

  assert.equal(__test.documentResourceName(env, path), expectedName);
  assert.equal(__test.createWrite(env, path, { schema: 2 }).update.name, expectedName);
  assert.equal(__test.patchWrite(env, path, { active: true }, '2026-12-01T00:00:00.000Z').update.name, expectedName);
  assert.equal(__test.deleteWrite(env, path).delete, expectedName);

  for (const name of [
    __test.createWrite(env, path, { schema: 2 }).update.name,
    __test.patchWrite(env, path, { active: true }).update.name,
    __test.deleteWrite(env, path).delete
  ]) {
    assert.equal(name.startsWith('https://'), false);
    assert.equal(name.startsWith('projects/'), true);
  }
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

test('seat activation enforces waiting rejoin vs short-lived bot reclaim reservations', () => {
  const pendingUntil = Date.now() + 30_000;
  const waitingRoom = {
    status: 'waiting',
    lobbyPlayers: [{ id: 'p_wait', isBot: false }]
  };
  assert.equal(__test.canActivateSeat({ rejoinAllowed: true, pendingUntil }, false, waitingRoom, 'p_wait'), true);
  assert.equal(__test.canActivateSeat({ rejoinAllowed: false, pendingUntil }, false, waitingRoom, 'p_wait'), false);

  const gameRoom = {
    status: 'discussion',
    lobbyPlayers: [
      { id: 'p_return', isBot: false }
    ]
  };
  assert.equal(__test.canActivateSeat({ rejoinAllowed: true, pendingUntil }, false, gameRoom, 'p_return'), false,
    'waiting-room rejoin permission cannot be used to join an already-running game');
  assert.equal(__test.canActivateSeat({ reclaimPending: true, pendingUntil }, false, gameRoom, 'p_return'), true,
    'a Worker-approved short-lived reclaim reservation survives the bot-to-human replacement');
  assert.equal(__test.canActivateSeat({ reclaimable: true, pendingUntil }, false, gameRoom, 'p_return'), false,
    'a reclaimable flag alone is insufficient without a Worker-issued pending reservation');
  assert.equal(__test.canActivateSeat({ reclaimPending: true, pendingUntil: Date.now() - 1 }, false, gameRoom, 'p_return'), false,
    'an expired bot reclaim reservation cannot activate');
  assert.equal(__test.canActivateSeat({ reclaimPending: true, pendingUntil }, false, { status: 'gameover' }, 'p_return'), false,
    'a completed game cannot accept a bot reclaim');
  assert.equal(__test.canActivateSeat({ active: true }, true, gameRoom, 'p_alive'), true,
    'an already-active seat remains active');
});
