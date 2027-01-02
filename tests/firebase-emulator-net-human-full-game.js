'use strict';

// Real Firebase Emulator integration: the production Net module performs all
// eight joins and every gameplay mutation against Firestore. This is deliberately
// separate from tests/human-full-game-lifecycle-regression.js (Engine-only harness).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const firebase = require('firebase/compat/app');
require('firebase/compat/firestore');
const {
  initializeTestEnvironment
} = require('@firebase/rules-unit-testing');
const { doc, setDoc, Timestamp } = require('firebase/firestore');
const {
  initializeAuth,
  connectAuthEmulator,
  onAuthStateChanged,
  signInAnonymously,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  inMemoryPersistence
} = require('firebase/auth');

const projectId = 'demo-gudong-vote-rules';
const roomCode = '6842';
const roomDocId = 'v9_room_' + roomCode;
const generation = 'ci_net_human_full_game_v1';
const password = 'CI-human-game-12345';
const rules = fs.readFileSync(
  path.join(__dirname, '..', 'FIRESTORE-RULES-v10.11.17-COMPLETE.rules'),
  'utf8'
);

global.window = global;
global.self = global;
global.firebase = firebase;
global.BroadcastChannel = undefined;
const session = new Map();
global.sessionStorage = {
  getItem: key => session.has(key) ? session.get(key) : null,
  setItem: (key, value) => session.set(key, String(value)),
  removeItem: key => session.delete(key)
};
const local = new Map();
global.localStorage = {
  getItem: key => local.has(key) ? local.get(key) : null,
  setItem: (key, value) => local.set(key, String(value)),
  removeItem: key => local.delete(key)
};

const tabAuthId = 'ci-net-human-full-game';
local.set('gudong_v10_primary_auth_app', tabAuthId);
const appName = 'gudong-tab-' + tabAuthId;
session.set('gudong_v10_tab_auth_app', tabAuthId);
session.set('gudong_v10_tab_pid', 'p_ci-human-1');

const GD = require('./harness')();
GD.FIREBASE_CONFIG.projectId = projectId;
GD.FIREBASE_CONFIG.authDomain = projectId + '.firebaseapp.com';


async function signInSeat(auth, identity, password, allowDetached = false) {
  // A single-process integration test reuses one page for multiple UIDs.
  // Stop and drain the old UID's heartbeat before changing Firebase Auth;
  // otherwise the old page-session ID can be paired with the next UID token.
  if (GD.RoomSecurity && typeof GD.RoomSecurity.pausePresence === 'function') {
    await GD.RoomSecurity.pausePresence();
  }
  // Update the local seat identity before Auth emits its account-change event.
  // Otherwise the shared single-client Emulator harness briefly tries to restore
  // the previous seat's receipt using the incoming user's UID, which correctly
  // fails the owner-only Firestore Rules check.
  GD.Net.setMyId(identity.playerId);
  await auth.signInWithEmailAndPassword(identity.email, password);
  const activeUser = auth.currentUser;
  assert.equal(String(activeUser && activeUser.uid || ''), identity.uid,
    'active Net action must use the matching human seat Auth UID');
  // Firebase Auth can switch accounts before the Firestore token provider has
  // refreshed its cached credential. Force the new UID token before Net reads
  // its private receipt/Seat/UID documents under Rules.
  await activeUser.getIdToken(true);
  // This single-process integration test switches eight Auth users through one
  // Net instance. Each switched user must execute the same trusted post-join
  // Seat/UID refresh that a separate real browser performs after Net.join.
  const activeRoom = GD.Net.room();
  if (!activeRoom && allowDetached) return;
  assert.ok(activeRoom, 'the shared Net client must still be attached to the test room');
  if (GD.RoomSecurity) {
    const activation = await GD.RoomSecurity.activateOwnSeat(activeRoom);
    assert.equal(activation && activation.active, true,
      'each switched Auth user must activate the exact human seat and page session through the Worker');
    assert.equal(await GD.RoomSecurity.afterJoin(activeRoom), true,
      'each switched Auth user must complete the production trusted Seat/UID afterJoin flow');
    assert.equal(GD.RoomSecurity.hasAuthority(activeRoom), true,
      'each active human voter must hold a freshly verified own-seat binding before Net vote submission');
  }
}

function decodeEmulatorRoom(raw) {
  if (!raw || !raw._sealed) return raw || {};
  const salt = String(raw.roomId || '') + String(raw.gameId || 'v9');
  const binary = Buffer.from(String(raw._sealed), 'base64').toString('binary');
  const encoded = decodeURIComponent(escape(binary));
  let decoded = '';
  for (let index = 0; index < encoded.length; index++) {
    decoded += String.fromCharCode(encoded.charCodeAt(index) ^ salt.charCodeAt(index % salt.length));
  }
  const secret = JSON.parse(decoded);
  const full = { ...secret };
  [
    'roomId', 'gameId', 'status', 'mode', 'appVersion', 'closed', 'rev',
    'updatedAt', 'lastActivityAt', 'forcedClosed', 'forceClosedAt', 'forceCloseReason',
    'hostId', 'hostAuthUid', 'playerAuth', 'currentRoundIdx', 'voteSealRound',
    'personVoteSealGameId', 'playerIds', 'turnStartTime', 'spectators', 'voteProgress'
  ].forEach(key => {
    if (raw[key] !== undefined) full[key] = raw[key];
  });
  return full;
}

function waitForAuthUser(auth, previousUid = '') {
  if (auth.currentUser && String(auth.currentUser.uid) !== previousUid) {
    return Promise.resolve(auth.currentUser);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error('Firebase Auth Emulator did not provide a new authenticated user'));
    }, 10000);
    const stop = auth.onAuthStateChanged(user => {
      if (!user || String(user.uid) === previousUid) return;
      clearTimeout(timer);
      stop();
      resolve(user);
    }, error => {
      clearTimeout(timer);
      stop();
      reject(error);
    });
  });
}

async function main() {
  let joinForEmulatorSubscription = null;
  const env = await initializeTestEnvironment({
    projectId,
    firestore: { rules }
  });
  let app = null;
  let auth = null;
  try {
    // Create the named production Net app explicitly so only this app is
    // connected to emulators; rules-unit-testing keeps its own isolated app.
    app = firebase.initializeApp(GD.FIREBASE_CONFIG, appName);
    // Initialize Auth before constructing the compat Firestore client. The
    // Firestore credential provider must observe the same modular Auth instance
    // that the production Net adapter uses when this test switches eight UIDs.
    const modularAuth = initializeAuth(app._delegate || app, { persistence: inMemoryPersistence });
    connectAuthEmulator(modularAuth, 'http://127.0.0.1:9099', { disableWarnings: true });
    app.firestore().useEmulator('127.0.0.1', 8080);
    const authAdapter = {
      get currentUser() { return modularAuth.currentUser; },
      onAuthStateChanged(callback, error) { return onAuthStateChanged(modularAuth, callback, error); },
      signInAnonymously() { return signInAnonymously(modularAuth); },
      createUserWithEmailAndPassword(email, password) {
        return createUserWithEmailAndPassword(modularAuth, email, password);
      },
      signInWithEmailAndPassword(email, password) {
        return signInWithEmailAndPassword(modularAuth, email, password);
      },
      signOut() { return signOut(modularAuth); },
      setPersistence() { return Promise.resolve(true); }
    };
    app.auth = () => authAdapter;
    assert.equal(await GD.Net.init(), true, 'production Net.init must connect to Firebase Emulator');
    auth = GD.Net.authService();
    await waitForAuthUser(auth);

    const identities = [];
    for (let index = 0; index < 8; index++) {
      const playerId = 'p_ci-human-' + (index + 1);
      const email = playerId + '@gudong-ci.invalid';
      const credential = await auth.createUserWithEmailAndPassword(email, password);
      const uid = String(credential.user.uid);
      await credential.user.getIdToken(true);
      GD.Net.setMyId(playerId);
      const joined = await GD.Net.join({
        code: roomCode,
        name: '真人測試' + (index + 1),
        asMode: 'online',
        fillBots: false,
        requireExistingRoom: index > 0
      });
      assert.equal(joined.roomId, roomCode, 'Net.join must return the real Firestore room');
      assert.ok(joined.players.some(player => player.id === playerId && player.authUid === uid),
        'each distinct Firebase Auth user must own its joined human seat');
      identities.push({ playerId, uid, email });
    }

    assert.equal(new Set(identities.map(item => item.uid)).size, 8,
      'eight seats must have eight distinct Firebase Auth UIDs');

    // Simulate a release landing while this player is still seated in a
    // v10.12.4 waiting room. The same authenticated UID may reclaim its exact
    // active human seat; a different UID must still pass the strict version gate.
    await env.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'GudongOnlineGame', roomDocId),
        { appVersion: '10.12.4' }, { merge: true });
    });

    // A genuinely new Firebase UID has no existing seat binding and must not
    // inherit the legacy-room exception. This verifies that version recovery
    // is not a general compatibility bypass for newcomers or spectators.
    const unboundEmail = 'p_ci-update-unbound@gudong-ci.invalid';
    await auth.createUserWithEmailAndPassword(unboundEmail, password);
    await auth.currentUser.getIdToken(true);
    GD.Net.setMyId('p_ci-update-unbound');
    await assert.rejects(
      GD.Net.join({
        code: roomCode, name: '未綁定更新測試', asMode: 'online',
        fillBots: false, requireExistingRoom: true
      }),
      error => /版本不一致/.test(String(error && error.message || error)),
      'a new UID without an existing active human seat must still be rejected by the strict room-version gate'
    );

    // Restore the original host account and re-enter through Net so the actual
    // online client state and Firestore snapshot are aligned before starting.
    const host = identities[0];
    await signInSeat(auth, host, password, true);
    const room = await GD.Net.join({
      code: roomCode,
      name: '真人測試1',
      asMode: 'online',
      fillBots: false,
      requireExistingRoom: true
    });
    assert.equal(room.players.length, 8);
    // RoomSecurity is loaded later in this harness, then its real afterJoin
    // verification is asserted below before the start permit is exercised.
    assert.equal(room.appVersion, '10.12.4',
      'the existing room retains its immutable original appVersion while the same UID reclaims its seat');
    assert.equal(String(GD.Net.me() && GD.Net.me().id), String(host.playerId),
      'the upgraded client must reclaim the exact original UID-bound player seat');
    // Restore the fixture version after proving the legacy-seat exception so
    // later unrelated spectator/gameplay cases continue to test current-version
    // policy rather than inheriting the deliberately downgraded test setup.
    await env.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'GudongOnlineGame', roomDocId),
        { appVersion: GD.CONFIG.VERSION }, { merge: true });
    });
    assert.equal(await GD.Net.act(draft => {
      draft.appVersion = GD.CONFIG.VERSION;
      return true;
    }), true, 'the fixture must return to the current appVersion before later join scenarios');
    assert.ok(room.players.every(player => !player.isBot), 'room must contain eight human seats and zero bots');
    assert.equal(new Set(room.players.map(player => player.authUid)).size, 8);

    // Reproduce the actual legacy split shape: private sealed player records
    // omit isBot, while packRoom must still emit public lobbyPlayers.isBot=false
    // for human seats. Persist through the real Net client and Rules (not Admin),
    // so this catches the production projection bug rather than bypassing Rules.
    assert.equal(await GD.Net.act(draft => {
      draft.players.forEach(player => { delete player.isBot; });
      return true;
    }), true, 'legacy human Room records without isBot must persist as valid public human seats');
    assert.ok(GD.Net.room().players.every(player =>
      !Object.prototype.hasOwnProperty.call(player, 'isBot')),
    'the live private Room records must truly omit isBot before start');

    // Reproduce waiting-seat departure -> same-ID rejoin -> seat swap -> 8/8.
    const hostSeatBeforeDrop = Number((GD.Net.room().players || []).find(player =>
      String(player.id) === String(host.playerId)).seatIndex);
    assert.equal(await GD.Net.act(draft => {
      const index = draft.players.findIndex(player => String(player.id) === String(host.playerId));
      if (index < 0) return false;
      const [departed] = draft.players.splice(index, 1);
      draft.seatReservations = draft.seatReservations || {};
      draft.seatReservations[String(host.playerId)] = { seatIndex: Number(departed.seatIndex), updatedAt: Date.now() };
      return true;
    }), true, 'host waiting-seat departure commits');
    assert.equal(GD.Net.room().players.length, 7);
    assert.equal(await GD.Net.act(draft => {
      const restored = GD.Engine.addPlayer(draft, {
        id: host.playerId, name: '真人測試1', isBot: false, matchByName: false
      });
      if (!restored) return false;
      restored.authUid = host.uid;
      restored.seatStatus = 'active';
      return true;
    }), true, 'same identity reclaims the reserved waiting seat');
    assert.equal(GD.Net.room().players.length, 8);
    assert.equal(Number(GD.Net.room().players.find(player => String(player.id) === String(host.playerId)).seatIndex),
      hostSeatBeforeDrop, 'rejoin restores the original physical seat');
    assert.equal(await GD.Net.act(draft => GD.Engine.shiftSeat(draft, host.playerId, 1)), true,
      'seat swap after rejoin commits');
    assert.ok(GD.Net.room(), 'seat shift must not clear the foreground room');
    assert.equal(String(GD.Net.room().roomId), roomCode,
      'seat shift must retain the same foreground room');
    assert.equal(Number(GD.Net.me().seatIndex), (hostSeatBeforeDrop + 1) % 8,
      'the host remains at the shifted physical seat for the subsequent start test');

    // Real Emulator regression: kick the extra/wrong-seat human, then let a
    // different Firebase UID (秋本) refill that exact white seat through Net.join.
    const kickedIdentity = identities[5];
    assert.equal(await GD.Net.act(draft => {
      const target = draft.players.find(player => String(player.id) === String(kickedIdentity.playerId));
      if (!target) return false;
      target.name = '黃仁勳333';
      return GD.Engine.kickPlayer(draft, host.playerId, kickedIdentity.playerId);
    }), true, 'host kick of the extra/wrong-seat player must commit in the real Emulator');
    assert.equal(GD.Net.room().players.length, 7,
      'kick must leave exactly one physical seat vacant before refill');
    const refillPlayerId = 'p_ci-human-refill';
    const refillEmail = refillPlayerId + '@gudong-ci.invalid';
    GD.Net.setMyId(refillPlayerId);
    const refillCredential = await auth.createUserWithEmailAndPassword(refillEmail, password);
    const refillUid = String(refillCredential.user.uid);
    await refillCredential.user.getIdToken(true);
    const refilledRoom = await GD.Net.join({
      code: roomCode, name: '秋本', asMode: 'online',
      fillBots: false, requireExistingRoom: true
    });
    assert.equal(refilledRoom.players.length, 8,
      'a different human must refill the kicked seat and restore 8/8');
    const refilledPlayer = refilledRoom.players.find(player => String(player.id) === refillPlayerId);
    assert.ok(refilledPlayer && String(refilledPlayer.authUid) === refillUid,
      '秋本 must own a distinct authenticated human seat');
    assert.equal(Number(refilledPlayer.seatIndex), Number(
      room.players.find(player => String(player.id) === String(kickedIdentity.playerId)).seatIndex
    ), 'the replacement human must occupy the exact released physical seat');
    identities[5] = { playerId: refillPlayerId, uid: refillUid, email: refillEmail };
    await signInSeat(auth, host, password, true);
    await GD.Net.join({
      code: roomCode, name: '真人測試1', asMode: 'online',
      fillBots: false, requireExistingRoom: true
    });
    const kickRefillSnapshot = await GD.Net.firestore().doc('GudongOnlineGame/' + roomDocId).get();
    const kickRefillData = kickRefillSnapshot.data();
    const kickRefillCanonical = GD.Net.room().players.slice()
      .sort((a, b) => Number(a.seatIndex) - Number(b.seatIndex));
    assert.deepEqual(kickRefillData.lobbyPlayers.map(player => ({
      id: player.id, name: player.name, seatIndex: Number(player.seatIndex)
    })), kickRefillCanonical.map(player => ({
      id: player.id, name: player.name, seatIndex: Number(player.seatIndex)
    })), 'real kick + refill must persist lobbyPlayers in exact authoritative physical-seat order');
    assert.deepEqual(kickRefillData.playerIds, kickRefillCanonical.map(player => player.id),
      'real kick + refill must keep playerIds aligned with lobbyPlayers');
    console.log('[full-game] kick + refill 8/8 roster', JSON.stringify({
      kicked: kickedIdentity.playerId, replacement: refillPlayerId,
      replacementName: refilledPlayer.name, seatIndex: refilledPlayer.seatIndex,
      publicIds: kickRefillData.playerIds,
      publicSeats: kickRefillData.lobbyPlayers.map(player => player.seatIndex),
      rosterMatches: true
    }));

    // Repeat the cycle at a different physical seat to catch stale seat caches
    // and order assumptions that only work for one vacancy position.
    const secondKickedIdentity = identities[2];
    assert.equal(await GD.Net.act(draft => {
      const target = draft.players.find(player => String(player.id) === String(secondKickedIdentity.playerId));
      if (!target) return false;
      target.name = '黃仁勳333-2';
      return GD.Engine.kickPlayer(draft, host.playerId, secondKickedIdentity.playerId);
    }), true, 'a second host kick at a different physical seat must commit');
    assert.equal(GD.Net.room().players.length, 7);
    const secondRefillPlayerId = 'p_ci-human-refill-2';
    const secondRefillEmail = secondRefillPlayerId + '@gudong-ci.invalid';
    GD.Net.setMyId(secondRefillPlayerId);
    const secondRefillCredential = await auth.createUserWithEmailAndPassword(secondRefillEmail, password);
    const secondRefillUid = String(secondRefillCredential.user.uid);
    await secondRefillCredential.user.getIdToken(true);
    const secondRefilledRoom = await GD.Net.join({
      code: roomCode, name: '秋本二', asMode: 'online',
      fillBots: false, requireExistingRoom: true
    });
    assert.equal(secondRefilledRoom.players.length, 8,
      'a repeated kick + refill must restore 8/8 without moving the other seats');
    const secondRefilledPlayer = secondRefilledRoom.players.find(player =>
      String(player.id) === secondRefillPlayerId);
    assert.ok(secondRefilledPlayer && String(secondRefilledPlayer.authUid) === secondRefillUid);
    assert.equal(Number(secondRefilledPlayer.seatIndex), 2,
      'the second replacement must occupy the different released seat 2');
    identities[2] = { playerId: secondRefillPlayerId, uid: secondRefillUid, email: secondRefillEmail };
    await signInSeat(auth, host, password, true);
    await GD.Net.join({
      code: roomCode, name: '真人測試1', asMode: 'online',
      fillBots: false, requireExistingRoom: true
    });
    const repeatedKickRefillSnapshot = await GD.Net.firestore().doc('GudongOnlineGame/' + roomDocId).get();
    const repeatedKickRefillData = repeatedKickRefillSnapshot.data();
    const repeatedCanonical = GD.Net.room().players.slice()
      .sort((a, b) => Number(a.seatIndex) - Number(b.seatIndex));
    assert.deepEqual(repeatedKickRefillData.lobbyPlayers.map(player => ({
      id: player.id, name: player.name, seatIndex: Number(player.seatIndex)
    })), repeatedCanonical.map(player => ({
      id: player.id, name: player.name, seatIndex: Number(player.seatIndex)
    })), 'repeated kick + refill must keep every public row aligned to the authoritative physical seat');
    console.log('[full-game] repeated kick + refill seats 5 and 2: PASS', JSON.stringify({
      replacements: [refillPlayerId, secondRefillPlayerId],
      seatIndexes: [refilledPlayer.seatIndex, secondRefilledPlayer.seatIndex],
      publicSeats: repeatedKickRefillData.lobbyPlayers.map(player => player.seatIndex)
    }));

    const roomRef = GD.Net.firestore().doc('GudongOnlineGame/' + roomDocId);
    // Inject stale public rows while leaving the sealed internal seat state intact.
    const internalBySeat = GD.Net.room().players.slice().sort((a, b) => Number(a.seatIndex) - Number(b.seatIndex));
    const staleLobby = internalBySeat.map(player => ({
      id: player.id, name: player.name, isBot: false, seatStatus: 'active',
      seatIndex: Number(player.seatIndex), replacedHumanId: '', reclaimable: false
    }));
    [staleLobby[0], staleLobby[1]] = [staleLobby[1], staleLobby[0]];
    await env.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'GudongOnlineGame', roomDocId), {
        playerIds: ['stale-public-id'],
        playerAuth: [{ id: 'stale-public-id', uid: 'stale-public-uid' }],
        lobbyPlayers: staleLobby
      }, { merge: true });
    });
    assert.equal(await GD.Net.act(() => true), true,
      'the next production Net write normalizes the injected stale public projection');
    const normalizedPublic = (await roomRef.get()).data();
    const canonicalPlayers = GD.Net.room().players.slice().sort((a, b) => Number(a.seatIndex) - Number(b.seatIndex));
    assert.deepEqual(normalizedPublic.playerIds, canonicalPlayers.map(player => player.id));
    assert.deepEqual(normalizedPublic.playerAuth.map(binding => binding.id), canonicalPlayers.map(player => player.id));
    assert.deepEqual(normalizedPublic.lobbyPlayers.map(player => ({
      id: player.id, name: player.name, seatIndex: player.seatIndex
    })), canonicalPlayers.map(player => ({
      id: player.id, name: player.name, seatIndex: Number(player.seatIndex)
    })), 'each public row must match internal id/name/seatIndex at the same physical seat');
    const roomSnap = await roomRef.get();
    assert.ok(roomSnap.exists, 'Net.join must have persisted the room in Firestore Emulator');
    const publicRoom = roomSnap.data();
    console.log('[full-game] start gate pre-state', JSON.stringify({
      room: {
        roomId: publicRoom.roomId, gameId: publicRoom.gameId, status: publicRoom.status,
        rev: publicRoom.rev, hostId: publicRoom.hostId, hostAuthUid: publicRoom.hostAuthUid,
        appVersion: publicRoom.appVersion, lastActivityAt: publicRoom.lastActivityAt,
        forceClosedAt: publicRoom.forceClosedAt, forceCloseReason: publicRoom.forceCloseReason,
        currentRoundIdx: publicRoom.currentRoundIdx, voteSealRound: publicRoom.voteSealRound,
        playerIds: publicRoom.playerIds, playerAuth: publicRoom.playerAuth, lobbyPlayers: publicRoom.lobbyPlayers
      }
    }));
    const playerIds = identities.map(item => item.playerId);
    assert.equal(publicRoom.playerAuth.length, 8);
    assert.equal(publicRoom.lobbyPlayers.length, 8);
    assert.deepEqual(publicRoom.lobbyPlayers.map(player => player.seatIndex),
      [0, 1, 2, 3, 4, 5, 6, 7],
      'serialized lobbyPlayers must be ordered by physical seatIndex after a seat swap');
    assert.deepEqual(publicRoom.playerIds,
      publicRoom.lobbyPlayers.map(player => player.id),
      'playerIds must use the same canonical physical-seat order as lobbyPlayers');
    assert.deepEqual(publicRoom.playerIds,
      GD.Net.room().players.slice().sort((a, b) => Number(a.seatIndex) - Number(b.seatIndex))
        .map(player => player.id),
      'public playerIds must follow physical seat order, not original join order');
    assert.equal(String(publicRoom.hostId), String(host.playerId),
      'the original host identity must remain unchanged after the seat swap');
    assert.equal(Number(GD.Net.room().players.find(player => player.id === host.playerId).seatIndex), 1,
      'the host is deliberately moved to physical seat 1 for the ordering regression');
    assert.equal(publicRoom.playerIds[0], identities[1].playerId,
      'the player originally seated second must lead the canonical seat-ordered playerIds after host shifts to seat 1');
    assert.notEqual(publicRoom.playerIds[0], publicRoom.hostId,
      'the host must not be incorrectly forced to playerIds[0] when physical seat 0 belongs to another player');
    assert.deepEqual(new Set(publicRoom.playerIds), new Set(playerIds),
      'physical-seat serialization must preserve all eight joined player identities');
    assert.ok(publicRoom.lobbyPlayers.every(player => player.isBot === false),
      'legacy private players missing isBot must serialize as explicit public human rows');
    assert.deepEqual(publicRoom.playerAuth.map(binding => binding.id), publicRoom.playerIds,
      'playerAuth bindings must follow the same physical-seat order as public playerIds');

    // Seed the same trusted Root/seat/UID shape that the Worker owns in production.
    // Admin access is used only for test fixtures; all room/game writes below go
    // through the real Net client under the configured Firestore Rules.
    const bindings = Object.fromEntries(identities.map(item => [item.playerId, item.uid]));
    // Build the permit roster with the production Worker projection from a
    // legacy Room shape whose eight human rows omit isBot. This reproduces the
    // compatibility edge that Rules must accept without weakening its default
    // (missing isBot remains denied at the Rules boundary).
    const roomAuthWorker = await import('../workers/room-auth/src/index.js');
    const legacyWorkerRoom = {
      ...GD.Net.room(),
      players: GD.Net.room().players.map(({ isBot, ...player }) => player)
    };
    const workerRootFixture = {
      schema: 2,
      roomId: roomCode,
      gameId: String(publicRoom.gameId || ''),
      hostUid: host.uid,
      hostPlayerId: host.playerId,
      activeSeats: 8,
      pendingSeats: 0,
      activePlayerIds: publicRoom.playerIds,
      activeBindings: bindings
    };
    const workerEligibility = roomAuthWorker.__test.startEligibility(
      legacyWorkerRoom, workerRootFixture, host.uid
    );
    assert.equal(workerEligibility.humanCount, 8,
      'Worker must authorize eight legacy human seats with omitted isBot');
    const workerProjection = roomAuthWorker.__test.startRosterProjection(legacyWorkerRoom);
    assert.ok(workerProjection.lobbyPlayers.every(player => player.isBot === false),
      'Worker permit generation must normalize all eight legacy humans to isBot=false');
    const permit = {
      schema: 1,
      roomId: roomCode,
      hostUid: host.uid,
      hostPlayerId: host.playerId,
      generation,
      priorGameId: String(publicRoom.gameId || ''),
      expiresAt: Timestamp.fromMillis(Date.now() + 5 * 60 * 1000),
      playerIds: workerProjection.playerIds,
      playerAuth: workerProjection.playerAuth,
      lobbyPlayers: workerProjection.lobbyPlayers
    };
    await env.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, 'GudongRoomSecurity', roomDocId), {
        schema: 2,
        roomId: roomCode,
        generation,
        hostUid: host.uid,
        hostPlayerId: host.playerId,
        activeSeats: 8,
        pendingSeats: 0,
        activePlayerIds: publicRoom.playerIds,
        activeBindings: bindings,
        activeUids: identities.map(item => item.uid),
        startPermit: null
      });
      for (const identity of identities) {
        const seat = {
          roomId: roomCode,
          playerId: identity.playerId,
          authUid: identity.uid,
          generation,
          schema: 2,
          active: true
        };
        await setDoc(doc(adminDb, 'GudongRoomSecurity', roomDocId,
          'generations', generation, 'seats', identity.playerId), seat);
        await setDoc(doc(adminDb, 'GudongRoomSecurity', roomDocId,
          'generations', generation, 'uids', identity.uid), {
          ...seat,
          playerId: identity.playerId
        });
      }
    });

    // Negative Rules proof: preserve every identity and valid UID binding, but
    // deliberately submit the original players[]/join order after the host has
    // moved from seat 0 to seat 1. Even with a matching permit in that same
    // incorrect order, Rules must reject it because lobby[seatIndex] is not
    // the physical seat represented by that array position.
    const insertionOrderPlayers = GD.Net.room().players.slice();
    const unsortedPermit = {
      ...permit,
      playerIds: insertionOrderPlayers.map(player => player.id),
      playerAuth: insertionOrderPlayers
        .filter(player => player && player.isBot !== true && player.authUid)
        .map(player => ({ id: player.id, uid: String(player.authUid) })),
      lobbyPlayers: insertionOrderPlayers.map(player => ({
        id: player.id,
        name: player.name,
        isBot: player.isBot === true,
        seatStatus: player.seatStatus || 'active',
        seatIndex: Number(player.seatIndex),
        replacedHumanId: player.replacedHumanId || '',
        reclaimable: player.reclaimable === true
      }))
    };
    assert.notDeepEqual(unsortedPermit.playerIds, permit.playerIds,
      'the negative fixture must differ from the canonical seat order');
    await env.withSecurityRulesDisabled(async context => {
      await context.firestore().collection('GudongRoomSecurity').doc(roomDocId)
        .set({ startPermit: unsortedPermit }, { merge: true });
    });
    let unsortedRosterDenied = false;
    try {
      await roomRef.update({
        status: 'playing',
        rev: Number(publicRoom.rev || 0) + 1,
        playerIds: unsortedPermit.playerIds,
        playerAuth: unsortedPermit.playerAuth,
        lobbyPlayers: unsortedPermit.lobbyPlayers
      });
    } catch (error) {
      unsortedRosterDenied = String(error && error.code || '').includes('permission-denied');
    }
    assert.equal(unsortedRosterDenied, true,
      'Firestore Rules must deny the same eight identities when lobbyPlayers/playerIds are in join order rather than seatIndex order');
    await env.withSecurityRulesDisabled(async context => {
      await context.firestore().collection('GudongRoomSecurity').doc(roomDocId)
        .set({ startPermit: null }, { merge: true });
    });

    await signInSeat(auth, host, password);
    const startRootSnapshot = await GD.Net.firestore().doc('GudongRoomSecurity/' + roomDocId).get();
    const startRootData = startRootSnapshot.data() || {};
    console.log('[full-game] start gate trusted root', JSON.stringify({
      roomId: startRootData.roomId, gameId: startRootData.gameId,
      hostUid: startRootData.hostUid, hostPlayerId: startRootData.hostPlayerId,
      activeSeats: startRootData.activeSeats, pendingSeats: startRootData.pendingSeats,
      activePlayerIds: startRootData.activePlayerIds, activeBindings: startRootData.activeBindings,
      activeUids: startRootData.activeUids, startPermit: startRootData.startPermit
    }));
    assert.deepEqual(startRootData.activePlayerIds, publicRoom.playerIds,
      'trusted Root activePlayerIds must share the same physical-seat order as public playerIds');
    // Run the real Worker handler in-process. Browser requests to this local
    // URL enter the production fetch handler; its Identity Toolkit and Firestore
    // REST calls go to the live Auth/Firestore emulators. No permit is seeded
    // and authorizeStart is never replaced.
    const originalFetch = global.fetch.bind(global);
    const workerBase = 'http://room-auth-emulator.test';
    const workerEnv = {
      FIREBASE_PROJECT_ID: projectId,
      FIREBASE_API_KEY: 'fake-api-key-for-auth-emulator',
      FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      ALLOWED_ORIGIN: 'http://localhost'
    };
    assert.equal(workerEnv.FIREBASE_SERVICE_ACCOUNT, undefined,
      'the real in-process Emulator Worker must use the owner token without a production service-account secret');
    global.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).origin === workerBase) {
        if (new URL(request.url).pathname === '/v1/room/start-authorize') {
          const body = await request.clone().json();
          const uid = String(auth.currentUser && auth.currentUser.uid || '');
          const playerId = Object.keys(bindings).find(id => String(bindings[id]) === uid);
          assert.ok(playerId, 'Worker request UID must map to the authenticated host seat');
          assert.ok(body.sessionId, 'production workerRequest must carry its real page session ID');
          await env.withSecurityRulesDisabled(async context => {
            await context.firestore().collection('GudongRoomSecurity').doc(roomDocId)
              .set({ activeSessions: { [playerId]: { uid, sessionId: String(body.sessionId) } } }, { merge: true });
          });
        }
        console.log('[full-game][worker] request', request.method, new URL(request.url).pathname);
        return roomAuthWorker.default.fetch(request, workerEnv);
      }
      return originalFetch(input, init);
    };
    GD.CONFIG.ROOM_AUTH_URL = workerBase;
    // Preserve the raw Net join for the later Emulator subscription cases.
    joinForEmulatorSubscription = GD.Net.join.bind(GD.Net);
    GD.UI = {
      state: {},
      _acts: {},
      on(name, fn) { this._acts[name] = fn; },
      me() { return GD.Net.me(); },
      toast(message) { this.lastToast = String(message || ''); },
      render() {},
      byId() { return null; },
      html() {}
    };
    require('../js/room-security.js');
    // On CI failures, identify the exact production Net mutation and caller
    // that Firestore Rules rejected; keep the original rejection unchanged.
    const originalNetActForDiagnostics = GD.Net.act.bind(GD.Net);
    GD.Net.act = async function (mutator, ...args) {
      const callerStack = String(new Error('Net.act caller').stack || '');
      try {
        return await originalNetActForDiagnostics(mutator, ...args);
      } catch (error) {
        const active = GD.Net.room() || GD.Net.bgRoom();
        console.error('[full-game][net-act-failure]', JSON.stringify({
          playerId: String(GD.Net.myId || ''),
          uid: String(auth.currentUser && auth.currentUser.uid || ''),
          roomId: String(active && active.roomId || ''),
          status: String(active && active.status || ''),
          gameId: String(active && active.gameId || ''),
          currentRoundIdx: active && active.currentRoundIdx,
          voteSealRound: active && active.voteSealRound,
          hostId: String(active && active.hostId || ''),
          currentTurnPlayerId: String(active && active.currentTurnPlayerId || ''),
          error: String(error && error.message || error),
          stack: String(error && error.stack || ''),
          callerStack
        }));
        throw error;
      }
    };
    const originalDemoteToSpectator = GD.Net.demoteToSpectator;
    GD.Net.demoteToSpectator = function (reason) {
      console.error('[full-game][diagnostic] demoteToSpectator invoked', JSON.stringify({
        reason: String(reason || ''), uid: auth.currentUser && auth.currentUser.uid,
        playerId: String(GD.Net.myId || ''), stack: new Error().stack
      }));
      return originalDemoteToSpectator.call(this, reason);
    };
    const originalSetMyId = GD.Net.setMyId;
    GD.Net.setMyId = function (nextId) {
      if (/^obs_/.test(String(nextId || ''))) {
        console.error('[full-game][diagnostic] observer ID assigned', JSON.stringify({
          nextId: String(nextId), uid: auth.currentUser && auth.currentUser.uid,
          previousPlayerId: String(GD.Net.myId || ''), stack: new Error().stack
        }));
      }
      return originalSetMyId.call(this, nextId);
    };
    // The preceding Rules/round regressions intentionally spend several
    // minutes on one fixture. Refresh only the Worker-owned presence markers
    // before exercising the real activation path so this test measures session
    // fencing, not the independent idle-room timeout.
    await env.withSecurityRulesDisabled(async context => {
      const now = Date.now();
      await context.firestore().collection('GudongOnlineGame').doc(roomDocId)
        .update({ lastActivityAt: now });
      await context.firestore().collection('GudongRoomSecurity').doc(roomDocId)
        .update({ lastActivityAt: now });
    });
    // This harness joined the Room before installing the Worker bridge and
    // RoomSecurity module. Reproduce the real join sequence explicitly:
    // Worker activation claims the page session lease before afterJoin starts
    // the presence heartbeat or kick/refill can request deactivation.
    let activationRoom = GD.Net.room() || GD.Net.bgRoom();
    if (!activationRoom) {
      // Earlier fixture phases may deliberately detach the shared Net client.
      // Reattach the exact existing host seat before exercising Worker session
      // activation; do not let a null local pointer masquerade as an auth failure.
      GD.Net.setMyId(host.playerId);
      await auth.signInWithEmailAndPassword(host.email, password);
      await auth.currentUser.getIdToken(true);
      activationRoom = await joinForEmulatorSubscription({
        code: roomCode, name: '真人測試1', asMode: 'online',
        fillBots: false, requireExistingRoom: true
      });
    }
    assert.equal(String(activationRoom && activationRoom.roomId || ''), roomCode,
      'the human full-game fixture must reattach its existing room before Worker activation');
    const hostActivation = await GD.RoomSecurity.activateOwnSeat(activationRoom);
    assert.equal(hostActivation.active, true,
      'the real Worker must activate the host seat and claim this page session');
    const hostLeaseRoot = (await GD.Net.firestore()
      .doc('GudongRoomSecurity/' + roomDocId).get()).data() || {};
    assert.equal(String(hostLeaseRoot.activeSessions &&
      hostLeaseRoot.activeSessions[host.playerId] &&
      hostLeaseRoot.activeSessions[host.playerId].uid || ''), host.uid,
    'the real Worker activation must persist the host UID session lease');
    assert.ok(hostLeaseRoot.activeSessions[host.playerId].sessionId,
      'the real Worker activation must persist the exact page session ID');
    assert.equal(await GD.RoomSecurity.afterJoin(GD.Net.room()), true,
      'host must complete the production trusted Seat/UID binding before pressing Start');

    // Real Worker + Firestore Emulator regression: a closed browser receives a
    // new tab-scoped player ID, but the same Firebase UID must reclaim its
    // original playerId and physical seat in a 7/8 room.
    const returningIdentity = identities[1];
    const returningPlayerBeforeClose = GD.Net.room().players.find(player =>
      String(player.id) === returningIdentity.playerId);
    assert.ok(returningPlayerBeforeClose, 'returning identity must have an original internal seat before tab close');
    const returningSeatBeforeClose = Number(returningPlayerBeforeClose.seatIndex);
    assert.ok(Number.isInteger(returningSeatBeforeClose) && returningSeatBeforeClose >= 0 &&
      returningSeatBeforeClose <= 7, 'the original physical seat must be captured before tab close');
    const missingIdentity = identities[7];
    const missingPlayerSnapshot = JSON.parse(JSON.stringify(
      GD.Net.room().players.find(player => String(player.id) === missingIdentity.playerId)
    ));
    assert.equal(await GD.Net.act(draft =>
      GD.Engine.kickPlayer(draft, host.playerId, missingIdentity.playerId)), true,
    'fixture must reach 7/8 by removing a different player while preserving the returning UID seat');
    assert.equal(GD.Net.room().players.length, 7);
    await GD.Net.leave(true, true);
    GD.RoomSecurity.stop();
    // Recreate the page-scoped security module so PAGE_SESSION_ID is fresh,
    // matching a fully closed browser and a newly opened page.
    delete require.cache[require.resolve('../js/room-security.js')];
    require('../js/room-security.js');
    // The previous bound Net.join captured the disposed RoomSecurity module
    // and its old PAGE_SESSION_ID. Refresh the helper from the newly wrapped
    // join method so later rejoin/host-start cases use the current page lease.
    joinForEmulatorSubscription = GD.Net.join.bind(GD.Net);
    await auth.signInWithEmailAndPassword(returningIdentity.email, password);
    await auth.currentUser.getIdToken(true);
    // Reproduce the ghost-seat condition: the public/internal human seat and
    // immutable Worker Seat remain, but a partial cleanup lost only the UID
    // index. The same Firebase UID must recover the exact original mapping.
    await env.withSecurityRulesDisabled(async context => {
      await context.firestore().doc(
        'GudongRoomSecurity/' + roomDocId + '/generations/' +
        String(startRootData.generation) + '/uids/' + returningIdentity.uid
      ).delete();
    });
    GD.Net.setMyId('p_ci_reopened_tab_new_id');
    const rejoinedAfterFullClose = await GD.Net.join({
      code: roomCode, name: '真人測試2', asMode: 'online',
      fillBots: false, requireExistingRoom: true
    });
    assert.equal(rejoinedAfterFullClose.players.length, 7,
      'returning player must reclaim the existing seat, not append a duplicate eighth identity');
    const reboundSeat = rejoinedAfterFullClose.players.find(player =>
      String(player.id) === returningIdentity.playerId);
    assert.ok(reboundSeat, 'the original Worker UID mapping must restore the old playerId');
    assert.equal(Number(reboundSeat.seatIndex), returningSeatBeforeClose,
      'the returning player must recover the exact original physical seat captured before tab close');
    assert.equal(String(reboundSeat.authUid), returningIdentity.uid);
    assert.equal(String(GD.Net.me().id), returningIdentity.playerId);
    const reboundSnapshot = await GD.Net.firestore().doc('GudongOnlineGame/' + roomDocId).get();
    const reboundData = reboundSnapshot.data() || {};
    const reboundCanonical = GD.Net.room().players.slice()
      .sort((a, b) => Number(a.seatIndex) - Number(b.seatIndex));
    assert.deepEqual(reboundData.lobbyPlayers.map(player => ({
      id: player.id, name: player.name, seatIndex: Number(player.seatIndex)
    })), reboundCanonical.map(player => ({
      id: player.id, name: player.name, seatIndex: Number(player.seatIndex)
    })), 'same-identity ghost-seat rebind must republish lobbyPlayers in exact internal physical-seat order');
    assert.deepEqual(reboundData.playerIds, reboundCanonical.map(player => player.id),
      'same-identity ghost-seat rebind must keep playerIds aligned with the internal roster');
    console.log('[full-game] 7/8 full-close/reopen rebind PASS', JSON.stringify({
      newTabPlayerId: 'p_ci_reopened_tab_new_id',
      reboundPlayerId: reboundSeat.id,
      seatIndex: reboundSeat.seatIndex,
      roomCount: rejoinedAfterFullClose.players.length,
      sameFirebaseUid: true,
      sameDisplayName: true,
      recoveredLostUidIndexFromTrustedSeat: true,
      workerEnsureAndActivate: 'real in-process Worker'
    }));

    // A different Firebase UID must not inherit the recovered human seat
    // merely by supplying the same display name.
    const impostorEmail = 'p_ci_same_name_impostor@gudong-ci.invalid';
    await auth.createUserWithEmailAndPassword(impostorEmail, password);
    await auth.currentUser.getIdToken(true);
    GD.Net.setMyId('p_ci_same_name_impostor');
    await assert.rejects(
      GD.Net.join({
        code: roomCode, name: '真人測試2', asMode: 'online',
        fillBots: false, requireExistingRoom: true
      }),
      error => /名稱已在房間內使用/.test(String(error && error.message || error)),
      'a different Firebase UID using the original human display name must remain rejected'
    );
    console.log('[full-game] same-name different-UID rejection PASS', JSON.stringify({
      roomId: roomCode, originalPlayerId: returningIdentity.playerId,
      sameDisplayName: true, differentFirebaseUid: true, rejected: true
    }));
    // The rejected impostor join correctly detaches this single Net
    // instance. Re-authenticate the real host, then rejoin the existing Room
    // through the real Worker before continuing the same-process scenario.
    await signInSeat(auth, host, password, true);
    if (!GD.Net.room()) {
      await GD.Net.join({
        code: roomCode, name: '真人測試1', asMode: 'online',
        fillBots: false, requireExistingRoom: true
      });
    }
    assert.ok(GD.Net.room() && String(GD.Net.room().roomId) === roomCode,
      'the original host must remain or rejoin the same existing room after impostor rejection');
    assert.equal(await GD.Net.act(draft => {
      draft.players.push(missingPlayerSnapshot);
      return true;
    }), true, 'restore the temporarily removed seat so subsequent eight-human start tests remain unchanged');
    assert.equal(GD.Net.room().players.length, 8);

    // Restoring the Room fixture alone must not silently restore trusted
    // authorization. Re-activate the exact original UID through the real
    // Worker after the same human seat is present again, then return to host.
    GD.Net.setMyId(missingIdentity.playerId);
    await auth.signInWithEmailAndPassword(missingIdentity.email, password);
    await auth.currentUser.getIdToken(true);
    const restoredSeatActivation = await GD.RoomSecurity.activateOwnSeat(GD.Net.room());
    assert.equal(restoredSeatActivation.active, true,
      'the original human UID must reactivate its restored exact seat through the production Worker');
    // Do not start a second page-presence heartbeat for this temporary
    // single-process Auth switch; the real host afterJoin below owns the page.
    await signInSeat(auth, host, password, true);

    // Forced Worker rejection must propagate the original error text with an
    // actionable retry instruction; the caller must not silently remain pending.
    await GD.Net.leave(true, true);
    await auth.signInWithEmailAndPassword(returningIdentity.email, password);
    await auth.currentUser.getIdToken(true);
    GD.Net.setMyId('p_ci_reopened_failure_tab');
    const workerFetch = global.fetch;
    global.fetch = async (input, init = {}) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).origin === workerBase &&
          new URL(request.url).pathname === '/v1/seat/ensure') {
        return new Response(JSON.stringify({
          ok: false, error: 'temporary worker outage', code: 'WORKER_UNAVAILABLE'
        }), { status: 503, headers: { 'content-type': 'application/json' } });
      }
      return workerFetch(input, init);
    };
    try {
      await assert.rejects(
        GD.Net.join({ code: roomCode, name: '真人測試2重開回座', asMode: 'online',
          fillBots: false, requireExistingRoom: true }),
        error => /temporary worker outage/.test(String(error && error.message || error)),
        'forced Worker rejection must preserve its original response text'
      );
      console.log('[full-game] forced Worker rebind failure surfaced original reason: PASS');
    } finally {
      global.fetch = workerFetch;
    }
    await signInSeat(auth, host, password, true);
    await joinForEmulatorSubscription({
      code: roomCode, name: '真人測試1', asMode: 'online',
      fillBots: false, requireExistingRoom: true
    });
    const recoveryActivation = await GD.RoomSecurity.activateOwnSeat(GD.Net.room());
    assert.equal(recoveryActivation.active, true,
      'the production Worker must restore the host session lease after the forced 503 test');
    assert.equal(await GD.RoomSecurity.afterJoin(GD.Net.room()), true,
      'host trusted Seat/UID state must be restored after the rejoin failure test');
    require('../js/ui/console.js');
    assert.equal(typeof GD.UI._acts.startNow, 'function',
      'the production start button handler must be registered');
    assert.equal(typeof GD.RoomSecurity.authorizeStart, 'function');
    assert.notEqual(GD.RoomSecurity.authorizeStart.toString().includes('authorized: true'), true,
      'production authorizeStart must not be replaced by a fixture');

    // Non-host denial remains a real UI action; this account cannot obtain
    // the host-only permit from the production Worker.
    const recoveredHostPreflight = await GD.RoomSecurity.preflightStart(GD.Net.room());
    assert.equal(recoveredHostPreflight.ok, true,
      'recovered host must pass fresh production start preflight: ' + JSON.stringify(recoveredHostPreflight));
    GD.Net.setMyId(identities[1].playerId);
    await auth.signInWithEmailAndPassword(identities[1].email, password);
    await auth.currentUser.getIdToken(true);
    await GD.UI._acts.startNow();
    assert.match(GD.UI.lastToast, /目前.*房主|可信座位授權的房主/,
      'a non-host pressing Start must receive a visible host-only error');

    // Switch back to the authenticated host. The Worker must read the live
    // Room and Root, issue its own CAS-protected permit, then Rules Emulator
    // validates the unchanged production startNow transaction.
    GD.Net.setMyId(host.playerId);
    await auth.signInWithEmailAndPassword(host.email, password);
    await auth.currentUser.getIdToken(true);
    const beforeRealStart = decodeEmulatorRoom((await GD.Net.firestore()
      .doc('GudongOnlineGame/' + roomDocId).get()).data() || {});
    assert.equal(beforeRealStart.status, 'waiting');
    const rootBeforeWorker = (await GD.Net.firestore()
      .doc('GudongRoomSecurity/' + roomDocId).get()).data() || {};
    assert.equal(rootBeforeWorker.startPermit, null,
      'no pre-seeded startPermit may exist before real Worker authorization');

    // A stale trusted Root from another game must not authorize the current
    // Room, even when the caller is the current host with eight active seats.
    await env.withSecurityRulesDisabled(async context => {
      await context.firestore().collection('GudongRoomSecurity').doc(roomDocId)
        .update({ gameId: 'game_from_another_round' });
    });
    const fetchBeforeCrossGame = global.fetch;
    let crossGameWorkerCalls = 0;
    global.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).origin === workerBase &&
          new URL(request.url).pathname === '/v1/room/start-authorize') crossGameWorkerCalls += 1;
      return fetchBeforeCrossGame(input, init);
    };
    let crossGameError = null;
    try {
      await assert.rejects(
        GD.RoomSecurity.authorizeStart(GD.Net.room()),
        error => /gameId 不一致|跨局使用座位授權/.test(String(error && error.message || error)),
        'real Worker must reject a Root from another game with its original error'
      );
    } catch (error) {
      crossGameError = error;
      throw error;
    } finally {
      global.fetch = fetchBeforeCrossGame;
    }
    assert.ok(crossGameWorkerCalls > 0,
      'cross-game denial must execute the real Worker start-authorize endpoint');
    assert.equal(crossGameError, null);
    const crossGameRoot = (await GD.Net.firestore()
      .doc('GudongRoomSecurity/' + roomDocId).get()).data();
    assert.equal(crossGameRoot.startPermit, null,
      'cross-game mismatch must not issue a start permit');
    await env.withSecurityRulesDisabled(async context => {
      await context.firestore().collection('GudongRoomSecurity').doc(roomDocId)
        .update({ gameId: String(rootBeforeWorker.gameId || '') });
    });
    console.log('[full-game][worker] START_GAME_MISMATCH fail-closed PASS', JSON.stringify({
      roomId: roomCode, workerCalls: crossGameWorkerCalls, startPermit: !!crossGameRoot.startPermit
    }));

    // The production Worker must fail closed when even one identity field
    // differs. Inject only a public display-name mismatch with Rules disabled
    // as fixture setup; the real Worker then reads Auth/Firestore Emulator.
    const realStartProjection = roomAuthWorker.__test.startRosterProjection(beforeRealStart);
    await env.withSecurityRulesDisabled(async context => {
      const ref = context.firestore().collection('GudongOnlineGame').doc(roomDocId);
      const raw = (await ref.get()).data();
      const alteredLobby = (raw.lobbyPlayers || []).map(player => ({ ...player }));
      alteredLobby[0] = { ...alteredLobby[0], name: String(alteredLobby[0].name) + '（偽名）' };
      await ref.update({ lobbyPlayers: alteredLobby });
    });
    await GD.UI._acts.startNow();
    assert.match(String(GD.UI.lastToast || ''),
      /公開名單與可信座位|START_ROSTER_IDENTITY_MISMATCH/,
      'real Worker must surface the identity mismatch and refuse to rewrite it');
    const rejectedRoom = (await GD.Net.firestore().doc('GudongOnlineGame/' + roomDocId).get()).data();
    const rejectedRoot = (await GD.Net.firestore().doc('GudongRoomSecurity/' + roomDocId).get()).data();
    assert.equal(rejectedRoom.status, 'waiting',
      'identity mismatch must not move the real room into playing');
    assert.equal(rejectedRoot.startPermit, null,
      'identity mismatch must not issue a start permit');
    assert.match(rejectedRoom.lobbyPlayers[0].name, /（偽名）/,
      'the Worker must not silently overwrite the mismatched public identity');
    console.log('[full-game][worker] START_ROSTER_IDENTITY_MISMATCH fail-closed PASS', JSON.stringify({
      roomId: roomCode, status: rejectedRoom.status, startPermit: !!rejectedRoot.startPermit
    }));

    // Restore exact rows but reverse only array order. The real Worker may
    // repair this pure permutation, re-read, issue a permit, and let deployed
    // Firestore Rules validate the unchanged production startNow transaction.
    await env.withSecurityRulesDisabled(async context => {
      await context.firestore().collection('GudongOnlineGame').doc(roomDocId).update({
        playerIds: realStartProjection.playerIds.slice().reverse(),
        playerAuth: realStartProjection.playerAuth.slice().reverse(),
        lobbyPlayers: realStartProjection.lobbyPlayers.slice().reverse()
      });
    });
    console.log('[full-game][worker] injected pure ordering drift', JSON.stringify({
      roomId: roomCode, projectionRows: realStartProjection.lobbyPlayers.length
    }));
    console.log('[full-game] real startNow begin', JSON.stringify({
      roomId: roomCode, status: beforeRealStart.status,
      hostPlayerId: host.playerId, hostUid: host.uid,
      activeSeats: rootBeforeWorker.activeSeats,
      playerIds: beforeRealStart.playerIds
    }));
    await GD.UI._acts.startNow();
    assert.equal(GD.Net.room().status, 'playing',
      'real Worker authorize + Rules Emulator must commit waiting -> playing');
    const afterRealStartRoot = (await GD.Net.firestore()
      .doc('GudongRoomSecurity/' + roomDocId).get()).data() || {};
    const afterRealStartRoom = decodeEmulatorRoom((await GD.Net.firestore()
      .doc('GudongOnlineGame/' + roomDocId).get()).data() || {});
    assert.ok(afterRealStartRoot.startPermit,
      'the production Worker must persist the start permit through its CAS');
    assert.equal(afterRealStartRoom.status, 'playing');
    console.log('[full-game] REAL WORKER START PASS', JSON.stringify({
      transition: beforeRealStart.status + '->' + afterRealStartRoom.status,
      permitGeneration: afterRealStartRoot.startPermit.generation,
      permitHostPlayerId: afterRealStartRoot.startPermit.hostPlayerId,
      permitPlayerIds: afterRealStartRoot.startPermit.playerIds,
      roomPlayerIds: afterRealStartRoom.playerIds,
      roomRev: afterRealStartRoom.rev
    }));
    // Keep the in-process Worker bridge installed for subsequent trusted
    // seat activation/rejoin checks; only its non-Worker requests delegate to
    // originalFetch. Restoring native fetch here would break later Worker calls.
    // The Worker start permit is intentionally expired after the initial start.
    // R1 -> R2 is a trusted sealed-round advance, not a second game start.
    await env.withSecurityRulesDisabled(async context => {
      await context.firestore().collection('GudongRoomSecurity').doc(roomDocId)
        .set({ startPermit: { ...permit, expiresAt: Timestamp.fromMillis(Date.now() - 60000) } }, { merge: true });
    });

    // The test provisions the trusted Root/Seat/UID fixture with Rules disabled,
    // just as the Worker does in production. Load the production RoomSecurity
    // module only after the eight fixture joins and game start, so this
    // Firestore Emulator test does not send emulator ID tokens to the deployed
    // Cloudflare Worker (which correctly rejects non-production Firebase tokens).
    // Subsequent signInSeat calls execute the real afterJoin verification.
    await env.withSecurityRulesDisabled(async context => {
      await context.firestore().collection('GudongRoomSecurity').doc(roomDocId)
        .set({ gameId: String(GD.Net.room().gameId || '') }, { merge: true });
    });
    // Preserve the underlying Net join before RoomSecurity wraps it. This Emulator-only
    // integration uses seeded trusted Root/Seat/UID fixtures and intentionally has no
    // production Worker URL; use the underlying Firestore join only to reattach the
    // coordinator subscription, while all seat verification still runs via afterJoin.
    // Reproduce the formal same-UID/multiple-tab observer case through the real
    // Net join/write path. Two distinct per-tab IDs must collapse to one public
    // presence row for the same authenticated UID.
    const observerEmail = 'ci-same-uid-observer@gudong-ci.invalid';
    const observerCredential = await auth.createUserWithEmailAndPassword(observerEmail, password);
    const observerUid = String(observerCredential.user.uid);
    await observerCredential.user.getIdToken(true);
    for (const observerId of ['obs_ci_same_uid_tab_a', 'obs_ci_same_uid_tab_b']) {
      GD.Net.setMyId(observerId);
      await joinForEmulatorSubscription({
        code: roomCode, name: '同 UID 觀戰者', asMode: 'online',
        spectatorOnly: true, fillBots: false, requireExistingRoom: true
      });
    }
    const sameUidPresenceSnapshot = await roomRef.get();
    const sameUidPresence = (sameUidPresenceSnapshot.data().spectators || [])
      .filter(item => String(item && item.uid || '') === observerUid);
    assert.equal(sameUidPresence.length, 1,
      'two observer tabs authenticated as the same UID must persist only one public spectator row');
    assert.equal(sameUidPresence[0].id, 'obs_ci_same_uid_tab_b',
      'the latest active observer tab must own the canonical presence row');

    // The observer join above deliberately reused this single Net instance and
    // therefore replaced its page-session lease. Re-enter as the original host
    // through the raw join before switching back through the eight human UIDs;
    // afterJoin alone cannot resurrect a session that the observer superseded.
    await GD.Net.leave(true, true);
    await signInSeat(auth, host, password, true);
    await joinForEmulatorSubscription({
      code: roomCode, name: '真人測試1', asMode: 'online',
      fillBots: false, requireExistingRoom: true
    });
    const postObserverHostActivation = await GD.RoomSecurity.activateOwnSeat(GD.Net.room());
    assert.equal(postObserverHostActivation.active, true,
      'host must reclaim a fresh page-session lease after the shared-client observer test');
    assert.equal(await GD.RoomSecurity.afterJoin(GD.Net.room()), true,
      'host Seat/UID authority must refresh after the observer session is detached');

    for (const identity of identities) {
      await signInSeat(auth, identity, password);
    }

    for (let round = 1; round <= 3; round++) {
      let safety = 0;
      while (GD.Net.room().status === 'playing') {
        assert.ok(++safety <= 8, 'inspection/action loop must terminate');
        const current = GD.Net.room();
        const playerId = current.currentTurnPlayerId;
        const currentRound = GD.U.curRound(current);
        const player = GD.U.byId(current, playerId);
        const quota = GD.Rules.inspectQuota(player);
        const actingIdentity = identities.find(identity => identity.playerId === playerId);
        await signInSeat(auth, actingIdentity, password);
        const committed = await GD.Net.act(draft => {
          const rd = GD.U.curRound(draft);
          const log = GD.Engine.log(draft, playerId);
          for (const beast of rd.beasts) {
            if (log.inspect.length >= quota) break;
            assert.ok(GD.Engine.inspect(draft, playerId, beast.name),
              'Net/Firestore human inspection must resolve');
          }
          log.step = 'c';
          const next = draft.players.find(candidate => !rd.passOrder.includes(candidate.id));
          return GD.Engine.pass(draft, playerId, next && next.id);
        });
        assert.equal(committed, true, 'inspection and turn handoff must commit through Net');
        assert.equal(Number(GD.U.curRound(GD.Net.room()).roundNum), round);
      }

      const roundState = GD.U.curRound(GD.Net.room());
      assert.equal(GD.Net.room().status, 'discussion');
      assert.equal(roundState.speechOrder.length, 8);
      for (const playerId of [...roundState.speechOrder]) {
        const speakerIdentity = identities.find(identity => identity.playerId === playerId);
        await signInSeat(auth, speakerIdentity, password);
        const spoken = await GD.Net.act(draft => GD.Engine.speak(draft, playerId, {
          text: 'Firebase Emulator 真人完整一局：公開查驗觀察與推論。',
          source: 'human'
        }));
        assert.equal(spoken, true, 'human speech must commit through Net/Firestore');
      }

      assert.equal(GD.Net.room().status, 'voting');
      const beasts = GD.U.curRound(GD.Net.room()).beasts;
      for (const player of GD.Net.room().players) {
        const voterIdentity = identities.find(identity => identity.playerId === player.id);
        await signInSeat(auth, voterIdentity, password);
        const restoreState = await GD.Net.restoreOwnVoteReceipt(GD.Net.room(), 'beast', true);
        assert.ok(['none', 'submitted'].includes(restoreState),
          'each human voter must finish own-receipt recovery before submitting; state=' + restoreState);
        const voted = await GD.Net.submitVote({
          [beasts[0].name]: 1
        });
        assert.equal(voted && voted.ok, true,
          'each human beast ballot must use the production private receipt + commitment pipeline; result=' + JSON.stringify(voted));
        assert.equal(voted.serverConfirmed, true,
          'each human beast ballot must receive server confirmation');
      }
      // The coordinator is a separate live client in production. This test
      // reuses one Net instance while switching Auth UIDs, so explicitly return
      // to the trusted host and run the same production settlement retry.
      await signInSeat(auth, host, password);
      // The harness switches eight UIDs through one Auth/Net instance, unlike
      // production where the coordinator remains a separate authenticated client.
      // signInSeat above performs the real Worker activation and afterJoin
      // flow. afterJoin commits the refreshed trusted Root/Seat state, which
      // re-evaluates the production coordinator subscription; a second raw
      // Net.join here would unnecessarily leave/rewrite a live voting room.
      const coordinatorRoom = GD.Net.room();
      assert.equal(coordinatorRoom && coordinatorRoom.roomId, roomCode,
        'host re-authentication must retain the production coordinator room subscription');
      assert.equal(GD.RoomSecurity.hasAuthority(coordinatorRoom), true,
        'coordinator listener must start only after the host has fresh trusted authority');
      let publishedProgress = null;
      for (let attempt = 0; attempt < 60; attempt++) {
        const latest = GD.Net.room();
        const progress = latest && latest.voteProgress;
        if (progress && progress.phase === 'beast' &&
            Number(progress.roundNum) === round &&
            Number(progress.submittedCount) === 8 &&
            Number(progress.totalCount) === 8 &&
            Number(progress.pendingCount) === 0) {
          publishedProgress = progress;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (!publishedProgress) {
        let voteProgressDiagnostic = null;
        await env.withSecurityRulesDisabled(async context => {
          const adminDb = context.firestore();
          const gameId = String(GD.Net.room().gameId || '');
          const roundKey = gameId + '_r' + round;
          const commitmentCollection = adminDb.collection('GudongOnlineGame').doc(roomDocId)
            .collection('roundVoteCommitments').doc(roundKey).collection('players');
          const [receipts, commitments, matchingCommitments, rootSnap] = await Promise.all([
            adminDb.collection('GudongOnlineGame').doc(roomDocId)
              .collection('roundVoteReceipts').doc(roundKey).collection('players').get(),
            commitmentCollection.get(),
            commitmentCollection.where('gameId', '==', gameId).where('roundNum', '==', round).get(),
            adminDb.doc('GudongRoomSecurity/' + roomDocId).get()
          ]);
          const summarize = snapshot => snapshot.docs.map(doc => {
            const row = doc.data() || {};
            return { id: doc.id, playerId: row.playerId || '', receiptId: row.receiptId || '',
              gameId: row.gameId || '', roundNum: row.roundNum, authUid: row.authUid || '' };
          });
          voteProgressDiagnostic = {
            gameId, round,
            receiptCount: receipts.size,
            receiptRows: summarize(receipts),
            commitmentCount: commitments.size,
            commitmentRows: summarize(commitments),
            matchingCommitmentCount: matchingCommitments.size,
            matchingCommitmentRows: summarize(matchingCommitments),
            rootActivePlayerIds: rootSnap.exists
              ? (rootSnap.data().activePlayerIds || []).map(String) : [],
            localProgress: GD.Net.room() && GD.Net.room().voteProgress || null
          };
        });
        console.error('[full-game][vote-progress-diagnostic]', JSON.stringify(voteProgressDiagnostic));
      }
      assert.ok(publishedProgress,
        'coordinator subscription must publish eight committed human ballots before settlement; progress=' +
        JSON.stringify(GD.Net.room() && GD.Net.room().voteProgress || null));
      const roundRetry = await GD.Net.retryVoteSettlement('beast');
      if (!roundRetry || !roundRetry.ok) {
        // Failure-only diagnostics use the Emulator's rules-disabled fixture
        // context for observation only. They never write or substitute votes.
        let diagnostic = {
          phase: 'beast', round, retryResult: roundRetry,
          localStatus: GD.Net.room().status,
          localGameId: GD.Net.room().gameId || '',
          localRoomId: GD.Net.room().roomId || '',
          localCurrentRoundIdx: GD.Net.room().currentRoundIdx,
          localRoundNum: (GD.U.curRound(GD.Net.room()) || {}).roundNum,
          localVoteProgress: GD.Net.room().voteProgress || null,
          localCoordinator: GD.RoomSecurity.isCoordinator(GD.Net.room()),
          localAuthority: GD.RoomSecurity.hasAuthority(GD.Net.room()),
          authUid: String(auth.currentUser && auth.currentUser.uid || ''),
          netPlayerId: String(GD.Net.myId || ''),
          hostId: GD.Net.room().hostId || ''
        };
        await env.withSecurityRulesDisabled(async context => {
          const adminDb = context.firestore();
          const [rootSnap, roomStateSnap, receiptSnap, markerSnap] = await Promise.all([
            adminDb.doc('GudongRoomSecurity/' + roomDocId).get(),
            adminDb.doc('GudongOnlineGame/' + roomDocId).get(),
            adminDb.collection('GudongOnlineGame').doc(roomDocId)
              .collection('roundVoteReceipts').doc(String(GD.Net.room().gameId) + '_r' + round)
              .collection('players').get(),
            adminDb.collection('GudongOnlineGame').doc(roomDocId)
              .collection('roundVoteCommitments').doc(String(GD.Net.room().gameId) + '_r' + round)
              .collection('players').get()
          ]);
          const root = rootSnap.exists ? rootSnap.data() || {} : {};
          const persisted = roomStateSnap.exists ? roomStateSnap.data() || {} : {};
          const current = GD.U.curRound(GD.Net.room()) || {};
          const identity = identities.find(item => item.playerId === String(GD.Net.myId)) || null;
          const seat = (GD.Net.room().players || []).find(item => String(item.id) === String(GD.Net.myId)) || null;
          const summarizeRows = snapshot => snapshot.docs.map(item => {
            const row = item.data() || {};
            return {
              id: item.id, playerId: row.playerId || '', receiptId: row.receiptId || '',
              authUid: row.authUid || '', roomId: row.roomId || '', gameId: row.gameId || '',
              roundNum: row.roundNum, schema: row.schema,
              submittedAt: row.submittedAt || null,
              totalSpent: Object.prototype.hasOwnProperty.call(row, 'totalSpent') ? row.totalSpent : undefined
            };
          });
          diagnostic = {
            ...diagnostic,
            localStatus: GD.Net.room().status,
            localPhase: GD.Net.room().phase || '', localGameId: GD.Net.room().gameId || '',
            localRoomId: GD.Net.room().roomId || '', localCurrentRoundIdx: GD.Net.room().currentRoundIdx,
            localVoteProgress: GD.Net.room().voteProgress || null,
            localVoteSealRound: GD.Net.room().voteSealRound || 0,
            localCoordinator: GD.RoomSecurity.isCoordinator(GD.Net.room()),
            localAuthority: GD.RoomSecurity.hasAuthority(GD.Net.room()),
            authUid: String(auth.currentUser && auth.currentUser.uid || ''),
            netPlayerId: String(GD.Net.myId || ''),
            seatId: seat && seat.id || '', seatAuthUid: seat && seat.authUid || '',
            hostId: GD.Net.room().hostId || '',
            expectedIdentityUid: identity && identity.uid || '',
            retryResult: roundRetry,
            root: {
              exists: rootSnap.exists, schema: root.schema, roomId: root.roomId,
              hostUid: root.hostUid, hostPlayerId: root.hostPlayerId, gameId: root.gameId,
              generation: root.generation, forcedClosed: root.forcedClosed === true,
              activeSeats: root.activeSeats, pendingSeats: root.pendingSeats,
              activePlayerIds: root.activePlayerIds || [], activeBindings: root.activeBindings || {}
            },
            persistedRoom: {
              exists: roomStateSnap.exists, roomId: persisted.roomId, gameId: persisted.gameId,
              status: persisted.status, hostId: persisted.hostId,
              currentRoundIdx: persisted.currentRoundIdx, voteProgress: persisted.voteProgress || null,
              voteSealRound: persisted.voteSealRound || 0, forcedClosed: persisted.forcedClosed === true,
              playerIds: persisted.playerIds || []
            },
            localRound: {
              roundNum: current.roundNum, votesCount: Object.keys(current.votes || {}).length,
              voteResultsPresent: !!current.voteResults,
              votePhaseAudit: current.votePhaseAudit || null
            },
            receipts: summarizeRows(receiptSnap),
            commitments: summarizeRows(markerSnap)
          };
        });
        console.error('[full-game] trusted beast settlement diagnostic', JSON.stringify(diagnostic));
      }
      assert.equal(roundRetry && roundRetry.ok, true,
        'trusted coordinator must seal and finalize the eight immutable round receipts; result=' + JSON.stringify(roundRetry));

      // retryVoteSettlement reports that the trusted seal/finalize pipeline was
      // queued; its Firestore transaction and room subscription complete
      // asynchronously. Wait for the persisted result and then for Net to
      // observe that same settled round before asserting or advancing.
      let persistedSettledRound = null;
      let observedSettledRound = null;
      const settlementDeadline = Date.now() + 20000;
      while (Date.now() < settlementDeadline) {
        const snapshot = await roomRef.get();
        const persistedRoom = snapshot.exists ? decodeEmulatorRoom(snapshot.data() || {}) : {};
        // A trusted finalizer can finish the round before this test's polling
        // continuation resumes. Engine.advance appends the next round and moves
        // currentRoundIdx, so looking only at rounds[currentRoundIdx] loses the
        // just-settled round and falsely reports a missing result.
        const persistedRound = Array.isArray(persistedRoom.rounds)
          ? persistedRoom.rounds.find(item => Number(item && item.roundNum) === Number(round))
          : null;
        if (persistedRound && persistedRound.voteResults &&
            persistedRound.votePhaseAudit && persistedRound.votePhaseAudit.status === 'tallied' &&
            Object.keys(persistedRound.votes || {}).length === 8) {
          persistedSettledRound = persistedRound;
          const latestRoom = GD.Net.room();
          const latestRound = latestRoom && Array.isArray(latestRoom.rounds)
            ? latestRoom.rounds.find(item => Number(item && item.roundNum) === Number(round))
            : null;
          if (latestRound && latestRound.voteResults &&
              latestRound.votePhaseAudit && latestRound.votePhaseAudit.status === 'tallied' &&
              Object.keys(latestRound.votes || {}).length === 8) {
            observedSettledRound = latestRound;
            break;
          }
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (!persistedSettledRound) {
        const failureSnapshot = await roomRef.get();
        const failureRoom = failureSnapshot.exists ? decodeEmulatorRoom(failureSnapshot.data() || {}) : {};
        const failureRootSnapshot = await GD.Net.firestore().collection('GudongRoomSecurity').doc(roomDocId).get();
        const failureRoot = failureRootSnapshot.exists ? failureRootSnapshot.data() || {} : {};
        let failureMarkers = null;
        let failureReceipts = null;
        // Collection listing is intentionally restricted by production Rules.
        // Use the Emulator's rules-disabled fixture context for read-only
        // diagnostics only; this context never writes or submits ballots.
        let ownUidRecord = null;
        let ownSeatRecord = null;
        let trustedRoundSeal = null;
        await env.withSecurityRulesDisabled(async context => {
          const diagnosticDb = context.firestore();
          const roundKey = String(failureRoom.gameId || '') + '_r' + String(round);
          const uid = String(auth.currentUser && auth.currentUser.uid || '');
          const playerId = String(GD.Net.myId || '');
          const [markerSnapshot, receiptSnapshot, uidSnapshot, seatSnapshot, sealSnapshot] = await Promise.all([
            diagnosticDb.collection('GudongOnlineGame').doc(roomDocId)
              .collection('roundVoteCommitments').doc(roundKey).collection('players').get(),
            diagnosticDb.collection('GudongOnlineGame').doc(roomDocId)
              .collection('roundVoteReceipts').doc(roundKey).collection('players').get(),
            diagnosticDb.collection('GudongRoomSecurity').doc(roomDocId)
              .collection('generations').doc(String(failureRoot.generation || '')).collection('uids').doc(uid).get(),
            diagnosticDb.collection('GudongRoomSecurity').doc(roomDocId)
              .collection('generations').doc(String(failureRoot.generation || '')).collection('seats').doc(playerId).get(),
            diagnosticDb.collection('GudongRoomSecurity').doc(roomDocId)
              .collection('roundSeals').doc(roundKey).get()
          ]);
          failureMarkers = markerSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
          failureReceipts = receiptSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
          ownUidRecord = uidSnapshot.exists ? uidSnapshot.data() : null;
          ownSeatRecord = seatSnapshot.exists ? seatSnapshot.data() : null;
          trustedRoundSeal = sealSnapshot.exists ? sealSnapshot.data() : null;
        });
        console.error('[full-game] beast seal persisted-state diagnostic', JSON.stringify({
          round, retryResult: roundRetry, authUid: String(auth.currentUser && auth.currentUser.uid || ''),
          netPlayerId: String(GD.Net.myId || ''),
          localCoordinator: GD.RoomSecurity.isCoordinator(GD.Net.room()),
          localAuthority: GD.RoomSecurity.hasAuthority(GD.Net.room()),
          root: {
            exists: failureRootSnapshot.exists, schema: failureRoot.schema, roomId: failureRoot.roomId,
            gameId: failureRoot.gameId, generation: failureRoot.generation,
            hostUid: failureRoot.hostUid, hostPlayerId: failureRoot.hostPlayerId,
            activePlayerIds: failureRoot.activePlayerIds || [], activeBindings: failureRoot.activeBindings || {}
          },
          persistedRoom: {
            exists: failureSnapshot.exists, roomId: failureRoom.roomId, gameId: failureRoom.gameId,
            status: failureRoom.status, hostId: failureRoom.hostId,
            currentRoundIdx: failureRoom.currentRoundIdx, voteSealRound: failureRoom.voteSealRound,
            voteProgress: failureRoom.voteProgress || null
          },
          persistedRound: Array.isArray(failureRoom.rounds)
            ? failureRoom.rounds.find(item => Number(item && item.roundNum) === Number(round)) || null
            : null,
          persistedRoundKeys: Array.isArray(failureRoom.rounds)
            ? failureRoom.rounds.map(item => Number(item && item.roundNum) || null) : null,
          localRound: GD.U.curRound(GD.Net.room()),
          commitmentMarkers: failureMarkers,
          receipts: failureReceipts,
          ownUidRecord,
          ownSeatRecord,
          trustedRoundSeal
        }));
      }
      assert.ok(persistedSettledRound,
        'trusted seal pipeline must persist the eight-ballot beast result; persisted=' +
        JSON.stringify(persistedSettledRound));
      assert.ok(observedSettledRound,
        'Net subscription must observe the persisted eight-ballot beast result before advancing');
      const settledRound = observedSettledRound;
      assert.equal(Object.keys(settledRound.votes).length, 8);
      assert.equal(settledRound.votePhaseAudit.status, 'tallied');
      // Verify the immutable trusted seal itself, not only the public phase marker.
      let trustedBeastSeal = null;
      await env.withSecurityRulesDisabled(async context => {
        const gameKey = String(GD.Net.room().gameId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
        const sealSnapshot = await context.firestore()
          .doc('GudongRoomSecurity/' + roomDocId + '/roundSeals/' + gameKey + '_r' + round).get();
        trustedBeastSeal = sealSnapshot.exists ? sealSnapshot.data() : null;
      });
      assert.ok(trustedBeastSeal, 'each beast round must have an immutable trusted round seal');
      assert.equal(trustedBeastSeal.gameId, GD.Net.room().gameId);
      assert.equal(Number(trustedBeastSeal.roundNum), round);
      assert.equal(trustedBeastSeal.sealedBy, host.uid);
      const advanceDeadline = Date.now() + 12000;
      while (Date.now() < advanceDeadline) {
        const latest = GD.Net.room();
        const latestRound = latest && GD.U.curRound(latest);
        const latestRoundNum = Number(latestRound && latestRound.roundNum) || 0;
        if ((round < 3 && latest && latest.status === 'playing' && latestRoundNum === round + 1) ||
            (round === 3 && latest && latest.status === 'person_voting')) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const activeRound = GD.U.curRound(GD.Net.room());
      const activeRoundNum = Number(activeRound && activeRound.roundNum) || 0;
      if (round < 3) {
        assert.equal(GD.Net.room().status, 'playing',
          'a sealed/tallied round must automatically enter the next playing phase without a host click');
        assert.equal(activeRoundNum, round + 1,
          'automatic progression must advance exactly one round');
        assert.equal(GD.Net.room().currentRoundIdx, round,
          'automatic progression must not skip or repeat a round');
      } else {
        assert.equal(GD.Net.room().status, 'person_voting',
          'the final beast round must automatically enter person voting');
      }
      if (round < 3) {
        assert.equal(GD.Net.room().status, 'playing');
        assert.equal(Number(GD.U.curRound(GD.Net.room()).roundNum), round + 1);
        assert.equal(GD.Net.room().currentRoundIdx, round);
      } else {
        assert.equal(GD.Net.room().status, 'person_voting');
      }
    }

    for (let index = 0; index < 8; index++) {
      const voterIdentity = identities[index];
      const target = identities[(index + 1) % 8].playerId;
      await signInSeat(auth, voterIdentity, password);
      const restoreState = await GD.Net.restoreOwnVoteReceipt(GD.Net.room(), 'person', true);
      assert.ok(['none', 'submitted'].includes(restoreState),
        'each final voter must finish own person-receipt recovery before submitting; state=' + restoreState);
      const submitted = await GD.Net.submitPersonVote(target);
      assert.equal(submitted && submitted.ok, true,
        'each final human identification vote must use the production Net receipt/commitment pipeline; result=' + JSON.stringify(submitted));
      assert.equal(submitted.serverConfirmed, true,
        'each final human identification vote must receive server confirmation');
    }

    // The real client finalizes immutable person-vote receipts from the trusted
    // coordinator account. Re-authenticate the host and request the existing
    // trusted seal retry rather than bypassing receipts with Engine.personVote.
    await signInSeat(auth, host, password);
    const personCoordinatorRoom = await joinForEmulatorSubscription({
      code: roomCode, name: '真人測試1', asMode: 'online', fillBots: false, requireExistingRoom: true
    });
    assert.equal(personCoordinatorRoom.roomId, roomCode,
      'host reconnect must restore the production person-vote coordinator subscription');
    let personProgress = null;
    for (let attempt = 0; attempt < 60; attempt++) {
      const latest = GD.Net.room();
      const progress = latest && latest.voteProgress;
      if (progress && progress.phase === 'person' &&
          String(progress.gameId || '') === String(latest.gameId || '') &&
          Number(progress.submittedCount) === 8 && Number(progress.totalCount) === 8 &&
          Number(progress.pendingCount) === 0) {
        personProgress = progress;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(personProgress,
      'coordinator subscription must publish eight confirmed person ballots before sealing; progress=' +
      JSON.stringify(GD.Net.room() && GD.Net.room().voteProgress || null));
    // The coordinator subscription may have sealed and finalized the person
    // phase while the test was reconnecting the host. Retry only if the room is
    // still in person_voting; if it is already gameover, the assertions below
    // independently verify the immutable seal, eight receipts and final state.
    const beforePersonRetrySnapshot = await roomRef.get();
    const beforePersonRetryRoom = beforePersonRetrySnapshot.exists
      ? beforePersonRetrySnapshot.data() || {} : {};
    const clientStatusBeforePersonRetry = String(GD.Net.room() && GD.Net.room().status || '');
    console.log('[full-game] person settlement pre-retry state', JSON.stringify({
      firestoreStatus: String(beforePersonRetryRoom.status || ''),
      clientStatus: clientStatusBeforePersonRetry,
      firestoreGameId: String(beforePersonRetryRoom.gameId || ''),
      clientGameId: String(GD.Net.room() && GD.Net.room().gameId || ''),
      progress: GD.Net.room() && GD.Net.room().voteProgress || null
    }));
    if (beforePersonRetryRoom.status === 'person_voting' && clientStatusBeforePersonRetry === 'person_voting') {
      const retry = await GD.Net.retryVoteSettlement('person');
      console.log('[full-game] person settlement retry result', JSON.stringify(retry));
      assert.equal(retry && retry.ok, true,
        'trusted host must be able to retry/finalize the eight confirmed person-vote receipts; result=' + JSON.stringify(retry));
      assert.equal(retry && retry.ok, true,
        'trusted host must be able to retry/finalize the eight confirmed person-vote receipts');
    } else {
      // The Firestore read and Net subscription can straddle the trusted
      // coordinator's automatic finalization. Do not call the phase-guarded
      // retry against a client snapshot that has already moved on; instead
      // wait for the authoritative room document and client subscription to
      // converge on gameover. A non-final state still fails below.
      let settledSnapshot = beforePersonRetrySnapshot;
      const settleDeadline = Date.now() + 20000;
      while (Date.now() < settleDeadline) {
        if (settledSnapshot.exists && settledSnapshot.data().status === 'gameover') break;
        await new Promise(resolve => setTimeout(resolve, 100));
        settledSnapshot = await roomRef.get();
      }
      const settledRoom = settledSnapshot.exists ? settledSnapshot.data() || {} : {};
      assert.equal(settledRoom.status, 'gameover',
        'person settlement may already finish, but must never skip directly to another phase; firestore=' +
        JSON.stringify({ status: settledRoom.status || '', gameId: settledRoom.gameId || '' }));
      assert.equal(GD.Net.room().status, 'gameover',
        'Net subscription must observe automatic trusted person settlement before fallback retry; client=' +
        JSON.stringify({ status: GD.Net.room().status || '', gameId: GD.Net.room().gameId || '' }));
      console.log('[full-game] person settlement already finalized by trusted coordinator');
    }

    let finalData = null;
    const finalDeadline = Date.now() + 20000;
    while (Date.now() < finalDeadline) {
      const finalSnap = await roomRef.get();
      if (finalSnap.exists && finalSnap.data().status === 'gameover') {
        finalData = finalSnap.data();
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(finalData, 'Firestore Emulator must persist the completed human game');
    assert.equal(GD.Net.room().status, 'gameover',
      'production Net client must observe the completed human game');
    assert.ok(GD.Net.room().gameOver, 'final score must be calculated');
    // Read-only Emulator inspection confirms all eight person receipts and the
    // trusted person seal. No Admin context writes or substitutes any ballot.
    let trustedPersonSeal = null;
    let persistedPersonReceipts = [];
    await env.withSecurityRulesDisabled(async context => {
      const diagnosticDb = context.firestore();
      const gameId = String(GD.Net.room().gameId || '');
      const [sealSnapshot, receiptSnapshot] = await Promise.all([
        diagnosticDb.doc('GudongRoomSecurity/' + roomDocId + '/personVoteSeals/' + gameId).get(),
        diagnosticDb.collection('GudongOnlineGame').doc(roomDocId)
          .collection('personVoteReceipts').doc(gameId).collection('players').get()
      ]);
      trustedPersonSeal = sealSnapshot.exists ? sealSnapshot.data() : null;
      persistedPersonReceipts = receiptSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    });
    assert.ok(trustedPersonSeal, 'the eight person votes must be covered by an immutable trusted person seal');
    assert.equal(trustedPersonSeal.gameId, GD.Net.room().gameId);
    assert.equal(trustedPersonSeal.sealedBy, host.uid);
    assert.equal(persistedPersonReceipts.length, 8, 'all eight immutable person receipts must persist');
    assert.equal(new Set(persistedPersonReceipts.map(receipt => receipt.playerId)).size, 8);
    assert.ok(persistedPersonReceipts.every(receipt =>
      receipt.gameId === GD.Net.room().gameId &&
      identities.some(identity => identity.playerId === receipt.playerId && identity.uid === receipt.authUid)));
    assert.ok(Number(finalData.rev) > Number(publicRoom.rev || 0));


    // Reuse the exact room document after a completed game. The new generation
    // starts with a blank gameId, which intentionally makes priorGameId alone
    // insufficient to distinguish the old permit: Rules must also bind the
    // permit to Root.generation.
    const reuseGeneration = 'ci_net_human_full_game_reuse_v2';
    const reuseHost = identities[1];
    const reusePlayers = identities.map((identity, index) => ({
      id: identity.playerId,
      name: '重用房號真人' + (index + 1),
      authUid: identity.uid,
      isBot: false,
      seatStatus: 'active',
      seatIndex: index
    }));
    const reusePlayerIds = reusePlayers.map(player => player.id);
    const reuseBindings = Object.fromEntries(identities.map(item => [item.playerId, item.uid]));
    const reuseRoom = {
      ...finalData,
      roomId: roomCode,
      gameId: '',
      status: 'waiting',
      closed: false,
      forcedClosed: false,
      rev: Number(finalData.rev || 0) + 1,
      hostId: identities[0].playerId,
      hostAuthUid: identities[0].uid,
      players: reusePlayers,
      playerIds: reusePlayerIds,
      playerAuth: identities.map(item => ({ id: item.playerId, uid: item.uid })),
      lobbyPlayers: reusePlayers.map(player => ({
        id: player.id, name: player.name, isBot: false,
        seatStatus: 'active', seatIndex: player.seatIndex,
        reclaimable: false, replacedHumanId: ''
      })),
      spectators: [],
      rounds: [],
      currentRoundIdx: 0,
      plan: null,
      gameOver: null,
      voteSealRound: 0,
      personVoteSealGameId: ''
    };
    const staleGenerationPermit = {
      ...permit,
      generation,
      priorGameId: '',
      expiresAt: Timestamp.fromMillis(Date.now() + 60000)
    };
    await GD.Net.leave(true, true);
    await env.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, 'GudongOnlineGame', roomDocId), reuseRoom);
      await setDoc(doc(adminDb, 'GudongRoomSecurity', roomDocId), {
        schema: 2,
        roomId: roomCode,
        generation: reuseGeneration,
        hostUid: identities[0].uid,
        hostPlayerId: identities[0].playerId,
        activeSeats: 8,
        pendingSeats: 0,
        activePlayerIds: reusePlayerIds,
        activeBindings: reuseBindings,
        activeUids: identities.map(item => item.uid),
        startPermit: staleGenerationPermit
      });
      for (const identity of identities) {
        const seat = {
          roomId: roomCode, playerId: identity.playerId, authUid: identity.uid,
          generation: reuseGeneration, schema: 2, active: true
        };
        await setDoc(doc(adminDb, 'GudongRoomSecurity', roomDocId,
          'generations', reuseGeneration, 'seats', identity.playerId), seat);
        await setDoc(doc(adminDb, 'GudongRoomSecurity', roomDocId,
          'generations', reuseGeneration, 'uids', identity.uid), { ...seat, playerId: identity.playerId });
      }
    });

    // Same old host + same room + same blank priorGameId: the old generation's
    // still-unexpired permit must fail specifically at the generation check.
    GD.Net.setMyId(identities[0].playerId);
    await auth.signInWithEmailAndPassword(identities[0].email, password);
    await auth.currentUser.getIdToken(true);
    const reusedRoomRef = GD.Net.firestore().doc('GudongOnlineGame/' + roomDocId);
    await assert.rejects(
      reusedRoomRef.update({ status: 'playing', rev: reuseRoom.rev + 1 }),
      error => error && error.code === 'permission-denied',
      'a valid-looking prior-generation permit must be rejected after room reuse'
    );
    console.log('[room-reuse] old-generation permit denied for same room/host/roster: PASS');

    // Simulate host succession in the reused room. A permit for the former host
    // is rejected even when its generation field is rewritten to the new one.
    const oldHostPermit = {
      ...staleGenerationPermit,
      generation: reuseGeneration,
      hostUid: identities[0].uid,
      hostPlayerId: identities[0].playerId
    };
    await env.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, 'GudongOnlineGame', roomDocId), {
        hostId: reuseHost.playerId,
        hostAuthUid: reuseHost.uid
      }, { merge: true });
      await setDoc(doc(adminDb, 'GudongRoomSecurity', roomDocId), {
        hostUid: reuseHost.uid,
        hostPlayerId: reuseHost.playerId,
        startPermit: oldHostPermit
      }, { merge: true });
    });
    await auth.signInWithEmailAndPassword(identities[0].email, password);
    await auth.currentUser.getIdToken(true);
    await assert.rejects(
      reusedRoomRef.update({ status: 'playing', rev: reuseRoom.rev + 2 }),
      error => error && error.code === 'permission-denied',
      'the former host permit must be rejected after trusted host succession'
    );
    console.log('[room-reuse] former-host permit denied after host succession: PASS');

    const reuseWorkerRoom = { ...reuseRoom, hostId: reuseHost.playerId };
    const reuseRootForPermit = {
      schema: 2,
      roomId: roomCode,
      generation: reuseGeneration,
      gameId: '',
      hostUid: reuseHost.uid,
      hostPlayerId: reuseHost.playerId,
      activeSeats: 8,
      pendingSeats: 0,
      activePlayerIds: reusePlayerIds,
      activeBindings: reuseBindings
    };
    const reuseEligibility = roomAuthWorker.__test.startEligibility(
      reuseWorkerRoom, reuseRootForPermit, reuseHost.uid
    );
    assert.equal(reuseEligibility.humanCount, 8);
    const reuseProjection = roomAuthWorker.__test.startRosterProjection(reuseWorkerRoom);
    const reusePermit = {
      schema: 1,
      roomId: roomCode,
      hostUid: reuseHost.uid,
      hostPlayerId: reuseHost.playerId,
      generation: reuseGeneration,
      priorGameId: '',
      expiresAt: Timestamp.fromMillis(Date.now() + 60000),
      playerIds: reuseProjection.playerIds,
      playerAuth: reuseProjection.playerAuth,
      lobbyPlayers: reuseProjection.lobbyPlayers
    };
    await env.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'GudongRoomSecurity', roomDocId), {
        startPermit: reusePermit
      }, { merge: true });
    });
    GD.Net.setMyId(reuseHost.playerId);
    await auth.signInWithEmailAndPassword(reuseHost.email, password);
    await auth.currentUser.getIdToken(true);
    const reusedJoined = await joinForEmulatorSubscription({
      code: roomCode, name: '重用房號真人2', asMode: 'online',
      fillBots: false, requireExistingRoom: true
    });
    assert.equal(reusedJoined.players.length, 8);
    assert.equal(reusedJoined.hostId, reuseHost.playerId);
    assert.equal(await GD.RoomSecurity.afterJoin(reusedJoined), true,
      'new-generation successor host must pass trusted Seat/UID verification');
    assert.equal(GD.RoomSecurity.hasAuthority(reusedJoined), true);

    // The former host must be denied by the production button handler with a
    // visible message after Root/public-host succession.
    const realAuthorizeStart = GD.RoomSecurity.authorizeStart.bind(GD.RoomSecurity);
    GD.RoomSecurity.authorizeStart = async () => ({ authorized: true, humanCount: 8 });
    // This is an explicit Auth switch outside signInSeat; stop the successor
    // host's page heartbeat before applying the former host's token.
    await GD.RoomSecurity.pausePresence();
    GD.Net.setMyId(identities[0].playerId);
    await auth.signInWithEmailAndPassword(identities[0].email, password);
    await auth.currentUser.getIdToken(true);
    // The reused room has a new Trusted Root generation. Rejoin the former
    // host's exact public seat first (it may have been marked away by the prior
    // page/session handoff), then refresh its own Seat/UID lease. It remains a
    // normal player, but must not regain host authority.
    const formerHostJoined = await joinForEmulatorSubscription({
      code: roomCode, name: '真人測試1', asMode: 'online',
      fillBots: false, requireExistingRoom: true
    });
    assert.ok((formerHostJoined.players || []).some(player =>
      player && player.id === identities[0].playerId && !player.isBot),
      'former host must rejoin only their exact existing human seat');
    const formerHostActivation = await GD.RoomSecurity.activateOwnSeat(GD.Net.room());
    assert.equal(formerHostActivation && formerHostActivation.active, true,
      'former host must retain/reactivate their own seat in the new generation');
    assert.equal(await GD.RoomSecurity.afterJoin(GD.Net.room(), { startPresence: false }), true,
      'former host must refresh their new-generation Seat/UID binding before the host-only Start denial');
    assert.equal(GD.RoomSecurity.hasAuthority(GD.Net.room()), true);
    await GD.UI._acts.startNow();
    assert.match(GD.UI.lastToast, /可信座位授權的房主|目前.*房主/,
      'former host pressing Start must receive a visible denial');

    // The former-host denial may demote/detach this shared Net instance.
    // Rejoin the successor host before checking that the legitimate host can start.
    GD.Net.setMyId(reuseHost.playerId);
    await auth.signInWithEmailAndPassword(reuseHost.email, password);
    await auth.currentUser.getIdToken(true);
    const successorRejoined = await joinForEmulatorSubscription({
      code: roomCode, name: '重用房號真人2', asMode: 'online',
      fillBots: false, requireExistingRoom: true
    });
    assert.equal(successorRejoined.hostId, reuseHost.playerId);
    const successorActivation = await GD.RoomSecurity.activateOwnSeat(GD.Net.room());
    assert.equal(successorActivation.active, true,
      'successor host must reclaim a fresh page-session lease after former-host denial');
    // This integration harness switches eight Firebase Auth UIDs inside one
    // page. Keep the presence timer paused here so a background heartbeat from
    // the shared page cannot race the explicit successor-host start assertion.
    assert.equal(await GD.RoomSecurity.afterJoin(GD.Net.room(), { startPresence: false }), true,
      'successor host must refresh trusted Seat/UID authority before starting');
    await GD.UI._acts.startNow();
    assert.equal(GD.Net.room().status, 'playing',
      'new-generation trusted host must start the reused room through the production button handler');
    GD.RoomSecurity.authorizeStart = realAuthorizeStart;
    const reusedPersisted = await reusedRoomRef.get();
    assert.equal(reusedPersisted.data().status, 'playing',
      'reused room must persist the second game transition to playing');
    assert.notEqual(String(reusedPersisted.data().gameId || ''), '',
      'reused room must receive a fresh gameId after successful second start');
    console.log('[room-reuse] same roomId new generation 8/8 host start → playing: PASS');

    // Separate Emulator fixture: a new UID has already been approved for a
    // vacant seat in an active game. The real Net join + RoomSecurity afterJoin
    // must let that UID sit back in the exact seat under deployed Rules.
    const approvedRoomCode = '6843';
    const approvedRoomDocId = 'v9_room_' + approvedRoomCode;
    const approvedGeneration = generation;
    const approvedPlayerId = 'p_ci-approved-midgame';
    const approvedEmail = 'ci-approved-midgame@gudong-ci.invalid';
    const unapprovedEmail = 'ci-unapproved-midgame@gudong-ci.invalid';
    const approvedCredential = await auth.createUserWithEmailAndPassword(approvedEmail, password);
    const approvedUid = String(approvedCredential.user.uid);
    await approvedCredential.user.getIdToken(true);
    const unapprovedCredential = await auth.createUserWithEmailAndPassword(unapprovedEmail, password);
    const unapprovedUid = String(unapprovedCredential.user.uid);
    await unapprovedCredential.user.getIdToken(true);
    const approvedRoomRef = GD.Net.firestore().doc('GudongOnlineGame/' + approvedRoomDocId);
    const approvedRootRef = GD.Net.firestore().doc('GudongRoomSecurity/' + approvedRoomDocId);
    await env.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore();
      const adminRoomRef = doc(adminDb, 'GudongOnlineGame', approvedRoomDocId);
      const adminRootRef = doc(adminDb, 'GudongRoomSecurity', approvedRoomDocId);
      const roomHost = identities[0];
      const hostSeat = {
        roomId: approvedRoomCode, playerId: roomHost.playerId, authUid: roomHost.uid,
        generation: approvedGeneration, schema: 2, active: true
      };
      const approvedSeat = {
        roomId: approvedRoomCode, playerId: approvedPlayerId, authUid: approvedUid,
        generation: approvedGeneration, schema: 2, active: true
      };
      await setDoc(adminRoomRef, {
        roomId: approvedRoomCode, gameId: 'game_approved_midgame',
        appVersion: '10.12.4',
        status: 'discussion', phase: 'discussion', rev: 1,
        updatedAt: Date.now(), lastActivityAt: Date.now(),
        hostId: roomHost.playerId, hostAuthUid: roomHost.uid,
        playerIds: [roomHost.playerId, approvedPlayerId],
        playerAuth: [
          { id: roomHost.playerId, uid: roomHost.uid },
          { id: approvedPlayerId, uid: approvedUid }
        ],
        lobbyPlayers: [
          { id: roomHost.playerId, name: '房主', isBot: false, seatStatus: 'active', seatIndex: 0 },
          { id: approvedPlayerId, name: '中途接座', isBot: false, seatStatus: 'active', seatIndex: 1 }
        ],
        players: [
          { id: roomHost.playerId, name: '房主', authUid: roomHost.uid, isBot: false, seatStatus: 'active', seatIndex: 0 },
          { id: approvedPlayerId, name: '中途接座', authUid: approvedUid, isBot: false, seatStatus: 'active', seatIndex: 1 }
        ],
        spectators: []
      });
      await setDoc(adminRootRef, {
        schema: 2, roomId: approvedRoomCode, gameId: 'game_approved_midgame',
        generation: approvedGeneration, hostUid: roomHost.uid, hostPlayerId: roomHost.playerId,
        activeSeats: 2, pendingSeats: 0,
        activePlayerIds: [roomHost.playerId, approvedPlayerId],
        activeBindings: { [roomHost.playerId]: roomHost.uid, [approvedPlayerId]: approvedUid }
      });
      for (const [playerId, uid, seat] of [
        [roomHost.playerId, roomHost.uid, hostSeat],
        [approvedPlayerId, approvedUid, approvedSeat]
      ]) {
        await setDoc(doc(adminDb, 'GudongRoomSecurity', approvedRoomDocId,
          'generations', approvedGeneration, 'seats', playerId), seat);
        await setDoc(doc(adminDb, 'GudongRoomSecurity', approvedRoomDocId,
          'generations', approvedGeneration, 'uids', uid), { ...seat, playerId });
      }
    });

    await GD.Net.leave(true, true);
    GD.Net.setMyId(approvedPlayerId);
    await auth.signInWithEmailAndPassword(approvedEmail, password);
    await auth.currentUser.getIdToken(true);
    const approvedJoined = await joinForEmulatorSubscription({
      code: approvedRoomCode, name: '中途接座', asMode: 'online',
      fillBots: false, requireExistingRoom: true
    });
    assert.ok(approvedJoined.players.some(player =>
      player.id === approvedPlayerId && player.authUid === approvedUid),
      'approved mid-game UID must sit back in the exact approved seat');
    assert.equal(await GD.RoomSecurity.afterJoin(approvedJoined), true,
      'approved mid-game UID must pass the real server-read Seat/UID/Root verification');
    assert.equal(GD.RoomSecurity.hasAuthority(approvedJoined), true,
      'approved mid-game UID must hold an active trusted seat binding');
    const approvedSeatRead = await GD.Net.firestore().doc(
      'GudongRoomSecurity/' + approvedRoomDocId + '/generations/' +
      approvedGeneration + '/seats/' + approvedPlayerId
    ).get();
    assert.equal(approvedSeatRead.exists, true,
      'Firestore Rules must allow the approved UID to read its own active seat');
    const approvedPersisted = await approvedRoomRef.get();
    assert.equal((approvedPersisted.data().spectators || []).some(item =>
      String(item.uid || '') === approvedUid), false,
      'the approved UID must no longer persist as a spectator after sitting back');

    await auth.signInWithEmailAndPassword(unapprovedEmail, password);
    await auth.currentUser.getIdToken(true);
    await assert.rejects(
      GD.Net.firestore().doc('GudongRoomSecurity/' + approvedRoomDocId +
        '/generations/' + approvedGeneration + '/seats/' + approvedPlayerId).get(),
      error => error && error.code === 'permission-denied',
      'an unapproved UID must not read or impersonate another player seat'
    );
    console.log('Firebase Emulator approved mid-game UID seat recovery (approved join + Rules allow; unapproved seat access denied): PASS');

    console.log('Firebase Emulator Net/Firestore human full-game lifecycle (8 distinct Auth UIDs; join → start → inspect → speech → vote → settlement): PASS');
  } finally {
    try { await GD.Net.leave(true, true); } catch (_) {}
    try {
      const activeApp = app || firebase.apps.find(item => item.name !== '[DEFAULT]');
      if (activeApp) await activeApp.delete();
    } catch (_) {}
    await env.cleanup();
  }
}

main().catch(error => {
  console.error('Firebase Emulator Net/Firestore human full-game lifecycle: FAIL', error);
  process.exitCode = 1;
});
