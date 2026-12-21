import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from './index.js';

test('duplicate human display name blocks a second identity in a waiting room', () => {
  const room = {
    lobbyPlayers: [
      { id: 'p_existing', name: '炭治郎', isBot: false },
      { id: 'bot_1', name: '善逸', isBot: true }
    ]
  };
  assert.equal(__test.hasConflictingHumanName(room, '炭治郎'), true);
  assert.equal(__test.hasConflictingHumanName(room, '  炭治郎  '), true);
  assert.equal(__test.hasConflictingHumanName(room, '禰豆子'), false);
});

test('duplicate-name comparison normalizes compatibility characters and case', () => {
  const room = { players: [{ id: 'p_1', name: 'Tanjiro', isBot: false }] };
  assert.equal(__test.hasConflictingHumanName(room, 'ＴＡＮＪＩＲＯ'), true);
});

test('bot names and empty names do not block a new human seat', () => {
  const room = { lobbyPlayers: [{ id: 'bot_1', name: '炭治郎', isBot: true }] };
  assert.equal(__test.hasConflictingHumanName(room, '炭治郎'), false);
  assert.equal(__test.hasConflictingHumanName(room, ''), false);
  assert.equal(__test.hasConflictingHumanName(null, '炭治郎'), false);
});
