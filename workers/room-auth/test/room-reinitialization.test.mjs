import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import worker, { __test } from '../src/index.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

function firestoreDocument(data, updateTime = new Date().toISOString()) {
  return {
    data,
    updateTime,
    name: 'projects/gudong-787878/databases/(default)/documents/test'
  };
}

test('room timestamp parsing accepts Firestore epoch milliseconds and ISO strings', () => {
  const epoch = 1796102607962;
  assert.equal(__test.roomUpdatedAtMs({ updatedAt: epoch }), epoch);
  assert.equal(__test.roomUpdatedAtMs({ updatedAt: String(epoch) }), epoch);
  assert.equal(__test.roomUpdatedAtMs({ updatedAt: '2026-12-01T05:23:27.962Z' }), epoch);
  assert.equal(__test.roomUpdatedAtMs({ updatedAt: 'not-a-date' }), 0);
});

test('generation metadata remains isolated while stale room detection applies to every status', () => {
  const code = '8888';
  const generation = '0123456789abcdef0123456789abcdef';
  assert.equal(__test.seatCollectionPath(code, generation),
    'GudongRoomSecurity/v9_room_8888/generations/0123456789abcdef0123456789abcdef/seats');
  assert.equal(__test.seatDocPath(code, 'p_new', generation),
    'GudongRoomSecurity/v9_room_8888/generations/0123456789abcdef0123456789abcdef/seats/p_new');
  assert.equal(__test.uidDocPath(code, 'uid-new', generation),
    'GudongRoomSecurity/v9_room_8888/generations/0123456789abcdef0123456789abcdef/uids/uid-new');
  assert.equal(__test.generationMatches({ generation }, generation), true);
  assert.equal(__test.generationMatches({ generation: 'old-generation-value' }, generation), false);
  assert.equal(__test.generationMatches({}, ''), true);
  assert.equal(__test.generationMatches({ generation }, ''), false);

  const now = Date.now();
  const recentRoot = { lastActivityAt: now };
  const staleRoot = { lastActivityAt: now - 600001 };
  assert.equal(__test.isRoomClosedOrStale({ closed: true, status: 'waiting' }, now, recentRoot), true);
  assert.equal(__test.isRoomClosedOrStale({ closed: true, status: 'playing' }, now, recentRoot), false,
    'a stale closed flag on a live room is distinct from the permanent force-close tombstone');
  for (const status of ['waiting', 'gameover', 'playing', 'discussion', 'voting', 'person_voting']) {
    assert.equal(__test.isRoomClosedOrStale({ closed: false, status, updatedAt: now }, now, staleRoot), true,
      status + ' must be force-closed after ten minutes without trusted human presence');
  }
  assert.equal(__test.isRoomClosedOrStale({ closed: false, status: 'waiting' }, now, recentRoot), false);
  assert.equal(__test.isRoomClosedOrStale({ closed: false, status: 'waiting', updatedAt: now }, now), true,
    'client-visible updatedAt alone is not reliable evidence that a room is active');
});

test('Worker reinitializes a closed room without Root, keeps old generation data inert, and gates the reservation to its creator', async () => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
  const serviceAccount = {
    client_email: 'room-reinit-regression@tests.invalid',
    private_key_id: 'room-reinit-regression-key-20261203',
    private_key: privateKey,
    token_uri: 'https://oauth2.googleapis.com/token'
  };
  const env = {
    ALLOWED_ORIGIN: 'https://kenofkr.github.io',
    FIREBASE_API_KEY: 'test-firebase-api-key',
    FIREBASE_SERVICE_ACCOUNT: JSON.stringify(serviceAccount)
  };

  const docs = new Map();
  const roomPath = 'GudongOnlineGame/v9_room_8888';
  const rootPath = 'GudongRoomSecurity/v9_room_8888';
  const oldSeatPath = rootPath + '/seats/p_old';
  const oldUidPath = rootPath + '/uids/uid-old';
  const oldUpdateTime = '2026-12-01T05:23:27.962000Z';
  const now = Date.now();
  docs.set(roomPath, firestoreDocument({
    roomId: '8888',
    closed: true,
    status: 'waiting',
    updatedAt: now - 2 * 24 * 60 * 60 * 1000,
    rev: 49,
    playerIds: ['p_old'],
    lobbyPlayers: [{ id: 'p_old', name: 'Old host', isBot: false }]
  }, oldUpdateTime));
  // Firestore can retain subcollection documents after the parent Root is
  // deleted. They are deliberately seeded to prove the new generation avoids them.
  docs.set(oldSeatPath, firestoreDocument({
    roomId: '8888', playerId: 'p_old', authUid: 'uid-old',
    schema: 2, active: true
  }));
  docs.set(oldUidPath, firestoreDocument({
    roomId: '8888', playerId: 'p_old', authUid: 'uid-old',
    schema: 2, active: true
  }));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = String(init.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase();

    if (url.hostname === 'identitytoolkit.googleapis.com') {
      const body = JSON.parse(init.body || '{}');
      const uidByToken = {
        'host-id-token': 'uid-new-host',
        'attacker-id-token': 'uid-attacker'
      };
      const uid = uidByToken[body.idToken];
      return new Response(JSON.stringify(uid ? { users: [{ localId: uid }] } : {
        error: { message: 'INVALID_ID_TOKEN' }
      }), { status: uid ? 200 : 400, headers: { 'content-type': 'application/json' } });
    }

    if (url.hostname === 'oauth2.googleapis.com') {
      return new Response(JSON.stringify({ access_token: 'admin-regression-token', expires_in: 3600 }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }

    const documentsMarker = '/documents/';
    if (url.pathname.includes('/documents:commit') && method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      for (const write of body.writes || []) {
        if (!write.update) continue;
        const marker = '/documents/';
        const documentPath = write.update.name.slice(write.update.name.indexOf(marker) + marker.length);
        const exists = docs.has(documentPath);
        if (write.currentDocument && write.currentDocument.exists === false && exists) {
          return new Response(JSON.stringify({ error: { message: 'ALREADY_EXISTS' } }), {
            status: 409, headers: { 'content-type': 'application/json' }
          });
        }
        const previous = docs.get(documentPath);
        const decoded = __test.decodeFields(write.update.fields || {});
        const next = Object.assign({}, previous ? previous.data : {}, decoded);
        if (!write.updateMask) {
          for (const key of Object.keys(next)) {
            if (!(key in decoded)) delete next[key];
          }
        }
        docs.set(documentPath, firestoreDocument(next));
      }
      return new Response(JSON.stringify({ writeResults: (body.writes || []).map(() => ({})) }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }

    if (url.pathname.includes(documentsMarker)) {
      const documentPath = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(documentsMarker) + documentsMarker.length));
      const found = docs.get(documentPath);
      if (!found) return new Response(JSON.stringify({ error: { message: 'NOT_FOUND' } }), {
        status: 404, headers: { 'content-type': 'application/json' }
      });
      return new Response(JSON.stringify({
        name: 'projects/gudong-787878/databases/(default)/documents/' + documentPath,
        fields: __test.encodeFields(found.data),
        updateTime: found.updateTime
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    throw new Error('Unexpected fetch in regression test: ' + method + ' ' + url.toString());
  };

  async function ensure(token) {
    return worker.fetch(new Request('https://worker.test/v1/seat/ensure', {
      method: 'POST',
      headers: {
        origin: 'https://kenofkr.github.io',
        authorization: 'Bearer ' + token,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ roomCode: '8888', displayName: 'Host' })
    }), env);
  }

  try {
    const first = await ensure('host-id-token');
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.ok, true);
    assert.equal(firstBody.data.isNewRoom, true);

    const root = docs.get(rootPath).data;
    const newGeneration = root.generation;
    const newPlayerId = firstBody.data.playerId;
    assert.match(newGeneration, /^[a-f0-9]{32}$/);
    assert.match(newPlayerId, /^p_[a-f0-9]{32}$/);
    assert.equal(root.reservationUid, 'uid-new-host');
    assert.ok(root.reservationExpiresAt > Date.now());

    const newSeatPath = rootPath + '/generations/' + newGeneration + '/seats/' + newPlayerId;
    const newUidPath = rootPath + '/generations/' + newGeneration + '/uids/uid-new-host';
    assert.equal(docs.get(newSeatPath).data.generation, newGeneration);
    assert.equal(docs.get(newUidPath).data.generation, newGeneration);
    assert.equal(docs.has(oldSeatPath), true);
    assert.equal(docs.has(oldUidPath), true);
    assert.equal(docs.has(rootPath + '/seats/' + newPlayerId), false,
      'new reservations must not write into the old unversioned collection');

    const retry = await ensure('host-id-token');
    assert.equal(retry.status, 200);
    const retryBody = await retry.json();
    assert.equal(retryBody.data.playerId, newPlayerId,
      'a retry by the same host during the reservation lease reuses the same seat');
    assert.equal(docs.get(rootPath).data.generation, newGeneration);

    // An old tab can refresh the public document after Worker rotation but
    // before the creator retries /seat/ensure. That must not downgrade the
    // Admin reservation to an ordinary live-room seat.
    const touchedRoom = docs.get(roomPath).data;
    docs.set(roomPath, firestoreDocument({
      ...touchedRoom,
      closed: false,
      updatedAt: Date.now(),
      rev: Number(touchedRoom.rev || 0) + 1
    }, new Date().toISOString()));
    const retryAfterOldTabTouch = await ensure('host-id-token');
    assert.equal(retryAfterOldTabTouch.status, 200);
    const retryAfterOldTabTouchBody = await retryAfterOldTabTouch.json();
    assert.equal(retryAfterOldTabTouchBody.data.playerId, newPlayerId);
    assert.equal(retryAfterOldTabTouchBody.data.isNewRoom, true,
      'the Admin reservation remains a fresh-room reservation after public updatedAt changes');
    assert.equal(docs.get(rootPath).data.generation, newGeneration);

    const otherHost = await ensure('attacker-id-token');
    assert.equal(otherHost.status, 409,
      'a different UID must not steal the fresh reservation for the closed room');
    const otherBody = await otherHost.json();
    assert.match(otherBody.error, /重新建立|請稍後/);

    // A non-closed legacy room with no Worker-owned activity markers is stale
    // immediately; generic updatedAt and Firestore updateTime cannot keep it alive.
    const liveCode = '7777';
    docs.set('GudongOnlineGame/v9_room_7777', firestoreDocument({
      roomId: liveCode,
      closed: false,
      status: 'waiting',
      updatedAt: Date.now(),
      playerIds: ['p_existing'],
      lobbyPlayers: [{ id: 'p_existing', name: 'Existing player', isBot: false }]
    }));
    const liveRequest = await worker.fetch(new Request('https://worker.test/v1/seat/ensure', {
      method: 'POST',
      headers: {
        origin: 'https://kenofkr.github.io',
        authorization: 'Bearer host-id-token',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ roomCode: liveCode })
    }), env);
    assert.equal(liveRequest.status, 410);
    assert.equal(docs.get('GudongOnlineGame/v9_room_7777').data.forcedClosed, true,
      'a legacy room with no Worker-owned activity is permanently force-closed');
    assert.equal(docs.get('GudongRoomSecurity/v9_room_7777').data.forcedClosed, true,
      'the server must create a permanent Root tombstone, not claim the markerless room');

    const activeCode = '6666';
    docs.set('GudongOnlineGame/v9_room_6666', firestoreDocument({
      roomId: activeCode,
      closed: false,
      status: 'playing',
      gameId: 'game-in-progress',
      updatedAt: Date.now() - 11 * 60 * 1000,
      playerIds: ['p_active'],
      lobbyPlayers: [{ id: 'p_active', name: 'Active player', isBot: false }]
    }));
    const activeRequest = await worker.fetch(new Request('https://worker.test/v1/seat/ensure', {
      method: 'POST',
      headers: {
        origin: 'https://kenofkr.github.io',
        authorization: 'Bearer host-id-token',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ roomCode: activeCode })
    }), env);
    assert.equal(activeRequest.status, 410,
      'an active game with no Worker-owned presence marker must be force-closed after the idle limit');
    assert.equal(docs.get('GudongOnlineGame/v9_room_6666').data.forcedClosed, true);
    assert.equal(docs.get('GudongRoomSecurity/v9_room_6666').data.forcedClosed, true,
      'force-close must create a permanent Root tombstone even when an old Root is missing');

    const missingActiveRootPath = 'GudongRoomSecurity/v9_room_5555';
    const activeGeneration = 'a'.repeat(32);
    docs.set(missingActiveRootPath, firestoreDocument({
      roomId: '5555',
      schema: 2,
      generation: activeGeneration,
      activeSeats: 1,
      activePlayerIds: ['p_active'],
      activeBindings: { p_active: 'uid-active' },
      hostPlayerId: 'p_active',
      hostUid: 'uid-active',
      reservationUid: 'uid-active',
      reservationPlayerId: 'p_active',
      reservationExpiresAt: Date.now() - 60000,
      gameId: 'game-in-progress'
    }));
    const missingActiveRoomRequest = await worker.fetch(new Request('https://worker.test/v1/seat/ensure', {
      method: 'POST',
      headers: {
        origin: 'https://kenofkr.github.io',
        authorization: 'Bearer host-id-token',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ roomCode: '5555' })
    }), env);
    assert.equal(missingActiveRoomRequest.status, 409,
      'a missing public room document with active trusted bindings must fail closed');
    assert.equal(docs.get(missingActiveRootPath).data.generation, activeGeneration,
      'an active Root generation must never rotate just because its room document is missing');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('published Firestore rules resolve both legacy and generation-scoped binding paths', async () => {
  const rules = await readFile(new URL('../../../FIRESTORE-RULES-v10.11.16-COMPLETE.rules', import.meta.url), 'utf8');
  assert.match(rules, /function roomGeneration\(roomDocId\)/);
  assert.match(rules, /function seatPath\(roomDocId, playerId\)/);
  assert.match(rules, /function uidPath\(roomDocId, uid\)/);
  assert.match(rules, /GudongRoomSecurity\/\$\(roomDocId\)\/generations\/\$\(generation\)\/seats/);
  assert.match(rules, /GudongRoomSecurity\/\$\(roomDocId\)\/generations\/\$\(generation\)\/uids/);
  assert.match(rules, /match \/generations\/\{generation\}\/seats\/\{playerId\}/);
  assert.match(rules, /match \/generations\/\{generation\}\/uids\/\{uid\}/);
  assert.match(rules, /data\.get\('generation', ''\) == roomGeneration\(roomDocId\)/);
});


test('frontend seat authorization reads generation-scoped bindings and preserves legacy paths', async () => {
  const source = await readFile(new URL('../../../js/room-security.js', import.meta.url), 'utf8');
  assert.ok(source.includes('function bindingCollection(room, name, authority)'));
  assert.ok(source.includes("base.collection('generations').doc(generation).collection(name)"));
  assert.ok(source.includes("bindingCollection(room, 'seats', authority)"));
  assert.ok(source.includes("bindingCollection(room, 'uids', authority)"));
  assert.ok(source.includes("String(seat.generation || '') !== generation"));
  assert.ok(source.includes("String(uidEntry.generation || '') !== generation"));
  assert.equal(source.includes("base.collection('seats')"), false);
  assert.equal(source.includes("base.collection('uids')"), false);
});
