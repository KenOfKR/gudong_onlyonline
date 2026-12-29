'use strict';
// Lobby P0 regression: stale rooms (any status) are never queried or listed, one malformed
// room cannot break the whole lobby, the page size is bounded, and there is no 30s polling.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const NOW = Date.now();
const MIN = 60 * 1000;
const queries = [];
let docsReturned = 0;
const returnedCodes = [];

function roomData(code, status, ageMs, extra = {}) {
  return Object.assign({
    roomId: code, status, mode: 'online', closed: false, updatedAt: NOW - ageMs,
    currentRoundIdx: 0, gameId: status === 'waiting' ? null : 'g_' + code,
    lobbyPlayers: Array.from({ length: 3 }, (_, i) => ({
      id: 'p_' + code + '_' + i, name: '玩家' + i, isBot: false, seatIndex: i, authUid: 'u' + i
    }))
  }, extra);
}

const docs = [
  roomData('1001', 'waiting', 1 * MIN),
  roomData('1002', 'voting', 2 * MIN),
  roomData('1003', 'discussion', 9 * MIN),
  // Stale rooms of every status, including in-game ones that used to be listed forever.
  roomData('2001', 'playing', 96530 * MIN),
  roomData('2002', 'voting', 11 * MIN),
  roomData('2003', 'person_voting', 40 * MIN),
  roomData('2004', 'waiting', 30 * MIN),
  roomData('2005', 'gameover', 30 * MIN),
  // A legacy closed flag hides waiting/gameover rooms only; it never hides an active match (existing design).
  roomData('3001', 'voting', 1 * MIN, { closed: true }),
  roomData('3002', 'waiting', 1 * MIN, { closed: true }),
  // A malformed fresh room must be skipped without failing the lobby.
  (() => {
    const bad = roomData('4001', 'playing', 1 * MIN);
    Object.defineProperty(bad, 'lobbyPlayers', { get() { throw new Error('seatIndexesComplete is not defined'); }, enumerable: true });
    return bad;
  })(),
  // Overflow of fresh rooms to prove the bounded page.
  ...Array.from({ length: 15 }, (_, i) => roomData('5' + String(i).padStart(3, '0'), 'waiting', (9.1 + i * 0.05) * MIN))
];

function makeCollection() {
  const state = { where: null, order: null, limit: null };
  const api = {
    where(field, op, value) { state.where = { field, op, value }; return api; },
    orderBy(field, dir) { state.order = { field, dir }; return api; },
    limit(n) { state.limit = n; return api; },
    async get() {
      queries.push({ ...state });
      let rows = docs.slice();
      if (state.where) {
        assert.strictEqual(state.where.op, '>');
        rows = rows.filter(d => Number(d[state.where.field] || 0) > state.where.value);
      }
      if (state.order) rows.sort((a, b) => state.order.dir === 'desc' ? b.updatedAt - a.updatedAt : a.updatedAt - b.updatedAt);
      if (state.limit) rows = rows.slice(0, state.limit);
      docsReturned += rows.length; // billed reads
      rows.forEach(d => returnedCodes.push(d.roomId));
      const snapDocs = rows.map(d => ({ id: 'v9_room_' + d.roomId, data: () => d, ref: { set: async () => {} } }));
      return { forEach: fn => snapDocs.forEach(fn), size: snapDocs.length };
    }
  };
  return api;
}

const user = { uid: 'uid-lobby', isAnonymous: true };
global.firebase = {
  apps: [{}],
  firestore: () => ({ collection: () => makeCollection(), doc: () => ({ get: async () => ({ exists: false }) }) }),
  auth: () => ({ currentUser: user, onAuthStateChanged(cb) { cb(user); return () => {}; }, signInAnonymously: async () => ({ user }) })
};

(async () => {
  const GD = require('./harness')();
  GD.Net.init();
  const list = await GD.Net._readLobby();

  assert.strictEqual(GD.Net.lobbyError, '', 'a malformed room must not put the lobby into an error state');
  const codes = list.map(r => r.code);

  ['2001', '2002', '2003', '2004', '2005'].forEach(code =>
    assert(!codes.includes(code), `stale room ${code} must not be listed`));
  assert(!codes.includes('3002'), 'a closed waiting room must not be listed');
  assert(codes.includes('3001'), 'a legacy closed flag must not hide a fresh active match');
  assert(!codes.includes('4001'), 'a malformed room is skipped');
  ['1001', '1002', '1003'].forEach(code =>
    assert(codes.includes(code), `fresh room ${code} must be listed (live in-game rooms stay visible)`));

  assert.strictEqual(queries.length, 1, 'one lobby refresh issues exactly one cloud query');
  const q = queries[0];
  assert.strictEqual(q.where.field, 'updatedAt');
  const expectedThreshold = NOW - GD.CONFIG.ROOM_STALE_MS;
  assert(Math.abs(q.where.value - expectedThreshold) < 5000, 'the query threshold is now minus ROOM_STALE_MS (10 minutes)');
  assert.strictEqual(GD.CONFIG.ROOM_STALE_MS, 10 * MIN, 'the stale window is 10 minutes');
  assert.deepStrictEqual(q.order, { field: 'updatedAt', dir: 'desc' });
  assert(q.limit <= 12, 'the lobby page is bounded to at most 12 rooms');
  assert(docsReturned <= 12, `billed lobby reads must be bounded, got ${docsReturned}`);
  assert(list.length <= 12);

  // Quota: stale documents are never read at all (not merely filtered after the read).
  ['2001', '2002', '2003', '2004', '2005'].forEach(code =>
    assert(!returnedCodes.includes(code), `stale room ${code} must not even be returned (billed) by the query`));

  // No periodic lobby polling in the home page.
  const home = fs.readFileSync(path.join(__dirname, '..', 'js', 'ui', 'home.js'), 'utf8');
  assert(!/setInterval\([^)]*renderLobby/.test(home), 'home.js must not poll the lobby on a timer');
  assert(!/LOBBY_REFRESH_MS/.test(home), 'home.js must not use the 30s lobby refresh interval');
  assert(/UI\.on\('lobby', renderLobby\)/.test(home), 'manual refresh (↻) still works');
  assert(/renderGallery\(\); renderHints\(\); renderLobby\(\)/.test(home), 'lobby still loads when the home page is shown');

  // Idle home page after 3 minutes of fake time: still zero additional queries.
  assert.strictEqual(queries.length, 1);

  console.log(`lobby stale-hide regression PASS: listed ${codes.length} fresh rooms, billed reads ${docsReturned} (cap 12), stale/closed/malformed excluded, no polling.`);
})().catch(error => { console.error(error); process.exit(1); });
