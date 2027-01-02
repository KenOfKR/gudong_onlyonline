'use strict';

const PROJECT_ID = 'gudong-787878';
const ROOM_PREFIX = 'v9_room_';
const MAX_PLAYERS = 8;
const RESERVATION_MS = 120000;
const HOST_STALE_MS = 25000;
const ROOM_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const ROOM_SWEEP_PAGE_SIZE = 500;
const ROOM_MAINTENANCE_PATH = 'GudongRoomMaintenance/idle-room-cleanup';
const enc = new TextEncoder();

let cachedToken = '';
let cachedTokenUntil = 0;
let cachedKeyId = '';

class HttpError extends Error {
  constructor(status, message, retryable, code, retryAfterMs) {
    super(message);
    this.status = status;
    this.retryable = retryable === true;
    this.code = code || '';
    this.retryAfterMs = Number(retryAfterMs || 0);
  }
}

function json(data, status, origin) {
  return new Response(status === 204 ? null : JSON.stringify(data), {
    status: status || 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': origin || 'https://kenofkr.github.io',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'Authorization, Content-Type',
      'access-control-max-age': '86400',
      'vary': 'Origin'
    }
  });
}

function base64url(input) {
  const bytes = typeof input === 'string' ? enc.encode(input) : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function pemBytes(pem) {
  const raw = String(pem || '').replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  const binary = atob(raw);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function encodeValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
  if (typeof value === 'object') {
    if (value.__timestamp) return { timestampValue: value.__timestamp };
    return { mapValue: { fields: encodeFields(value) } };
  }
  return { stringValue: String(value) };
}

function encodeFields(data) {
  const fields = {};
  for (const key of Object.keys(data || {})) fields[key] = encodeValue(data[key]);
  return fields;
}

function decodeValue(value) {
  if (!value || typeof value !== 'object') return null;
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('booleanValue' in value) return !!value.booleanValue;
  if ('timestampValue' in value) return value.timestampValue;
  if ('nullValue' in value) return null;
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in value) return decodeFields(value.mapValue.fields || {});
  return null;
}

function decodeFields(fields) {
  const out = {};
  for (const key of Object.keys(fields || {})) out[key] = decodeValue(fields[key]);
  return out;
}

function pathSegment(value) {
  return encodeURIComponent(String(value));
}

function docsBase(env) {
  const project = env.FIREBASE_PROJECT_ID || PROJECT_ID;
  const emulator = String(env.FIRESTORE_EMULATOR_HOST || '').trim();
  const base = emulator ? 'http://' + emulator.replace(/^https?:\/\//, '') : 'https://firestore.googleapis.com';
  return base + '/v1/projects/' + project + '/databases/(default)/documents';
}

function documentResourceName(env, path) {
  const project = env.FIREBASE_PROJECT_ID || PROJECT_ID;
  return 'projects/' + project + '/databases/(default)/documents/' +
    path.split('/').map(pathSegment).join('/');
}

function documentName(env, path) {
  return docsBase(env) + '/' + path.split('/').map(pathSegment).join('/');
}

function firestoreErrorMessage(payload, fallback) {
  return payload && payload.error && payload.error.message ? payload.error.message : fallback;
}

async function getAdminToken(env) {
  // Firebase Emulator accepts the documented owner token for trusted Admin REST
  // calls. This branch is reachable only when an explicit emulator host is set.
  if (String(env.FIRESTORE_EMULATOR_HOST || '').trim()) return 'owner';
  const raw = env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new HttpError(503, 'Worker 尚未設定 FIREBASE_SERVICE_ACCOUNT Secret。');
  let account;
  try { account = JSON.parse(raw); }
  catch (_) { throw new HttpError(503, 'FIREBASE_SERVICE_ACCOUNT 不是有效 JSON。'); }
  if (!account.client_email || !account.private_key) {
    throw new HttpError(503, 'Service Account 缺少 client_email 或 private_key。');
  }
  const keyId = String(account.private_key_id || account.client_email);
  if (cachedToken && cachedTokenUntil > Date.now() + 60000 && cachedKeyId === keyId) return cachedToken;

  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: account.private_key_id || undefined }));
  const claim = base64url(JSON.stringify({
    iss: account.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: account.token_uri || 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  }));
  const unsigned = header + '.' + claim;
  const key = await crypto.subtle.importKey(
    'pkcs8', pemBytes(account.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']
  );
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(unsigned));
  const assertion = unsigned + '.' + base64url(signature);
  const response = await fetch(account.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: assertion
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    throw new HttpError(503, firestoreErrorMessage(payload, '無法取得 Firestore Admin OAuth Token。'));
  }
  cachedToken = payload.access_token;
  cachedTokenUntil = Date.now() + Math.max(60, Number(payload.expires_in) || 3600) * 1000;
  cachedKeyId = keyId;
  return cachedToken;
}

async function verifyFirebaseToken(request, env) {
  const match = String(request.headers.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  if (!match) throw new HttpError(401, '缺少 Firebase ID Token。');
  if (!env.FIREBASE_API_KEY) throw new HttpError(503, 'Worker 尚未設定 FIREBASE_API_KEY。');
  const authEmulator = String(env.FIREBASE_AUTH_EMULATOR_HOST || '').trim();
  const authBase = authEmulator
    ? 'http://' + authEmulator.replace(/^https?:\/\//, '') + '/identitytoolkit.googleapis.com/v1'
    : 'https://identitytoolkit.googleapis.com/v1';
  const response = await fetch(
    authBase + '/accounts:lookup?key=' + encodeURIComponent(env.FIREBASE_API_KEY),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken: match[1] })
    }
  );
  const payload = await response.json().catch(() => ({}));
  const user = payload && payload.users && payload.users[0];
  if (!response.ok) {
    // Surface a bounded, redacted upstream diagnostic. Never expose the
    // Firebase ID Token, API key, private key, or full request/response.
    const upstreamError = payload && payload.error && typeof payload.error === 'object'
      ? payload.error : {};
    const googleStatus = String(upstreamError.status || 'NO_STATUS')
      .replace(/[^A-Z0-9_]/g, '').slice(0, 40);
    const googleMessage = String(upstreamError.message || 'NO_MESSAGE')
      .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]')
      .replace(/eyJ[A-Za-z0-9._-]+/g, '[REDACTED_TOKEN]')
      .replace(/https?:\/\/\S+/g, '[REDACTED_URL]')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, 180);
    const reasons = Array.isArray(upstreamError.details)
      ? upstreamError.details
          .map(item => item && item.reason ? String(item.reason) : '')
          .filter(reason => /^[A-Za-z0-9_.-]{1,80}$/.test(reason))
          .slice(0, 3)
      : [];
    console.error('[room-auth] Identity Toolkit accounts:lookup rejected request', {
      httpStatus: response.status,
      googleStatus,
      googleMessage,
      reasons
    });
    const diagnostic = [googleStatus, googleMessage, reasons.length ? 'reasons=' + reasons.join(',') : '']
      .filter(Boolean).join('; ');
    throw new HttpError(401,
      `Firebase 身分驗證失敗（Identity Toolkit HTTP ${response.status}: ${diagnostic}）。`);
  }
  if (!user || !user.localId) {
    console.error('[room-auth] Identity Toolkit returned no user record', {
      httpStatus: response.status
    });
    throw new HttpError(401, 'Firebase 身分驗證失敗（Identity Toolkit: NO_USER_RECORD）。');
  }
  return String(user.localId);
}

async function firestoreGet(env, token, path) {
  const response = await fetch(documentName(env, path), {
    headers: { authorization: 'Bearer ' + token }
  });
  const payload = await response.json().catch(() => ({}));
  if (response.status === 404) return null;
  if (!response.ok) throw new HttpError(response.status >= 500 ? 503 : response.status, firestoreErrorMessage(payload, 'Firestore 讀取失敗。'));
  return {
    data: decodeFields(payload.fields || {}),
    updateTime: payload.updateTime || null,
    name: payload.name
  };
}

async function firestoreListPage(env, token, path, limit = 500, pageToken = '') {
  const params = new URLSearchParams({ pageSize: String(Math.min(1000, Math.max(1, Number(limit) || 500))) });
  if (pageToken) params.set('pageToken', String(pageToken));
  const response = await fetch(documentName(env, path) + '?' + params.toString(), {
    headers: { authorization: 'Bearer ' + token }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 404) {
    throw new HttpError(response.status >= 500 ? 503 : response.status, firestoreErrorMessage(payload, 'Firestore 清單讀取失敗。'));
  }
  return {
    documents: (payload.documents || []).map(doc => ({
      data: decodeFields(doc.fields || {}),
      updateTime: doc.updateTime || null,
      name: doc.name
    })),
    nextPageToken: String(payload.nextPageToken || '')
  };
}

async function firestoreList(env, token, path, limit) {
  const page = await firestoreListPage(env, token, path, limit);
  if (page.nextPageToken) {
    throw new HttpError(503, '房間授權座位紀錄超過單次安全檢查上限；為避免錯誤超賣座位，已停止加入。');
  }
  return page.documents;
}

async function firestoreRunQuery(env, token, structuredQuery) {
  const response = await fetch(docsBase(env) + ':runQuery', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ structuredQuery })
  });
  const payload = await response.json().catch(() => []);
  if (!response.ok) {
    throw new HttpError(response.status >= 500 ? 503 : response.status,
      firestoreErrorMessage(payload, 'Firestore 查詢失敗。'));
  }
  return (Array.isArray(payload) ? payload : [])
    .filter(item => item && item.document && item.document.name)
    .map(item => ({
      data: decodeFields(item.document.fields || {}),
      updateTime: item.document.updateTime || null,
      name: item.document.name
    }));
}

async function firestoreListIdleRoomRoots(env, token, cutoff, limit) {
  return firestoreRunQuery(env, token, {
    from: [{ collectionId: 'GudongRoomSecurity' }],
    where: {
      compositeFilter: {
        op: 'AND',
        filters: [
          {
            fieldFilter: {
              field: { fieldPath: 'forcedClosed' },
              op: 'EQUAL',
              value: { booleanValue: false }
            }
          },
          {
            fieldFilter: {
              field: { fieldPath: 'lastActivityAt' },
              op: 'LESS_THAN_OR_EQUAL',
              value: { integerValue: String(Math.floor(cutoff)) }
            }
          }
        ]
      }
    },
    orderBy: [
      { field: { fieldPath: 'lastActivityAt' }, direction: 'ASCENDING' }
    ],
    limit: Math.max(1, Math.min(1000, Number(limit) || ROOM_SWEEP_PAGE_SIZE))
  });
}

function createWrite(env, path, data) {
  return {
    update: { name: documentResourceName(env, path), fields: encodeFields(data) },
    currentDocument: { exists: false }
  };
}

function patchWrite(env, path, data, updateTime) {
  return {
    update: { name: documentResourceName(env, path), fields: encodeFields(data) },
    updateMask: { fieldPaths: Object.keys(data) },
    currentDocument: updateTime ? { updateTime: updateTime } : { exists: true }
  };
}

function deleteWrite(env, path, updateTime) {
  return {
    delete: documentResourceName(env, path),
    currentDocument: updateTime ? { updateTime: updateTime } : { exists: true }
  };
}

function isFirestoreWriteConflict(status, message) {
  const text = String(message || '');
  return Number(status) === 409 || Number(status) === 412 ||
    /ALREADY_EXISTS|FAILED_PRECONDITION|ABORTED|updateTime|precondition/i.test(text) ||
    /stored version.{0,180}required base version|required base version.{0,180}stored version|does not match.{0,100}base version|base version.{0,100}does not match/i.test(text);
}

function retryDelay(attempt) {
  return Math.min(320, 35 * (2 ** Math.max(0, Number(attempt) || 0)));
}

async function withConflictRetry(operation, maxAttempts = 5) {
  let lastError = null;
  const total = Math.max(1, Math.min(6, Number(maxAttempts) || 5));
  for (let attempt = 0; attempt < total; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!(error instanceof HttpError) || error.retryable !== true || attempt >= total - 1) throw error;
      // The next operation call must re-read Root, Seat and UID documents; never replay stale writes.
      await new Promise(resolve => setTimeout(resolve, retryDelay(attempt)));
    }
  }
  throw lastError || new HttpError(503, '房間座位授權暫時失敗，請重試。');
}

async function firestoreCommit(env, token, writes) {
  const response = await fetch(docsBase(env) + ':commit', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ writes: writes })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = firestoreErrorMessage(payload, 'Firestore 寫入失敗。');
    const conflict = isFirestoreWriteConflict(response.status, message);
    throw new HttpError(conflict ? 409 : (response.status >= 500 ? 503 : response.status), message, conflict);
  }
  return payload;
}

function roomDocPath(code) { return 'GudongOnlineGame/' + ROOM_PREFIX + code; }
function rootDocPath(code) { return 'GudongRoomSecurity/' + ROOM_PREFIX + code; }

// Legacy schema-2 rooms keep their original subcollection paths. New room
// lifecycles use an isolated generation so orphaned seats/uids from deleted
// parent documents can never collide with, or be reactivated by, a new room.
function rootGeneration(root) {
  const raw = String(root && root.generation || '');
  if (!raw) return '';
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(raw)) {
    throw new HttpError(409, '房間授權世代識別資料無效，拒絕使用。');
  }
  return raw;
}
function seatCollectionPath(code, generation) {
  return rootDocPath(code) + (generation ? '/generations/' + generation : '') + '/seats';
}
function seatDocPath(code, playerId, generation) {
  return seatCollectionPath(code, generation) + '/' + playerId;
}
function uidDocPath(code, uid, generation) {
  return rootDocPath(code) + (generation ? '/generations/' + generation : '') + '/uids/' + uid;
}
function generationMatches(data, generation) {
  const stored = String(data && data.generation || '');
  return generation ? stored === generation : !stored;
}
function makeGenerationId() {
  return crypto.randomUUID().replace(/-/g, '');
}
function makeReservationSeat(code, playerId, uid, pendingUntil, generation) {
  const seat = {
    roomId: code, playerId: playerId, authUid: uid, active: false,
    rejoinAllowed: true, pendingUntil: pendingUntil, schema: 2
  };
  if (generation) seat.generation = generation;
  return seat;
}
function makeRoomRoot(code, playerId, uid, pendingUntil, generation, reinitializedFromUpdateTime) {
  const root = {
    roomDocId: ROOM_PREFIX + code, roomId: code, gameId: '',
    hostPlayerId: playerId, hostUid: uid, heartbeatAt: timestampNow(), lastActivityAt: Date.now(),
    schema: 2, forcedClosed: false,
    activeSeats: 0, pendingSeats: 1, activePlayerIds: [], activeBindings: {}, activeUids: [],
    reservationExpiresAt: pendingUntil, reservationUid: uid, reservationPlayerId: playerId
  };
  if (generation) root.generation = generation;
  // Always write the marker so a previous lifecycle marker cannot survive a
  // later reservation rotation through Firestore's field-mask patch semantics.
  root.reinitializedFromUpdateTime = reinitializedFromUpdateTime || '';
  return root;
}
function activeUidList(bindings) {
  const source = bindings && typeof bindings === 'object' && !Array.isArray(bindings) ? bindings : {};
  return Array.from(new Set(Object.values(source).map(value => String(value || '')).filter(Boolean))).sort();
}

function timestampMs(value) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}
function roomUpdatedAtMs(room) {
  return timestampMs(room && room.updatedAt);
}
// Only Worker-owned Root timestamps count as presence evidence. Never accept
// a browser-writable room.updatedAt/lastActivityAt as proof that people remain.
function roomLastActivityMs(room, root = null) {
  // Only Worker-owned Root markers or the Rules-protected Worker Room marker
  // count as presence. A generic Firestore document updateTime is not proof
  // that a human is still in the room and cannot extend the idle deadline.
  const rootActivity = Math.max(
    timestampMs(root && root.lastActivityAt),
    timestampMs(root && root.heartbeatAt)
  );
  // Both timestamps are Worker-written: Root is Admin-only, while the
  // Room mirror is protected by the deployed Firestore Rules. Use the newest
  // marker so a partially migrated legacy record is not closed prematurely.
  return Math.max(rootActivity, timestampMs(room && room.lastActivityAt));
}
function isRoomIdle(room, root, now = Date.now()) {
  const lastActivityAt = roomLastActivityMs(room, root);
  return !lastActivityAt || now - lastActivityAt > ROOM_IDLE_TIMEOUT_MS;
}
function isRoomClosedOrStale(room, now, root = null) {
  if ((room && room.forcedClosed === true) || (root && root.forcedClosed === true)) return true;
  const status = String(room && room.status || '');
  const manuallyClosedLobby = room && room.closed === true &&
    (status === 'waiting' || status === 'gameover');
  return !!manuallyClosedLobby || isRoomIdle(room, root, now);
}
function forceClosedError() {
  return new HttpError(410, '此房間已因長時間沒有真人活動而強制關閉，不能重新加入或恢復。請建立新房間。', false, 'ROOM_FORCE_CLOSED');
}
function assertRoomJoinable(room, root) {
  if ((room && room.forcedClosed === true) || (root && root.forcedClosed === true)) throw forceClosedError();
}
async function forceCloseRoom(env, token, code, roomSnap, rootSnap, now = Date.now(), reason = 'idle-timeout') {
  const room = roomSnap && roomSnap.data || {};
  const root = rootSnap && rootSnap.data || {};
  const lastActivityAt = roomLastActivityMs(room, root);
  const closedAt = Number(now);
  const rootPatch = {
    roomDocId: ROOM_PREFIX + code,
    roomId: code,
    gameId: String(root.gameId || room.gameId || ''),
    schema: Number(root.schema) || 2,
    forcedClosed: true,
    forceClosedAt: closedAt,
    forceCloseReason: String(reason || 'idle-timeout'),
    lastActivityAt: lastActivityAt || 0,
    activeSeats: 0,
    pendingSeats: 0,
    activePlayerIds: [],
    activeBindings: {},
    activeUids: [],
    reservationExpiresAt: 0,
    reservationUid: '',
    reservationPlayerId: '',
    startPermit: null
  };
  const writes = [];
  if (roomSnap) {
    writes.push(patchWrite(env, roomDocPath(code), {
      status: 'gameover',
      closed: true,
      forcedClosed: true,
      forceClosedAt: closedAt,
      forceCloseReason: String(reason || 'idle-timeout'),
      lastActivityAt: lastActivityAt || 0,
      rev: Math.max(0, Number(room.rev || 0)) + 1
    }, roomSnap.updateTime));
  }
  if (rootSnap) writes.push(patchWrite(env, rootDocPath(code), rootPatch, rootSnap.updateTime));
  else writes.push(createWrite(env, rootDocPath(code), rootPatch));
  await firestoreCommit(env, token, writes);
  return { roomCode: String(code), lastActivityAt: lastActivityAt || 0, forceClosedAt: closedAt };
}
function roomReinitializationKey(roomSnap) {
  if (roomSnap && roomSnap.updateTime) return String(roomSnap.updateTime);
  const room = roomSnap && roomSnap.data || {};
  return [
    String(room.updatedAt == null ? '' : room.updatedAt),
    String(room.rev == null ? '' : room.rev),
    String(room.gameId == null ? '' : room.gameId),
    room.closed === true ? 'closed' : 'open'
  ].join(':');
}
function makePlayerId() { return 'p_' + crypto.randomUUID().replace(/-/g, ''); }
function timestampNow() { return { __timestamp: new Date().toISOString() }; }

function validateRoomCode(value) {
  const code = String(value || '').replace(/\D/g, '').slice(0, 4);
  if (!/^\d{4}$/.test(code)) throw new HttpError(400, '房號必須是四位數字。');
  return code;
}

function roomPlayerLists(room) {
  if (!room || typeof room !== 'object') return [];
  return [room.lobbyPlayers, room.players].filter(Array.isArray);
}

// Older/partially migrated public room snapshots may expose either
// lobbyPlayers or players. These are membership hints only; activation still
// requires the Worker-created UID/Seat pair and its valid reservation.
function hasRoomPlayerId(room, playerId) {
  const wanted = String(playerId || '');
  if (!wanted) return false;
  const ids = Array.isArray(room && room.playerIds) ? room.playerIds.map(String) : [];
  const listedIds = roomPlayerLists(room).flat().filter(Boolean).map(p => String(p.id || ''));
  const authenticatedIds = Array.isArray(room && room.playerAuth)
    ? room.playerAuth.filter(binding => binding && binding.id && binding.uid)
      .map(binding => String(binding.id))
    : [];
  return ids.includes(wanted) || listedIds.includes(wanted) || authenticatedIds.includes(wanted);
}

function normalizeDisplayName(value) {
  return String(value || '').trim().normalize('NFKC').toLowerCase();
}

function hasConflictingHumanName(room, displayName) {
  const requested = normalizeDisplayName(displayName);
  if (!requested) return false;
  return roomPlayerLists(room).flat().some(player => player && player.isBot !== true &&
    normalizeDisplayName(player.name) === requested);
}

function isHumanPlayer(room, playerId, authUid) {
  const wanted = String(playerId || '');
  if (!wanted) return false;
  const listedHuman = roomPlayerLists(room).some(players =>
    players.some(p => p && !p.isBot && String(p.id) === wanted));
  if (listedHuman) return true;
  // Older public snapshots may omit lobbyPlayers while retaining playerAuth.
  // This is only a membership hint; activation still requires the Worker-owned
  // Seat/UID pair to match authUid, roomId, playerId and generation.
  const uid = String(authUid || '');
  return !!(uid && Array.isArray(room && room.playerAuth) &&
    room.playerAuth.some(binding => binding && String(binding.id || '') === wanted &&
      String(binding.uid || '') === uid));
}

function hasReclaimableBot(room, playerId) {
  return Array.isArray(room && room.lobbyPlayers) &&
    room.lobbyPlayers.some(p => p && p.isBot && p.reclaimable === true &&
      String(p.replacedHumanId || '') === String(playerId));
}

function findReclaimableBot(room, botId) {
  if (!room || !['playing', 'discussion', 'voting', 'person_voting'].includes(String(room.status || ''))) return null;
  const wanted = String(botId || '');
  if (!wanted) return null;
  const bot = roomPlayerLists(room).flat().filter(Boolean)
    .find(player => String(player.id || '') === wanted);
  if (!bot || bot.isBot !== true || bot.reclaimable !== true) return null;
  const humanId = String(bot.replacedHumanId || '');
  if (!humanId || hasRoomPlayerId(room, humanId)) return null;
  return bot;
}

function findOwnedBotReplacement(room, playerId) {
  const wanted = String(playerId || '');
  if (!wanted) return null;
  return roomPlayerLists(room).flat().filter(Boolean).find(player =>
    player.isBot === true && String(player.replacedHumanId || '') === wanted) || null;
}

function canActivateSeat(seat, wasAlreadyActive, room, playerId) {
  // Host-released and transferred identities are permanently revoked for this
  // generation; the public room still contains the vacant seat object.
  if (seat && (seat.revokedByHost === true || seat.revokedByTakeover === true)) return false;
  if (wasAlreadyActive) return true;
  if (!seat || !room) return false;
  // A stale leave/deactivate request may have flipped the authorization docs inactive
  // after the same UID's still-present human seat was committed to the room. Re-enable
  // only that exact, already-bound seat; never use nickname or client-supplied identity.
  const id = String(playerId || seat.playerId || '');
  const remainsHuman = !!(id && String(seat.playerId || '') === id &&
    hasRoomPlayerId(room, id) && isHumanPlayer(room, id, seat.authUid));
  if (remainsHuman) return true;
  const pendingUntil = Number(seat.pendingUntil || 0);
  if (pendingUntil <= Date.now()) return false;
  if (seat.rejoinAllowed === true && room.status === 'waiting') return true;
  // ensure-seat verifies the original reclaimable bot before issuing this
  // short-lived flag; the bot is expected to be gone after Net.join replaces it.
  if (seat.reclaimPending === true && room.status !== 'gameover') return true;
  return false;
}

function availableSlots(room) {
  const players = Array.isArray(room && room.lobbyPlayers) ? room.lobbyPlayers : [];
  const bots = players.filter(p => p && p.isBot).length;
  return Math.max(0, MAX_PLAYERS - players.length + bots);
}

async function reserveExistingWaitingSeat(env, token, code, generation, uid, playerId,
    rootPath, rootSnap, root, seatSnap, uidSnap, room, now) {
  const pendingUntilBefore = Number(seatSnap.data.pendingUntil || 0);
  if (seatSnap.data.active !== true && uidSnap.data.active !== true && pendingUntilBefore > now) {
    return { roomCode: code, playerId, active: false, reservation: true, isNewRoom: false };
  }

  const activeIdsBefore = Array.isArray(root.activePlayerIds) ? root.activePlayerIds.map(String) : [];
  const wasActive = activeIdsBefore.includes(String(playerId));
  const trustedActiveCount = Array.isArray(root.activePlayerIds)
    ? root.activePlayerIds.length : Number(root.activeSeats || 0);
  const countAfterRelease = Math.max(0, trustedActiveCount - (wasActive ? 1 : 0));
  const slots = Math.min(availableSlots(room), Math.max(0, MAX_PLAYERS - countAfterRelease));
  if (slots < 1) return null;

  const seatDocs = await firestoreList(env, token, seatCollectionPath(code, generation), 1000);
  const pendingCount = seatDocs.filter(item => String(item.data.playerId || '') !== String(playerId) &&
    item.data.active !== true && Number(item.data.pendingUntil || 0) > now).length;
  if (pendingCount >= slots) return null;

  const renewedUntil = now + RESERVATION_MS;
  const activePlayerIds = orderActivePlayerIdsByRoom(room, activeIdsBefore.filter(id => id !== String(playerId)));
  const activeBindings = Object.assign({}, root.activeBindings || {});
  delete activeBindings[String(playerId)];
  await firestoreCommit(env, token, [
    patchWrite(env, rootPath, {
      activeSeats: Math.max(0, Number(root.activeSeats || 0) - (wasActive ? 1 : 0)),
      pendingSeats: pendingCount + 1,
      activePlayerIds,
      activeBindings
    }, rootSnap.updateTime),
    patchWrite(env, seatDocPath(code, playerId, generation), Object.assign({}, seatSnap.data, {
      active: false, pendingUntil: renewedUntil, rejoinAllowed: true,
      reclaimPending: false, reclaimable: false
    }), seatSnap.updateTime),
    patchWrite(env, uidDocPath(code, uid, generation), Object.assign({}, uidSnap.data, {
      active: false, pendingUntil: renewedUntil
    }), uidSnap.updateTime)
  ]);
  return { roomCode: code, playerId, active: false, reservation: true, isNewRoom: false };
}

async function requireProjectConfig(env) {
  if (!env.FIREBASE_API_KEY) throw new HttpError(503, 'Worker 尚未設定 FIREBASE_API_KEY。');
  // The emulator Admin REST path uses its documented owner token and never
  // exchanges a service-account JWT. Keep the secret mandatory in production.
  if (!String(env.FIRESTORE_EMULATOR_HOST || '').trim() && !env.FIREBASE_SERVICE_ACCOUNT) {
    throw new HttpError(503, 'Worker 尚未設定 FIREBASE_SERVICE_ACCOUNT Secret。');
  }
}

async function ensureSeat(request, env, uid, body, tokenOverride) {
  const code = validateRoomCode(body.roomCode);
  await requireProjectConfig(env);
  const token = tokenOverride || await getAdminToken(env);
  const roomPath = roomDocPath(code);
  const rootPath = rootDocPath(code);
  const roomSnap = await firestoreGet(env, token, roomPath);
  const rootSnap = await firestoreGet(env, token, rootPath);
  const now = Date.now();

  // Server-side force-close tombstones are permanent. Old tabs cannot rotate
  // the authorization generation or resurrect an expired room code.
  assertRoomJoinable(roomSnap && roomSnap.data || null, rootSnap && rootSnap.data || null);
  // The idle limit applies to every room state, not only waiting/gameover.
  // A valid active-human presence ping is the only way to refresh this clock.
  if (roomSnap && roomSnap.data && roomSnap.data.closed !== true &&
      isRoomIdle(roomSnap.data || {}, rootSnap && rootSnap.data || {}, now)) {
    await forceCloseRoom(env, token, code, roomSnap, rootSnap, now, 'idle-timeout');
    throw forceClosedError();
  }

  // Brand-new room code: create a fresh generation before the browser writes
  // the public room document. Firestore's create precondition serializes hosts.
  if (!roomSnap) {
    if (!rootSnap) {
      const generation = makeGenerationId();
      const playerId = makePlayerId();
      const until = now + RESERVATION_MS;
      const seat = makeReservationSeat(code, playerId, uid, until, generation);
      const root = makeRoomRoot(code, playerId, uid, until, generation, '');
      await firestoreCommit(env, token, [
        createWrite(env, rootPath, root),
        createWrite(env, seatDocPath(code, playerId, generation), seat),
        createWrite(env, uidDocPath(code, uid, generation), seat)
      ]);
      return { roomCode: code, playerId: playerId, active: false, reservation: true, isNewRoom: true };
    }

    const old = rootSnap.data || {};
    const oldActiveIds = Array.isArray(old.activePlayerIds) ? old.activePlayerIds.map(String) : [];
    const oldActiveBindings = old.activeBindings && typeof old.activeBindings === 'object'
      ? old.activeBindings : {};
    if (Number(old.activeSeats || 0) > 0 || oldActiveIds.length > 0 ||
        Object.keys(oldActiveBindings).length > 0) {
      throw new HttpError(409,
        '可信授權仍記錄有人占用此房間，但房間資料不存在；為保護進行中對局，已停止重建。',
        false, 'ROOM_STATE_MISSING');
    }
    if (Number(old.schema) !== 2) {
      throw new HttpError(409, '此房間使用舊版授權格式，不能安全自動接管。請使用新房號建立房間。');
    }
    const oldGeneration = rootGeneration(old);
    const expiry = Number(old.reservationExpiresAt || 0);
    if (expiry > now) {
      if (String(old.reservationUid || '') !== uid) {
        throw new HttpError(409, '這個房號正在由另一位玩家建立，請稍後重新整理或使用其他房號。');
      }
      const mapped = await firestoreGet(env, token, uidDocPath(code, uid, oldGeneration));
      const playerId = String(old.reservationPlayerId || '');
      const reservedSeat = playerId
        ? await firestoreGet(env, token, seatDocPath(code, playerId, oldGeneration)) : null;
      if (!mapped || !reservedSeat ||
          String(mapped.data.playerId || '') !== playerId ||
          String(mapped.data.authUid || '') !== uid ||
          String(reservedSeat.data.authUid || '') !== uid ||
          String(reservedSeat.data.playerId || '') !== playerId ||
          !generationMatches(mapped.data, oldGeneration) ||
          !generationMatches(reservedSeat.data, oldGeneration)) {
        throw new HttpError(409, '房間建立預約資料不完整，請重新選擇房號。');
      }
      return { roomCode: code, playerId: playerId, active: false, reservation: true, isNewRoom: true };
    }
    if (!old.reservationUid || !old.reservationPlayerId) {
      throw new HttpError(409, '房間授權資料與房間文件不一致，拒絕重新分配。');
    }
    if (String(old.reservationUid) === uid) {
      const reservedUid = await firestoreGet(env, token, uidDocPath(code, uid, oldGeneration));
      const reservedSeat = await firestoreGet(env, token, seatDocPath(code, old.reservationPlayerId, oldGeneration));
      if (!reservedUid || !reservedSeat ||
          String(reservedUid.data.playerId || '') !== String(old.reservationPlayerId) ||
          String(reservedUid.data.authUid || '') !== uid ||
          !generationMatches(reservedUid.data, oldGeneration) ||
          !generationMatches(reservedSeat.data, oldGeneration)) {
        throw new HttpError(409, '房間建立預約資料不完整，請重新選擇房號。');
      }
      const extendedUntil = now + RESERVATION_MS;
      await firestoreCommit(env, token, [
        patchWrite(env, rootPath, { reservationExpiresAt: extendedUntil }, rootSnap.updateTime)
      ]);
      return { roomCode: code, playerId: String(old.reservationPlayerId), active: false, reservation: true, isNewRoom: true };
    }

    // The previous creator's reservation expired. Rotate to a new generation;
    // old seat/UID documents remain inert and are never copied into this room.
    const generation = makeGenerationId();
    const playerId = makePlayerId();
    const until = now + RESERVATION_MS;
    const seat = makeReservationSeat(code, playerId, uid, until, generation);
    const root = makeRoomRoot(code, playerId, uid, until, generation, '');
    await firestoreCommit(env, token, [
      patchWrite(env, rootPath, root, rootSnap.updateTime),
      createWrite(env, seatDocPath(code, playerId, generation), seat),
      createWrite(env, uidDocPath(code, uid, generation), seat)
    ]);
    return { roomCode: code, playerId: playerId, active: false, reservation: true, isNewRoom: true };
  }

  const room = roomSnap.data || {};
  if (String(room.roomId || '') !== code) {
    throw new HttpError(409, '房間文件的 roomId 不一致，拒絕授權。');
  }

  // A closed/stale public room starts a new lifecycle. The next host gets a
  // fresh authorization generation even if the old Root is missing or its
  // old subcollections remain as orphaned Firestore data.
  const updatedAtMs = roomUpdatedAtMs(room);
  if (room.closed !== true && !updatedAtMs) {
    throw new HttpError(409, '房間更新時間無效，拒絕自動重新建立授權。');
  }

  if (isRoomClosedOrStale(room, now, rootSnap && rootSnap.data || null)) {
    const lifecycleKey = roomReinitializationKey(roomSnap);
    const oldRoot = rootSnap && rootSnap.data || {};
    const oldGeneration = rootSnap &&
      String(oldRoot.reinitializedFromUpdateTime || '') === lifecycleKey
      ? rootGeneration(oldRoot) : '';

    // Idempotent retry: only the same UID can reuse an active reservation for
    // this exact old-room document revision. Other UIDs must wait.
    if (rootSnap && oldGeneration && Number(oldRoot.reservationExpiresAt || 0) > now) {
      if (String(oldRoot.reservationUid || '') !== uid) {
        throw new HttpError(409, '這個房號正在由另一位玩家重新建立，請稍後再試。');
      }
      const mapped = await firestoreGet(env, token, uidDocPath(code, uid, oldGeneration));
      const playerId = String(oldRoot.reservationPlayerId || '');
      const seat = playerId
        ? await firestoreGet(env, token, seatDocPath(code, playerId, oldGeneration)) : null;
      if (!mapped || !seat ||
          String(mapped.data.playerId || '') !== playerId ||
          String(mapped.data.authUid || '') !== uid ||
          String(seat.data.playerId || '') !== playerId ||
          String(seat.data.authUid || '') !== uid ||
          String(seat.data.roomId || '') !== code ||
          Number(mapped.data.schema) !== 2 || Number(seat.data.schema) !== 2 ||
          !generationMatches(mapped.data, oldGeneration) ||
          !generationMatches(seat.data, oldGeneration)) {
        throw new HttpError(409, '新房間建立預約資料不完整，拒絕沿用。');
      }
      return { roomCode: code, playerId: playerId, active: false, reservation: true, isNewRoom: true };
    }

    const generation = makeGenerationId();
    const playerId = makePlayerId();
    const until = now + RESERVATION_MS;
    const seat = makeReservationSeat(code, playerId, uid, until, generation);
    const root = makeRoomRoot(code, playerId, uid, until, generation, lifecycleKey);
    const rootWrite = rootSnap
      ? patchWrite(env, rootPath, root, rootSnap.updateTime)
      : createWrite(env, rootPath, root);
    await firestoreCommit(env, token, [
      rootWrite,
      createWrite(env, seatDocPath(code, playerId, generation), seat),
      createWrite(env, uidDocPath(code, uid, generation), seat)
    ]);
    return { roomCode: code, playerId: playerId, active: false, reservation: true, isNewRoom: true };
  }

  // A live room with no trusted Root remains rejected. Never infer active-seat
  // authority from the client-writable public room document.
  if (!rootSnap || Number((rootSnap.data || {}).schema) !== 2 ||
      String(rootSnap.data.roomId || '') !== code) {
    throw new HttpError(409, '此房間尚未建立新版可信授權。舊房間不能依靠公開欄位自動認領，請建立新房間。');
  }

  const root = rootSnap.data || {};
  const generation = rootGeneration(root);
  const freshHostReservationPending =
    String(root.reservationUid || '') !== '' &&
    String(root.reservationPlayerId || '') !== '' &&
    String(root.hostUid || '') === String(root.reservationUid || '') &&
    String(root.hostPlayerId || '') === String(root.reservationPlayerId || '') &&
    Number(root.reservationExpiresAt || 0) > now &&
    Number(root.activeSeats || 0) === 0 &&
    Array.isArray(root.activePlayerIds) && root.activePlayerIds.length === 0 &&
    Number(root.pendingSeats || 0) === 1;
  if (freshHostReservationPending && String(root.reservationUid) !== uid) {
    throw new HttpError(409, '這個房號正在由另一位玩家重新建立，請稍後再試。');
  }
  let mapped = await firestoreGet(env, token, uidDocPath(code, uid, generation));

  // Recover a lost UID index only from the immutable Worker-owned Seat record.
  // This handles a vanished tab/partial cleanup without treating a display name
  // as identity. A different Firebase UID can never inherit this mapping.
  if (!mapped) {
    const seatDocs = await firestoreList(env, token, seatCollectionPath(code, generation), 1000);
    const ownedSeats = seatDocs.filter(item => {
      const data = item && item.data || {};
      return String(data.authUid || '') === uid &&
        String(data.roomId || '') === code &&
        String(data.playerId || '') !== '' &&
        Number(data.schema) === 2 &&
        generationMatches(data, generation);
    });
    if (ownedSeats.length > 1) {
      throw new HttpError(409, '此 Firebase 帳號對應多筆原座位紀錄，為保護座位身分，請聯絡房主處理。');
    }
    if (ownedSeats.length === 1) {
      const recovered = ownedSeats[0].data;
      const recoveredPlayerId = String(recovered.playerId || '');
      const recoveredUid = Object.assign({}, recovered, {
        roomId: code, playerId: recoveredPlayerId, authUid: uid,
        active: recovered.active === true,
        pendingUntil: Number(recovered.pendingUntil || 0),
        schema: 2
      });
      await firestoreCommit(env, token, [
        createWrite(env, uidDocPath(code, uid, generation), recoveredUid)
      ]);
      mapped = { data: recoveredUid, updateTime: null };
    }
  }

  if (mapped) {
    const playerId = String(mapped.data.playerId || '');
    const seat = playerId ? await firestoreGet(env, token, seatDocPath(code, playerId, generation)) : null;
    if (!seat || !generationMatches(seat.data, generation) ||
        !generationMatches(mapped.data, generation) ||
        String(seat.data.authUid || '') !== uid ||
        String(seat.data.playerId || '') !== playerId || String(seat.data.roomId || '') !== code ||
        Number(seat.data.schema) !== 2 || Number(mapped.data.schema) !== 2 ||
        String(mapped.data.authUid || '') !== uid || String(mapped.data.roomId || '') !== code) {
      throw new HttpError(403, 'Firebase UID 與座位綁定不一致，已拒絕使用此座位。');
    }
    // A fresh-lifecycle reservation must remain fresh across retries even if
    // an old tab touches the public room and makes its updatedAt look recent.
    // The Root reservation tuple is Admin-written; require the complete tuple,
    // an unexpired lease, and the untouched single pending host reservation.
    const isFreshLifecycleReservation =
      String(root.reservationUid || '') === uid &&
      String(root.reservationPlayerId || '') === playerId &&
      String(root.hostUid || '') === uid &&
      String(root.hostPlayerId || '') === playerId &&
      Number(root.reservationExpiresAt || 0) > now &&
      Number(root.activeSeats || 0) === 0 &&
      Array.isArray(root.activePlayerIds) && root.activePlayerIds.length === 0 &&
      Number(root.pendingSeats || 0) === 1;
    if (isFreshLifecycleReservation) {
      return { roomCode: code, playerId: playerId, active: false, reservation: true, isNewRoom: true };
    }

    const isCurrentHuman = hasRoomPlayerId(room, playerId) &&
      isHumanPlayer(room, playerId, uid);
    const ownedBotReplacement = !isCurrentHuman ? findOwnedBotReplacement(room, playerId) : null;
    // A known UID may reclaim its own vacated lobby identity after a kick or
    // host handoff. The immutable Seat/UID binding, not the current host, owns
    // this decision. If no lobby place remains, the caller can still spectate.
    if (!isCurrentHuman && room.status === 'waiting') {
      const reservation = await reserveExistingWaitingSeat(env, token, code, generation, uid,
        playerId, rootPath, rootSnap, root, seat, mapped, room, now);
      if (reservation) return reservation;
    }

    if (isCurrentHuman) {
      const wasAlreadyActive = seat.data.active === true && mapped.data.active === true;
      if (!canActivateSeat(seat.data, wasAlreadyActive, room, playerId)) {
        throw new HttpError(403, '此座位目前沒有有效的重新加入或 Bot 取回授權。');
      }
      const activeIdsBefore = Array.isArray(root.activePlayerIds) ? root.activePlayerIds : [];
      const bindingBefore = root.activeBindings && String(root.activeBindings[playerId] || '') === uid;
      if (wasAlreadyActive && Number(seat.data.pendingUntil || 0) === 0 &&
          Number(mapped.data.pendingUntil || 0) === 0 && activeIdsBefore.map(String).includes(playerId) && bindingBefore) {
        const activeUids = activeUidList(root.activeBindings);
        const currentActiveUids = Array.isArray(root.activeUids) ? root.activeUids.map(String).sort() : [];
        const canonicalActivePlayerIds = orderActivePlayerIdsByRoom(room, activeIdsBefore);
        const activePlayerIdsMatch = JSON.stringify(activeIdsBefore.map(String)) ===
          JSON.stringify(canonicalActivePlayerIds);
        if (JSON.stringify(currentActiveUids) !== JSON.stringify(activeUids) || !activePlayerIdsMatch) {
          await firestoreCommit(env, token, [
            patchWrite(env, rootPath, {
              activeUids,
              activePlayerIds: canonicalActivePlayerIds
            }, rootSnap.updateTime)
          ]);
        }
        return { roomCode: code, playerId: playerId, active: true, reservation: false, isNewRoom: false, alreadyActive: true };
      }
      const wasPending = Number(seat.data.pendingUntil || 0) > now;
      const activeIds = orderActivePlayerIdsByRoom(room, [...activeIdsBefore, playerId]);
      const activeBindings = Object.assign({}, root.activeBindings || {}, { [playerId]: uid });
      const activeSeat = Object.assign({}, seat.data, { active: true, pendingUntil: 0 });
      const activeUid = Object.assign({}, mapped.data, { active: true, pendingUntil: 0 });
      await firestoreCommit(env, token, [
        patchWrite(env, rootPath, {
          activeSeats: Math.max(0, Number(root.activeSeats || 0)) + (wasAlreadyActive ? 0 : 1),
          pendingSeats: Math.max(0, Number(root.pendingSeats || 0) - (wasPending ? 1 : 0)),
          activePlayerIds: activeIds,
          activeBindings: activeBindings,
          activeUids: activeUidList(activeBindings)
        }, rootSnap.updateTime),
        patchWrite(env, seatDocPath(code, playerId, generation), activeSeat, seat.updateTime),
        patchWrite(env, uidDocPath(code, uid, generation), activeUid, mapped.updateTime)
      ]);
      return { roomCode: code, playerId: playerId, active: true, reservation: false, isNewRoom: false };
    }

    if (ownedBotReplacement && room.status !== 'waiting' && room.status !== 'gameover') {
      const pendingUntil = now + RESERVATION_MS;
      const pendingSeat = Object.assign({}, seat.data, {
        active: false, pendingUntil: pendingUntil, reclaimable: true, reclaimPending: true
      });
      const pendingUid = Object.assign({}, mapped.data, { active: false, pendingUntil: pendingUntil });
      const wasAlreadyPending = Number(seat.data.pendingUntil || 0) > now;
      const pendingSeats = Math.max(0, Number(root.pendingSeats || 0) + (wasAlreadyPending ? 0 : 1));
      const activeSeats = Math.max(0, Number(root.activeSeats || 0) - (seat.data.active === true ? 1 : 0));
      const activePlayerIds = orderActivePlayerIdsByRoom(room,
        (Array.isArray(root.activePlayerIds) ? root.activePlayerIds : []).filter(id => String(id) !== playerId));
      const activeBindings = Object.assign({}, root.activeBindings || {});
      delete activeBindings[playerId];
      await firestoreCommit(env, token, [
        patchWrite(env, rootPath, {
          activeSeats: activeSeats, pendingSeats: pendingSeats,
          activePlayerIds: activePlayerIds, activeBindings: activeBindings,
          activeUids: activeUidList(activeBindings)
        }, rootSnap.updateTime),
        patchWrite(env, seatDocPath(code, playerId, generation), pendingSeat, seat.updateTime),
        patchWrite(env, uidDocPath(code, uid, generation), pendingUid, mapped.updateTime)
      ]);
      return { roomCode: code, playerId: playerId, active: false, reservation: true, isNewRoom: false };
    }

    if (ownedBotReplacement && room.status === 'waiting') {
      const pendingUntil = now + RESERVATION_MS;
      const pendingSeat = Object.assign({}, seat.data, {
        active: false, pendingUntil: pendingUntil, reclaimable: true, reclaimPending: true
      });
      const pendingUid = Object.assign({}, mapped.data, { active: false, pendingUntil: pendingUntil });
      const wasAlreadyPending = Number(seat.data.pendingUntil || 0) > now;
      const pendingSeats = Math.max(0, Number(root.pendingSeats || 0) + (wasAlreadyPending ? 0 : 1));
      const activeSeats = Math.max(0, Number(root.activeSeats || 0) - (seat.data.active === true ? 1 : 0));
      const activePlayerIds = orderActivePlayerIdsByRoom(room,
        (Array.isArray(root.activePlayerIds) ? root.activePlayerIds : []).filter(id => String(id) !== playerId));
      const activeBindings = Object.assign({}, root.activeBindings || {});
      delete activeBindings[playerId];
      await firestoreCommit(env, token, [
        patchWrite(env, rootPath, {
          activeSeats: activeSeats, pendingSeats: pendingSeats,
          activePlayerIds: activePlayerIds, activeBindings: activeBindings,
          activeUids: activeUidList(activeBindings)
        }, rootSnap.updateTime),
        patchWrite(env, seatDocPath(code, playerId, generation), pendingSeat, seat.updateTime),
        patchWrite(env, uidDocPath(code, uid, generation), pendingUid, mapped.updateTime)
      ]);
      return { roomCode: code, playerId: playerId, active: false, reservation: true, isNewRoom: false };
    }

    throw new HttpError(409, '原座位目前無法恢復，改以唯讀觀戰身分重新加入。');
  }

  // Names are not identity keys. Reject an ambiguous new-seat request rather
  // than silently assigning a second ID to an existing human's display name.
  // Existing UID mappings are handled above and can reclaim only their own ID.
  if (room.status === 'waiting' && hasConflictingHumanName(room, body.displayName)) {
    throw new HttpError(409, '這個名稱已在房間內使用。請使用原本登入的帳號，或更換玩家名稱後再加入。');
  }

  if (room.status !== 'waiting') throw new HttpError(403, '賽局已開始，新帳號尚未取得房主批准的座位授權。', false, 'SEAT_APPROVAL_REQUIRED');
  const seatDocs = await firestoreList(env, token, seatCollectionPath(code, generation), 1000);
  const trustedActiveCount = Array.isArray(root.activePlayerIds)
    ? root.activePlayerIds.length : Number(root.activeSeats || 0);
  const slots = Math.min(availableSlots(room), Math.max(0, MAX_PLAYERS - trustedActiveCount));
  if (slots < 1) throw new HttpError(409, '房間已滿，沒有可加入的空位或電腦座位。');
  const pendingCount = seatDocs.filter(item => item.data.active !== true &&
    Number(item.data.pendingUntil || 0) > now).length;
  if (pendingCount >= slots) throw new HttpError(409, '目前可用座位已被其他玩家預約，請稍後再試。');

  const playerId = makePlayerId();
  const pendingUntil = now + RESERVATION_MS;
  const seat = makeReservationSeat(code, playerId, uid, pendingUntil, generation);
  const rootPatch = {
    pendingSeats: pendingCount + 1,
    reservationExpiresAt: 0,
    reservationUid: '',
    reservationPlayerId: ''
  };
  await firestoreCommit(env, token, [
    patchWrite(env, rootPath, rootPatch, rootSnap.updateTime),
    createWrite(env, seatDocPath(code, playerId, generation), seat),
    createWrite(env, uidDocPath(code, uid, generation), seat)
  ]);
  return { roomCode: code, playerId: playerId, active: false, reservation: true, isNewRoom: false };
}

async function ensureSeatWithRetry(request, env, uid, body) {
  return withConflictRetry(() => ensureSeat(request, env, uid, body), 5);
}

async function activateSeat(env, token, uid, code) {
  const [roomSnap, rootSnap] = await Promise.all([
    firestoreGet(env, token, roomDocPath(code)),
    firestoreGet(env, token, rootDocPath(code))
  ]);
  if (!roomSnap || !rootSnap || Number(rootSnap.data.schema) !== 2) {
    throw new HttpError(409, '房間或座位預約已不存在，請重新加入。');
  }
  const root = rootSnap.data || {};
  const room = roomSnap.data || {};
  assertRoomJoinable(room, root);
  if (isRoomIdle(room, root, Date.now())) {
    await forceCloseRoom(env, token, code, roomSnap, rootSnap, Date.now(), 'idle-timeout');
    throw forceClosedError();
  }
  const generation = rootGeneration(root);
  const uidSnap = await firestoreGet(env, token, uidDocPath(code, uid, generation));
  if (!uidSnap || !generationMatches(uidSnap.data, generation)) {
    throw new HttpError(409, '房間或座位預約已不存在，請重新加入。');
  }
  const playerId = String(uidSnap.data.playerId || '');
  const seatSnap = await firestoreGet(env, token, seatDocPath(code, playerId, generation));
  if (!seatSnap || !generationMatches(seatSnap.data, generation) ||
      String(seatSnap.data.authUid || '') !== uid ||
      String(seatSnap.data.playerId || '') !== playerId || String(seatSnap.data.roomId || '') !== code ||
      String(uidSnap.data.authUid || '') !== uid || String(uidSnap.data.playerId || '') !== playerId ||
      String(uidSnap.data.roomId || '') !== code ||
      Number(seatSnap.data.schema) !== 2 || Number(uidSnap.data.schema) !== 2 ||
      !hasRoomPlayerId(room, playerId) || !isHumanPlayer(room, playerId, uid)) {
    throw new HttpError(403, '房間尚未確認此 UID 對應的人類座位，拒絕啟用投票權限。');
  }
  const wasAlreadyActive = seatSnap.data.active === true && uidSnap.data.active === true;
  if (!canActivateSeat(seatSnap.data, wasAlreadyActive, room, playerId)) {
    throw new HttpError(403, '此座位目前沒有有效的重新加入或 Bot 取回授權。');
  }
  if (wasAlreadyActive && Number(seatSnap.data.pendingUntil || 0) === 0 &&
      Number(uidSnap.data.pendingUntil || 0) === 0 &&
      Array.isArray(root.activePlayerIds) && root.activePlayerIds.map(String).includes(playerId) &&
      root.activeBindings && String(root.activeBindings[playerId] || '') === uid) {
    return { roomCode: code, playerId: playerId, active: true, alreadyActive: true };
  }
  const wasPending = Number(seatSnap.data.pendingUntil || 0) > 0;
  const lastActivityAt = Date.now();
  const activePlayerIds = orderActivePlayerIdsByRoom(room, [...(Array.isArray(root.activePlayerIds) ? root.activePlayerIds : []), playerId]);
  const activeBindings = Object.assign({}, root.activeBindings || {}, { [playerId]: uid });
  const writes = [
    patchWrite(env, rootDocPath(code), {
      activeSeats: Math.max(0, Number(root.activeSeats || 0)) + (wasAlreadyActive ? 0 : 1),
      pendingSeats: Math.max(0, Number(root.pendingSeats || 0) - (wasPending ? 1 : 0)),
      activePlayerIds: activePlayerIds,
      activeBindings: activeBindings,
          activeUids: activeUidList(activeBindings),
      lastActivityAt,
      botTakeoverApprovals: Object.fromEntries(Object.entries(root.botTakeoverApprovals || {})
        .filter(([, approval]) => String(approval && approval.humanId || '') !== playerId))
    }, rootSnap.updateTime),
    patchWrite(env, roomDocPath(code), { lastActivityAt, updatedAt: lastActivityAt }, roomSnap.updateTime),
    patchWrite(env, seatDocPath(code, playerId, generation), Object.assign({}, seatSnap.data, {
      active: true, pendingUntil: 0, rejoinAllowed: false,
      reclaimable: false, reclaimPending: false
    }), seatSnap.updateTime),
    patchWrite(env, uidDocPath(code, uid, generation), Object.assign({}, uidSnap.data, { active: true, pendingUntil: 0 }), uidSnap.updateTime)
  ];
  await firestoreCommit(env, token, writes);
  return { roomCode: code, playerId: playerId, active: true };
}

async function activateSeatWithRetry(env, token, uid, code) {
  return withConflictRetry(() => activateSeat(env, token, uid, code), 5);
}

async function deactivateSeat(env, token, uid, code) {
  const [roomSnap, rootSnap] = await Promise.all([
    firestoreGet(env, token, roomDocPath(code)),
    firestoreGet(env, token, rootDocPath(code))
  ]);
  if (!roomSnap || !rootSnap) throw new HttpError(404, '找不到需要同步撤銷的房間授權。');
  const room = roomSnap.data || {};
  const root = rootSnap.data || {};
  const generation = rootGeneration(root);
  const uidSnap = await firestoreGet(env, token, uidDocPath(code, uid, generation));
  if (!uidSnap || !generationMatches(uidSnap.data, generation)) {
    return { roomCode: code, deactivated: false };
  }
  const playerId = String(uidSnap.data.playerId || '');
  const seatSnap = await firestoreGet(env, token, seatDocPath(code, playerId, generation));
  if (!seatSnap) return { roomCode: code, deactivated: false };
  if (!generationMatches(seatSnap.data, generation) ||
      String(uidSnap.data.authUid || '') !== uid || String(uidSnap.data.playerId || '') !== playerId ||
      String(uidSnap.data.roomId || '') !== code || String(seatSnap.data.authUid || '') !== uid ||
      String(seatSnap.data.playerId || '') !== playerId || String(seatSnap.data.roomId || '') !== code ||
      Number(uidSnap.data.schema) !== 2 || Number(seatSnap.data.schema) !== 2) {
    throw new HttpError(403, 'Firebase UID 與座位綁定不一致，拒絕停用其他人的座位。');
  }
  if (hasRoomPlayerId((roomSnap || {}).data || {}, playerId) &&
      isHumanPlayer((roomSnap || {}).data || {}, playerId, uid)) {
    throw new HttpError(409, '玩家仍在房間人類座位中，不能提前停用授權。');
  }
  const wasActive = seatSnap.data.active === true;
  const wasPending = Number(seatSnap.data.pendingUntil || 0) > 0;
  const activePlayerIds = orderActivePlayerIdsByRoom(room,
    (Array.isArray(root.activePlayerIds) ? root.activePlayerIds : []).filter(id => String(id) !== playerId));
  const activeBindings = Object.assign({}, root.activeBindings || {});
  delete activeBindings[playerId];
  const currentRoom = room;
  const reclaimable = currentRoom.status !== 'waiting' && currentRoom.status !== 'gameover' &&
    hasReclaimableBot(currentRoom, playerId);
  if (seatSnap.data.active !== true && uidSnap.data.active !== true &&
      Number(seatSnap.data.pendingUntil || 0) === 0 && Number(uidSnap.data.pendingUntil || 0) === 0 &&
      !activePlayerIds.includes(playerId) && !activeBindings[playerId]) {
    return { roomCode: code, playerId: playerId, deactivated: false, alreadyInactive: true };
  }
  const touchedAt = Date.now();
  await firestoreCommit(env, token, [
    patchWrite(env, roomDocPath(code), { updatedAt: touchedAt, lastActivityAt: touchedAt }, roomSnap.updateTime),
    patchWrite(env, rootDocPath(code), {
      activeSeats: Math.max(0, Number(root.activeSeats || 0) - (wasActive ? 1 : 0)),
      pendingSeats: Math.max(0, Number(root.pendingSeats || 0) - (wasPending ? 1 : 0)),
      activePlayerIds: activePlayerIds,
      activeBindings: activeBindings,
      activeUids: activeUidList(activeBindings)
    }, rootSnap.updateTime),
    patchWrite(env, seatDocPath(code, playerId, generation), Object.assign({}, seatSnap.data, {
      active: false, pendingUntil: 0, reclaimable: reclaimable,
      rejoinAllowed: currentRoom.status === 'waiting' || reclaimable
    }), seatSnap.updateTime),
    patchWrite(env, uidDocPath(code, uid, generation), Object.assign({}, uidSnap.data, {
      active: false, pendingUntil: 0
    }), uidSnap.updateTime)
  ]);
  return { roomCode: code, playerId: playerId, deactivated: true };
}

async function deactivateSeatWithRetry(env, token, uid, code) {
  return withConflictRetry(() => deactivateSeat(env, token, uid, code), 5);
}

async function deactivatePlayer(env, token, callerUid, code, targetPlayerId, allowReclaim) {
  if (!/^p_[A-Za-z0-9_-]{1,100}$/.test(targetPlayerId)) {
    throw new HttpError(400, '目標座位 ID 格式錯誤。');
  }
  const [roomSnap, rootSnap] = await Promise.all([
    firestoreGet(env, token, roomDocPath(code)),
    firestoreGet(env, token, rootDocPath(code))
  ]);
  if (!roomSnap || !rootSnap || Number(rootSnap.data.schema) !== 2) {
    throw new HttpError(404, '找不到新版房間授權。');
  }
  const room = roomSnap.data || {};
  const root = rootSnap.data || {};
  const generation = rootGeneration(root);
  if (String(root.hostUid || '') !== callerUid ||
      String(root.hostPlayerId || '') !== String(room.hostId || '')) {
    throw new HttpError(403, '只有目前可信房主可以停用其他玩家的座位。');
  }
const seatSnap = await firestoreGet(env, token, seatDocPath(code, targetPlayerId, generation));
  if (!seatSnap) return { roomCode: code, playerId: targetPlayerId, deactivated: false };
  const targetUid = String(seatSnap.data.authUid || '');
  const uidSnap = targetUid
    ? await firestoreGet(env, token, uidDocPath(code, targetUid, generation)) : null;
  if (!uidSnap || !generationMatches(seatSnap.data, generation) ||
      !generationMatches(uidSnap.data, generation) ||
      String(seatSnap.data.roomId || '') !== code ||
      String(seatSnap.data.playerId || '') !== targetPlayerId ||
      String(uidSnap.data.roomId || '') !== code ||
      String(uidSnap.data.playerId || '') !== targetPlayerId ||
      String(uidSnap.data.authUid || '') !== targetUid ||
      Number(seatSnap.data.schema) !== 2 || Number(uidSnap.data.schema) !== 2) {
    throw new HttpError(403, '目標座位與 UID 綁定不一致，拒絕停用。');
  }
  if (hasRoomPlayerId(room, targetPlayerId) && isHumanPlayer(room, targetPlayerId, targetUid)) {
    throw new HttpError(409, '目標玩家仍在房間真人名單中，不能停用。');
  }
  const lobby = Array.isArray(room.lobbyPlayers) ? room.lobbyPlayers : [];
  const replacement = lobby.find(player => player && player.isBot === true &&
    String(player.replacedHumanId || '') === targetPlayerId);
  // Whether the old UID can reclaim is derived from the trusted room roster;
  // a lagging client flag must not permanently lock the returning player out.
  const reclaimable = !!(replacement && replacement.reclaimable === true);
  const wasActive = seatSnap.data.active === true;
  const wasPending = Number(seatSnap.data.pendingUntil || 0) > 0;
  const activePlayerIds = orderActivePlayerIdsByRoom(room,
    (Array.isArray(root.activePlayerIds) ? root.activePlayerIds : []).filter(id => String(id) !== targetPlayerId));
  const activeBindings = Object.assign({}, root.activeBindings || {});
  delete activeBindings[targetPlayerId];
  const touchedAt = Date.now();
  await firestoreCommit(env, token, [
    patchWrite(env, roomDocPath(code), { updatedAt: touchedAt, lastActivityAt: touchedAt }, roomSnap.updateTime),
    patchWrite(env, rootDocPath(code), {
      activeSeats: Math.max(0, Number(root.activeSeats || 0) - (wasActive ? 1 : 0)),
      pendingSeats: Math.max(0, Number(root.pendingSeats || 0) - (wasPending ? 1 : 0)),
      activePlayerIds: activePlayerIds,
      activeBindings: activeBindings,
      activeUids: activeUidList(activeBindings)
    }, rootSnap.updateTime),
    patchWrite(env, seatDocPath(code, targetPlayerId, generation), Object.assign({}, seatSnap.data, {
      active: false, pendingUntil: 0, reclaimable: reclaimable,
      rejoinAllowed: reclaimable
    }), seatSnap.updateTime),
    patchWrite(env, uidDocPath(code, targetUid, generation), Object.assign({}, uidSnap.data, {
      active: false, pendingUntil: 0
    }), uidSnap.updateTime)
  ]);
  return { roomCode: code, playerId: targetPlayerId, deactivated: true, reclaimable: reclaimable };
}

async function deactivatePlayerWithRetry(env, token, callerUid, code, targetPlayerId, allowReclaim) {
  return withConflictRetry(() => deactivatePlayer(env, token, callerUid, code, targetPlayerId, allowReclaim), 5);
}


const ACTIVE_GAME_STATUSES=['playing','discussion','voting','person_voting'];
function cloneRoomData(room){return JSON.parse(JSON.stringify(room||{}));}

// Keep Worker room I/O byte-for-byte compatible with js/net.js packRoom().
// Full player/game state lives in _sealed; writing a plaintext "players" field
// is ignored by the client unpacker and can expose private game state.
const ROOM_PUBLIC_KEYS = [
 'roomId','gameId','status','mode','closed','rev','updatedAt','lastActivityAt',
 'forcedClosed','forceClosedAt','forceCloseReason','hostId','hostAuthUid',
 'playerAuth','currentRoundIdx','voteSealRound','personVoteSealGameId','playerIds','lobbyPlayers',
 'turnStartTime','spectators','voteProgress'
];
function xorRoomText(value,key){
 const input=String(value||''),salt=String(key||'');
 if(!salt||!input)return input;
 let output='';
 for(let i=0;i<input.length;i++)output+=String.fromCharCode(input.charCodeAt(i)^salt.charCodeAt(i%salt.length));
 return output;
}
function decodeRoomDocument(document){
 const raw=cloneRoomData(document);
 if(!raw._sealed)return raw;
 try{
  const binary=atob(String(raw._sealed));
  const bytes=new Uint8Array(binary.length);
  for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
  const encoded=new TextDecoder().decode(bytes);
  const json=xorRoomText(encoded,String(raw.roomId||'')+String(raw.gameId||'v9'));
  const secret=JSON.parse(json);
  const full=Object.assign({},secret);
  ROOM_PUBLIC_KEYS.forEach(key=>{if(raw[key]!==undefined)full[key]=raw[key];});
  if(!full.players&&Array.isArray(raw.lobbyPlayers))full.players=raw.lobbyPlayers;
  return full;
 }catch(error){
  throw new HttpError(409,'房間密封資料無法解碼，為避免破壞對局已停止座位操作。',false,'ROOM_SEALED_DATA_INVALID');
 }
}
function encodeRoomDocument(room){
 const full=cloneRoomData(room);
 const roster=Array.isArray(full.players)?full.players:[];
 // Public projections always derive from canonical physical-seat order;
 // preserve private players[] ordering for existing game semantics.
 const publicRoster=orderStartPlayersBySeat(roster);
 const seatIndexes=roster.map(player=>Number(player&&player.seatIndex));
 if(roster.length===8&&seatIndexes.every(index=>Number.isInteger(index)&&index>=0&&index<8)&&new Set(seatIndexes).size===8){
  full.seatBackup=cloneRoomData(roster);
 }
 const secret=Object.assign({},full);
 ROOM_PUBLIC_KEYS.forEach(key=>{delete secret[key];});
 delete secret.hostBeat;delete secret.humanActivityAt;delete secret.afkRescue;
 const salt=String(full.roomId||'')+String(full.gameId||'v9');
 const encoded=xorRoomText(JSON.stringify(secret),salt);
 const bytes=new TextEncoder().encode(encoded);
 let binary='';
 for(let i=0;i<bytes.length;i++)binary+=String.fromCharCode(bytes[i]);
 const packed={
  roomId:full.roomId,gameId:full.gameId,status:full.status,mode:full.mode,
  closed:!!full.closed,rev:full.rev||0,updatedAt:full.updatedAt||Date.now(),
  hostId:full.hostId,
  hostAuthUid:((publicRoster||[]).find(p=>p&&!p.isBot&&String(p.id)===String(full.hostId))||{}).authUid||'',
  playerAuth:publicRoster.filter(p=>p&&!p.isBot&&p.authUid).map(p=>({id:p.id,uid:p.authUid})),
  currentRoundIdx:full.currentRoundIdx||0,voteSealRound:Number(full.voteSealRound)||0,
  personVoteSealGameId:String(full.personVoteSealGameId||''),
  playerIds:publicRoster.map(p=>p&&p.id).filter(Boolean),
  turnStartTime:full.turnStartTime||Date.now(),spectators:full.spectators||[],
  voteProgress:full.voteProgress||null,
  lastActivityAt: Number(full.lastActivityAt) || 0,
  forcedClosed: full.forcedClosed === true,
  ...(full.forceClosedAt ? { forceClosedAt: full.forceClosedAt } : {}),
  ...(full.forceCloseReason ? { forceCloseReason: String(full.forceCloseReason) } : {}),
  lobbyPlayers:publicRoster.map(p=>({id:p.id,name:p.name,isBot:p.isBot===true,
   seatStatus:p.seatStatus||'active',
   seatIndex:p.seatIndex!==null&&p.seatIndex!==undefined&&Number.isInteger(Number(p.seatIndex))&&Number(p.seatIndex)>=0&&Number(p.seatIndex)<8?Number(p.seatIndex):null,
   replacedHumanId:p.replacedHumanId||'',reclaimable:p.reclaimable===true})),
  _sealed:btoa(binary)
 };
 return Object.fromEntries(Object.entries(packed).filter(([,value])=>value!==undefined));
}
function packRoomPatch(room){return encodeRoomDocument(room);}
function requireActiveGame(room,root,requestedGameId){
 const gameId=String(room&&room.gameId||'');
 if(!room||!root||Number(root.schema)!==2||!ACTIVE_GAME_STATUSES.includes(String(room.status||''))||
 !gameId||gameId!==String(requestedGameId||'')||String(root.gameId||'')!==gameId)
 throw new HttpError(409,'房間或對局已變更，請重新整理後再操作。',false,'ROOM_GAME_MISMATCH');
 return gameId;
}
async function loadActiveGame(env,token,code,requestedGameId){
 const [roomSnap,rootSnap]=await Promise.all([firestoreGet(env,token,roomDocPath(code)),firestoreGet(env,token,rootDocPath(code))]);
 if(!roomSnap||!rootSnap)throw new HttpError(404,'找不到房間或新版座位授權。',false,'ROOM_GAME_MISMATCH');
 const rawRoom=roomSnap.data||{},root=rootSnap.data||{};
 assertRoomJoinable(rawRoom,root);
 if(isRoomIdle(rawRoom,root,Date.now())){
  await forceCloseRoom(env,token,code,roomSnap,rootSnap,Date.now(),'idle-timeout');
  throw forceClosedError();
 }
 const room=decodeRoomDocument(rawRoom),gameId=requireActiveGame(room,root,requestedGameId);
 return {roomSnap,rootSnap,room,root,gameId,generation:rootGeneration(root)};
}
async function assertTrustedHost(env,token,uid,code,ctx){
 const root=ctx.root,room=ctx.room,hostPlayerId=String(room.hostId||'');
 if(!hostPlayerId||String(root.hostUid||'')!==uid||String(root.hostPlayerId||'')!==hostPlayerId)
 throw new HttpError(403,'只有目前可信房主可以管理空位。',false,'HOST_AUTHORITY_REQUIRED');
 const [hs,us]=await Promise.all([firestoreGet(env,token,seatDocPath(code,hostPlayerId,ctx.generation)),firestoreGet(env,token,uidDocPath(code,uid,ctx.generation))]);
 if(!hs||!us||!generationMatches(hs.data,ctx.generation)||!generationMatches(us.data,ctx.generation)||
 Number(hs.data.schema)!==2||Number(us.data.schema)!==2||hs.data.active!==true||us.data.active!==true||
 String(hs.data.roomId||'')!==code||String(hs.data.playerId||'')!==hostPlayerId||String(hs.data.authUid||'')!==uid||
 String(us.data.roomId||'')!==code||String(us.data.playerId||'')!==hostPlayerId||String(us.data.authUid||'')!==uid||
 !(Array.isArray(root.activePlayerIds)&&root.activePlayerIds.map(String).includes(hostPlayerId))||
 !root.activeBindings||String(root.activeBindings[hostPlayerId]||'')!==uid||!isHumanPlayer(room,hostPlayerId,uid))
 throw new HttpError(403,'目前帳號沒有有效的房主真人座位授權。',false,'HOST_AUTHORITY_REQUIRED');
 return {hostPlayerId};
}
function remapIdentityReferences(value,oldId,newId,parentKey){
 if(!value||typeof value!=='object')return value;
 const scalar=new Set(['playerId','speakerId','sourcePlayerId','targetId','callSuspectId','fangTargetId','ambushTargetId','nextPlayerId','voterId','ownerId','from','to','actorId','focusTargetId','focusPlayerId','humanId','replacedHumanId','firstSpeakerId']);
 const arrays=new Set(['asked','targetIds','candidateIds','sourcePlayerIds','speakerIds','ambushIds']);
 if(Array.isArray(value)){for(let i=0;i<value.length;i++){if(arrays.has(parentKey)&&String(value[i])===String(oldId))value[i]=newId;else remapIdentityReferences(value[i],oldId,newId,parentKey);}return value;}
 Object.keys(value).forEach(key=>{if(key===String(oldId)){value[newId]=value[key];delete value[key];return;}const item=value[key];
 if(scalar.has(key)&&item!=null&&String(item)===String(oldId))value[key]=newId;
 else if(arrays.has(key)&&Array.isArray(item))value[key]=item.map(v=>String(v)===String(oldId)?newId:v);
 else remapIdentityReferences(item,oldId,newId,key);});
 return value;
}
function migratePlayerIdInRoom(room,oldId,newId){
 if(!oldId||!newId||oldId===newId)return;
 if(!room.seatTakeoverAudit)room.seatTakeoverAudit=[];
 if(room.hostId===oldId)room.hostId=newId;
 if(room.currentTurnPlayerId===oldId)room.currentTurnPlayerId=newId;
 if(room.currentSpeakerId===oldId)room.currentSpeakerId=newId;
 (room.rounds||[]).forEach(rd=>{
  const pi=(rd.passOrder||[]).indexOf(oldId);if(pi>=0)rd.passOrder[pi]=newId;
  if(rd.turnLogs&&rd.turnLogs[oldId]){rd.turnLogs[newId]=rd.turnLogs[oldId];delete rd.turnLogs[oldId];}
  Object.values(rd.turnLogs||{}).forEach(l=>{if(!l)return;if(l.fangTargetId===oldId)l.fangTargetId=newId;if(l.ambushTargetId===oldId)l.ambushTargetId=newId;
   if(Array.isArray(l.ambushIds)){const i=l.ambushIds.indexOf(oldId);if(i>=0)l.ambushIds[i]=newId;}if(l.nextPlayerId===oldId)l.nextPlayerId=newId;});
  const si=(rd.speechOrder||[]).indexOf(oldId);if(si>=0)rd.speechOrder[si]=newId;
  (rd.voiceTranscripts||[]).forEach(m=>{if(String(m.playerId)===String(oldId)){if(m.actorNameAtTime==null)m.actorNameAtTime=m.speakerName||'';if(m.actorIsBotAtTime==null)m.actorIsBotAtTime=m.source!=='voice'&&m.source!=='human';m.playerId=newId;}});
  (rd.speeches||[]).forEach(sp=>{if(sp.playerId===oldId){if(sp.actorNameAtTime==null)sp.actorNameAtTime=sp.speakerName||'';if(sp.actorIsBotAtTime==null)sp.actorIsBotAtTime=sp.source!=='human';
   if(sp.actorSourceAtTime==null)sp.actorSourceAtTime=sp.source||(sp.actorIsBotAtTime?'bot':'human');if(sp.actorColorAtTime==null)sp.actorColorAtTime=sp.colorId||null;sp.playerId=newId;}if(sp.p)remapIdentityReferences(sp.p,oldId,newId,'');});
  if(rd.votes&&rd.votes[oldId]!==undefined){rd.votes[newId]=rd.votes[oldId];delete rd.votes[oldId];}
  if(rd.voteResults&&rd.voteResults.chips)Object.values(rd.voteResults.chips).forEach(a=>(a||[]).forEach(c=>{if(c.voterId===oldId)c.voterId=newId;}));
  if(rd.voteAudit&&rd.voteAudit[oldId]!==undefined){rd.voteAudit[newId]=rd.voteAudit[oldId];delete rd.voteAudit[oldId];}
  if(rd.voteAudit)remapIdentityReferences(rd.voteAudit,oldId,newId,'');
  if(rd.mind){if(rd.mind[oldId]){rd.mind[newId]=rd.mind[oldId];delete rd.mind[oldId];}remapIdentityReferences(rd.mind,oldId,newId,'');}
 });
 if(room.personVotes){if(room.personVotes[oldId]){room.personVotes[newId]=room.personVotes[oldId];delete room.personVotes[oldId];}
  Object.entries(room.personVotes).forEach(([k,v])=>{if(v===oldId)room.personVotes[k]=newId;});}
}
function normalizePlayerId(v){const id=String(v||'');if(!/^p_[A-Za-z0-9_-]{1,100}$/.test(id))throw new HttpError(400,'申請玩家 ID 格式錯誤。',false,'INVALID_PLAYER_ID');return id;}
function roomVacancy(room,id){return(Array.isArray(room&&room.players)?room.players:[]).find(p=>p&&String(p.id||'')===String(id||''))||null;}
function ensureRootVacancyMap(root){return root.vacantSeats&&typeof root.vacantSeats==='object'&&!Array.isArray(root.vacantSeats)?Object.assign({},root.vacantSeats):{};}
async function releaseSeat(env,token,callerUid,code,targetId,requestedGameId){
 if(!/^p_[A-Za-z0-9_-]{1,100}$/.test(String(targetId||'')))throw new HttpError(400,'目標座位 ID 格式錯誤。',false,'INVALID_PLAYER_ID');
 const ctx=await loadActiveGame(env,token,code,requestedGameId),host=await assertTrustedHost(env,token,callerUid,code,ctx);
 if(targetId===host.hostPlayerId)throw new HttpError(409,'房主不能釋出自己的座位。',false,'SEAT_NOT_VACANT');
 const currentPlayer=roomVacancy(ctx.room,targetId);
 const backupPlayer=(Array.isArray(ctx.room.seatBackup)?ctx.room.seatBackup:[]).find(p=>p&&String(p.id||'')===String(targetId));
 const player=currentPlayer||backupPlayer,status=String(player&&player.seatStatus||'active');
 const allowedStatus=currentPlayer?['active','away'].includes(status):['active','away','vacant'].includes(status);
 if(!player||player.isBot===true||!allowedStatus)throw new HttpError(409,'目標座位不是可釋出的真人座位，或沒有可復原的安全快照。',false,'SEAT_NOT_VACANT');
 if(!currentPlayer){
  const backupIndex=Number(player.seatIndex);
  if(!Number.isInteger(backupIndex)||backupIndex<0||backupIndex>7||
     (ctx.room.players||[]).some(p=>p&&Number(p.seatIndex)===backupIndex))
   throw new HttpError(409,'遺失座位的備份索引與目前名單衝突，拒絕覆寫其他玩家。',false,'SEAT_NOT_VACANT');
 }
 if(!currentPlayer&&status==='vacant'){
  const vacancy=ensureRootVacancyMap(ctx.root)[targetId];
  const oldUid=String(vacancy&&vacancy.oldUid||'');
  const ids=Array.isArray(ctx.root.activePlayerIds)?ctx.root.activePlayerIds.map(String):[];
  const bindings=ctx.root.activeBindings||{};
  if(!vacancy||String(vacancy.gameId||'')!==ctx.gameId||ids.includes(targetId)||bindings[targetId])
   throw new HttpError(409,'空位備份與可信授權紀錄不一致，拒絕復原。',false,'SEAT_NOT_VACANT');
  if(oldUid){
   const [oldSeat,oldUidSnap]=await Promise.all([
    firestoreGet(env,token,seatDocPath(code,targetId,ctx.generation)),
    firestoreGet(env,token,uidDocPath(code,oldUid,ctx.generation))
   ]);
   if(!oldSeat||!oldUidSnap||!generationMatches(oldSeat.data,ctx.generation)||!generationMatches(oldUidSnap.data,ctx.generation)||
      oldSeat.data.active===true||oldUidSnap.data.active===true||
      String(oldSeat.data.authUid||'')!==oldUid||String(oldUidSnap.data.authUid||'')!==oldUid)
    throw new HttpError(409,'已釋出空位的舊 UID 授權尚未撤銷，拒絕復原。',false,'SEAT_NOT_VACANT');
  }
  const restoredRoom=cloneRoomData(ctx.room),restoredPlayer=cloneRoomData(backupPlayer),now=Date.now();
  restoredPlayer.seatStatus='vacant';restoredPlayer.authUid='';
  restoredRoom.players.push(restoredPlayer);
  restoredRoom.players.sort((a,b)=>Number(a&&a.seatIndex)-Number(b&&b.seatIndex));
  restoredRoom.updatedAt=now;restoredRoom.rev=Math.max(0,Number(restoredRoom.rev||0))+1;
  await firestoreCommit(env,token,[patchWrite(env,roomDocPath(code),packRoomPatch(restoredRoom),ctx.roomSnap.updateTime)]);
  return {roomCode:code,playerId:targetId,seatIndex:Number(backupPlayer.seatIndex),status:'vacant',restored:true};
 }
 const ss=await firestoreGet(env,token,seatDocPath(code,targetId,ctx.generation)),oldUid=String(ss&&ss.data&&ss.data.authUid||'');
 const us=oldUid?await firestoreGet(env,token,uidDocPath(code,oldUid,ctx.generation)):null;
 // The Seat/UID documents and trusted Root are authoritative. Legacy player
 // snapshots may not contain authUid, so do not use that optional field as a
 // recovery gate; the restored row is immediately cleared and revoked below.
 const ids=Array.isArray(ctx.root.activePlayerIds)?ctx.root.activePlayerIds.map(String):[],bindings=Object.assign({},ctx.root.activeBindings||{});
 if(!ss||!us||!generationMatches(ss.data,ctx.generation)||!generationMatches(us.data,ctx.generation)||Number(ss.data.schema)!==2||Number(us.data.schema)!==2||
 String(ss.data.roomId||'')!==code||String(ss.data.playerId||'')!==targetId||String(ss.data.authUid||'')!==oldUid||
 String(us.data.roomId||'')!==code||String(us.data.playerId||'')!==targetId||String(us.data.authUid||'')!==oldUid||
 ss.data.active!==true||us.data.active!==true||!ids.includes(targetId)||String(bindings[targetId]||'')!==oldUid)
 throw new HttpError(409,'目標座位的可信 UID 授權已變更，拒絕釋出。',false,'SEAT_NOT_VACANT');
 const now=Date.now(),room=cloneRoomData(ctx.room);
 let target=roomVacancy(room,targetId);
 if(!target){
  target=cloneRoomData(backupPlayer);
  room.players.push(target);
  room.players.sort((a,b)=>Number(a&&a.seatIndex)-Number(b&&b.seatIndex));
 }
 const oldName=String(target.name||'玩家');
 target.seatStatus='vacant';target.vacatedPlayerId=targetId;target.vacatedPlayerName=oldName;target.vacatedAt=now;target.authUid='';delete target.seatTakenAt;
 room.playerAuth=(Array.isArray(room.playerAuth)?room.playerAuth:[]).filter(r=>r&&String(r.id||'')!==targetId);
 const requests=Object.assign({},room.seatTakeoverRequests||{});delete requests[targetId];room.seatTakeoverRequests=requests;room.updatedAt=now;room.rev=Math.max(0,Number(room.rev||0))+1;
 const vacancies=ensureRootVacancyMap(ctx.root);if(vacancies[targetId])throw new HttpError(409,'這個座位已經釋出。',false,'SEAT_NOT_VACANT');
 vacancies[targetId]={seatId:targetId,oldPlayerId:targetId,oldPlayerName:oldName,oldUid,seatIndex:Number.isInteger(Number(target.seatIndex))?Number(target.seatIndex):-1,gameId:ctx.gameId,vacatedAt:now};
 delete bindings[targetId];
 await firestoreCommit(env,token,[
  patchWrite(env,roomDocPath(code),packRoomPatch(room),ctx.roomSnap.updateTime),
  patchWrite(env,rootDocPath(code),{vacantSeats:vacancies,activeSeats:Math.max(0,Number(ctx.root.activeSeats||0)-1),activePlayerIds:orderActivePlayerIdsByRoom(room,ids.filter(id=>id!==targetId)),activeBindings:bindings,activeUids:activeUidList(bindings)},ctx.rootSnap.updateTime),
  patchWrite(env,seatDocPath(code,targetId,ctx.generation),Object.assign({},ss.data,{active:false,pendingUntil:0,rejoinAllowed:false,reclaimable:false,revokedByHost:true,vacatedAt:now}),ss.updateTime),
  patchWrite(env,uidDocPath(code,oldUid,ctx.generation),Object.assign({},us.data,{active:false,pendingUntil:0,revokedByHost:true,vacatedAt:now}),us.updateTime)
 ]);
 return {roomCode:code,playerId:targetId,seatIndex:vacancies[targetId].seatIndex,status:'vacant'};
}
async function releaseSeatWithRetry(env,token,uid,code,pid,gid){return withConflictRetry(()=>releaseSeat(env,token,uid,code,pid,gid),5);}
function removeSpectatorPresenceForUid(spectators, uid, playerId, seatId, observerId, legacyObserverId) {
 const trustedUid=String(uid||''),ids=new Set([String(playerId||''),String(seatId||''),String(observerId||''),String(legacyObserverId||'')].filter(Boolean));
 return (Array.isArray(spectators)?spectators:[]).filter(sp=>sp&&String(sp.uid||'')!==trustedUid&&!ids.has(String(sp.id||'')));
}
function stableApplicantPlayerId(uid) {
 const value=String(uid||'');
 let h1=2166136261,h2=0x9e3779b9;
 for(let i=0;i<value.length;i++){const c=value.charCodeAt(i);h1=Math.imul(h1^c,16777619);h2=Math.imul(h2^c,2246822519);}
 return 'p_'+(h1>>>0).toString(36)+(h2>>>0).toString(36);
}
async function requestSeatTakeover(env,token,uid,code,seatId,playerId,displayName,requestedGameId,observerId,legacyObserverId){
 if(!/^[A-Za-z0-9_-]{1,120}$/.test(String(seatId||'')))throw new HttpError(400,'空位 ID 格式錯誤。',false,'INVALID_PLAYER_ID');
 const ctx=await loadActiveGame(env,token,code,requestedGameId),room=ctx.room,root=ctx.root,seat=roomVacancy(room,seatId);
 if(!seat||seat.seatStatus!=='vacant'||seat.isBot===true)throw new HttpError(409,'這個座位不是空位；暫離座位不能申請接手。',false,'SEAT_NOT_VACANT');
 if(String(root.hostPlayerId||'')===String(seatId))throw new HttpError(409,'房主座位不可透過空位申請接手。',false,'SEAT_NOT_VACANT');
 const uidPath=uidDocPath(code,uid,ctx.generation),priorUid=await firestoreGet(env,token,uidPath);
 const priorId=String(priorUid&&priorUid.data&&priorUid.data.playerId||'');
 const newId=/^p_[A-Za-z0-9_-]{1,100}$/.test(priorId)?priorId:stableApplicantPlayerId(uid);
 const now=Date.now(),cooldowns=root.takeoverCooldowns&&typeof root.takeoverCooldowns==='object'?root.takeoverCooldowns:{},until=Number(cooldowns[uid]||0);
 if(until>now)throw new HttpError(429,'你剛才的接手申請遭拒，請等待冷卻結束。',false,'TAKEOVER_COOLDOWN',until-now);
 let vacancies=ensureRootVacancyMap(root),vacancy=vacancies[seatId];
 if(!vacancy){
  if(seat.legacyBotVacancy!==true)throw new HttpError(409,'找不到可信的空位釋出紀錄。',false,'SEAT_NOT_VACANT');
  const legacy=await firestoreGet(env,token,seatDocPath(code,seatId,ctx.generation)),legacyUid=String(legacy&&legacy.data&&legacy.data.authUid||'');
  const legacyUidSnap=legacyUid?await firestoreGet(env,token,uidDocPath(code,legacyUid,ctx.generation)):null;
  const activeIds=Array.isArray(root.activePlayerIds)?root.activePlayerIds.map(String):[];
  if(activeIds.includes(String(seatId))||(root.activeBindings&&root.activeBindings[seatId])||(legacy&&legacy.data.active===true)||(legacyUidSnap&&legacyUidSnap.data.active===true))
   throw new HttpError(409,'舊電腦座位仍有有效真人授權，拒絕建立空位。',false,'SEAT_NOT_VACANT');
  if(legacy&&(!generationMatches(legacy.data,ctx.generation)||Number(legacy.data.schema)!==2||
    String(legacy.data.playerId||'')!==String(seatId)||String(legacy.data.roomId||'')!==code))
   throw new HttpError(409,'舊座位授權資料不一致，拒絕接手。',false,'SEAT_NOT_VACANT');
  vacancy={seatId:String(seatId),oldPlayerId:String(seat.vacatedPlayerId||seatId),oldPlayerName:String(seat.vacatedPlayerName||seat.name||'空位'),oldUid:legacyUid,
   seatIndex:Number.isInteger(Number(seat.seatIndex))?Number(seat.seatIndex):-1,gameId:ctx.gameId,vacatedAt:Number(seat.vacatedAt||now),legacyBotVacancy:true};
 }
 if(String(vacancy.gameId||ctx.gameId)!==ctx.gameId)throw new HttpError(409,'空位屬於不同對局，請重新整理。',false,'ROOM_GAME_MISMATCH');
 if(vacancy.pendingRequest&&vacancy.pendingRequest.requestId)throw new HttpError(409,'已有其他玩家申請這個空位，請等待房主處理。',false,'SEAT_REQUEST_PENDING');
 const name=String(displayName||'').trim().normalize('NFKC').slice(0,40)||'玩家';
 const requestId=crypto.randomUUID(),request={requestId,uid,playerId:newId,observerId:String(observerId||''),legacyObserverId:String(legacyObserverId||''),displayName:name,createdAt:now};
 vacancy=Object.assign({},vacancy,{pendingRequest:request});vacancies[seatId]=vacancy;
 const next=Object.assign({},room.seatTakeoverRequests||{},{[seatId]:{requestId,playerId:newId,displayName:name,createdAt:now}});
 room.seatTakeoverRequests=next;
 const decisions=Object.assign({},room.seatTakeoverDecisions||{});delete decisions[newId];room.seatTakeoverDecisions=decisions;
 room.updatedAt=now;room.rev=Math.max(0,Number(room.rev||0))+1;
 await firestoreCommit(env,token,[patchWrite(env,rootDocPath(code),{vacantSeats:vacancies},ctx.rootSnap.updateTime),patchWrite(env,roomDocPath(code),packRoomPatch(room),ctx.roomSnap.updateTime)]);
 return {roomCode:code,requestId,playerId:newId,seatId:String(seatId),seatIndex:Number(vacancy.seatIndex),status:'pending'};
}
async function requestSeatTakeoverWithRetry(env,token,uid,code,seatId,pid,name,gid,observerId,legacyObserverId){return withConflictRetry(()=>requestSeatTakeover(env,token,uid,code,seatId,pid,name,gid,observerId,legacyObserverId),5);}
async function approveSeatTakeover(env,token,callerUid,code,seatId,requestId,requestedGameId){
 if(!/^[A-Za-z0-9_-]{1,120}$/.test(String(seatId||''))||!String(requestId||'').trim())throw new HttpError(400,'空位或申請識別碼格式錯誤。',false,'INVALID_REQUEST');
 const ctx=await loadActiveGame(env,token,code,requestedGameId);await assertTrustedHost(env,token,callerUid,code,ctx);
 const vacancy=ensureRootVacancyMap(ctx.root)[seatId],request=vacancy&&vacancy.pendingRequest;
 if(!request||String(request.requestId||'')!==String(requestId))throw new HttpError(409,'申請已失效或已由其他操作處理。',false,'REQUEST_EXPIRED');
 const oldId=String(vacancy.oldPlayerId||seatId),newId=normalizePlayerId(request.playerId),applicantUid=String(request.uid||''),name=String(request.displayName||'玩家').trim().normalize('NFKC').slice(0,40)||'玩家';
 if(!applicantUid||String(ctx.root.hostPlayerId||'')===seatId||Object.entries(ctx.root.activeBindings||{}).some(([boundSeat,boundUid])=>String(boundUid||'')===applicantUid&&String(boundSeat)!==seatId))
  throw new HttpError(409,'申請者身分或空位狀態已變更。',false,'REQUEST_EXPIRED');
 const target=roomVacancy(ctx.room,seatId);
 if(!target||target.seatStatus!=='vacant'||target.isBot===true)throw new HttpError(409,'這個座位已不再是空位。',false,'SEAT_NOT_VACANT');
 if((ctx.room.players||[]).some(p=>p&&String(p.id||'')===newId&&String(p.id||'')!==seatId))throw new HttpError(409,'申請者玩家 ID 已經被使用。',false,'REQUEST_EXPIRED');
 const oldUid=String(vacancy.oldUid||'');
 const [newUid,newSeat,oldSeat,oldUidSnap]=await Promise.all([
  firestoreGet(env,token,uidDocPath(code,applicantUid,ctx.generation)),firestoreGet(env,token,seatDocPath(code,newId,ctx.generation)),
  oldUid?firestoreGet(env,token,seatDocPath(code,oldId,ctx.generation)):Promise.resolve(null),
  oldUid?firestoreGet(env,token,uidDocPath(code,oldUid,ctx.generation)):Promise.resolve(null)]);
 if(newUid&&(Number(newUid.data.schema)!==2||!generationMatches(newUid.data,ctx.generation)||
  String(newUid.data.roomId||'')!==code||String(newUid.data.authUid||'')!==applicantUid||
  String(newUid.data.playerId||'')!==newId))
  throw new HttpError(409,'申請者既有 UID 綁定與本次座位不一致，拒絕覆寫。',false,'REQUEST_EXPIRED');
 if(newUid&&newUid.data.active===true)
  throw new HttpError(409,'申請者目前仍有有效座位，不能同時取得第二個座位。',false,'REQUEST_EXPIRED');
 if(newSeat&&(Number(newSeat.data.schema)!==2||!generationMatches(newSeat.data,ctx.generation)||
  String(newSeat.data.roomId||'')!==code||String(newSeat.data.playerId||'')!==newId||
  String(newSeat.data.authUid||'')!==applicantUid||newSeat.data.active===true))
  throw new HttpError(409,'申請者玩家 ID 已由其他有效身分占用或綁定資料不一致。',false,'REQUEST_EXPIRED');
 if(oldUid&&(!oldSeat||!oldUidSnap||!generationMatches(oldSeat.data,ctx.generation)||!generationMatches(oldUidSnap.data,ctx.generation)||Number(oldSeat.data.schema)!==2||Number(oldUidSnap.data.schema)!==2||
  String(oldSeat.data.roomId||'')!==code||String(oldSeat.data.playerId||'')!==oldId||String(oldSeat.data.authUid||'')!==oldUid||
  String(oldUidSnap.data.roomId||'')!==code||String(oldUidSnap.data.playerId||'')!==oldId||String(oldUidSnap.data.authUid||'')!==oldUid||
  oldSeat.data.active===true||oldUidSnap.data.active===true))throw new HttpError(409,'原座位的舊 UID 授權狀態不一致，拒絕接手。',false,'REQUEST_EXPIRED');
 if(String(ctx.root.hostPlayerId||'')===oldId)throw new HttpError(409,'房主座位必須先完成房主移交，不能直接接手。',false,'SEAT_NOT_VACANT');
 const now=Date.now(),room=cloneRoomData(ctx.room),player=roomVacancy(room,seatId);
 player.id=newId;player.name=name;player.authUid=applicantUid;player.seatStatus='active';player.seatTakenAt=now;
 delete player.vacatedPlayerId;delete player.vacatedPlayerName;delete player.vacatedAt;delete player.legacyBotVacancy;
 migratePlayerIdInRoom(room,seatId,newId);
 room.playerAuth=(Array.isArray(room.playerAuth)?room.playerAuth:[]).filter(r=>r&&String(r.id||'')!==seatId&&String(r.id||'')!==newId&&String(r.uid||'')!==applicantUid);
 room.playerAuth.push({id:newId,uid:applicantUid});
 const publicIds=Array.isArray(room.playerIds)?room.playerIds.map(String):
  (Array.isArray(room.players)?room.players.filter(Boolean).map(player=>String(player.id||'')).filter(Boolean):[]);
 room.playerIds=publicIds.filter(id=>id!==seatId&&id!==newId);room.playerIds.push(newId);
 if(Array.isArray(room.humanPlayerIds)){
  room.humanPlayerIds=room.humanPlayerIds.map(String).filter(id=>id!==seatId&&id!==newId);
  room.humanPlayerIds.push(newId);
 }
 room.spectators=removeSpectatorPresenceForUid(room.spectators,applicantUid,newId,seatId,request.observerId,request.legacyObserverId);
 const requests=Object.assign({},room.seatTakeoverRequests||{});delete requests[seatId];room.seatTakeoverRequests=requests;
 const decisions=Object.assign({},room.seatTakeoverDecisions||{});
 decisions[newId]={requestId:String(request.requestId),seatId:String(seatId),status:'approved',decidedAt:now,retryAfterAt:0};
 const decisionKeys=Object.keys(decisions);if(decisionKeys.length>40)decisionKeys.slice(0,decisionKeys.length-40).forEach(key=>delete decisions[key]);
 room.seatTakeoverDecisions=decisions;
 const pubCooldowns=Object.assign({},room.seatTakeoverCooldowns||{});delete pubCooldowns[newId];room.seatTakeoverCooldowns=pubCooldowns;
 if(!Array.isArray(room.seatTakeoverAudit))room.seatTakeoverAudit=[];
 room.seatTakeoverAudit.push({action:'approved',oldPlayerId:seatId,playerId:newId,displayName:name,at:now});
 if(room.seatTakeoverAudit.length>40)room.seatTakeoverAudit.splice(0,room.seatTakeoverAudit.length-40);
 room.updatedAt=now;room.rev=Math.max(0,Number(room.rev||0))+1;
 const vacancies=ensureRootVacancyMap(ctx.root);delete vacancies[seatId];
 const ids=orderActivePlayerIdsByRoom(room,[...(Array.isArray(ctx.root.activePlayerIds)?ctx.root.activePlayerIds:[]).map(String).filter(id=>id!==seatId&&id!==newId),newId]);
 const bindings=Object.assign({},ctx.root.activeBindings||{});delete bindings[seatId];delete bindings[newId];bindings[newId]=applicantUid;
 const cooldowns=Object.assign({},ctx.root.takeoverCooldowns||{});delete cooldowns[applicantUid];
 const seatData={roomId:code,playerId:newId,authUid:applicantUid,active:true,pendingUntil:0,rejoinAllowed:false,schema:2};if(ctx.generation)seatData.generation=ctx.generation;
 const writes=[patchWrite(env,roomDocPath(code),packRoomPatch(room),ctx.roomSnap.updateTime),
  patchWrite(env,rootDocPath(code),{vacantSeats:vacancies,activeSeats:Math.max(0,Number(ctx.root.activeSeats||0)+1),activePlayerIds:ids,activeBindings:bindings,activeUids:activeUidList(bindings),takeoverCooldowns:cooldowns},ctx.rootSnap.updateTime)];
 if(newSeat)writes.push(patchWrite(env,seatDocPath(code,newId,ctx.generation),seatData,newSeat.updateTime));
 else writes.push(createWrite(env,seatDocPath(code,newId,ctx.generation),seatData));
 if(newUid)writes.push(patchWrite(env,uidDocPath(code,applicantUid,ctx.generation),Object.assign({},seatData),newUid.updateTime));
 else writes.push(createWrite(env,uidDocPath(code,applicantUid,ctx.generation),Object.assign({},seatData)));
 if(oldSeat&&!(oldUid===applicantUid&&oldId===newId))writes.push(deleteWrite(env,seatDocPath(code,oldId,ctx.generation),oldSeat.updateTime));
 if(oldUidSnap&&oldUid!==applicantUid)writes.push(patchWrite(env,uidDocPath(code,oldUid,ctx.generation),Object.assign({},oldUidSnap.data,{active:false,pendingUntil:0,revokedByTakeover:true,transferredTo:newId}),oldUidSnap.updateTime));
 await firestoreCommit(env,token,writes);
 return {roomCode:code,playerId:newId,previousPlayerId:seatId,seatIndex:Number(player.seatIndex),status:'active',seatTakenAt:now};
}
async function approveSeatTakeoverWithRetry(env,token,uid,code,seatId,rid,gid){return withConflictRetry(()=>approveSeatTakeover(env,token,uid,code,seatId,rid,gid),5);}
async function rejectSeatTakeover(env,token,callerUid,code,seatId,requestId,requestedGameId){
 if(!/^[A-Za-z0-9_-]{1,120}$/.test(String(seatId||''))||!String(requestId||'').trim())throw new HttpError(400,'空位或申請識別碼格式錯誤。',false,'INVALID_REQUEST');
 const ctx=await loadActiveGame(env,token,code,requestedGameId);await assertTrustedHost(env,token,callerUid,code,ctx);
 const vacancies=ensureRootVacancyMap(ctx.root),vacancy=vacancies[seatId],request=vacancy&&vacancy.pendingRequest;
 if(!request||String(request.requestId||'')!==String(requestId))throw new HttpError(409,'申請已失效或已由其他操作處理。',false,'REQUEST_EXPIRED');
 const now=Date.now(),retryAfter=now+30000;delete vacancy.pendingRequest;vacancies[seatId]=vacancy;
 const cooldowns=Object.assign({},ctx.root.takeoverCooldowns||{});cooldowns[String(request.uid)]=retryAfter;
 const room=cloneRoomData(ctx.room),requests=Object.assign({},room.seatTakeoverRequests||{});
 if(requests[seatId]&&String(requests[seatId].requestId||'')!==String(requestId))throw new HttpError(409,'公開申請狀態已變更，請重新整理。',false,'REQUEST_EXPIRED');
 delete requests[seatId];room.seatTakeoverRequests=requests;
 const pub=Object.assign({},room.seatTakeoverCooldowns||{});pub[String(request.playerId)]=retryAfter;room.seatTakeoverCooldowns=pub;
 const decisions=Object.assign({},room.seatTakeoverDecisions||{});
 decisions[String(request.playerId)]={requestId:String(request.requestId),seatId:String(seatId),
  status:'rejected',decidedAt:now,retryAfterAt:retryAfter};
 const decisionKeys=Object.keys(decisions);if(decisionKeys.length>40)decisionKeys.slice(0,decisionKeys.length-40).forEach(key=>delete decisions[key]);
 room.seatTakeoverDecisions=decisions;
 room.updatedAt=now;room.rev=Math.max(0,Number(room.rev||0))+1;
 await firestoreCommit(env,token,[patchWrite(env,rootDocPath(code),{vacantSeats:vacancies,takeoverCooldowns:cooldowns},ctx.rootSnap.updateTime),
  patchWrite(env,roomDocPath(code),packRoomPatch(room),ctx.roomSnap.updateTime)]);
 return {roomCode:code,seatId:String(seatId),playerId:String(request.playerId),status:'vacant',retryAfter,cooldownMs:30000};
}
async function rejectSeatTakeoverWithRetry(env,token,uid,code,seatId,rid,gid){return withConflictRetry(()=>rejectSeatTakeover(env,token,uid,code,seatId,rid,gid),5);}
async function heartbeat(env, token, uid, code) {
  const [roomSnap, rootSnap] = await Promise.all([
    firestoreGet(env, token, roomDocPath(code)),
    firestoreGet(env, token, rootDocPath(code))
  ]);
  if (!roomSnap || !rootSnap) throw new HttpError(404, '找不到房間授權。');
  const root = rootSnap.data || {};
  assertRoomJoinable(roomSnap.data || {}, root);
  const generation = rootGeneration(root);
  const uidSnap = await firestoreGet(env, token, uidDocPath(code, uid, generation));
  if (!uidSnap || !generationMatches(uidSnap.data, generation)) {
    throw new HttpError(404, '找不到房間授權。');
  }
  const playerId = String(uidSnap.data.playerId || '');
  const seatSnap = await firestoreGet(env, token, seatDocPath(code, playerId, generation));
  if (isRoomIdle(roomSnap.data || {}, root, Date.now())) {
    await forceCloseRoom(env, token, code, roomSnap, rootSnap, Date.now(), 'idle-timeout');
    throw forceClosedError();
  }
  const room = decodeRoomDocument(roomSnap.data || {});
  const hostPlayer = (room.players || []).find(player => player && String(player.id || '') === playerId);
  if (String(root.hostUid) !== uid || String(root.hostPlayerId) !== playerId ||
      String((roomSnap.data || {}).hostId || '') !== playerId ||
      !seatSnap || !generationMatches(seatSnap.data, generation) ||
      String(seatSnap.data.roomId || '') !== code ||
      String(seatSnap.data.playerId || '') !== playerId ||
      String(seatSnap.data.authUid || '') !== uid ||
      String(uidSnap.data.roomId || '') !== code ||
      String(uidSnap.data.playerId || '') !== playerId ||
      String(uidSnap.data.authUid || '') !== uid ||
      seatSnap.data.active !== true || uidSnap.data.active !== true ||
      !Array.isArray(root.activePlayerIds) || !root.activePlayerIds.map(String).includes(playerId) ||
      !root.activeBindings || String(root.activeBindings[playerId] || '') !== uid ||
      !hostPlayer || hostPlayer.isBot === true || String(hostPlayer.seatStatus || 'active') !== 'active') {
    throw new HttpError(403, '目前帳號不是有效的可信房間協調者。');
  }
  await firestoreCommit(env, token, [
    patchWrite(env, rootDocPath(code), {
      heartbeatAt: timestampNow(), lastActivityAt: Date.now(), reservationExpiresAt: 0,
      reservationUid: '', reservationPlayerId: ''
    }, rootSnap.updateTime),
    patchWrite(env, roomDocPath(code), {
      lastActivityAt: Date.now(), updatedAt: Date.now()
    }, roomSnap.updateTime)
  ]);
  return { roomCode: code, heartbeat: true };
}

async function transferAuthority(env, token, uid, code, newHostPlayerId) {
  if (!/^p_[A-Za-z0-9_-]{1,100}$/.test(newHostPlayerId)) throw new HttpError(400, '新房主座位 ID 格式錯誤。');
  const [roomSnap, rootSnap] = await Promise.all([firestoreGet(env, token, roomDocPath(code)), firestoreGet(env, token, rootDocPath(code))]);
  if (!roomSnap || !rootSnap) throw new HttpError(404, '找不到房間授權。');
  const room = decodeRoomDocument(roomSnap.data || {}), root = rootSnap.data || {};
  const generation = rootGeneration(root);
  if (Number(root.schema) !== 2 || String(root.gameId || '') !== String(room.gameId || ''))
    throw new HttpError(409, '房間與可信授權版本不一致，拒絕移交。', false, 'HOST_AUTHORITY_MISMATCH');
  const target = (room.players || []).find(p => p && !p.isBot && String(p.id || '') === newHostPlayerId && String(p.seatStatus || 'active') === 'active');
  if (!target) throw new HttpError(403, '新房主不是目前有效的真人座位。');
  const targetSeat = await firestoreGet(env, token, seatDocPath(code, newHostPlayerId, generation));
  if (!targetSeat || !generationMatches(targetSeat.data, generation) || targetSeat.data.active !== true ||
      String(targetSeat.data.roomId || '') !== code || String(targetSeat.data.playerId || '') !== newHostPlayerId)
    throw new HttpError(403, '新房主沒有有效的人類座位綁定。');
  const targetUid = String(targetSeat.data.authUid || '');
  const publicUid = String(target.authUid || '');
  if (!targetUid || (publicUid && publicUid !== targetUid) ||
      !Array.isArray(root.activePlayerIds) || !root.activePlayerIds.map(String).includes(newHostPlayerId) ||
      !root.activeBindings || String(root.activeBindings[newHostPlayerId] || '') !== targetUid ||
      !hasRoomPlayerId(room, newHostPlayerId) || !isHumanPlayer(room, newHostPlayerId, targetUid))
    throw new HttpError(403, '移交目標不是 Root／Room／UID 綁定一致的真人座位。');
  const targetUidSnap = await firestoreGet(env, token, uidDocPath(code, targetUid, generation));
  if (!targetUidSnap || !generationMatches(targetUidSnap.data, generation) || targetUidSnap.data.active !== true ||
      String(targetUidSnap.data.playerId || '') !== newHostPlayerId ||
      String(targetUidSnap.data.authUid || '') !== targetUid || String(targetUidSnap.data.roomId || '') !== code)
    throw new HttpError(403, '新房主 UID 與座位綁定不一致。');
  const currentHost = String(root.hostUid || '') === uid;
  const heartbeatMs = Date.parse(root.heartbeatAt || '') || 0;
  const staleTakeover = !currentHost && heartbeatMs > 0 && Date.now() - heartbeatMs > HOST_STALE_MS &&
    targetUid === uid && String(room.hostId || '') === String(root.hostPlayerId || '');
  const pending = room.hostTransferRequest;
  const pendingFresh = !!(pending && pending.requestId && pending.playerId && pending.authUid &&
    Number(pending.requestedAt) > 0 && Date.now() - Number(pending.requestedAt) <= 120000 &&
    Number(pending.requestedAt) <= Date.now() + 30000);
  const requestedHandoff = currentHost && String(room.hostId || '') === String(root.hostPlayerId || '') &&
    pendingFresh && String(pending.playerId) === newHostPlayerId && String(pending.authUid) === targetUid;
  const alreadyPublishedHandoff = currentHost && String(room.hostId || '') === newHostPlayerId;
  if (!staleTakeover && !requestedHandoff && !alreadyPublishedHandoff)
    throw new HttpError(403, '只有目前房主或逾時後的有效座位持有人可以接任；一般移交必須先由房主核准。', false, 'HOST_TAKEOVER_NOT_AUTHORIZED');
  // Public Room and trusted Root change in one Firestore commit; stale claimants never publish first.
  const now = Date.now();
  room.hostId = newHostPlayerId; room.hostAuthUid = targetUid;
  if (pendingFresh && String(pending.playerId) === newHostPlayerId && String(pending.authUid) === targetUid) {
    room.hostTransferDecision = { requestId: String(pending.requestId), playerId: newHostPlayerId,
      authUid: targetUid, status: 'approved', updatedAt: now };
    delete room.hostTransferRequest;
  }
  room.updatedAt = now; room.rev = Math.max(0, Number(room.rev || 0)) + 1;
  await firestoreCommit(env, token, [
    patchWrite(env, rootDocPath(code), { hostPlayerId: newHostPlayerId, hostUid: targetUid,
      // Refresh the denormalized UID projection in the same atomic succession
      // commit. activeBindings remains canonical; activeUids must not retain the
      // previous host's stale snapshot after the handoff.
      activeUids: activeUidList(root.activeBindings),
      activePlayerIds: orderActivePlayerIdsByRoom(room, root.activePlayerIds),
      gameId: String(room.gameId || ''), heartbeatAt: timestampNow() }, rootSnap.updateTime),
    patchWrite(env, roomDocPath(code), packRoomPatch(room), roomSnap.updateTime)
  ]);
  return { roomCode: code, hostPlayerId: newHostPlayerId, hostUid: targetUid, transferred: true, atomic: true };
}

async function rejectAuthorityTransfer(env, token, uid, code, requestId) {
  const wantedRequestId = String(requestId || '').trim();
  if (!wantedRequestId || wantedRequestId.length > 160) throw new HttpError(400, '接任申請識別碼格式錯誤。', false, 'INVALID_REQUEST');
  const [roomSnap, rootSnap] = await Promise.all([
    firestoreGet(env, token, roomDocPath(code)), firestoreGet(env, token, rootDocPath(code))
  ]);
  if (!roomSnap || !rootSnap) throw new HttpError(404, '找不到房間授權。');
  const room = decodeRoomDocument(roomSnap.data || {});
  const root = rootSnap.data || {};
  const ctx = { room, root, roomSnap, rootSnap, generation: rootGeneration(root) };
  await assertTrustedHost(env, token, uid, code, ctx);
  const request = room.hostTransferRequest;
  if (!request || String(request.requestId || '') !== wantedRequestId) {
    throw new HttpError(409, '接任申請已失效或已由其他操作處理。', false, 'HOST_TRANSFER_REQUEST_EXPIRED');
  }
  const requestedAt = Number(request.requestedAt || 0);
  if (!requestedAt || Date.now() - requestedAt > 120000 || requestedAt > Date.now() + 30000) {
    throw new HttpError(409, '接任申請已逾時，請對方重新申請。', false, 'HOST_TRANSFER_REQUEST_EXPIRED');
  }
  room.hostTransferDecision = {
    requestId: wantedRequestId, playerId: String(request.playerId || ''),
    authUid: String(request.authUid || ''), status: 'rejected', updatedAt: Date.now()
  };
  delete room.hostTransferRequest;
  room.updatedAt = Date.now();
  room.rev = Math.max(0, Number(room.rev || 0)) + 1;
  await firestoreCommit(env, token, [
    patchWrite(env, roomDocPath(code), packRoomPatch(room), roomSnap.updateTime)
  ]);
  return { roomCode: code, requestId: wantedRequestId, status: 'rejected' };
}

async function approveBotTakeover(env, token, uid, code, botId) {
  if (!/^bot_[A-Za-z0-9_-]{1,140}$/.test(String(botId || ''))) {
    throw new HttpError(400, '電腦座位 ID 格式錯誤。');
  }
  const [roomSnap, rootSnap] = await Promise.all([
    firestoreGet(env, token, roomDocPath(code)),
    firestoreGet(env, token, rootDocPath(code))
  ]);
  if (!roomSnap || !rootSnap || Number(rootSnap.data.schema) !== 2) {
    throw new HttpError(404, '找不到新版房間授權。');
  }
  const room = roomSnap.data || {};
  const root = rootSnap.data || {};
  const generation = rootGeneration(root);
  const hostPlayerId = String(room.hostId || '');
  const gameId = String(room.gameId || '');
  if (!['playing', 'discussion', 'voting', 'person_voting'].includes(String(room.status || '')) ||
      !gameId || String(root.gameId || '') !== gameId ||
      String(root.hostUid || '') !== uid ||
      String(root.hostPlayerId || '') !== hostPlayerId) {
    throw new HttpError(403, '只有目前本局的可信房主可以授權電腦代操。');
  }

  const [hostSeatSnap, hostUidSnap] = await Promise.all([
    firestoreGet(env, token, seatDocPath(code, hostPlayerId, generation)),
    firestoreGet(env, token, uidDocPath(code, uid, generation))
  ]);
  if (!hostSeatSnap || !hostUidSnap ||
      !generationMatches(hostSeatSnap.data, generation) ||
      !generationMatches(hostUidSnap.data, generation) ||
      hostSeatSnap.data.active !== true || hostUidSnap.data.active !== true ||
      Number(hostSeatSnap.data.schema) !== 2 || Number(hostUidSnap.data.schema) !== 2 ||
      String(hostSeatSnap.data.authUid || '') !== uid ||
      String(hostSeatSnap.data.playerId || '') !== hostPlayerId ||
      String(hostUidSnap.data.authUid || '') !== uid ||
      String(hostUidSnap.data.playerId || '') !== hostPlayerId ||
      String(hostSeatSnap.data.roomId || '') !== code ||
      String(hostUidSnap.data.roomId || '') !== code ||
      !(Array.isArray(root.activePlayerIds) && root.activePlayerIds.map(String).includes(hostPlayerId)) ||
      !root.activeBindings || String(root.activeBindings[hostPlayerId] || '') !== uid ||
      !isHumanPlayer(room, hostPlayerId, uid)) {
    throw new HttpError(403, '目前帳號沒有有效的房主真人座位授權。');
  }

  const target = findReclaimableBot(room, botId);
  if (!target) throw new HttpError(409, '這個座位已不需要代操，或真人已經回來。');
  const humanId = String(target.replacedHumanId || '');
  // Never trust the mutable public room payload alone. The original human must
  // also have a Worker-created, inactive, reclaimable Seat/UID pair.
  const targetSeatSnap = await firestoreGet(env, token, seatDocPath(code, humanId, generation));
  const departedUid = String(targetSeatSnap && targetSeatSnap.data && targetSeatSnap.data.authUid || '');
  const targetUidSnap = departedUid
    ? await firestoreGet(env, token, uidDocPath(code, departedUid, generation)) : null;
  const pendingUntil = Math.max(
    Number(targetSeatSnap && targetSeatSnap.data && targetSeatSnap.data.pendingUntil || 0),
    Number(targetUidSnap && targetUidSnap.data && targetUidSnap.data.pendingUntil || 0)
  );
  if (!targetSeatSnap || !targetUidSnap ||
      !generationMatches(targetSeatSnap.data, generation) ||
      !generationMatches(targetUidSnap.data, generation) ||
      Number(targetSeatSnap.data.schema) !== 2 || Number(targetUidSnap.data.schema) !== 2 ||
      String(targetSeatSnap.data.roomId || '') !== code ||
      String(targetSeatSnap.data.playerId || '') !== humanId ||
      String(targetUidSnap.data.roomId || '') !== code ||
      String(targetUidSnap.data.playerId || '') !== humanId ||
      !departedUid || String(targetUidSnap.data.authUid || '') !== departedUid) {
    throw new HttpError(409, '原真人座位尚未完成可信離線標記，拒絕授權代操。');
  }
  // The trusted room snapshot already proves that this exact original player
  // has been replaced by the requested Bot. Complete stale offline marking
  // atomically with the approval instead of making the host retry two separate
  // operations. A live reclaim reservation always wins the race.
  if (targetSeatSnap.data.reclaimPending === true && pendingUntil > Date.now()) {
    throw new HttpError(409, '原玩家正在取回座位，請稍後確認電腦託管狀態。');
  }
  const current = root.botTakeoverApprovals && typeof root.botTakeoverApprovals === 'object'
    ? root.botTakeoverApprovals : {};
  const existing = current[botId];
  if (existing && String(existing.gameId || '') === gameId &&
      String(existing.humanId || '') === humanId &&
      String(existing.botId || '') === botId) {
    return { roomCode: code, gameId, botId, humanId, approved: true, alreadyApproved: true };
  }

  const activeBotIds = new Set(roomPlayerLists(room).flat().filter(player =>
    player && player.isBot === true && player.reclaimable === true &&
    String(player.replacedHumanId || '') && !hasRoomPlayerId(room, player.replacedHumanId)
  ).map(player => String(player.id || '')));
  const approvals = {};
  for (const [id, approval] of Object.entries(current)) {
    if (activeBotIds.has(String(id)) &&
        String(approval && approval.gameId || '') === gameId &&
        String(approval && approval.humanId || '')) approvals[id] = approval;
  }
  approvals[botId] = {
    botId, humanId, gameId, approvedBy: uid, approvedAt: timestampNow()
  };
  const activeIdsBefore = Array.isArray(root.activePlayerIds) ? root.activePlayerIds.map(String) : [];
  const activeBindingsBefore = Object.assign({}, root.activeBindings || {});
  const hadActiveBinding = activeIdsBefore.includes(humanId) ||
    String(activeBindingsBefore[humanId] || '') === departedUid ||
    targetSeatSnap.data.active === true || targetUidSnap.data.active === true;
  const hadPendingReservation = pendingUntil > 0;
  const activePlayerIds = orderActivePlayerIdsByRoom(room, activeIdsBefore.filter(id => id !== humanId));
  delete activeBindingsBefore[humanId];
  await firestoreCommit(env, token, [
    patchWrite(env, rootDocPath(code), {
      botTakeoverApprovals: approvals,
      activeSeats: Math.max(0, Number(root.activeSeats || 0) - (hadActiveBinding ? 1 : 0)),
      pendingSeats: Math.max(0, Number(root.pendingSeats || 0) - (hadPendingReservation ? 1 : 0)),
      activePlayerIds,
      activeBindings: activeBindingsBefore,
      activeUids: activeUidList(activeBindingsBefore)
    }, rootSnap.updateTime),
    patchWrite(env, seatDocPath(code, humanId, generation), Object.assign({}, targetSeatSnap.data, {
      active: false, pendingUntil: 0, reclaimable: true, rejoinAllowed: true, reclaimPending: false
    }), targetSeatSnap.updateTime),
    patchWrite(env, uidDocPath(code, departedUid, generation), Object.assign({}, targetUidSnap.data, {
      active: false, pendingUntil: 0
    }), targetUidSnap.updateTime)
  ]);
  return { roomCode: code, gameId, botId, humanId, approved: true, alreadyApproved: false };
}

async function approveBotTakeoverWithRetry(env, token, uid, code, botId) {
  return withConflictRetry(() => approveBotTakeover(env, token, uid, code, botId), 5);
}

async function syncGame(env, token, uid, code, requestedGameId) {
  const [roomSnap, rootSnap] = await Promise.all([
    firestoreGet(env, token, roomDocPath(code)),
    firestoreGet(env, token, rootDocPath(code))
  ]);
  if (!roomSnap || !rootSnap) throw new HttpError(404, '找不到房間授權。');
  const room = roomSnap.data || {};
  const root = rootSnap.data || {};
  const generation = rootGeneration(root);
  const gameId = String(room.gameId || '');
  const uidSnap = await firestoreGet(env, token, uidDocPath(code, uid, generation));
  const seatId = String(root.hostPlayerId || '');
  const seatSnap = seatId
    ? await firestoreGet(env, token, seatDocPath(code, seatId, generation)) : null;
  if (String(root.hostUid || '') !== uid || seatId !== String(room.hostId || '') ||
      !uidSnap || !seatSnap ||
      !generationMatches(uidSnap.data, generation) ||
      !generationMatches(seatSnap.data, generation) ||
      String(uidSnap.data.playerId || '') !== seatId ||
      String(uidSnap.data.authUid || '') !== uid ||
      String(uidSnap.data.roomId || '') !== code ||
      String(seatSnap.data.authUid || '') !== uid ||
      String(seatSnap.data.roomId || '') !== code ||
      gameId !== String(requestedGameId || '')) {
    throw new HttpError(403, '目前帳號無權同步此對局的可信授權。');
  }
  const gameChanged = String(root.gameId || '') !== gameId;
  await firestoreCommit(env, token, [
    patchWrite(env, rootDocPath(code), {
      gameId: gameId,
      heartbeatAt: timestampNow(),
      ...(gameChanged ? { botTakeoverApprovals: {} } : {})
    }, rootSnap.updateTime)
  ]);
  return { roomCode: code, gameId: gameId, synced: true };
}


function musePublicProjection(room, viewerId) {
  const players = Array.isArray(room && room.players) ? room.players : [];
  const viewer = players.find(player => player && String(player.id || '') === String(viewerId || ''));
  if (!viewer || viewer.isBot === true || String(viewer.seatStatus || 'active') !== 'active') {
    throw new HttpError(403, 'MUSE 只允許已啟用的本人真人座位讀取投影。', false, 'MUSE_SEAT_NOT_ACTIVE');
  }
  const round = Array.isArray(room.rounds) ? room.rounds[Number(room.currentRoundIdx || 0)] : null;
  const seatOf = id => {
    const player = players.find(item => item && String(item.id || '') === String(id || ''));
    return player && Number.isInteger(Number(player.seatIndex)) ? Number(player.seatIndex) + 1 : null;
  };
  const seats = Array.from({ length: 8 }, (_, index) => {
    const player = players.find(item => item && Number(item.seatIndex) === index);
    if (!player) return { seat:index + 1, name:'', color:'', bot:false, away:false };
    return {
      seat:index + 1,
      name:String(player.name || '').slice(0, 48),
      color:String(player.color || player.colorName || '').slice(0, 24),
      bot:player.isBot === true,
      away:String(player.seatStatus || 'active') === 'away'
    };
  });
  const beasts = (round && Array.isArray(round.beasts) ? round.beasts : []).map(beast => ({
    name:String(beast && beast.name || '').slice(0, 40)
  }));
  const speeches = (round && Array.isArray(round.speeches) ? round.speeches : []).map(speech => ({
    speakerName:String(speech && (speech.actorNameAtTime || speech.speakerName) || '').slice(0, 48),
    text:String(speech && (speech.text || speech.content) || '').slice(0, 4000)
  }));
  return {
    roomCode:String(room.roomId || ''),
    appVersion:String(room.appVersion || ''),
    status:String(room.status || ''),
    round:Number(round && round.roundNum || 0),
    currentTurnSeat:seatOf(room.currentTurnPlayerId),
    currentSpeakerSeat:seatOf(room.currentSpeakerId),
    viewerSeat:Number(viewer.seatIndex) + 1,
    seats, beasts, speeches
  };
}

function museR3ServerGate(input, context) {
  const values = input && typeof input === 'object' ? input : {};
  const ctx = context && typeof context === 'object' ? context : {};
  const missing = [];
  if (!['真', '贗'].includes(String(values.pan1R1 || ''))) missing.push('盤1-R1 真偽');
  if (!['真', '贗'].includes(String(values.pan1R2 || ''))) missing.push('盤1-R2 真偽');
  const seatIds = Array.isArray(ctx.seatIds) ? ctx.seatIds.map(String) : [];
  if (!(String(values.pan2 || '') === '無' ||
      (seatIds.includes(String(values.pan2 || '')) && String(values.pan2) !== String(ctx.viewerId || '')))) {
    missing.push('盤2 對象');
  }
  if (!String(values.pan3 || '').trim()) missing.push('盤3 查驗記錄');
  const budget = Number(values.pan4Budget);
  const available = Number(ctx.availableChips);
  if (!String(values.pan4Budget == null ? '' : values.pan4Budget).trim() ||
      !Number.isInteger(budget) || budget < 0 || !Number.isFinite(available) || budget > available) {
    missing.push('盤4 籌碼預算');
  }
  const ballotUsed = Number(ctx.ballotUsed || 0);
  if (Number.isFinite(budget) && ballotUsed > budget) missing.push('盤4 籌碼預算（低於已配置籌碼）');
  const beastNames = Array.isArray(ctx.beastNames) ? ctx.beastNames.map(String) : [];
  if (!String(values.pan4Target || '').trim() || !beastNames.includes(String(values.pan4Target || ''))) {
    missing.push('盤4 投放目標');
  }
  return { ok: missing.length === 0, missing };
}

async function loadMuseSeatContext(env, token, uid, code, requestedGameId) {
  const [roomSnap, rootSnap] = await Promise.all([
    firestoreGet(env, token, roomDocPath(code)), firestoreGet(env, token, rootDocPath(code))
  ]);
  if (!roomSnap || !rootSnap) throw new HttpError(404, '找不到 MUSE 房間或可信座位授權。', false, 'MUSE_ROOM_MISSING');
  const raw = roomSnap.data || {}, root = rootSnap.data || {};
  assertRoomJoinable(raw, root);
  if (isRoomIdle(raw, root, Date.now())) throw new HttpError(409, 'MUSE 房間已逾時，請重新整理大廳。', false, 'MUSE_ROOM_IDLE');
  const room = decodeRoomDocument(raw);
  const gameId = requireActiveGame(room, root, requestedGameId);
  const generation = rootGeneration(root);
  const uidSnap = await firestoreGet(env, token, uidDocPath(code, uid, generation));
  if (!uidSnap || !generationMatches(uidSnap.data, generation) || uidSnap.data.active !== true ||
      String(uidSnap.data.authUid || '') !== uid || String(uidSnap.data.roomId || '') !== code) {
    throw new HttpError(403, 'MUSE 帳號沒有有效的本人座位授權。', false, 'MUSE_UID_NOT_ACTIVE');
  }
  const playerId = String(uidSnap.data.playerId || '');
  const seatSnap = await firestoreGet(env, token, seatDocPath(code, playerId, generation));
  const player = (room.players || []).find(item => item && String(item.id || '') === playerId);
  const activeIds = Array.isArray(root.activePlayerIds) ? root.activePlayerIds.map(String) : [];
  if (!seatSnap || !generationMatches(seatSnap.data, generation) || seatSnap.data.active !== true ||
      String(seatSnap.data.authUid || '') !== uid || String(seatSnap.data.playerId || '') !== playerId ||
      !activeIds.includes(playerId) || !root.activeBindings || String(root.activeBindings[playerId] || '') !== uid ||
      !player || player.isBot === true || String(player.seatStatus || 'active') !== 'active') {
    throw new HttpError(403, 'MUSE 本人座位未啟用或已撤銷。', false, 'MUSE_SEAT_NOT_ACTIVE');
  }
  return { roomSnap, rootSnap, room, root, gameId, generation, playerId };
}

async function getMuseProjection(env, token, uid, code, requestedGameId) {
  const ctx = await loadMuseSeatContext(env, token, uid, code, requestedGameId);
  const projection = musePublicProjection(ctx.room, ctx.playerId);
  // This release deliberately does not read shared-room private state.
  return { musePublic: projection, musePrivate: null, confirmed: true, serverReadback: false };
}

function publicLobbyPlayer(player) {
  return {
    id: player.id,
    name: player.name,
    isBot: player.isBot === true,
    seatStatus: player.seatStatus || 'active',
    seatIndex: player.seatIndex !== null && player.seatIndex !== undefined &&
      Number.isInteger(Number(player.seatIndex)) && Number(player.seatIndex) >= 0 && Number(player.seatIndex) < 8
      ? Number(player.seatIndex) : null,
    replacedHumanId: player.replacedHumanId || '',
    reclaimable: player.reclaimable === true
  };
}
function orderStartPlayersBySeat(players) {
  return [...players].sort((a, b) => {
    const ai = Number(a && a.seatIndex), bi = Number(b && b.seatIndex);
    return ai - bi;
  });
}
function orderActivePlayerIdsByRoom(room, ids) {
  const seatById = new Map((Array.isArray(room && room.players) ? room.players : [])
    .filter(player => player && player.id != null)
    .map(player => [String(player.id), Number(player.seatIndex)]));
  return Array.from(new Set((Array.isArray(ids) ? ids : []).map(value => String(value))))
    .sort((a, b) => {
      const ai = seatById.has(a) && Number.isInteger(seatById.get(a)) ? seatById.get(a) : Number.POSITIVE_INFINITY;
      const bi = seatById.has(b) && Number.isInteger(seatById.get(b)) ? seatById.get(b) : Number.POSITIVE_INFINITY;
      return ai - bi || a.localeCompare(b);
    });
}
function startRosterProjection(room) {
  const players = orderStartPlayersBySeat(Array.isArray(room && room.players) ? room.players : []);
  return {
    playerIds: players.map(player => player && player.id).filter(Boolean),
    playerAuth: players.filter(player => player && player.isBot !== true && player.authUid)
      .map(player => ({ id: player.id, uid: String(player.authUid) })),
    lobbyPlayers: players.map(publicLobbyPlayer)
  };
}
function normalizeStartRosterProjection(source) {
  const data = source && typeof source === 'object' ? source : {};
  // Preserve submitted array order; never sort or derive one public array from another.
  const lobbyPlayers = Array.isArray(data.lobbyPlayers)
    ? data.lobbyPlayers.map(player => {
        const seatIndexValue = player && player.seatIndex;
        const numericSeatIndex = seatIndexValue == null || seatIndexValue === '' ? NaN : Number(seatIndexValue);
        return {
          id: String(player && player.id != null ? player.id : ''),
          name: String(player && player.name != null ? player.name : ''),
          isBot: !!(player && (player.isBot === true || player.isBot === 1 || player.isBot === 'true')),
          seatStatus: String(player && player.seatStatus != null && player.seatStatus !== '' ? player.seatStatus : 'active'),
          seatIndex: Number.isInteger(numericSeatIndex) && numericSeatIndex >= 0 && numericSeatIndex < 8 ? numericSeatIndex : null,
          replacedHumanId: String(player && player.replacedHumanId != null ? player.replacedHumanId : ''),
          reclaimable: !!(player && (player.reclaimable === true || player.reclaimable === 1 || player.reclaimable === 'true'))
        };
      })
    : [];
  const playerIds = Array.isArray(data.playerIds)
    ? data.playerIds.map(value => String(value == null ? '' : value)) : [];
  const rawAuth = Array.isArray(data.playerAuth) ? data.playerAuth : [];
  const playerAuth = rawAuth.map(binding => ({
    id: String(binding && binding.id != null ? binding.id : ''),
    uid: String(binding && binding.uid != null ? binding.uid : '')
  }));
  return { playerIds, playerAuth, lobbyPlayers };
}

function stableRosterValue(value) {
  if (Array.isArray(value)) return value.map(stableRosterValue);
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) sorted[key] = stableRosterValue(value[key]);
    }
    return sorted;
  }
  if (value === undefined) return null;
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

function stableRosterStringify(value) {
  return JSON.stringify(stableRosterValue(value));
}

function startRosterDifferences(expected, actual, path = '') {
  if (stableRosterStringify(expected) === stableRosterStringify(actual)) return [];
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      return [{ field: path || '(root)', expected: expected, actual: actual }];
    }
    const differences = [];
    const length = Math.max(expected.length, actual.length);
    for (let index = 0; index < length && differences.length < 40; index += 1) {
      const childPath = path + '[' + index + ']';
      if (index >= expected.length || index >= actual.length) {
        differences.push({
          field: childPath,
          expected: index < expected.length ? expected[index] : '[missing]',
          actual: index < actual.length ? actual[index] : '[missing]'
        });
      } else {
        differences.push(...startRosterDifferences(expected[index], actual[index], childPath));
      }
    }
    return differences.slice(0, 40);
  }
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
    const keys = Array.from(new Set(Object.keys(expected).concat(Object.keys(actual)))).sort();
    const differences = [];
    for (const key of keys) {
      const childPath = path ? path + '.' + key : key;
      if (!(key in expected) || !(key in actual)) {
        differences.push({
          field: childPath,
          expected: key in expected ? expected[key] : '[missing]',
          actual: key in actual ? actual[key] : '[missing]'
        });
      } else {
        differences.push(...startRosterDifferences(expected[key], actual[key], childPath));
      }
      if (differences.length >= 40) break;
    }
    return differences.slice(0, 40);
  }
  return [{ field: path || '(root)', expected: expected, actual: actual }];
}

function redactRosterDiagnosticValue(value, field) {
  if (/\.uid$/.test(String(field || ''))) return '[redacted UID]';
  if (Array.isArray(value)) return value.map((item, index) =>
    redactRosterDiagnosticValue(item, String(field || '') + '[' + index + ']'));
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = redactRosterDiagnosticValue(value[key], (field ? field + '.' : '') + key);
    }
    return out;
  }
  return value;
}

function sameRosterMembers(expected, actual) {
  if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== actual.length) return false;
  const canonical = values => values.map(value => stableRosterStringify(value)).sort();
  return stableRosterStringify(canonical(expected)) === stableRosterStringify(canonical(actual));
}

function compareStartRosterProjection(publicData, expectedData) {
  const actual = normalizeStartRosterProjection(publicData);
  const expected = normalizeStartRosterProjection(expectedData);
  const differences = startRosterDifferences(expected, actual).map(item => ({
    field: item.field,
    expected: redactRosterDiagnosticValue(item.expected, item.field),
    actual: redactRosterDiagnosticValue(item.actual, item.field)
  }));
  const matches = differences.length === 0;
  // Self-heal is deliberately limited to a pure permutation of all three
  // public projections. Each array must contain exactly the same rows as the
  // trusted internal-seat projection, including id/uid/name/seatIndex and all
  // public row metadata. Missing, extra, duplicated, or changed identities
  // are never repaired from one representation over another.
  const sameMembers = ['playerIds', 'playerAuth', 'lobbyPlayers'].every(key =>
    sameRosterMembers(expected[key], actual[key]));
  const orderOnly = !matches && sameMembers;
  return { matches, orderOnly, differences, expected, actual };
}

function startEligibility(room, root, uid) {
  if (!room || !root || Number(root.schema) !== 2 ||
      String(room.roomId || '') !== String(root.roomId || '')) {
    throw new HttpError(409, '開局資格不足：找不到有效且房號一致的新版房間授權資料。', false, 'START_AUTHORITY_MISSING');
  }
  if (Object.prototype.hasOwnProperty.call(root, 'gameId') &&
      String(root.gameId || '') !== String(room.gameId || '')) {
    throw new HttpError(409,
      '開局資格不足：Room 與可信授權 Root 的 gameId 不一致，拒絕跨局使用座位授權。',
      false, 'START_GAME_MISMATCH');
  }
  if (room.forcedClosed === true || root.forcedClosed === true) throw forceClosedError();
  if (String(room.status || '') !== 'waiting' || room.closed === true) {
    throw new HttpError(409, '開局資格不足：房間目前不是可開局的大廳狀態。', false, 'START_ROOM_NOT_WAITING');
  }
  if (String(root.hostUid || '') !== String(uid || '') ||
      String(root.hostPlayerId || '') !== String(room.hostId || '')) {
    throw new HttpError(403, '只有目前可信任房主可以申請開局授權。', false, 'START_HOST_REQUIRED');
  }

  const players = Array.isArray(room.players) ? room.players : [];
  const humanCount = players.filter(player => player && player.isBot !== true &&
    String(player.seatStatus || 'active') === 'active').length;
  const failEight = () => new HttpError(409,
    '不能開局：線上真人房必須剛好 8 位已入座真人（8/8）、空席 0、電腦 0；目前有效真人 ' +
    humanCount + '/8。', false, 'START_REQUIRES_EIGHT_HUMANS');
  if (players.length !== 8 || humanCount !== 8 ||
      players.some(player => !player || player.isBot === true ||
        String(player.seatStatus || 'active') !== 'active') ||
      players.some(player => !Number.isInteger(Number(player.seatIndex)) ||
        Number(player.seatIndex) < 0 || Number(player.seatIndex) > 7) ||
      new Set(players.map(player => Number(player.seatIndex))).size !== 8) {
    throw failEight();
  }

  const ids = players.map(player => String(player.id || ''));
  if (ids.some(id => !/^p_[A-Za-z0-9_-]{1,100}$/.test(id)) || new Set(ids).size !== 8) {
    throw new HttpError(409, '不能開局：八個真人座位的玩家識別資料不完整或重複。', false, 'START_SEAT_ID_INVALID');
  }
  const activeIds = Array.isArray(root.activePlayerIds) ? root.activePlayerIds.map(String) : [];
  const bindings = root.activeBindings && typeof root.activeBindings === 'object' && !Array.isArray(root.activeBindings)
    ? root.activeBindings : {};
  const bindingIds = Object.keys(bindings);
  const exactActiveSet = activeIds.length === 8 && new Set(activeIds).size === 8 &&
    bindingIds.length === 8 && ids.every(id => activeIds.includes(id));
  const allBindingsMatch = players.every(player =>
    String(player.authUid || '') !== '' &&
    String(bindings[String(player.id)] || '') === String(player.authUid)) &&
    new Set(players.map(player => String(player.authUid || ''))).size === 8;
  const host = players.find(player => String(player.id || '') === String(root.hostPlayerId || ''));
  if (Number(root.activeSeats || 0) !== 8 || Number(root.pendingSeats || 0) !== 0 ||
      !exactActiveSet || !allBindingsMatch || !host ||
      String(host.authUid || '') !== String(uid || '')) {
    throw new HttpError(409,
      '不能開局：八位真人都必須完成 Firebase 座位啟用與 UID 綁定；目前還有座位未完成授權。',
      false, 'START_SEAT_AUTHORIZATION_INCOMPLETE');
  }
  const roster = startRosterProjection(room);
  return { roster, humanCount: 8 };
}
async function authorizeRoomStartAttempt(env, token, uid, code) {
  const [roomSnap, rootSnap] = await Promise.all([
    firestoreGet(env, token, roomDocPath(code)),
    firestoreGet(env, token, rootDocPath(code))
  ]);
  if (!roomSnap || !rootSnap) {
    throw new HttpError(404, '不能開局：找不到房間或可信授權資料。', false, 'START_ROOM_MISSING');
  }
  const root = rootSnap.data || {};
  assertRoomJoinable(roomSnap.data || {}, root);
  if (isRoomIdle(roomSnap.data || {}, root, Date.now())) {
    await forceCloseRoom(env, token, code, roomSnap, rootSnap, Date.now(), 'idle-timeout');
    throw forceClosedError();
  }
  const room = decodeRoomDocument(roomSnap.data || {});
  const result = startEligibility(room, root, uid);
  const publicData = roomSnap.data || {};
  const expected = result.roster;
  const rosterComparison = compareStartRosterProjection(publicData, expected);
  if (!rosterComparison.matches) {
    if (!rosterComparison.orderOnly) {
      console.error('[room-auth] refusing public roster repair: identity or membership mismatch', {
        roomId: String(code),
        code: 'START_ROSTER_IDENTITY_MISMATCH',
        differences: rosterComparison.differences
      });
      throw new HttpError(409,
        '不能開局：公開名單與可信座位的 UID／玩家 ID／名稱／座位索引不一致，或有缺漏、重複、多出資料；為避免覆寫身分差異，已拒絕自動修復。原始差異：' +
        JSON.stringify(rosterComparison.differences),
        false, 'START_ROSTER_IDENTITY_MISMATCH');
    }
    // Only a pure permutation of identical public rows is repairable. The
    // updateTime precondition makes this ordering-only projection repair race-safe.
    console.warn('[room-auth] repairing pure public roster ordering drift before start', {
      roomId: String(code),
      code: 'START_ROSTER_ORDER_REPAIRED',
      differences: rosterComparison.differences
    });
    await firestoreCommit(env, token, [patchWrite(env, roomDocPath(code), {
      playerIds: expected.playerIds,
      playerAuth: expected.playerAuth,
      lobbyPlayers: expected.lobbyPlayers,
      rev: Math.max(0, Number(room.rev || 0)) + 1,
      updatedAt: Date.now()
    }, roomSnap.updateTime)]);
    return { roomCode: String(code), repaired: true, repairKind: 'ordering-only', humanCount: 8 };
  }
  const activityAt = Date.now();
  const expiresAt = activityAt + 30_000;
  const permit = {
    schema: 1,
    roomId: String(code),
    hostUid: String(uid),
    hostPlayerId: String(root.hostPlayerId),
    generation: String(rootGeneration(root) || ''),
    // Bind this start permit to the game currently stored in the Room. A
    // later gameId transition makes this permit unusable for replay.
    priorGameId: String(room.gameId || ''),
    playerIds: expected.playerIds,
    playerAuth: expected.playerAuth,
    lobbyPlayers: expected.lobbyPlayers,
    issuedAt: timestampNow(),
    expiresAt: { __timestamp: new Date(expiresAt).toISOString() }
  };
  await firestoreCommit(env, token, [
    patchWrite(env, rootDocPath(code), {
      startPermit: permit, lastActivityAt: activityAt,
      activePlayerIds: orderActivePlayerIdsByRoom(room, root.activePlayerIds)
    }, rootSnap.updateTime),
    patchWrite(env, roomDocPath(code), { lastActivityAt: activityAt, updatedAt: activityAt }, roomSnap.updateTime)
  ]);
  return { roomCode: String(code), authorized: true, humanCount: 8, expiresAt };
}

async function authorizeRoomStart(env, token, uid, code) {
  // A start authorization is a two-document CAS (Room + trusted Root).
  // One additional read/validate cycle is allowed after an idempotent public
  // roster repair. CAS conflicts still force a fresh paired Room + Root read;
  // neither a stale roster nor a stale host permit is ever reused.
  let repairUsed = false;
  let casRetries = 0;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const result = await authorizeRoomStartAttempt(env, token, uid, code);
      if (result && result.repaired === true) {
        if (repairUsed) {
          throw new HttpError(409, '公開座位名單修復後仍不一致，已停止開局。', false, 'START_PUBLIC_ROSTER_REPAIR_FAILED');
        }
        repairUsed = true;
        continue;
      }
      return result;
    } catch (error) {
      const casConflict = error instanceof HttpError && error.retryable === true &&
        (Number(error.status) === 409 || Number(error.status) === 412) &&
        /stored version|base version|updateTime|precondition|ABORTED|FAILED_PRECONDITION/i.test(
          String(error.message || '')
        );
      if (!casConflict || casRetries >= 2) throw error;
      casRetries += 1;
      console.warn('[room-auth] start authorization CAS conflict; re-reading Room + trusted Root and re-running full authorization', {
        roomId: String(code), retry: casRetries, error: String(error.message || error)
      });
    }
  }
  throw new HttpError(409, '開局名單修復／授權版本連續衝突，請確認最新座位名單後再試。', false, 'START_AUTH_CAS_RETRY_EXHAUSTED');
}
async function recordRoomPresence(env, token, uid, code) {
  const [roomSnap, rootSnap] = await Promise.all([
    firestoreGet(env, token, roomDocPath(code)),
    firestoreGet(env, token, rootDocPath(code))
  ]);
  if (!roomSnap || !rootSnap) throw new HttpError(404, '找不到有效房間，無法更新真人在席狀態。');
  const publicRoom = roomSnap.data || {};
  const root = rootSnap.data || {};
  assertRoomJoinable(publicRoom, root);
  const activityNow = Date.now();
  if (isRoomIdle(publicRoom, root, activityNow)) {
    await forceCloseRoom(env, token, code, roomSnap, rootSnap, activityNow, 'idle-timeout');
    throw forceClosedError();
  }
  if (String(publicRoom.roomId || '') !== String(code) || Number(root.schema) !== 2 ||
      String(root.roomId || '') !== String(code)) {
    throw new HttpError(409, '房間授權資料已改變，無法更新真人在席狀態。', false, 'ROOM_PRESENCE_ROOM_MISMATCH');
  }
  const generation = rootGeneration(root);
  const uidSnap = await firestoreGet(env, token, uidDocPath(code, uid, generation));
  if (!uidSnap || !generationMatches(uidSnap.data, generation)) {
    throw new HttpError(403, '此 Firebase 帳號沒有有效的房間座位，不能更新在席狀態。', false, 'ROOM_PRESENCE_UID_MISSING');
  }
  const playerId = String(uidSnap.data.playerId || '');
  const seatSnap = await firestoreGet(env, token, seatDocPath(code, playerId, generation));
  const room = decodeRoomDocument(publicRoom);
  const player = (room.players || []).find(item => item && String(item.id || '') === playerId);
  const activeIds = Array.isArray(root.activePlayerIds) ? root.activePlayerIds.map(String) : [];
  const valid = !!(seatSnap && generationMatches(seatSnap.data, generation) &&
    seatSnap.data.active === true && uidSnap.data.active === true &&
    String(seatSnap.data.authUid || '') === String(uid) &&
    String(uidSnap.data.authUid || '') === String(uid) &&
    String(seatSnap.data.roomId || '') === String(code) &&
    String(uidSnap.data.roomId || '') === String(code) &&
    activeIds.includes(playerId) && root.activeBindings &&
    String(root.activeBindings[playerId] || '') === String(uid) &&
    player && player.isBot !== true &&
    String(player.seatStatus || 'active') === 'active' &&
    (room.players || []).filter(item => item && String(item.id || '') === playerId && item.isBot !== true).length === 1);
  if (!valid) {
    throw new HttpError(403, '此帳號的真人座位未啟用、已暫離或已被撤銷，不能刷新房間活動時間。',
      false, 'ROOM_PRESENCE_SEAT_INACTIVE');
  }
  const lastActivityAt = Date.now();
  await firestoreCommit(env, token, [
    patchWrite(env, rootDocPath(code), { lastActivityAt }, rootSnap.updateTime),
    patchWrite(env, roomDocPath(code), { lastActivityAt, updatedAt: lastActivityAt }, roomSnap.updateTime)
  ]);
  return { roomCode: String(code), playerId, lastActivityAt };
}

async function sweepStaleRooms(env, options = {}) {
  const now = Number(options.now) > 0 ? Number(options.now) : Date.now();
  const pageSize = Math.min(1000, Math.max(1, Number(options.pageSize) || ROOM_SWEEP_PAGE_SIZE));
  const token = await getAdminToken(env);
  const stateSnap = await firestoreGet(env, token, ROOM_MAINTENANCE_PATH);
  const state = stateSnap && stateSnap.data || {};
  const bootstrapCompleted = state.bootstrapCompleted === true;
  let scanned = 0;
  let forceClosed = 0;
  let migrated = 0;
  let conflicts = 0;
  let hasNextPage = false;
  let nextState;

  if (!bootstrapCompleted) {
    // One-time migration: inspect existing Room documents so legacy rooms with
    // no Worker activity marker are closed, and normalize active Root documents
    // with forcedClosed=false + numeric lastActivityAt for the indexed sweeper.
    const pageToken = options.pageToken !== undefined ? String(options.pageToken || '') :
      String(state.nextPageToken || '');
    const page = await firestoreListPage(env, token, 'GudongOnlineGame', pageSize, pageToken);

    for (const roomSnap of page.documents) {
      const documentId = String(roomSnap.name || '').split('/').pop() || '';
      if (!documentId.startsWith(ROOM_PREFIX)) continue;
      const code = documentId.slice(ROOM_PREFIX.length);
      if (!/^\d{4}$/.test(code)) continue;
      scanned += 1;
      const room = roomSnap.data || {};
      const rootSnap = await firestoreGet(env, token, rootDocPath(code));
      const root = rootSnap && rootSnap.data || {};
      const tombstoned = room.forcedClosed === true || root.forcedClosed === true;
      const baseline = roomLastActivityMs(room, root);
      const idle = !baseline || now - baseline > ROOM_IDLE_TIMEOUT_MS;

      if (!rootSnap || tombstoned || idle) {
        try {
          await forceCloseRoom(env, token, code, roomSnap, rootSnap, now,
            tombstoned ? 'force-close-tombstone-repair' : 'idle-timeout');
          forceClosed += 1;
        } catch (error) {
          if (error instanceof HttpError && error.status === 409) {
            conflicts += 1;
            continue;
          }
          throw error;
        }
        continue;
      }

      // Only Worker-owned Root markers and Rules-protected Room markers count.
      // Never promote client updatedAt or Firestore updateTime to human activity.
      const rootNeedsMigration = root.forcedClosed !== false ||
        timestampMs(root.lastActivityAt) !== baseline;
      const roomNeedsMigration = timestampMs(room.lastActivityAt) !== baseline;
      const migrationWrites = [];
      if (rootNeedsMigration) {
        migrationWrites.push(patchWrite(env, rootDocPath(code), {
          forcedClosed: false,
          lastActivityAt: baseline
        }, rootSnap.updateTime));
      }
      if (roomNeedsMigration) {
        migrationWrites.push(patchWrite(env, roomDocPath(code), {
          lastActivityAt: baseline
        }, roomSnap.updateTime));
      }
      if (migrationWrites.length) {
        try {
          await firestoreCommit(env, token, migrationWrites);
          migrated += 1;
        } catch (error) {
          if (error instanceof HttpError && error.status === 409) {
            conflicts += 1;
            continue;
          }
          throw error;
        }
      }
    }

    const previousScanned = Math.max(0, Number(state.cycleScanned || 0));
    const previousClosed = Math.max(0, Number(state.cycleForceClosed || 0));
    const previousMigrated = Math.max(0, Number(state.cycleMigrated || 0));
    hasNextPage = !!page.nextPageToken;
    const completed = !hasNextPage;
    nextState = {
      lastSweepAt: now,
      bootstrapCompleted: completed,
      bootstrapCompletedAt: completed ? now : Number(state.bootstrapCompletedAt || 0),
      nextPageToken: page.nextPageToken || '',
      cycleScanned: hasNextPage ? previousScanned + scanned : 0,
      cycleForceClosed: hasNextPage ? previousClosed + forceClosed : 0,
      cycleMigrated: hasNextPage ? previousMigrated + migrated : 0,
      lastPageScanned: scanned,
      lastPageForceClosed: forceClosed,
      lastPageMigrated: migrated,
      lastPageConflicts: conflicts,
      lastCompletedAt: completed ? now : Number(state.lastCompletedAt || 0),
      lastCompletedScanned: completed ? previousScanned + scanned :
        Number(state.lastCompletedScanned || 0),
      lastCompletedForceClosed: completed ? previousClosed + forceClosed :
        Number(state.lastCompletedForceClosed || 0),
      lastCompletedMigrated: completed ? previousMigrated + migrated :
        Number(state.lastCompletedMigrated || 0),
      idleTimeoutMs: ROOM_IDLE_TIMEOUT_MS,
      sweepMode: completed ? 'indexed-expired-roots' : 'one-time-room-bootstrap'
    };
  } else {
    // Steady state: query only expired Root documents. Active rooms are not
    // re-listed every minute; force-closed tombstones are excluded by the
    // forcedClosed=false equality filter.
    const expiredRoots = await firestoreListIdleRoomRoots(
      env, token, now - ROOM_IDLE_TIMEOUT_MS, pageSize
    );
    for (const rootSnap of expiredRoots) {
      const documentId = String(rootSnap.name || '').split('/').pop() || '';
      if (!documentId.startsWith(ROOM_PREFIX)) continue;
      const code = documentId.slice(ROOM_PREFIX.length);
      if (!/^\d{4}$/.test(code)) continue;
      scanned += 1;
      const root = rootSnap.data || {};
      const roomSnap = await firestoreGet(env, token, roomDocPath(code));
      const room = roomSnap && roomSnap.data || {};
      const baseline = roomLastActivityMs(room, root);
      const idle = !baseline || now - baseline > ROOM_IDLE_TIMEOUT_MS;

      if (!roomSnap || root.forcedClosed === true || room.forcedClosed === true || idle) {
        try {
          await forceCloseRoom(env, token, code, roomSnap, rootSnap, now,
            root.forcedClosed === true || room.forcedClosed === true
              ? 'force-close-tombstone-repair' : 'idle-timeout');
          forceClosed += 1;
        } catch (error) {
          if (error instanceof HttpError && error.status === 409) {
            conflicts += 1;
            continue;
          }
          throw error;
        }
        continue;
      }

      // A newer protected Room marker wins over a legacy Root marker. Refresh
      // the Root index field so this room leaves the expired query immediately.
      const migrationWrites = [];
      if (timestampMs(root.lastActivityAt) !== baseline || root.forcedClosed !== false) {
        migrationWrites.push(patchWrite(env, rootDocPath(code), {
          forcedClosed: false,
          lastActivityAt: baseline
        }, rootSnap.updateTime));
      }
      if (timestampMs(room.lastActivityAt) !== baseline) {
        migrationWrites.push(patchWrite(env, roomDocPath(code), {
          lastActivityAt: baseline
        }, roomSnap.updateTime));
      }
      if (migrationWrites.length) {
        try {
          await firestoreCommit(env, token, migrationWrites);
          migrated += 1;
        } catch (error) {
          if (error instanceof HttpError && error.status === 409) {
            conflicts += 1;
            continue;
          }
          throw error;
        }
      }
    }
    hasNextPage = expiredRoots.length >= pageSize;
    nextState = {
      lastSweepAt: now,
      bootstrapCompleted: true,
      bootstrapCompletedAt: Number(state.bootstrapCompletedAt || now),
      nextPageToken: '',
      cycleScanned: 0,
      cycleForceClosed: 0,
      cycleMigrated: 0,
      lastPageScanned: scanned,
      lastPageForceClosed: forceClosed,
      lastPageMigrated: migrated,
      lastPageConflicts: conflicts,
      lastCompletedAt: now,
      lastCompletedScanned: scanned,
      lastCompletedForceClosed: forceClosed,
      lastCompletedMigrated: migrated,
      idleTimeoutMs: ROOM_IDLE_TIMEOUT_MS,
      sweepMode: 'indexed-expired-roots'
    };
  }

  if (stateSnap) {
    await firestoreCommit(env, token, [
      patchWrite(env, ROOM_MAINTENANCE_PATH, nextState, stateSnap.updateTime)
    ]);
  } else {
    await firestoreCommit(env, token, [
      createWrite(env, ROOM_MAINTENANCE_PATH, nextState)
    ]);
  }
  return {
    scanned,
    forceClosed,
    migrated,
    conflicts,
    hasNextPage,
    bootstrapCompleted: nextState.bootstrapCompleted,
    sweepMode: nextState.sweepMode,
    idleTimeoutMs: ROOM_IDLE_TIMEOUT_MS,
    lastCompletedScanned: nextState.lastCompletedScanned,
    lastCompletedForceClosed: nextState.lastCompletedForceClosed,
    lastCompletedMigrated: nextState.lastCompletedMigrated
  };
}


function validateClientSessionId(value) {
  const id = String(value || '');
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(id)) {
    throw new HttpError(400, '分頁工作階段識別碼無效。', false, 'SESSION_ID_INVALID');
  }
  return id;
}

// The Worker Root is the authoritative per-player session lease. Every claim
// uses an updateTime precondition; a concurrent claimant must re-read Root and
// wins only by committing against the latest version.
async function claimClientSession(env, token, uid, code, sessionId) {
  const sid = validateClientSessionId(sessionId);
  const [roomSnap, rootSnap] = await Promise.all([
    firestoreGet(env, token, roomDocPath(code)),
    firestoreGet(env, token, rootDocPath(code))
  ]);
  if (!roomSnap || !rootSnap || Number(rootSnap.data.schema) !== 2) {
    throw new HttpError(404, '找不到可註冊工作階段的新版房間。', false, 'SESSION_ROOM_MISSING');
  }
  const root = rootSnap.data || {};
  const generation = rootGeneration(root);
  const uidSnap = await firestoreGet(env, token, uidDocPath(code, uid, generation));
  const playerId = String(uidSnap && uidSnap.data && uidSnap.data.playerId || '');
  const seatSnap = playerId
    ? await firestoreGet(env, token, seatDocPath(code, playerId, generation)) : null;
  const room = decodeRoomDocument(roomSnap.data || {});
  const activeIds = Array.isArray(root.activePlayerIds) ? root.activePlayerIds.map(String) : [];
  if (!uidSnap || !seatSnap || !generationMatches(uidSnap.data, generation) ||
      !generationMatches(seatSnap.data, generation) ||
      uidSnap.data.active !== true || seatSnap.data.active !== true ||
      String(uidSnap.data.authUid || '') !== uid || String(seatSnap.data.authUid || '') !== uid ||
      String(uidSnap.data.playerId || '') !== playerId || String(seatSnap.data.playerId || '') !== playerId ||
      String(uidSnap.data.roomId || '') !== code || String(seatSnap.data.roomId || '') !== code ||
      !activeIds.includes(playerId) || !root.activeBindings ||
      String(root.activeBindings[playerId] || '') !== uid ||
      !isHumanPlayer(room, playerId, uid)) {
    throw new HttpError(403, '此帳號沒有有效真人座位，不能取得分頁工作階段。', false, 'SESSION_SEAT_REVOKED');
  }
  const sessions = Object.assign({}, root.activeSessions || {});
  const previous = sessions[playerId] || null;
  sessions[playerId] = { uid, sessionId: sid, claimedAt: Date.now() };
  await firestoreCommit(env, token, [
    patchWrite(env, rootDocPath(code), { activeSessions: sessions }, rootSnap.updateTime)
  ]);
  return { roomCode: code, playerId, sessionId: sid,
    supersededSessionId: previous && previous.sessionId && previous.sessionId !== sid
      ? String(previous.sessionId) : '' };
}

async function assertCurrentClientSession(env, token, uid, code, sessionId) {
  const sid = validateClientSessionId(sessionId);
  const rootSnap = await firestoreGet(env, token, rootDocPath(code));
  if (!rootSnap || Number(rootSnap.data.schema) !== 2) {
    throw new HttpError(409, '房間工作階段已失效，請重新加入。', false, 'SESSION_ROOT_MISSING');
  }
  const root = rootSnap.data || {};
  const generation = rootGeneration(root);
  const uidSnap = await firestoreGet(env, token, uidDocPath(code, uid, generation));
  const playerId = String(uidSnap && uidSnap.data && uidSnap.data.playerId || '');
  const lease = root.activeSessions && root.activeSessions[playerId];
  if (!uidSnap || !playerId || !lease || String(lease.uid || '') !== uid ||
      String(lease.sessionId || '') !== sid ||
      !(Array.isArray(root.activePlayerIds) && root.activePlayerIds.map(String).includes(playerId)) ||
      !root.activeBindings || String(root.activeBindings[playerId] || '') !== uid) {
    throw new HttpError(409, '此分頁已被同帳號的較新工作階段取代，現在只能唯讀觀戰。', false, 'SESSION_SUPERSEDED');
  }
  return { playerId, sessionId: sid };
}


function classifyClientSessionLease({ trusted, lease, uid, sessionId }) {
  if (!trusted) return { state: 'revoked' };
  if (!lease || !lease.sessionId) return { state: 'legacy' };
  if (String(lease.uid || '') !== String(uid || '') ||
      String(lease.sessionId || '') !== String(sessionId || '')) return { state: 'superseded' };
  return { state: 'active' };
}

async function getClientSessionStatus(env, token, uid, code, sessionId) {
  const sid = validateClientSessionId(sessionId);
  const [rootSnap, roomSnap] = await Promise.all([
    firestoreGet(env, token, rootDocPath(code)),
    firestoreGet(env, token, roomDocPath(code))
  ]);
  // Legacy/rootless rooms remain usable during the staged rollout. The
  // status endpoint must never revoke an old client merely because it has no lease.
  if (!rootSnap || Number(rootSnap.data.schema) !== 2 || !roomSnap) {
    return { state: 'legacy', roomCode: code, reason: 'LEGACY_ROOT_OR_ROOM' };
  }
  const root = rootSnap.data || {};
  const generation = rootGeneration(root);
  const uidSnap = await firestoreGet(env, token, uidDocPath(code, uid, generation));
  const playerId = String(uidSnap && uidSnap.data && uidSnap.data.playerId || '');
  const seatSnap = playerId
    ? await firestoreGet(env, token, seatDocPath(code, playerId, generation)) : null;
  const room = decodeRoomDocument(roomSnap.data || {});
  const trusted = !!(uidSnap && seatSnap &&
    generationMatches(uidSnap.data, generation) &&
    generationMatches(seatSnap.data, generation) &&
    uidSnap.data.active === true && seatSnap.data.active === true &&
    String(uidSnap.data.authUid || '') === uid &&
    String(seatSnap.data.authUid || '') === uid &&
    String(uidSnap.data.playerId || '') === playerId &&
    String(seatSnap.data.playerId || '') === playerId &&
    String(uidSnap.data.roomId || '') === code &&
    String(seatSnap.data.roomId || '') === code &&
    Array.isArray(root.activePlayerIds) && root.activePlayerIds.map(String).includes(playerId) &&
    root.activeBindings && String(root.activeBindings[playerId] || '') === uid &&
    isHumanPlayer(room, playerId, uid));
  const classified = classifyClientSessionLease({ trusted, lease: root.activeSessions && root.activeSessions[playerId], uid, sessionId: sid });
  if (classified.state === 'revoked') {
    return { state: 'revoked', roomCode: code, playerId, diagnosticCode: 'SESSION_SEAT_REVOKED' };
  }
  if (classified.state === 'legacy') {
    return { state: 'legacy', roomCode: code, playerId, diagnosticCode: 'SESSION_LEASE_NOT_MIGRATED' };
  }
  if (classified.state === 'superseded') {
    return { state: 'superseded', roomCode: code, playerId, diagnosticCode: 'SESSION_SUPERSEDED' };
  }
  return { state: 'active', roomCode: code, playerId, sessionId: sid };
}

async function handleRequest(request, env) {
  // Support the local development origin and GitHub Pages without requiring
  // a Worker config edit/deploy every time the same project changes context.
  const allowedOrigins = String(env.ALLOWED_ORIGIN || 'https://kenofkr.github.io')
    .split(',').map(value => value.trim()).filter(Boolean);
  const fallbackOrigin = allowedOrigins[0] || 'https://kenofkr.github.io';
  const requestOrigin = request.headers.get('origin');
  const origin = requestOrigin || fallbackOrigin;
  if (!allowedOrigins.includes(origin)) return json({ error: 'Origin not allowed.' }, 403, fallbackOrigin);
  if (request.method === 'OPTIONS') return json({ ok: true }, 204, origin);
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/health') {
    return json({ ok: true, service: 'gudong-room-auth', schema: 2,
      buildSha: String(env.WORKER_BUILD_SHA || 'unknown'),
      clientVersion: String(env.CLIENT_VERSION || 'unknown'),
      idleTimeoutMs: ROOM_IDLE_TIMEOUT_MS, roomCleanupCron: 'every minute' }, 200, origin);
  }
  if (request.method === 'GET' && url.pathname === '/maintenance/room-cleanup') {
    try {
      const token = await getAdminToken(env);
      const state = await firestoreGet(env, token, ROOM_MAINTENANCE_PATH);
      return json({ ok: true, data: state ? state.data : {
        lastSweepAt: 0, lastCompletedAt: 0, lastCompletedScanned: 0,
        lastCompletedForceClosed: 0, nextPagePending: false
      } }, 200, origin);
    } catch (error) {
      return json({ ok: false, error: String(error && error.message || error) }, 503, origin);
    }
  }
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, origin);

  try {
    const uid = await verifyFirebaseToken(request, env);
    const body = await request.json().catch(() => ({}));
    const route = url.pathname;
    const code = validateRoomCode(body.roomCode);
    const token = await getAdminToken(env);
    let result;
    const sessionProtectedRoutes = new Set([
      '/v1/seat/deactivate', '/v1/seat/deactivate-player', '/v1/seat/approve-bot-takeover',
      '/v1/seat/release', '/v1/seat/approve-takeover', '/v1/seat/reject-takeover',
      '/v1/room/presence', '/v1/room/start-authorize',
      '/v1/authority/heartbeat', '/v1/authority/transfer', '/v1/authority/reject-transfer', '/v1/authority/sync-game'
    ]);
    if (sessionProtectedRoutes.has(route) && body.sessionId) {
      await assertCurrentClientSession(env, token, uid, code, body.sessionId);
    }

    if (route === '/v1/seat/session-status') {
      result = await getClientSessionStatus(env, token, uid, code, body.sessionId);
    } else if (route === '/v1/seat/ensure') {
      result = await ensureSeatWithRetry(request, env, uid, body);
    } else if (route === '/v1/seat/activate') {
      result = await activateSeatWithRetry(env, token, uid, code);
      if (body.sessionId) {
        result.session = await withConflictRetry(() => claimClientSession(env, token, uid, code, body.sessionId), 5);
      }
    } else if (route === '/v1/seat/deactivate') {
      result = await deactivateSeatWithRetry(env, token, uid, code);
    } else if (route === '/v1/seat/deactivate-player') {
      result = await deactivatePlayerWithRetry(env, token, uid, code,
        String(body.playerId || ''), body.reclaimable === true);
    } else if (route === '/v1/seat/approve-bot-takeover') {
      result = await approveBotTakeoverWithRetry(env, token, uid, code, String(body.botId || ''));
    } else if (route === '/v1/seat/release') {
      result = await releaseSeatWithRetry(env, token, uid, code, String(body.playerId || ''), body.gameId);
    } else if (route === '/v1/seat/request-takeover') {
      result = await requestSeatTakeoverWithRetry(env, token, uid, code, String(body.seatId || ''), String(body.playerId || ''), String(body.displayName || ''), body.gameId, String(body.observerId || ''), String(body.legacyObserverId || ''));
    } else if (route === '/v1/seat/approve-takeover') {
      result = await approveSeatTakeoverWithRetry(env, token, uid, code, String(body.playerId || ''), String(body.requestId || ''), body.gameId);
    } else if (route === '/v1/seat/reject-takeover') {
      result = await rejectSeatTakeoverWithRetry(env, token, uid, code, String(body.playerId || ''), String(body.requestId || ''), body.gameId);
    } else if (route === '/v1/room/presence') {
      result = await recordRoomPresence(env, token, uid, code);
    } else if (route === '/v1/room/start-authorize') {
      result = await authorizeRoomStart(env, token, uid, code);
    } else if (route === '/v1/authority/heartbeat') {
      result = await heartbeat(env, token, uid, code);
    } else if (route === '/v1/authority/transfer') {
      result = await transferAuthority(env, token, uid, code, String(body.newHostPlayerId || ''));
    } else if (route === '/v1/authority/reject-transfer') {
      result = await rejectAuthorityTransfer(env, token, uid, code, String(body.requestId || ''));
    } else if (route === '/v1/muse/projection') {
      result = await getMuseProjection(env, token, uid, code, body.gameId);
    } else if (route === '/v1/authority/sync-game') {
      result = await syncGame(env, token, uid, code, body.gameId);
    } else {
      throw new HttpError(404, 'Unknown endpoint.');
    }
    return json({ ok: true, data: result }, 200, origin);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error && error.message ? error.message : 'Unexpected Worker error.';
    const payload = { ok: false, error: message };
    if (error && error.code) payload.code = error.code;
    if (error && Number(error.retryAfterMs) > 0) payload.retryAfterMs = Number(error.retryAfterMs);
    return json(payload, status, origin);
  }
}

export const __test = Object.freeze({
  validateRoomCode,
  validateClientSessionId,
  claimClientSession,
  assertCurrentClientSession,
  getClientSessionStatus,
  classifyClientSessionLease,
  documentResourceName,
  createWrite,
  patchWrite,
  deleteWrite,
  encodeValue,
  decodeValue,
  encodeFields,
  decodeFields,
  availableSlots,
  isHumanPlayer,
  normalizeDisplayName,
  hasConflictingHumanName,
  hasRoomPlayerId,
  hasReclaimableBot,
  findReclaimableBot,
  canActivateSeat,
  isFirestoreWriteConflict,
  retryDelay,
  rootGeneration,
  seatCollectionPath,
  seatDocPath,
  uidDocPath,
  generationMatches,
  roomUpdatedAtMs,
  roomLastActivityMs,
  isRoomIdle,
  isRoomClosedOrStale,
  forceCloseRoom,
  forceClosedError,
  assertRoomJoinable,
  startRosterProjection,
  orderActivePlayerIdsByRoom,
  normalizeStartRosterProjection,
  stableRosterValue,
  stableRosterStringify,
  startRosterDifferences,
  compareStartRosterProjection,
  startEligibility,
  authorizeRoomStart,
  recordRoomPresence,
  sweepStaleRooms,
  roomReinitializationKey,
  makeGenerationId,
  remapIdentityReferences,
  migratePlayerIdInRoom,
  decodeRoomDocument,
  encodeRoomDocument,
  releaseSeat,
  deactivateSeat,
  deactivateSeatWithRetry,
  deactivatePlayer,
  deactivatePlayerWithRetry,
  transferAuthority,
  requestSeatTakeover,
  stableApplicantPlayerId,
  removeSpectatorPresenceForUid,
  approveSeatTakeover,
  rejectSeatTakeover,
  releaseSeatWithRetry,
  requestSeatTakeoverWithRetry,
  approveSeatTakeoverWithRetry,
  ensureSeatWithToken: (env, uid, body) => ensureSeat(null, env, uid, body, 'test-token'),
  activateSeat,
  rejectSeatTakeoverWithRetry,
  rejectAuthorityTransfer,
  musePublicProjection,
  museR3ServerGate,
  loadMuseSeatContext,
  getMuseProjection
});

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
  async scheduled(controller, env, ctx) {
    const task = sweepStaleRooms(env).then(result => {
      console.info('[room-auth][idle-cleanup] sweep-complete', result);
      return result;
    }).catch(error => {
      console.error('[room-auth][idle-cleanup] sweep-failed', error && (error.code || error.message || error));
      throw error;
    });
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
    else await task;
  }
};

