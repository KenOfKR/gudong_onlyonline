'use strict';

// MUSE-only state namespace and transition guards.
// This module intentionally does not import or call the human Engine/Net/Firestore room paths.
export const MUSE_GAMES_COLLECTION = 'museGames';

export function museGameDocumentPath(roomCode, gameId) {
  const code = String(roomCode || '');
  const game = String(gameId || '');
  if (!/^\d{4}$/.test(code) || !/^[A-Za-z0-9_-]{1,120}$/.test(game)) {
    const error = new Error('MUSE room/game identity is invalid');
    error.code = 'MUSE_GAME_ID_INVALID';
    throw error;
  }
  return MUSE_GAMES_COLLECTION + '/' + code + '_' + game;
}

export function assertFreshMuseFrame(state, frame) {
  const expected = Number(state && state.frame);
  const supplied = Number(frame);
  if (!Number.isInteger(expected) || !Number.isInteger(supplied) || supplied !== expected) {
    const error = new Error('MUSE frame is stale; fetch the latest private projection');
    error.code = 'MUSE_FRAME_STALE';
    error.status = 409;
    throw error;
  }
  return true;
}

export function prepareMuseAction(state, request, identity) {
  assertFreshMuseFrame(state, request && request.frame);
  if (!identity || identity.active !== true || identity.playerId !== request.playerId) {
    const error = new Error('MUSE action seat is not authorized');
    error.code = 'MUSE_SEAT_NOT_ACTIVE';
    error.status = 403;
    throw error;
  }
  if (state.locked === true) {
    const error = new Error('MUSE action is locked');
    error.code = 'MUSE_ACTION_LOCKED';
    error.status = 409;
    throw error;
  }
  if (request.confirmation !== state.pendingConfirmation) {
    const error = new Error('MUSE action requires the matching second confirmation');
    error.code = 'MUSE_CONFIRMATION_REQUIRED';
    error.status = 409;
    throw error;
  }
  return {
    ...state,
    locked: true,
    pendingConfirmation: null,
    pendingAction: {
      actionId: String(request.actionId || ''),
      playerId: String(identity.playerId),
      type: String(request.type || ''),
      payload: request.payload && typeof request.payload === 'object' ? request.payload : null
    }
  };
}

export function commitMuseAction(state, serverResult) {
  if (state.locked !== true || !state.pendingAction) {
    const error = new Error('MUSE action has no locked pending transaction');
    error.code = 'MUSE_ACTION_NOT_LOCKED';
    throw error;
  }
  return {
    ...state,
    frame: Number(state.frame || 0) + 1,
    locked: false,
    pendingAction: null,
    pendingConfirmation: null,
    lastServerReadback: serverResult == null ? null : serverResult
  };
}
