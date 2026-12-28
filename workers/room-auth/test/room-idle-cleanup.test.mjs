import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, webcrypto } from 'node:crypto';
import worker, { __test } from '../src/index.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

function response(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function roomDoc(code, data, updateTime) {
  const path = 'GudongOnlineGame/v9_room_' + code;
  return {
    path,
    name: 'projects/gudong-787878/databases/(default)/documents/' + path,
    data,
    updateTime
  };
}

test('minute sweep preserves active presence, purges legacy stale rooms, and blocks resurrection', async () => {
  const originalFetch = globalThis.fetch;
  const now = Date.now();
  const longAgo = now - (96_530 * 60 * 1000);
  const staleActiveAgo = now - (17 * 60 * 1000);
  const recentLegacyUpdate = now - 45_000;
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const env = {
    FIREBASE_PROJECT_ID: 'gudong-787878',
    FIREBASE_API_KEY: 'fake-test-api-key',
    FIREBASE_SERVICE_ACCOUNT: JSON.stringify({
      client_email: 'room-cleaner@test.iam.gserviceaccount.com',
      private_key: privateKey,
      private_key_id: 'room-cleaner-test-key',
      token_uri: 'https://oauth2.googleapis.com/token'
    }),
    ALLOWED_ORIGIN: 'https://kenofkr.github.io'
  };

  const documents = new Map();
  const active = roomDoc('2001', {
    roomId: '2001', status: 'discussion', mode: 'online', closed: false,
    updatedAt: longAgo, lastActivityAt: longAgo, rev: 7, gameId: 'g_active',
    players: []
  }, new Date(longAgo).toISOString());
  const legacyStale = roomDoc('2002', {
    roomId: '2002', status: 'waiting', mode: 'online', closed: false,
    updatedAt: longAgo, rev: 2, gameId: '',
    players: []
  }, new Date(longAgo).toISOString());
  const staleActive = roomDoc('2003', {
    roomId: '2003', status: 'discussion', mode: 'online', closed: false,
    updatedAt: staleActiveAgo, lastActivityAt: staleActiveAgo, rev: 19, gameId: 'g_abandoned',
    players: []
  }, new Date(staleActiveAgo).toISOString());
  // Legacy room has an old client-provided updatedAt, but the server-side
  // Firestore updateTime is recent; the first sweep must freeze that baseline.
  const recentLegacy = roomDoc('2004', {
    roomId: '2004', status: 'waiting', mode: 'online', closed: false,
    updatedAt: longAgo, rev: 3, gameId: '', players: []
  }, new Date(recentLegacyUpdate).toISOString());
  const freshRoomMarker = roomDoc('2005', {
    roomId: '2005', status: 'discussion', mode: 'online', closed: false,
    updatedAt: longAgo, lastActivityAt: now - 30_000, rev: 4, gameId: 'g_fresh_room_marker',
    players: []
  }, new Date(now - 30_000).toISOString());
  for (const item of [active, legacyStale, staleActive, recentLegacy, freshRoomMarker]) documents.set(item.path, item);
  documents.set('GudongRoomSecurity/v9_room_2001', {
    path: 'GudongRoomSecurity/v9_room_2001',
    data: { roomId: '2001', schema: 2, gameId: 'g_active', forcedClosed: false, lastActivityAt: now - 30_000 },
    updateTime: new Date(now - 30_000).toISOString()
  });
  documents.set('GudongRoomSecurity/v9_room_2005', {
    path: 'GudongRoomSecurity/v9_room_2005',
    data: { roomId: '2005', schema: 2, gameId: 'g_fresh_room_marker', forcedClosed: false, lastActivityAt: now - 30_000 },
    updateTime: new Date(now - 30_000).toISOString()
  });
  documents.set('GudongRoomSecurity/v9_room_2003', {
    path: 'GudongRoomSecurity/v9_room_2003',
    data: {
      roomId: '2003', schema: 2, gameId: 'g_abandoned', forcedClosed: false,
      lastActivityAt: staleActiveAgo, activeSeats: 8,
      activePlayerIds: ['p_old'], activeBindings: { p_old: 'uid_old' },
      reservationUid: 'uid_old', reservationPlayerId: 'p_old',
      reservationExpiresAt: now + 60_000
    },
    updateTime: new Date(staleActiveAgo).toISOString()
  });

  const listDocs = [active, legacyStale, staleActive, recentLegacy, freshRoomMarker];
  const rootReadPaths = [];
  let roomListCalls = 0;
  let idleRootQueryCalls = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = String(init.method || 'GET').toUpperCase();

    if (url.hostname === 'oauth2.googleapis.com') {
      return response({ access_token: 'mock-admin-token', expires_in: 3600 });
    }
    if (url.hostname === 'identitytoolkit.googleapis.com') {
      return response({ users: [{ localId: 'uid_old_tab' }] });
    }

    if (url.pathname.endsWith('/documents:commit') && method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      const writes = body.writes || [];
      for (const write of writes) {
        if (write.delete) {
          const path = write.delete.slice(write.delete.indexOf('/documents/') + '/documents/'.length);
          documents.delete(path);
          continue;
        }
        if (!write.update) continue;
        const path = write.update.name.slice(write.update.name.indexOf('/documents/') + '/documents/'.length);
        const previous = documents.get(path);
        if (write.currentDocument && write.currentDocument.exists === false && previous) {
          return response({ error: { message: 'ALREADY_EXISTS' } }, 409);
        }
        const decoded = __test.decodeFields(write.update.fields || {});
        let next = previous ? { ...previous.data } : {};
        if (!write.updateMask) {
          next = decoded;
        } else {
          for (const field of write.updateMask.fieldPaths || Object.keys(decoded)) {
            if (Object.prototype.hasOwnProperty.call(decoded, field)) next[field] = decoded[field];
          }
        }
        documents.set(path, {
          path,
          data: next,
          updateTime: new Date(now + documents.size + writes.length).toISOString()
        });
      }
      return response({ writeResults: writes.map(() => ({})) });
    }

    if (url.pathname.endsWith('/documents:runQuery') && method === 'POST') {
      idleRootQueryCalls += 1;
      const body = JSON.parse(init.body || '{}');
      const filters = body.structuredQuery && body.structuredQuery.where &&
        body.structuredQuery.where.compositeFilter && body.structuredQuery.where.compositeFilter.filters || [];
      assert.equal(filters.length, 2, 'steady-state sweep filters on forcedClosed and lastActivityAt');
      const cutoffFilter = filters.find(filter => filter.fieldFilter && filter.fieldFilter.field.fieldPath === 'lastActivityAt');
      assert.ok(cutoffFilter, 'steady-state sweep queries only expired activity timestamps');
      const cutoff = Number(cutoffFilter.fieldFilter.value.integerValue);
      const matched = [...documents.entries()]
        .filter(([path, item]) => path.startsWith('GudongRoomSecurity/') &&
          item.data.forcedClosed === false && Number(item.data.lastActivityAt) <= cutoff)
        .sort((a, b) => Number(a[1].data.lastActivityAt) - Number(b[1].data.lastActivityAt))
        .slice(0, Number(body.structuredQuery.limit) || 500)
        .map(([, item]) => ({
          document: {
            name: item.name || 'projects/gudong-787878/databases/(default)/documents/' + item.path,
            fields: __test.encodeFields(item.data),
            updateTime: item.updateTime
          }
        }));
      return response(matched);
    }

    if (url.pathname.endsWith('/documents/GudongOnlineGame') && method === 'GET') {
      roomListCalls += 1;
      const pageToken = String(url.searchParams.get('pageToken') || '');
      const page = pageToken === 'next-page' ? listDocs.slice(2) : listDocs.slice(0, 2);
      return response({
        documents: page.map(item => ({
          name: item.name,
          fields: __test.encodeFields(item.data),
          updateTime: item.updateTime
        })),
        ...(pageToken !== 'next-page' ? { nextPageToken: 'next-page' } : {})
      });
    }

    if (url.pathname.includes('/documents/')) {
      const path = decodeURIComponent(url.pathname.slice(url.pathname.indexOf('/documents/') + '/documents/'.length));
      if (path.startsWith('GudongRoomSecurity/')) rootReadPaths.push(path);
      const item = documents.get(path);
      if (!item) return response({ error: { message: 'NOT_FOUND' } }, 404);
      return response({
        name: 'projects/gudong-787878/databases/(default)/documents/' + path,
        fields: __test.encodeFields(item.data),
        updateTime: item.updateTime
      });
    }

    throw new Error('Unexpected test fetch: ' + method + ' ' + url.toString());
  };

  try {
    const first = await __test.sweepStaleRooms(env, { now, pageSize: 2 });
    assert.equal(first.scanned, 2);
    assert.equal(first.forceClosed, 1);
    assert.equal(first.hasNextPage, true);

    const second = await __test.sweepStaleRooms(env, { now, pageSize: 2 });
    assert.equal(second.scanned, 3);
    assert.equal(second.forceClosed, 2,
      'both the old active game and legacy room without a Worker activity marker must be closed');
    assert.equal(second.migrated, 0,
      'generic Firestore updateTime is not promoted into a human-presence marker');
    assert.equal(second.hasNextPage, false);
    assert.equal(second.bootstrapCompleted, true);
    assert.equal(second.sweepMode, 'indexed-expired-roots');

    const activeAfter = documents.get('GudongOnlineGame/v9_room_2001').data;
    assert.equal(activeAfter.forcedClosed, undefined,
      'a recently verified Root presence keeps even an old public updatedAt room open');

    const oldRoomAfter = documents.get('GudongOnlineGame/v9_room_2002').data;
    assert.equal(oldRoomAfter.forcedClosed, true);
    assert.equal(oldRoomAfter.closed, true);
    const oldRootAfter = documents.get('GudongRoomSecurity/v9_room_2002').data;
    assert.equal(oldRootAfter.forcedClosed, true);
    assert.equal(oldRootAfter.activeSeats, 0);
    assert.deepEqual(oldRootAfter.activePlayerIds, []);

    const activeStaleAfter = documents.get('GudongOnlineGame/v9_room_2003').data;
    assert.equal(activeStaleAfter.forcedClosed, true,
      'a live-game status does not exempt a room after ten minutes without active human presence');
    assert.equal(documents.get('GudongRoomSecurity/v9_room_2003').data.forcedClosed, true);
    const markerlessLegacy = documents.get('GudongOnlineGame/v9_room_2004').data;
    assert.equal(markerlessLegacy.forcedClosed, true,
      'a legacy room with no Worker-owned activity marker is force-closed even if a generic server updateTime exists');
    assert.throws(
      () => __test.assertRoomJoinable(oldRoomAfter, oldRootAfter),
      error => error.status === 410 && error.code === 'ROOM_FORCE_CLOSED'
    );

    const maintenance = documents.get('GudongRoomMaintenance/idle-room-cleanup').data;
    assert.equal(maintenance.idleTimeoutMs, 600_000);
    assert.equal(maintenance.bootstrapCompleted, true);
    assert.equal(maintenance.lastCompletedScanned, 5);
    assert.equal(documents.get('GudongOnlineGame/v9_room_2005').data.forcedClosed, undefined,
      'a fresh Worker-owned Room marker keeps an active room open');
    assert.equal(maintenance.lastCompletedForceClosed, 3);
    assert.equal(maintenance.lastCompletedMigrated, 1,
      'bootstrap mirrors the trusted Root activity marker into legacy Room documents');
    assert.ok(maintenance.lastCompletedAt > 0);

    // A room created after bootstrap is not part of the full Room scan. Its
    // stale Root marker alone makes it eligible for the indexed steady-state sweep.
    const staleCandidate = roomDoc('2006', {
      roomId: '2006', status: 'discussion', mode: 'online', closed: false,
      updatedAt: longAgo, lastActivityAt: staleActiveAgo, rev: 5, gameId: 'g_after_bootstrap',
      players: []
    }, new Date(staleActiveAgo).toISOString());
    documents.set(staleCandidate.path, staleCandidate);
    documents.set('GudongRoomSecurity/v9_room_2006', {
      path: 'GudongRoomSecurity/v9_room_2006',
      data: { roomId: '2006', schema: 2, gameId: 'g_after_bootstrap', forcedClosed: false,
        lastActivityAt: staleActiveAgo, activeSeats: 1, activePlayerIds: ['p_old'],
        activeBindings: { p_old: 'uid_old' } },
      updateTime: new Date(staleActiveAgo).toISOString()
    });

    const steady = await __test.sweepStaleRooms(env, { now, pageSize: 2 });
    assert.equal(steady.scanned, 1);
    assert.equal(steady.forceClosed, 1);
    assert.equal(steady.bootstrapCompleted, true);
    assert.equal(steady.sweepMode, 'indexed-expired-roots');
    assert.equal(roomListCalls, 2,
      'after one-time migration the Worker no longer lists the whole Room collection');
    assert.equal(idleRootQueryCalls, 1,
      'steady-state cleanup uses one indexed query for expired Root documents');
    assert.equal(documents.get('GudongOnlineGame/v9_room_2006').data.forcedClosed, true);

    const joinResponse = await worker.fetch(new Request('https://worker.test/v1/seat/ensure', {
      method: 'POST',
      headers: {
        origin: 'https://kenofkr.github.io',
        authorization: 'Bearer mock-firebase-id-token',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ roomCode: '2002', displayName: '舊分頁' })
    }), env);
    assert.equal(joinResponse.status, 410);
    const joinBody = await joinResponse.json();
    assert.equal(joinBody.code, 'ROOM_FORCE_CLOSED');
    assert.match(joinBody.error, /強制關閉/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
