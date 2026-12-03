'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc } = require('firebase/firestore');

const projectId = 'demo-gudong-vote-rules';
const rules = fs.readFileSync(
  path.join(__dirname, '..', 'FIRESTORE-RULES-v10.11.6-COMPLETE.rules'),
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
        playerIds: [hostPlayerId, guestPlayerId],
        currentRoundIdx: 0,
        status: 'voting',
        voteSealRound: 0
      });
      await setDoc(doc(db, 'GudongRoomSecurity', roomDocId), {
        roomId,
        gameId,
        schema: 2,
        generation,
        hostPlayerId,
        hostUid,
        activePlayerIds: [hostPlayerId, guestPlayerId],
        activeBindings: {
          [hostPlayerId]: hostUid,
          [guestPlayerId]: guestUid
        }
      });
    });

    const guestDb = env.authenticatedContext(guestUid).firestore();
    const hostDb = env.authenticatedContext(hostUid).firestore();
    const attackerDb = env.authenticatedContext(attackerUid).firestore();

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

    console.log('Firestore Rules v10.11.6 emulator regression PASS');
  } finally {
    await env.cleanup();
  }
}

main().catch(error => {
  console.error('Firestore Rules v10.11.6 emulator regression FAIL', error);
  process.exitCode = 1;
});
