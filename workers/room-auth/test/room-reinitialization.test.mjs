import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import worker, { __test } from '../src/index.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

test('room timestamp parsing accepts Firestore epoch milliseconds and ISO strings', () => {
  const epoch = 1796102607962;
  assert.equal(__test.roomUpdatedAtMs({ updatedAt: epoch }), epoch);
  assert.equal(__test.roomUpdatedAtMs({ updatedAt: String(epoch) }), epoch);
  assert.equal(__test.roomUpdatedAtMs({ updatedAt: '2026-12-01T05:23:27.962Z' }), epoch);
  assert.equal(__test.roomUpdatedAtMs({ updatedAt: 'not-a-date' }), 0);
});

test('closed room IDs are terminal and public updatedAt cannot trigger lifecycle replacement', () => {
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
  assert.equal(__test.isRoomClosedOrStale({ closed: true, status: 'waiting', updatedAt: now }, now), true);
  assert.equal(__test.isRoomClosedOrStale({ closed: true, status: 'playing', updatedAt: now }, now), true);
  for (const status of ['waiting', 'gameover', 'playing', 'discussion', 'voting', 'person_voting']) {
    assert.equal(__test.isRoomClosedOrStale({ closed: false, status, updatedAt: now - 96530 * 60 * 1000 }, now), false,
      status + ' must use the Worker activity ledger, not public updatedAt');
  }
});

test('Worker rejects an idle-closed room with HTTP 410 and never creates a replacement generation', async () => {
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
  const roomPath = 'GudongOnlineGame/v9_room_8888';
  const oldSeatPath = 'GudongRoomSecurity/v9_room_8888/seats/p_old';
  const oldUidPath = 'GudongRoomSecurity/v9_room_8888/uids/uid-old';
  const docs = new Map([
    [roomPath, {
      data: {
        roomId: '8888', closed: true, closedReason: 'idle-timeout',
        status: 'waiting', updatedAt: Date.now() - 96530 * 60 * 1000,
        rev: 49, playerIds: ['p_old'],
        lobbyPlayers: [{ id: 'p_old', name: 'Old host', isBot: false }]
      },
      updateTime: '2026-12-01T05:23:27.962000Z'
    }],
    [oldSeatPath, { data: { roomId: '8888', playerId: 'p_old', authUid: 'uid-old', schema: 2, active: true }, updateTime: 'old-seat' }],
    [oldUidPath, { data: { roomId: '8888', playerId: 'p_old', authUid: 'uid-old', schema: 2, active: true }, updateTime: 'old-uid' }]
  ]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = String(init.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase();
    if (url.hostname === 'identitytoolkit.googleapis.com') {
      const body = JSON.parse(init.body || '{}');
      const uid = body.idToken === 'host-id-token' ? 'uid-new-host' : 'uid-attacker';
      return new Response(JSON.stringify({ users: [{ localId: uid }] }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    if (url.hostname === 'oauth2.googleapis.com') {
      return new Response(JSON.stringify({ access_token: 'admin-regression-token', expires_in: 3600 }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
    if (url.pathname.includes('/documents:commit')) {
      throw new Error('closed-room join must not issue any Firestore write');
    }
    if (url.pathname.includes('/documents/')) {
      const documentPath = decodeURIComponent(url.pathname.slice(url.pathname.indexOf('/documents/') + '/documents/'.length));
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
    throw new Error('Unexpected fetch: ' + method + ' ' + url.toString());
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
    for (const token of ['host-id-token', 'attacker-id-token']) {
      const response = await ensure(token);
      assert.equal(response.status, 410);
      const payload = await response.json();
      assert.equal(payload.ok, false);
      assert.equal(payload.code, 'ROOM_IDLE_CLOSED');
      assert.match(payload.error, /10 分鐘|不能重新加入/);
    }
    assert.equal(docs.has('GudongRoomSecurity/v9_room_8888'), false,
      'an idle-closed room without Root must not receive a new authorization generation');
    assert.equal(docs.get(oldSeatPath).data.active, true,
      'the rejected request must not rewrite orphaned legacy seat documents');
    assert.equal(docs.get(oldUidPath).data.active, true,
      'the rejected request must not rewrite orphaned legacy UID documents');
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
