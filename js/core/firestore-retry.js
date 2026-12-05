/* Shared Firestore retry classification for online vote and seal flows. */
(function (root) {
  'use strict';
  function errorCode(error) {
    const raw = String(error && (error.code || error.message) || error || 'unknown').toLowerCase();
    if (raw.includes('permission-denied') || raw.includes('missing or insufficient permissions')) return 'permission-denied';
    if (raw.includes('resource-exhausted') || raw.includes('quota')) return 'resource-exhausted';
    for (const code of ['unauthenticated','invalid-argument','failed-precondition','already-exists','not-found',
      'aborted','unavailable','deadline-exceeded','internal','unknown','timeout','network']) {
      if (raw.includes(code)) return code;
    }
    return raw.split(/[\s:]/)[0].slice(0, 80) || 'unknown';
  }
  function classify(error) {
    const code = errorCode(error);
    // A transaction can exhaust its optimistic retries when the shared room
    // document changes during commit. Re-run the room callback against a fresh
    // snapshot; authorization failures remain permission-denied and fail closed.
    return { code, retryable: ['failed-precondition','aborted','unavailable','deadline-exceeded','internal','unknown','timeout','network'].includes(code) };
  }
  function retryDelay(attempt, baseMs = 1000, maxMs = 30000) {
    const n = Math.max(1, Math.min(10, Number(attempt) || 1));
    return Math.min(maxMs, baseMs * Math.pow(2, n - 1));
  }
  const api = Object.freeze({ errorCode, classify, retryDelay });
  root.GD = root.GD || {};
  root.GD.FirestoreRetry = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
