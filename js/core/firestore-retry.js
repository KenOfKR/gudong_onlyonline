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
    // Only explicitly transient Firestore transport/transaction errors may retry.
    // permission-denied, resource-exhausted/quota, failed-precondition, and all
    // unrecognized codes are terminal for this operation.
    return { code, retryable: ['unavailable', 'deadline-exceeded', 'aborted'].includes(code) };
  }
  function retryDelay(attempt, baseMs = 1000, maxMs = 30000) {
    const n = Math.max(1, Math.min(10, Number(attempt) || 1));
    return Math.min(maxMs, baseMs * Math.pow(2, n - 1));
  }
  function abortError() {
    const error = new Error('Firestore retry cancelled');
    error.name = 'AbortError';
    error.code = 'retry-cancelled';
    return error;
  }
  function wait(ms, signal) {
    if (signal && signal.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => finish(reject, abortError());
      const timer = setTimeout(() => finish(resolve), ms);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  async function runWithRetry(operation, options = {}) {
    if (typeof operation !== 'function') throw new TypeError('Firestore retry operation must be a function');
    const maxAttempts = Math.max(1, Math.min(5, Number(options.maxAttempts) || 3));
    const baseMs = Math.max(1, Number(options.baseMs) || 500);
    const maxMs = Math.max(baseMs, Number(options.maxMs) || 5000);
    const signal = options.signal || null;
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal && signal.aborted) throw abortError();
      try {
        return await operation(attempt);
      } catch (error) {
        lastError = error;
        const info = classify(error);
        if (!info.retryable || attempt >= maxAttempts) throw error;
        if (typeof options.onRetry === 'function') options.onRetry({ attempt, nextAttempt: attempt + 1, error, delayMs: retryDelay(attempt, baseMs, maxMs) });
        await wait(retryDelay(attempt, baseMs, maxMs), signal);
      }
    }
    throw lastError || new Error('Firestore operation failed');
  }
  const api = Object.freeze({ errorCode, classify, retryDelay, runWithRetry });
  root.GD = root.GD || {};
  root.GD.FirestoreRetry = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
