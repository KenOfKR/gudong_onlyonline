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

const tabAuthId = 'ci-net-human-full-game';
const appName = 'gudong-tab-' + tabAuthId;
session.set('gudong_v10_tab_auth_app', tabAuthId);
session.set('gudong_v10_tab_pid', 'p_ci-human-1');

const GD = require('./harness')();
GD.FIREBASE_CONFIG.projectId = projectId;
GD.FIREBASE_CONFIG.authDomain = projectId + '.firebaseapp.com';


async function signInSeat(auth, identity, password) {
  await auth.signInWithEmailAndPassword(identity.email, password);
  const activeUser = auth.currentUser;
  assert.equal(String(activeUser && activeUser.uid || ''), identity.uid,
    'active Net action must use the matching human seat Auth UID');
  // Firebase Auth can switch accounts before the Firestore token provider has
  // refreshed its cached credential. Force the new UID token before Net reads
  // its private receipt/Seat/UID documents under Rules.
  await activeUser.getIdToken(true);
  GD.Net.setMyId(identity.playerId);
  // This single-process integration test switches eight Auth users through one
  // Net instance. Each switched user must execute the same trusted post-join
  // Seat/UID refresh that a separate real browser performs after Net.join.
  const activeRoom = GD.Net.room();
  assert.ok(activeRoom, 'the shared Net client must still be attached to the test room');
  if (GD.RoomSecurity) {
    assert.equal(await GD.RoomSecurity.afterJoin(activeRoom), true,
      'each switched Auth user must complete the production trusted Seat/UID afterJoin flow');
    assert.equal(GD.RoomSecurity.hasAuthority(activeRoom), true,
      'each active human voter must hold a freshly verified own-seat binding before Net vote submission');
  }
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

    // Restore the original host account and re-enter through Net so the actual
    // online client state and Firestore snapshot are aligned before starting.
    const host = identities[0];
    await signInSeat(auth, host, password);
    const room = await GD.Net.join({
      code: roomCode,
      name: '真人測試1',
      asMode: 'online',
      fillBots: false,
      requireExistingRoom: true
    });
    assert.equal(room.players.length, 8);
    assert.ok(room.players.every(player => !player.isBot), 'room must contain eight human seats and zero bots');
    assert.equal(new Set(room.players.map(player => player.authUid)).size, 8);

    const roomRef = GD.Net.firestore().doc('GudongOnlineGame/' + roomDocId);
    const roomSnap = await roomRef.get();
    assert.ok(roomSnap.exists, 'Net.join must have persisted the room in Firestore Emulator');
    const publicRoom = roomSnap.data();
    const playerIds = identities.map(item => item.playerId);
    assert.deepEqual(publicRoom.playerIds, playerIds);
    assert.equal(publicRoom.playerAuth.length, 8);
    assert.equal(publicRoom.lobbyPlayers.length, 8);

    // Seed the same trusted Root/seat/UID shape that the Worker owns in production.
    // Admin access is used only for test fixtures; all room/game writes below go
    // through the real Net client under the configured Firestore Rules.
    const bindings = Object.fromEntries(identities.map(item => [item.playerId, item.uid]));
    const permit = {
      schema: 1,
      roomId: roomCode,
      hostUid: host.uid,
      hostPlayerId: host.playerId,
      expiresAt: Timestamp.fromMillis(Date.now() + 5 * 60 * 1000),
      playerIds: publicRoom.playerIds,
      playerAuth: publicRoom.playerAuth,
      lobbyPlayers: publicRoom.lobbyPlayers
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
        activePlayerIds: playerIds,
        activeBindings: bindings,
        startPermit: permit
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

    await signInSeat(auth, host, password);
    const started = await GD.Net.act(draft => GD.Engine.start(draft));
    assert.equal(started, true, 'Net transaction must start the eight-human Firestore room');
    assert.equal(GD.Net.room().status, 'playing');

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
    GD.CONFIG.ROOM_AUTH_URL = '';
    require('../js/room-security.js');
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
      const roundRetry = await GD.Net.retryVoteSettlement('beast');
      assert.equal(roundRetry && roundRetry.ok, true,
        'trusted coordinator must seal and finalize the eight immutable round receipts');

      const settledRound = GD.U.curRound(GD.Net.room());
      assert.ok(settledRound.voteResults, 'eight persisted human ballots must settle the beast vote');
      assert.equal(Object.keys(settledRound.votes).length, 8);
      assert.equal(settledRound.votePhaseAudit.status, 'tallied');
      assert.equal(await GD.Net.act(draft => GD.Engine.advance(draft)), true,
        'settled round must advance through Net/Firestore');
      if (round < 3) {
        assert.equal(GD.Net.room().status, 'playing');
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
    const retry = await GD.Net.retryVoteSettlement('person');
    assert.equal(retry && retry.ok, true,
      'trusted host must be able to retry/finalize the eight confirmed person-vote receipts');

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
    assert.ok(Number(finalData.rev) > Number(publicRoom.rev || 0));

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
