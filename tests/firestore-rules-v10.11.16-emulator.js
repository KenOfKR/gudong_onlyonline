'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc, updateDoc, serverTimestamp } = require('firebase/firestore');

const projectId = 'demo-gudong-vote-rules';
const rules = fs.readFileSync(
  path.join(__dirname, '..', 'FIRESTORE-RULES-v10.11.16-COMPLETE.rules'),
  'utf8'
);

const roomDocId = 'v9_room_4372';
const roomId = '4372';
const gameId = 'g_mx7lz0g3_un4s';
const roundKey = gameId + '_r1';
const generation = 'b7f760a3e658468285eb0349e4a9fca3';
const hostPlayerId = 'p_b8ae97e01d034b10aeae5dc731aa2f89';
const guestPlayerId = 'p_d3584dd07e984d1cb2d79c017e454cfd';
const hostUid = 'host-auth-uid-regression';
const guestUid = 'guest-auth-uid-regression';
const extraPlayers = Array.from({ length: 6 }, (_, i) => ({
  playerId: 'p_regression_' + (i + 3),
  uid: 'auth-regression-' + (i + 3)
}));
const allPlayers = [
  { playerId: hostPlayerId, uid: hostUid },
  { playerId: guestPlayerId, uid: guestUid },
  ...extraPlayers
];
const attackerUid = 'attacker-auth-uid-regression';

async function main() {
  const env = await initializeTestEnvironment({
    projectId,
    firestore: { rules }
  });

  try {
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await setDoc(doc(db, 'GudongOnlineGame', roomDocId), {
        roomId,
        gameId,
        hostId: hostPlayerId,
        playerIds: allPlayers.map(p => p.playerId),
        currentRoundIdx: 0,
        status: 'waiting',
        voteSealRound: 0
      });
      await setDoc(doc(db, 'GudongRoomSecurity', roomDocId), {
        roomId,
        gameId,
        schema: 2,
        generation,
        hostPlayerId,
        hostUid,
        activePlayerIds: allPlayers.map(p => p.playerId),
        activeBindings: Object.fromEntries(allPlayers.map(p => [p.playerId, p.uid]))
      });

      for (const player of allPlayers) {
        const binding = {
          roomId, playerId: player.playerId, authUid: player.uid,
          active: true, schema: 2, generation
        };
        await setDoc(doc(
          db, 'GudongRoomSecurity', roomDocId,
          'generations', generation, 'seats', player.playerId
        ), binding);
        await setDoc(doc(
          db, 'GudongRoomSecurity', roomDocId,
          'generations', generation, 'uids', player.uid
        ), binding);
      }
    });

    const guestDb = env.authenticatedContext(guestUid).firestore();
    const hostDb = env.authenticatedContext(hostUid).firestore();
    const attackerDb = env.authenticatedContext(attackerUid).firestore();

    const roleHistoryRef = doc(
      hostDb, 'GudongOnlineGame', roomDocId, 'private', '_roleHistory'
    );
    await env.withSecurityRulesDisabled(async context => {
      await setDoc(doc(
        context.firestore(), 'GudongOnlineGame', roomDocId, 'private', '_roleHistory'
      ), { history: { previous: ['老朝奉'] }, sessionIndex: 2 });
    });
    await assertSucceeds(getDoc(roleHistoryRef));
    await assertFails(getDoc(doc(
      guestDb, 'GudongOnlineGame', roomDocId, 'private', '_roleHistory'
    )));
    await assertSucceeds(updateDoc(roleHistoryRef, {
      history: { previous: ['老朝奉', '藥不然'] }
    }));
    await assertFails(setDoc(doc(
      guestDb, 'GudongOnlineGame', roomDocId, 'private', '_roleHistory'
    ), { history: { tampered: true } }));

    // Once the game starts, even the coordinator must not read the cross-game history.
    await env.withSecurityRulesDisabled(async context => {
      await updateDoc(doc(context.firestore(), 'GudongOnlineGame', roomDocId), {
        status: 'voting'
      });
    });
    await assertFails(getDoc(roleHistoryRef));

    const sealRef = doc(
      guestDb,
      'GudongRoomSecurity', roomDocId, 'roundSeals', roundKey
    );
    const sealSnapshot = await assertSucceeds(getDoc(sealRef));
    assert.equal(sealSnapshot.exists(), false,
      'an active bound Guest must be allowed to verify that the round is not sealed');

    const hostReceiptRef = doc(
      hostDb,
      'GudongOnlineGame', roomDocId, 'roundVoteReceipts', roundKey,
      'players', hostPlayerId
    );
    await assertSucceeds(setDoc(hostReceiptRef, {
      gameId,
      roomId,
      roundNum: 1,
      playerId: hostPlayerId,
      receiptId: hostPlayerId,
      authUid: hostUid,
      playerName: 'Host',
      colorId: 'black',
      ballot: { 馬: 1 },
      totalSpent: 1,
      submittedAt: 1796306033051,
      schema: 1
    }));

    await assertSucceeds(getDoc(hostReceiptRef));
    // Full eight-player flow: all private receipts and commitment markers
    // exist before the host creates the trusted round seal.
    for (const player of allPlayers) {
      const playerDb = env.authenticatedContext(player.uid).firestore();
      if (player.playerId !== hostPlayerId) {
        await assertSucceeds(setDoc(doc(
          playerDb, 'GudongOnlineGame', roomDocId,
          'roundVoteReceipts', roundKey, 'players', player.playerId
        ), {
          gameId, roomId, roundNum: 1,
          playerId: player.playerId, receiptId: player.playerId,
          authUid: player.uid, playerName: 'Player',
          colorId: 'black', ballot: { 馬: 1 }, totalSpent: 1,
          submittedAt: 1796306033051, schema: 1
        }));
      }
      await assertSucceeds(setDoc(doc(
        playerDb, 'GudongOnlineGame', roomDocId,
        'roundVoteCommitments', roundKey, 'players', player.playerId
      ), {
        gameId, roomId, roundNum: 1,
        playerId: player.playerId, receiptId: player.playerId,
        authUid: player.uid, submittedAt: 1796306033051, schema: 1
      }));
    }

    // Verify the complete marker set exists before exercising the privileged seal rule.
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      for (const player of allPlayers) {
        const marker = await getDoc(doc(
          db, 'GudongOnlineGame', roomDocId,
          'roundVoteCommitments', roundKey, 'players', player.playerId
        ));
        assert.ok(marker.exists(), 'missing round marker for ' + player.playerId);
      }
    });

    await env.withSecurityRulesDisabled(async context => {
      await updateDoc(doc(context.firestore(), 'GudongOnlineGame', roomDocId), {
        voteSealRound: 1
      });
    });

    await assertSucceeds(setDoc(doc(
      hostDb, 'GudongRoomSecurity', roomDocId, 'roundSeals', roundKey
    ), {
      roomId, gameId, roundNum: 1, sealedBy: hostUid,
      sealedAt: serverTimestamp(), schema: 1
    }));

    await assertFails(getDoc(doc(
      guestDb,
      'GudongOnlineGame', roomDocId, 'roundVoteReceipts', roundKey,
      'players', hostPlayerId
    )));

    await assertFails(getDoc(doc(
      attackerDb,
      'GudongRoomSecurity', roomDocId, 'roundSeals', roundKey
    )));
    await assertFails(setDoc(doc(
      attackerDb,
      'GudongOnlineGame', roomDocId, 'roundVoteReceipts', roundKey,
      'players', 'p_attacker'
    ), {
      gameId,
      roomId,
      roundNum: 1,
      playerId: 'p_attacker',
      receiptId: 'p_attacker',
      authUid: attackerUid,
      playerName: 'Attacker',
      colorId: 'black',
      ballot: { 馬: 1 },
      totalSpent: 1,
      submittedAt: 1796306033052,
      schema: 1
    }));

    // Final identity-vote seal regression: eight active human markers.
    await env.withSecurityRulesDisabled(async context => {
      await updateDoc(doc(context.firestore(), 'GudongOnlineGame', roomDocId), {
        status: 'person_voting',
        personVoteSealGameId: gameId
      });
    });

    for (let i = 0; i < allPlayers.length; i++) {
      const player = allPlayers[i];
      const playerDb = env.authenticatedContext(player.uid).firestore();
      const targetId = allPlayers[(i + 1) % allPlayers.length].playerId;
      await assertSucceeds(setDoc(doc(
        playerDb, 'GudongOnlineGame', roomDocId,
        'personVoteReceipts', gameId, 'players', player.playerId
      ), {
        gameId, roomId, playerId: player.playerId, receiptId: player.playerId,
        authUid: player.uid, targetId, submittedAt: 1796306033051, schema: 1
      }));
      if (i < allPlayers.length - 1) {
        await assertSucceeds(setDoc(doc(
          playerDb, 'GudongOnlineGame', roomDocId,
          'personVoteCommitments', gameId, 'players', player.playerId
        ), {
          gameId, roomId, playerId: player.playerId, receiptId: player.playerId,
          authUid: player.uid, submittedAt: 1796306033051, schema: 1
        }));
      }
    }

    const personSealRef = doc(
      hostDb, 'GudongRoomSecurity', roomDocId, 'personVoteSeals', gameId
    );
    await assertFails(setDoc(personSealRef, {
      roomId, gameId, sealedBy: hostUid, sealedAt: serverTimestamp(), schema: 1
    }));

    const lastPlayer = allPlayers[allPlayers.length - 1];
    await assertSucceeds(setDoc(doc(
      env.authenticatedContext(lastPlayer.uid).firestore(),
      'GudongOnlineGame', roomDocId,
      'personVoteCommitments', gameId, 'players', lastPlayer.playerId
    ), {
      gameId, roomId, playerId: lastPlayer.playerId, receiptId: lastPlayer.playerId,
      authUid: lastPlayer.uid, submittedAt: 1796306033051, schema: 1
    }));

    await assertSucceeds(setDoc(personSealRef, {
      roomId, gameId, sealedBy: hostUid, sealedAt: serverTimestamp(), schema: 1
    }));

    await assertFails(getDoc(doc(
      guestDb, 'GudongOnlineGame', roomDocId,
      'personVoteReceipts', gameId, 'players', hostPlayerId
    )));

    console.log('Firestore Rules v10.11.16 emulator regression PASS');
  } finally {
    await env.cleanup();
  }
}

main().catch(error => {
  console.error('Firestore Rules v10.11.16 emulator regression FAIL', error);
  process.exitCode = 1;
});
