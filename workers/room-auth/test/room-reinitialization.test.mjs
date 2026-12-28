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

test('Worker rejects a closed room ID and never creates a replacement lifecycle', async () => {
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
    roomId: '8888', closed: true, closedReason: 'idle-timeout',
    status: 'waiting', updatedAt: now - 96530 * 60 * 1000,
    rev: 49, playerIds: ['p_old'],
    lobbyPlayers: [{ id: 'p_old', name: 'Old host', isBot: false }]
  }, oldUpdateTime));
  docs.set(oldSeatPath, firestoreDocument({
    roomId: '8888', playerId: 'p_old', authUid: 'uid-old', schema: 2, active: true
  }));
  docs.set(oldUidPath, firestoreDocument({
    roomId: '8888', playerId: 'p_old', authUid: 'uid-old', schema: 2, active: true
  }));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = String(init.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase();
    if (url.hostname === 'identitytoolkit.googleapis.com') {
      const body = JSON.parse(init.body || '{}');
      const uidByToken = { 'host-id-token': 'uid-new-host', 'attacker-id-token': 'uid-attacker' };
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
    if (url.pathname.includes(documentsMarker)) {
      const documentPath = decodeURIComponent(url.pathname.slice(url.pathname.indexOf(documentsMarker) + documentsMarker.length));
      const found = docs.get(documentPath);
      if (!found) return new Response(JSON.stringify({ error: { message: 'NOT_FOUND' } }), {
        status: 404, headers: { 'content-type': 'application/json' }
      });
      return new Response(JSON.stringify({
        name: 'projects/gudong-787878/databases/(default)/documents/' + documentPath,
        fields: __test.encodeFields(found.data), updateTime: found.updateTime
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('Unexpected fetch in regression test: ' + method + ' ' + url.toString());
  };

  async function ensure(idToken) {
    return worker.fetch(new Request('https://worker.test/v1/seat/ensure', {
      method: 'POST',
      headers: {
        origin: 'https://kenofkr.github.io',
        authorization: 'Bearer ' + idToken,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ roomCode: '8888', displayName: 'Host' })
    }), env);
  }

  try {
    const first = await ensure('host-id-token');
    assert.equal(first.status, 410);
    const firstBody = await first.json();
    assert.equal(firstBody.ok, false);
    assert.equal(firstBody.code, 'ROOM_IDLE_CLOSED');
    assert.match(firstBody.error, /不能重新加入/);
    assert.equal(docs.has(rootPath), false, 'a closed room without Root must not receive a fresh generation');
    assert.equal(docs.has(oldSeatPath), true, 'legacy seat records remain untouched');
    assert.equal(docs.has(oldUidPath), true, 'legacy UID records remain untouched');

    const retry = await ensure('host-id-token');
    assert.equal(retry.status, 410, 'same UID retries cannot resurrect an idle-closed room');
    const attacker = await ensure('attacker-id-token');
    assert.equal(attacker.status, 410, 'a different UID cannot claim an idle-closed room');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

    // A non-closed, fresh room with no trusted Root must remain fail-closed.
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
    assert.equal(liveRequest.status, 409);
    assert.equal(docs.has('GudongRoomSecurity/v9_room_7777'), false,
      'an active room with a missing Root must never be silently claimed');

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
    assert.equal(activeRequest.status, 409,
      'a stale timestamp must not rotate the generation of a game already in progress');
    assert.equal(docs.has('GudongRoomSecurity/v9_room_6666'), false,
      'an active match must not be silently recreated when its Root is absent');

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
