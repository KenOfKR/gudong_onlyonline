import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MUSE_GAMES_COLLECTION, museGameDocumentPath, assertFreshMuseFrame,
  prepareMuseAction, commitMuseAction
} from '../src/muse-games.js';

test('MUSE game state has a dedicated collection and never aliases v9 room documents', () => {
  assert.equal(MUSE_GAMES_COLLECTION, 'museGames');
  assert.equal(museGameDocumentPath('6039', 'game_abc'), 'museGames/6039_game_abc');
  assert.throws(() => museGameDocumentPath('v9_room_6039', 'game_abc'), error => error.code === 'MUSE_GAME_ID_INVALID');
});

test('MUSE action rejects stale frame before acquiring action lock', () => {
  assert.throws(() => assertFreshMuseFrame({ frame: 8 }, 7), error =>
    error.code === 'MUSE_FRAME_STALE' && error.status === 409);
  assert.throws(() => prepareMuseAction({
    frame: 8, locked: false, pendingConfirmation: 'confirm-1'
  }, {
    frame: 7, playerId: 'p_a', confirmation: 'confirm-1', type: 'vote'
  }, { active: true, playerId: 'p_a' }), error => error.code === 'MUSE_FRAME_STALE');
});

test('MUSE action requires active matching seat and explicit second confirmation', () => {
  const state = { frame: 3, locked: false, pendingConfirmation: 'confirm-2' };
  const request = { frame: 3, playerId: 'p_a', confirmation: 'wrong', type: 'vote' };
  assert.throws(() => prepareMuseAction(state, request, { active: true, playerId: 'p_a' }),
    error => error.code === 'MUSE_CONFIRMATION_REQUIRED');
  assert.throws(() => prepareMuseAction(state, { ...request, confirmation: 'confirm-2' },
    { active: false, playerId: 'p_a' }), error => error.code === 'MUSE_SEAT_NOT_ACTIVE');
});

test('MUSE action locks before execution and only server readback advances the frame', () => {
  const locked = prepareMuseAction({
    frame: 3, locked: false, pendingConfirmation: 'confirm-2'
  }, {
    frame: 3, playerId: 'p_a', confirmation: 'confirm-2', actionId: 'act-9',
    type: 'vote', payload: { target: 'p_b' }
  }, { active: true, playerId: 'p_a' });
  assert.equal(locked.locked, true);
  assert.equal(locked.pendingAction.actionId, 'act-9');
  assert.throws(() => prepareMuseAction(locked, {
    frame: 3, playerId: 'p_a', confirmation: null, type: 'vote'
  }, { active: true, playerId: 'p_a' }), error => error.code === 'MUSE_ACTION_LOCKED');
  const committed = commitMuseAction(locked, { accepted: true, phase: 'voting' });
  assert.equal(committed.frame, 4);
  assert.equal(committed.locked, false);
  assert.deepEqual(committed.lastServerReadback, { accepted: true, phase: 'voting' });
});
