'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} = require('@firebase/rules-unit-testing');
const { doc, getDoc, getDocs, collection, query, where, setDoc, updateDoc, deleteDoc, runTransaction, serverTimestamp, Timestamp } = require('firebase/firestore');

const projectId = 'demo-gudong-vote-rules';
const rules = fs.readFileSync(
  path.join(__dirname, '..', 'FIRESTORE-RULES-v10.11.17-COMPLETE.rules'),
  'utf8'
);
assert(!rules.includes('bindings.keys('),
  'Trusted Root activeBindings must use bounded exact lookups, never enumerate map keys');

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
    // Cross-version compatibility: the older gudong_online Pages client uses
    // root-less GudongOnlineGame/room_<code> documents and joins by updating
    // players + lastActivityTime while status remains waiting. These writes
    // must remain valid under the shared Rules deployed by gudong_onlyonline.
    const legacyFixture = JSON.parse(fs.readFileSync(
      path.join(__dirname, 'fixtures/gudong-online-legacy-room.json'), 'utf8'
    ));
    const legacyUid = 'legacy-anonymous-auth-regression';
    const legacyDb = env.authenticatedContext(legacyUid).firestore();
    const legacyRoomRef = doc(legacyDb, 'GudongOnlineGame', 'room_4746');
    await assertSucceeds(setDoc(legacyRoomRef, legacyFixture));
    await assertSucceeds(updateDoc(legacyRoomRef, {
      players: legacyFixture.players.concat([{
        id: 'p_legacy_joiner', name: 'legacy-joiner',
        authUid: 'legacy-joiner-uid', seatIndex: 1, readyToStart: false
      }]),
      lastActivityTime: legacyFixture.lastActivityTime + 1000
    }));
    await assertFails(updateDoc(legacyRoomRef, {
      lastActivityAt: Date.now()
    }));

    console.log('[rules-emulator] section: legacy room_4746 lifecycle');
    // Reproduce the old index.html lifecycle exactly:
    // waiting -> roles writes the dealt roster/rounds/launch lock; after all
    // eight role confirmations, roles -> playing writes players/status/rounds;
    // gameplay then continues with ordinary round + activity updates.
    async function exerciseLegacyLifecycle(roomRef, fixture, prefix, baseTime) {
      const hostId = fixture.players[0].id;
      const legacyPlayers = Array.from({ length: 8 }, (_, i) => ({
        ...(i === 0 ? fixture.players[0] : {}),
        id: i === 0 ? hostId : prefix + '_p' + i,
        name: i === 0 ? fixture.players[0].name : 'legacy-player-' + i,
        authUid: i === 0 ? legacyUid : prefix + '-uid-' + i,
        seatIndex: i,
        readyToStart: false,
        roleConfirmed: false,
        role: ''
      }));
      await assertSucceeds(updateDoc(roomRef, {
        players: legacyPlayers,
        lastActivityTime: baseTime + 2000
      }));

      const rounds = Array.from({ length: 3 }, (_, i) => ({
        roundNum: i + 1, beasts: [], passOrder: [], speeches: [],
        votes: {}, voteResults: null, blockedBeast: null,
        laoChaoFengActive: false
      }));
      rounds[0].starterPlayerId = hostId;
      await env.withSecurityRulesDisabled(async context => {
        await setDoc(doc(context.firestore(), 'GudongOnlineGame', roomRef.id, 'private', '_roleHistory'), {
          history: {}, sessionIndex: 1, updatedAt: baseTime + 2500
        });
      });
      await assertSucceeds(getDoc(doc(legacyDb, 'GudongOnlineGame', roomRef.id, 'private', '_roleHistory')));
      await assertSucceeds(runTransaction(legacyDb, async transaction => {
        transaction.update(roomRef, {
          status: 'roles',
          gameState: 'roles',
          hostId,
          hostAuthUid: legacyUid,
          botClaimAuthUid: {},
          launchLock: { lockedBy: hostId, timestamp: baseTime + 3000 },
          startTimestamp: baseTime + 3000,
          sessionIndex: 1,
          players: legacyPlayers,
          sealedRolesToken: 'legacy-sealed-role-token',
          botActionKeys: {},
          rounds,
          currentRoundIdx: 0,
          currentTurnPlayerId: hostId,
          waitingSince: null
        });
        legacyPlayers.forEach((player, i) => transaction.set(
          doc(legacyDb, 'GudongOnlineGame', roomRef.id, 'private', player.id),
          {
            playerId: player.id,
            authUid: player.authUid,
            role: i === 0 ? '許願' : '方震',
            confusedRound: null,
            knownTeammate: null,
            assignedAt: baseTime + 3000
          }
        ));
        transaction.set(doc(legacyDb, 'GudongOnlineGame', roomRef.id, 'private', '_roleHistory'), {
          history: {}, sessionIndex: 1, updatedAt: baseTime + 3000
        });
      }));
      await assertSucceeds(getDoc(doc(legacyDb, 'GudongOnlineGame', roomRef.id, 'private', hostId)));
      const secondPlayerDb = env.authenticatedContext(legacyPlayers[1].authUid).firestore();
      await assertSucceeds(getDoc(doc(secondPlayerDb, 'GudongOnlineGame', roomRef.id, 'private', legacyPlayers[1].id)));
      const strangerDb = env.authenticatedContext('legacy-stranger-' + prefix).firestore();
      await assertFails(getDoc(doc(strangerDb, 'GudongOnlineGame', roomRef.id, 'private', hostId)));
      await assertFails(getDoc(doc(legacyDb, 'GudongOnlineGame', roomRef.id, 'private', '_roleHistory')));

      const confirmedPlayers = legacyPlayers.map(player => ({
        ...player, roleConfirmed: true
      }));
      const playingRounds = rounds.map((round, i) => ({
        ...round, passOrder: i === 0 ? [hostId] : []
      }));
      await assertSucceeds(updateDoc(roomRef, {
        players: confirmedPlayers,
        status: 'playing',
        currentTurnPlayerId: hostId,
        rounds: playingRounds
      }));

      const activeRounds = playingRounds.map((round, i) => i === 0 ? ({
        ...round, turnLogs: { [hostId]: { inspect: ['馬'] } }
      }) : round);
      await assertSucceeds(updateDoc(roomRef, {
        rounds: activeRounds,
        currentRoundIdx: 1,
        currentTurnPlayerId: confirmedPlayers[1].id,
        gameState: 'playing',
        lastActivityTime: baseTime + 4000
      }));
      await assertSucceeds(updateDoc(roomRef, {
        players: confirmedPlayers.map((player, i) => i === 0
          ? { ...player, isAmbushed: true, inspectHistory: ['legacy-gameplay-update'] }
          : player),
        lastActivityTime: baseTime + 5000
      }));
    }
    await exerciseLegacyLifecycle(legacyRoomRef, legacyFixture, 'legacy4746', legacyFixture.lastActivityTime);

    console.log('[rules-emulator] section: legacy active_room 8888');
    // The old site uses active_room for room code 8888; preserve that special
    // path too, rather than accidentally supporting only room_<four digits>.
    const legacy8888Ref = doc(legacyDb, 'GudongOnlineGame', 'active_room');
    const legacy8888Fixture = { ...legacyFixture, roomId: '8888' };
    await assertSucceeds(setDoc(legacy8888Ref, legacy8888Fixture));
    await assertSucceeds(updateDoc(legacy8888Ref, {
      players: legacy8888Fixture.players.concat([{
        id: 'p_legacy_8888_joiner', name: 'legacy-8888-joiner',
        authUid: 'legacy-8888-joiner-uid', seatIndex: 1, readyToStart: false
      }]),
      lastActivityTime: legacy8888Fixture.lastActivityTime + 1000
    }));
    await exerciseLegacyLifecycle(legacy8888Ref, legacy8888Fixture, 'legacy8888', legacy8888Fixture.lastActivityTime + 5000);


    console.log('[rules-emulator] section: new v9 waiting-room updates');
    // The new v10.11.75 client creates v9_room_<code> documents. Exercise
    // its create + waiting-room join independently of the legacy exception.
    const newRoomUid = 'new-v9-room-auth-regression';
    const newRoomDb = env.authenticatedContext(newRoomUid).firestore();
    const newRoomRef = doc(newRoomDb, 'GudongOnlineGame', 'v9_room_4747');
    await assertSucceeds(setDoc(newRoomRef, {
      roomId: '4747', status: 'waiting', gameId: '',
      hostId: 'p_new_v9_host', rev: 0,
      players: [{ id: 'p_new_v9_host', name: 'new-v9-host', seatIndex: 0 }],
      playerIds: ['p_new_v9_host'],
      playerAuth: [{ id: 'p_new_v9_host', uid: newRoomUid }],
      lobbyPlayers: [{ id: 'p_new_v9_host', isBot: false, name: 'new-v9-host',
        reclaimable: false, replacedHumanId: '', seatIndex: 0, seatStatus: 'active' }]
    }));
    await assertSucceeds(updateDoc(newRoomRef, {
      players: [
        { id: 'p_new_v9_host', name: 'new-v9-host', seatIndex: 0 },
        { id: 'p_new_v9_guest', name: 'new-v9-guest', seatIndex: 1 }
      ],
      playerIds: ['p_new_v9_host', 'p_new_v9_guest'],
      playerAuth: [
        { id: 'p_new_v9_host', uid: newRoomUid },
        { id: 'p_new_v9_guest', uid: 'new-v9-guest-uid' }
      ],
      lobbyPlayers: [
        { id: 'p_new_v9_host', isBot: false, name: 'new-v9-host', reclaimable: false,
          replacedHumanId: '', seatIndex: 0, seatStatus: 'active' },
        { id: 'p_new_v9_guest', isBot: false, name: 'new-v9-guest', reclaimable: false,
          replacedHumanId: '', seatIndex: 1, seatStatus: 'active' }
      ],
      rev: 1
    }));
    // A v9 room without a trusted Root/Worker permit still cannot start.
    await assertFails(updateDoc(newRoomRef, { status: 'playing', rev: 2 }));

    console.log('[rules-emulator] section: legacy-looking room with Trusted Root');
    // Legacy-looking room IDs must not gain the root-less exception if a
    // Trusted Root already exists for that document.
    await env.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, 'GudongRoomSecurity', 'room_4750'), {
        roomId: '4750', schema: 2, hostUid: legacyUid,
        hostPlayerId: 'p_legacy_1700000000000_12345', activePlayerIds: [],
        activeBindings: {}
      });
    });
    await assertFails(setDoc(doc(legacyDb, 'GudongOnlineGame', 'room_4750'), {
      ...legacyFixture, roomId: '4750'
    }));
    const rootedLegacyRoomRef = doc(legacyDb, 'GudongOnlineGame', 'room_4750');
    await env.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'GudongOnlineGame', 'room_4750'), {
        ...legacyFixture, roomId: '4750'
      });
    });
    await assertFails(updateDoc(rootedLegacyRoomRef, {
      status: 'roles', gameState: 'roles',
      hostId: legacyFixture.players[0].id,
      hostAuthUid: legacyUid,
      botClaimAuthUid: {},
      launchLock: { lockedBy: legacyFixture.players[0].id, timestamp: Date.now() },
      startTimestamp: Date.now(),
      sessionIndex: 1,
      players: Array.from({ length: 8 }, (_, i) => ({
        id: 'rooted_legacy_' + i, name: 'rooted-' + i, seatIndex: i,
        roleConfirmed: false
      })),
      sealedRolesToken: 'blocked',
      botActionKeys: {},
      rounds: [{ roundNum: 1 }, { roundNum: 2 }, { roundNum: 3 }],
      currentRoundIdx: 0,
      currentTurnPlayerId: 'rooted_legacy_0',
      waitingSince: null
    }));


    const roundPlayerIds = allPlayers.map(p => p.playerId);
    const roundPlayerAuth = allPlayers.map(p => ({ id: p.playerId, uid: p.uid }));
    const roundLobbyPlayers = allPlayers.map((p, seatIndex) => ({
      id: p.playerId, name: 'Player ' + seatIndex, isBot: false,
      seatStatus: 'active', seatIndex, replacedHumanId: '', reclaimable: false
    }));
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await setDoc(doc(db, 'GudongOnlineGame', roomDocId), {
        roomId,
        gameId,
        hostId: hostPlayerId,
        playerIds: roundPlayerIds,
        playerAuth: roundPlayerAuth,
        lobbyPlayers: roundLobbyPlayers,
        rev: 53,
        lastActivityAt: 1796306033050,
        currentRoundIdx: 0,
        status: 'voting',
        // Legacy client projection is deliberately stale: it must not authorize
        // a transition or compete with the immutable roundSeal authority.
        voteSealRound: 1
      });
      await setDoc(doc(db, 'GudongRoomSecurity', roomDocId), {
        roomId,
        gameId,
        schema: 2,
        generation,
        hostPlayerId,
        hostUid,
        activePlayerIds: roundPlayerIds,
        activeBindings: Object.fromEntries(allPlayers.map(p => [p.playerId, p.uid])),
        activeUids: allPlayers.map(p => p.uid),
        startPermit: {
          schema: 1, roomId, hostUid, hostPlayerId,
          expiresAt: Timestamp.fromMillis(Date.now() - 60_000)
        }
      });
      // Current generation-scoped seat and UID documents are part of the
      // Rules contract; a Root's public active arrays alone are insufficient.
      for (const player of allPlayers) {
        const binding = {
          schema: 2, generation, roomId,
          playerId: player.playerId, authUid: player.uid, active: true
        };
        await setDoc(doc(db, 'GudongRoomSecurity', roomDocId,
          'generations', generation, 'seats', player.playerId), binding);
        await setDoc(doc(db, 'GudongRoomSecurity', roomDocId,
          'generations', generation, 'uids', player.uid), binding);
      }
    });

    const guestDb = env.authenticatedContext(guestUid).firestore();
    const hostDb = env.authenticatedContext(hostUid).firestore();
    const attackerDb = env.authenticatedContext(attackerUid).firestore();

    // Model the Worker-approved vacant-seat result: Worker/Admin has atomically
    // written the applicant's active Root binding and generation-scoped Seat/UID
    // documents. The browser may verify only its own binding and cannot mutate it.
    const approvedSeatRef = doc(guestDb, 'GudongRoomSecurity', roomDocId,
      'generations', generation, 'seats', guestPlayerId);
    const approvedUidRef = doc(guestDb, 'GudongRoomSecurity', roomDocId,
      'generations', generation, 'uids', guestUid);
    await assertSucceeds(getDoc(doc(guestDb, 'GudongOnlineGame', roomDocId)));
    await assertSucceeds(getDoc(approvedSeatRef));
    await assertSucceeds(getDoc(approvedUidRef));
    await assertFails(getDoc(doc(guestDb, 'GudongRoomSecurity', roomDocId,
      'generations', generation, 'seats', hostPlayerId)));
    await assertFails(updateDoc(approvedSeatRef, { active: false }));
    await assertFails(updateDoc(approvedUidRef, { active: false }));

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
    const missingOwnReceipt = await assertSucceeds(getDoc(hostReceiptRef));
    assert.equal(missingOwnReceipt.exists(), false,
      'a bound player must be able to check a missing own receipt without a Rules null-resource error');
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
    await assertFails(getDocs(query(
      collection(hostDb, 'GudongOnlineGame', roomDocId, 'roundVoteReceipts', roundKey, 'players'),
      where('gameId', '==', gameId),
      where('roundNum', '==', 1)
    )), 'before the trusted seal, even the coordinator cannot list receipts');
    await assertFails(getDocs(query(
      collection(attackerDb, 'GudongOnlineGame', roomDocId, 'roundVoteReceipts', roundKey, 'players'),
      where('gameId', '==', gameId),
      where('roundNum', '==', 1)
    )), 'before the trusted seal, an outside-room UID cannot list receipts without roomId filter');

    await assertSucceeds(getDoc(hostReceiptRef));
    const hostMarkerRef = doc(
      hostDb,
      'GudongOnlineGame', roomDocId, 'roundVoteCommitments', roundKey,
      'players', hostPlayerId
    );
    const missingHostMarker = await assertSucceeds(getDoc(hostMarkerRef));
    assert.equal(missingHostMarker.exists(), false,
      'a bound player must be able to check a missing own commitment marker without a Rules null-resource error');

    // A valid seat must not be able to publish a commitment marker before its
    // own private receipt exists. The rule checks the matching immutable path.
    await assertFails(setDoc(doc(
      guestDb, 'GudongOnlineGame', roomDocId,
      'roundVoteCommitments', roundKey, 'players', guestPlayerId
    ), {
      gameId, roomId, roundNum: 1,
      playerId: guestPlayerId, receiptId: guestPlayerId,
      authUid: guestUid, submittedAt: 1796306033051, schema: 1
    }));

    const nonHostUid = allPlayers.find(p => p.playerId !== hostPlayerId).uid;
    const otherActiveUid = allPlayers.find(p => p.playerId !== hostPlayerId && p.uid !== nonHostUid).uid;
    const nonHostDb = env.authenticatedContext(nonHostUid).firestore();
    const otherActiveDb = env.authenticatedContext(otherActiveUid).firestore();

    // A stale legacy voteSealRound projection is not a second authority:
    // without all eight immutable markers it cannot authorize seal or advance.
    await assertFails(setDoc(doc(
      nonHostDb, 'GudongRoomSecurity', roomDocId, 'roundSeals', roundKey
    ), {
      roomId, gameId, roundNum: 1, sealedBy: nonHostUid,
      sealedAt: serverTimestamp(), schema: 1
    }));
    await assertFails(updateDoc(doc(nonHostDb, 'GudongOnlineGame', roomDocId), {
      status: 'playing', currentRoundIdx: 1, rev: 54
    }), 'an eligible player must not advance before the eight immutable tickets are sealed');
    await assertFails(getDoc(doc(
      nonHostDb, 'GudongOnlineGame', roomDocId, 'roundVoteReceipts', roundKey,
      'players', hostPlayerId
    )));
    // Seal identity is scoped to this exact room + game + next round.
    // A valid active UID cannot transplant the seal to another room/game/round.
    await assertFails(setDoc(doc(
      nonHostDb, 'GudongRoomSecurity', 'v9_room_9999', 'roundSeals', roundKey
    ), {
      roomId, gameId, roundNum: 1, sealedBy: nonHostUid,
      sealedAt: serverTimestamp(), schema: 1
    }));
    await assertFails(setDoc(doc(
      nonHostDb, 'GudongRoomSecurity', roomDocId, 'roundSeals', gameId + '_other_r1'
    ), {
      roomId, gameId: gameId + '_other', roundNum: 1, sealedBy: nonHostUid,
      sealedAt: serverTimestamp(), schema: 1
    }));
    await assertFails(setDoc(doc(
      nonHostDb, 'GudongRoomSecurity', roomDocId, 'roundSeals', gameId + '_r2'
    ), {
      roomId, gameId, roundNum: 2, sealedBy: nonHostUid,
      sealedAt: serverTimestamp(), schema: 1
    }));

    // Full eight-player flow: all private receipts and commitment markers
    // exist before any active player may publish the seal-ready round number.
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

    // Even with an otherwise valid receipt, clients cannot move its marker
    // under an alternate path key for the same round/game.
    await assertFails(setDoc(doc(
      guestDb, 'GudongOnlineGame', roomDocId,
      'roundVoteCommitments', 'attacker-chosen_r1', 'players', guestPlayerId
    ), {
      gameId, roomId, roundNum: 1,
      playerId: guestPlayerId, receiptId: guestPlayerId,
      authUid: guestUid, submittedAt: 1796306033051, schema: 1
    }));

    const trustedSealRef = doc(
      nonHostDb, 'GudongRoomSecurity', roomDocId, 'roundSeals', roundKey
    );
    await assertSucceeds(setDoc(trustedSealRef, {
      roomId, gameId, roundNum: 1, sealedBy: nonHostUid,
      sealedAt: serverTimestamp(), schema: 1
    }));
    // Seal is write-once: the authorized active UID that created it still
    // cannot mutate or remove the trusted proof.
    await assertFails(updateDoc(trustedSealRef, { roundNum: 2 }));
    await assertFails(deleteDoc(trustedSealRef));
    // No Room voteSealRound field is written or consulted; the immutable
    // eight-marker-backed roundSeal is the only round-advance proof.
    const roundTwoPatch = { status: 'playing', currentRoundIdx: 1, rev: 54 };
    // A seal is not a blanket permission to rewrite Room identity, roster,
    // revision, or server-owned fields. Each negative attempt is made while the
    // valid R1 seal exists and the Worker startPermit is already expired.
    const rejectedR1Patches = [
      ['roomId mutation', { ...roundTwoPatch, roomId: '9999' }],
      ['hostId mutation', { ...roundTwoPatch, hostId: 'p_attacker' }],
      ['gameId mutation', { ...roundTwoPatch, gameId: gameId + '_other' }],
      ['round jump', { ...roundTwoPatch, currentRoundIdx: 2 }],
      ['revision must be exactly +1', { ...roundTwoPatch, rev: 55 }],
      ['playerIds mutation', { ...roundTwoPatch, playerIds: ['p_attacker', ...roundPlayerIds.slice(1)] }],
      ['playerAuth mutation', { ...roundTwoPatch, playerAuth: [{ id: hostPlayerId, uid: attackerUid }, ...roundPlayerAuth.slice(1)] }],
      ['lobbyPlayers mutation', { ...roundTwoPatch, lobbyPlayers: roundLobbyPlayers.map((seat, i) => i === 0 ? { ...seat, isBot: true } : seat) }],
      ['server activity mutation', { ...roundTwoPatch, lastActivityAt: 1796306033999 }]
    ];
    for (const [label, patch] of rejectedR1Patches) {
      await assertFails(updateDoc(doc(nonHostDb, 'GudongOnlineGame', roomDocId), patch), label);
    }
    // A seal cannot authorize an authenticated UID outside the Root's eight bindings.
    await assertFails(updateDoc(doc(attackerDb, 'GudongOnlineGame', roomDocId), roundTwoPatch));

    // A seal in room A must not authorize the same game/round in room B.
    const otherRoomDocId = 'v9_room_9999';
    await env.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, 'GudongOnlineGame', otherRoomDocId), {
        roomId: '9999', gameId, hostId: hostPlayerId,
        currentRoundIdx: 0, status: 'voting'
      });
      await setDoc(doc(adminDb, 'GudongRoomSecurity', otherRoomDocId), {
        roomId: '9999', gameId, schema: 2,
        activeUids: allPlayers.map(p => p.uid),
        hostUid, hostPlayerId
      });
    });
    await assertFails(updateDoc(doc(nonHostDb, 'GudongOnlineGame', otherRoomDocId), {
      status: 'playing', currentRoundIdx: 1
    }), 'a seal from another room must not authorize this room');

    // An unbound UID must be denied while the room is still voting; checking
    // after a legitimate transition would only test an idempotent no-op update.
    await assertFails(updateDoc(doc(attackerDb, 'GudongOnlineGame', roomDocId), roundTwoPatch));
    const attemptAdvance = db => runTransaction(db, async transaction => {
      const ref = doc(db, 'GudongOnlineGame', roomDocId);
      const snapshot = await transaction.get(ref);
      const current = snapshot.data() || {};
      if (current.status !== 'voting' || current.gameId !== gameId ||
          Number(current.currentRoundIdx) !== 0) return false;
      transaction.update(ref, roundTwoPatch);
      return true;
    });
    console.log('[rules-emulator] before concurrent sealed round advance');
    const race = await Promise.all([
      attemptAdvance(nonHostDb),
      attemptAdvance(otherActiveDb)
    ]);
    assert.equal(race.filter(Boolean).length, 1,
      'concurrent eligible Firestore transactions must produce exactly one R1 -> R2 transition');
    console.log('[rules-emulator] sealed round advance passed');
    const advanced = (await getDoc(doc(nonHostDb, 'GudongOnlineGame', roomDocId))).data();
    assert.equal(advanced.status, 'playing');
    assert.equal(Number(advanced.voteSealRound), 1,
      'a stale legacy voteSealRound projection is ignored, not promoted to a second authority');
    assert.equal(Number(advanced.currentRoundIdx), 1,
      'the losing transaction must re-read the committed state and not advance twice');
    console.log('Firestore Rules automatic R1 -> R2 advance (host offline; concurrent players exactly once; attacker denied): PASS');

    // Re-enter a voting-shaped R2 fixture without creating its R2 seal. The
    // old R1 seal must not be replayable to advance R2.
    await env.withSecurityRulesDisabled(async context => {
      await updateDoc(doc(context.firestore(), 'GudongOnlineGame', roomDocId), {
        status: 'voting', currentRoundIdx: 1
      });
    });
    await assertFails(updateDoc(doc(nonHostDb, 'GudongOnlineGame', roomDocId), {
      status: 'playing', currentRoundIdx: 2, rev: 55
    }), 'the prior R1 seal must not authorize an R2 transition');

    // R2 -> R3: index 1 -> 2 requires its own immutable R2 seal and
    // exactly the same Root/seat/roster/revision protections as R1 -> R2.
    await env.withSecurityRulesDisabled(async context => {
      await updateDoc(doc(context.firestore(), 'GudongOnlineGame', roomDocId), {
        status: 'voting', currentRoundIdx: 1
      });
    });
    const r2Key = gameId + '_r2';
    for (const player of allPlayers) {
      const playerDb = env.authenticatedContext(player.uid).firestore();
      await assertSucceeds(setDoc(doc(
        playerDb, 'GudongOnlineGame', roomDocId,
        'roundVoteReceipts', r2Key, 'players', player.playerId
      ), {
        gameId, roomId, roundNum: 2,
        playerId: player.playerId, receiptId: player.playerId,
        authUid: player.uid, playerName: 'Player',
        colorId: 'black', ballot: { 馬: 1 }, totalSpent: 1,
        submittedAt: 1796306033052, schema: 1
      }));
      await assertSucceeds(setDoc(doc(
        playerDb, 'GudongOnlineGame', roomDocId,
        'roundVoteCommitments', r2Key, 'players', player.playerId
      ), {
        gameId, roomId, roundNum: 2,
        playerId: player.playerId, receiptId: player.playerId,
        authUid: player.uid, submittedAt: 1796306033052, schema: 1
      }));
    }
    await assertSucceeds(setDoc(doc(
      nonHostDb, 'GudongRoomSecurity', roomDocId, 'roundSeals', r2Key
    ), { roomId, gameId, roundNum: 2, sealedBy: nonHostUid,
      sealedAt: serverTimestamp(), schema: 1 }));
    const r3Patch = { status: 'playing', currentRoundIdx: 2, rev: 55 };
    await assertFails(updateDoc(doc(nonHostDb, 'GudongOnlineGame', roomDocId), {
      ...r3Patch, currentRoundIdx: 1
    }), 'R2 seal cannot authorize a wrong round index');
    await assertFails(updateDoc(doc(nonHostDb, 'GudongOnlineGame', roomDocId), {
      ...r3Patch, rev: 57
    }), 'R2 advance must increment rev exactly once');
    await assertFails(updateDoc(doc(attackerDb, 'GudongOnlineGame', roomDocId), r3Patch),
      'R2 seal cannot authorize an unbound UID');
    await assertSucceeds(updateDoc(doc(nonHostDb, 'GudongOnlineGame', roomDocId), r3Patch));
    const afterR2 = (await getDoc(doc(nonHostDb, 'GudongOnlineGame', roomDocId))).data();
    assert.equal(afterR2.status, 'playing');
    assert.equal(afterR2.currentRoundIdx, 2);
    assert.equal(afterR2.rev, 55);
    console.log('Firestore Rules automatic R2 -> R3 advance (R2 seal; strict Root binding; exact index/rev): PASS');

    // R3 terminal advance follows Engine.advance exactly: seal _r3,
    // status becomes person_voting, currentRoundIdx remains 2.
    await env.withSecurityRulesDisabled(async context => {
      await updateDoc(doc(context.firestore(), 'GudongOnlineGame', roomDocId), {
        status: 'voting'
      });
    });
    const r3Key = gameId + '_r3';
    for (const player of allPlayers) {
      const playerDb = env.authenticatedContext(player.uid).firestore();
      await assertSucceeds(setDoc(doc(
        playerDb, 'GudongOnlineGame', roomDocId,
        'roundVoteReceipts', r3Key, 'players', player.playerId
      ), {
        gameId, roomId, roundNum: 3,
        playerId: player.playerId, receiptId: player.playerId,
        authUid: player.uid, playerName: 'Player',
        colorId: 'black', ballot: { 馬: 1 }, totalSpent: 1,
        submittedAt: 1796306033053, schema: 1
      }));
      await assertSucceeds(setDoc(doc(
        playerDb, 'GudongOnlineGame', roomDocId,
        'roundVoteCommitments', r3Key, 'players', player.playerId
      ), {
        gameId, roomId, roundNum: 3,
        playerId: player.playerId, receiptId: player.playerId,
        authUid: player.uid, submittedAt: 1796306033053, schema: 1
      }));
    }
    await assertSucceeds(setDoc(doc(
      nonHostDb, 'GudongRoomSecurity', roomDocId, 'roundSeals', r3Key
    ), { roomId, gameId, roundNum: 3, sealedBy: nonHostUid,
      sealedAt: serverTimestamp(), schema: 1 }));
    const terminalPatch = { status: 'person_voting', currentRoundIdx: 2, rev: 56 };
    await assertFails(updateDoc(doc(nonHostDb, 'GudongOnlineGame', roomDocId), {
      ...terminalPatch, status: 'playing'
    }), 'R3 seal must end the beast-vote phase at person_voting');
    await assertFails(updateDoc(doc(nonHostDb, 'GudongOnlineGame', roomDocId), {
      ...terminalPatch, currentRoundIdx: 3
    }), 'R3 terminal advance must retain final index 2');
    await assertFails(updateDoc(doc(attackerDb, 'GudongOnlineGame', roomDocId), terminalPatch),
      'R3 seal cannot authorize an unbound UID');
    await assertSucceeds(updateDoc(doc(nonHostDb, 'GudongOnlineGame', roomDocId), terminalPatch));
    const afterR3 = (await getDoc(doc(nonHostDb, 'GudongOnlineGame', roomDocId))).data();
    assert.equal(afterR3.status, 'person_voting');
    assert.equal(afterR3.currentRoundIdx, 2);
    assert.equal(afterR3.rev, 56);
    console.log('Firestore Rules automatic R3 terminal advance (R3 seal; person_voting; index remains 2): PASS');

    // Once the immutable seal exists, all currently bound players may read
    // the revealed ballots; before the seal, only each owner may read their own.
    await assertSucceeds(getDoc(doc(
      guestDb,
      'GudongOnlineGame', roomDocId, 'roundVoteReceipts', roundKey,
      'players', hostPlayerId
    )));
    const sealedRoundQuery = query(
      collection(guestDb, 'GudongOnlineGame', roomDocId, 'roundVoteReceipts', roundKey, 'players'),
      where('roomId', '==', roomId),
      where('gameId', '==', gameId),
      where('roundNum', '==', 1)
    );
    const sealedRoundRows = await assertSucceeds(getDocs(sealedRoundQuery));
    assert.equal(sealedRoundRows.size, 8,
      'after seal, in-room players can list all eight receipts with roomId filter');
    await assertFails(getDocs(query(
      collection(attackerDb, 'GudongOnlineGame', roomDocId, 'roundVoteReceipts', roundKey, 'players'),
      where('gameId', '==', gameId),
      where('roundNum', '==', 1)
    )), 'after seal, an authenticated UID outside the room cannot list receipts without a roomId filter');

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

    // A player cannot claim a final-vote commitment before creating a receipt.
    await assertFails(setDoc(doc(
      hostDb, 'GudongOnlineGame', roomDocId,
      'personVoteCommitments', gameId, 'players', hostPlayerId
    ), {
      gameId, roomId, playerId: hostPlayerId, receiptId: hostPlayerId,
      authUid: hostUid, submittedAt: 1796306033051, schema: 1
    }));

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
    const sealedPersonQuery = query(
      collection(hostDb, 'GudongOnlineGame', roomDocId, 'personVoteReceipts', gameId, 'players'),
      where('roomId', '==', roomId),
      where('gameId', '==', gameId)
    );
    const sealedPersonRows = await assertSucceeds(getDocs(sealedPersonQuery));
    assert.equal(sealedPersonRows.size, 8,
      'after person seal, the coordinator can list all eight receipts with roomId filter');


    await assertFails(getDoc(doc(
      guestDb, 'GudongOnlineGame', roomDocId,
      'personVoteReceipts', gameId, 'players', hostPlayerId
    )));

    console.log('[rules-emulator] entering start gate after sealed round test');
    console.log('[rules-emulator] section: start gate');
    // Start gate: no UI state can override a seven-human server roster.
    // Seed through the Admin bypass to model the exact server-authorized Root.
    const startRoomId = '9865';
    const startRoomDocId = 'v9_room_' + startRoomId;
    const startGameId = 'g_start_gate_regression';
    const startGeneration = 'ccf4c409f84346aca0a903990d38f71a';
    // Model an approved succession: player 2 is the current trusted host,
    // while the old host remains a valid player but is no longer coordinator.
    const oldStartHost = allPlayers[0];
    const startHost = allPlayers[1];
    const nonHostStartPlayer = allPlayers[2];
    const successorDb = env.authenticatedContext(startHost.uid).firestore();
    const nonHostStartDb = env.authenticatedContext(nonHostStartPlayer.uid).firestore();
    const startPlayerIds = allPlayers.map(player => player.playerId);
    const makeLobbyPlayers = players => players.map((player, index) => ({
      id: player.playerId,
      name: index === 0 ? 'Host' : 'Player ' + index,
      isBot: false,
      seatStatus: 'active',
      seatIndex: index,
      replacedHumanId: '',
      reclaimable: false
    }));
    const startRoomRef = doc(successorDb, 'GudongOnlineGame', startRoomDocId);
    const startRootRef = doc(hostDb, 'GudongRoomSecurity', startRoomDocId);
    const allLobby = makeLobbyPlayers(allPlayers);

    await env.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore();
      const seven = allPlayers.slice(0, 7);
      const sevenIds = seven.map(player => player.playerId);
      const sevenAuth = seven.map(player => ({ id: player.playerId, uid: player.uid }));
      const sevenLobby = makeLobbyPlayers(seven);
      await setDoc(doc(adminDb, 'GudongOnlineGame', startRoomDocId), {
        roomId: startRoomId, gameId: '', mode: 'online', status: 'waiting',
        closed: false, rev: 0, hostId: startHost.playerId,
        playerIds: sevenIds, playerAuth: sevenAuth, lobbyPlayers: sevenLobby,
        _sealed: 'test'
      });
      await setDoc(doc(adminDb, 'GudongRoomSecurity', startRoomDocId), {
        roomId: startRoomId, gameId: '', schema: 2, generation: startGeneration,
        hostPlayerId: startHost.playerId, hostUid: startHost.uid,
        activeSeats: 7, pendingSeats: 1,
        activePlayerIds: sevenIds,
        activeBindings: Object.fromEntries(seven.map(player => [player.playerId, player.uid])),
        activeUids: seven.map(player => player.uid)
      });
    });
    await assertFails(updateDoc(startRoomRef, {
      status: 'playing', gameId: startGameId, rev: 1
    }));
    await assertFails(updateDoc(startRoomRef, {
      status: 'discussion', gameId: startGameId, rev: 1
    }));

    // Even an eight-row client roster cannot start without a fresh Root permit.
    await env.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore();
      const allAuth = allPlayers.map(player => ({ id: player.playerId, uid: player.uid }));
      await updateDoc(doc(adminDb, 'GudongOnlineGame', startRoomDocId), {
        playerIds: startPlayerIds,
        playerAuth: allAuth,
        lobbyPlayers: allLobby
      });
      await updateDoc(doc(adminDb, 'GudongRoomSecurity', startRoomDocId), {
        activeSeats: 8, pendingSeats: 0,
        activePlayerIds: startPlayerIds,
        activeBindings: Object.fromEntries(allPlayers.map(player => [player.playerId, player.uid])),
        // Deliberately stale denormalized projection: the successor is absent.
        activeUids: allPlayers.filter(player => player.playerId !== startHost.playerId)
          .map(player => player.uid).concat(['stale-old-session-uid'])
      });
    });
    // Only the trusted host can use a fresh Worker-issued permit bound to
    // this exact eight-human physical roster and short expiry. Unrelated Room
    // revision drift does not invalidate an unchanged roster permit.
    await env.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore();
      const playerAuth = allPlayers.map(player => ({ id: player.playerId, uid: player.uid }));
      const lobbyPlayers = makeLobbyPlayers(allPlayers);
      const permit = {
        schema: 1, roomId: startRoomId, hostUid: startHost.uid,
        hostPlayerId: startHost.playerId, generation: startGeneration, priorGameId: '', roomRev: 0,
        playerIds: startPlayerIds, playerAuth, lobbyPlayers,
        issuedAt: Timestamp.now(),
        expiresAt: Timestamp.fromMillis(Date.now() + 30_000)
      };
      await updateDoc(doc(adminDb, 'GudongRoomSecurity', startRoomDocId), {
        startPermit: permit
      });
    });
    // The old host and an ordinary non-host cannot use the successor permit.
    await assertFails(updateDoc(doc(hostDb, 'GudongOnlineGame', startRoomDocId), {
      status: 'playing', gameId: startGameId, rev: 1
    }), 'old host cannot reclaim or start after succession');
    await assertFails(updateDoc(doc(hostDb, 'GudongOnlineGame', startRoomDocId), {
      hostId: oldStartHost.playerId, status: 'playing', gameId: startGameId, rev: 1
    }), 'old host cannot rewrite the Room hostId to reclaim authority');
    await assertFails(updateDoc(doc(nonHostStartDb, 'GudongOnlineGame', startRoomDocId), {
      status: 'playing', gameId: startGameId, rev: 1
    }), 'non-successor cannot start');
    await assertFails(updateDoc(doc(attackerDb, 'GudongOnlineGame', startRoomDocId), {
      status: 'playing', gameId: startGameId, rev: 1
    }));
    // A permit copied into another room must fail even when the host, roster,
    // generation, and gameId-shaped payload otherwise look identical.
    const replayRoomId = '9866';
    const replayRoomDocId = 'v9_room_' + replayRoomId;
    await env.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, 'GudongOnlineGame', replayRoomDocId), {
        roomId: replayRoomId, gameId: '', mode: 'online', status: 'waiting',
        closed: false, rev: 0, hostId: startHost.playerId,
        playerIds: startPlayerIds,
        playerAuth: allPlayers.map(player => ({ id: player.playerId, uid: player.uid })),
        lobbyPlayers: allLobby, _sealed: 'test'
      });
      await setDoc(doc(adminDb, 'GudongRoomSecurity', replayRoomDocId), {
        roomId: replayRoomId, gameId: '', schema: 2, generation: startGeneration,
        hostPlayerId: startHost.playerId, hostUid: startHost.uid,
        activeSeats: 8, pendingSeats: 0,
        activePlayerIds: startPlayerIds,
        activeBindings: Object.fromEntries(allPlayers.map(player => [player.playerId, player.uid])),
        activeUids: allPlayers.filter(player => player.playerId !== startHost.playerId)
          .map(player => player.uid).concat(['stale-old-session-uid']),
        startPermit: (await getDoc(doc(adminDb, 'GudongRoomSecurity', startRoomDocId))).data().startPermit
      });
    });
    await assertFails(updateDoc(doc(successorDb, 'GudongOnlineGame', replayRoomDocId), {
      status: 'playing', gameId: startGameId, rev: 1
    }), 'a permit from another room must not authorize this room');
    await assertFails(updateDoc(doc(nonHostStartDb, 'GudongOnlineGame', startRoomDocId), {
      status: 'playing', gameId: startGameId, rev: 1
    }), 'non-successor remains denied');
    await assertFails(updateDoc(startRoomRef, {
      status: 'playing', gameId: startGameId, rev: 1,
      lobbyPlayers: allLobby.map((seat, index) => index === 0 ? { ...seat, isBot: true } : seat)
    }), 'a Worker permit cannot start with a bot substituted into a human seat');
    await assertSucceeds(updateDoc(startRoomRef, {
      status: 'playing', gameId: startGameId, rev: 1
    }), 'the current successor can start with the canonical Root binding');

    // Replay the same unexpired permit after the Room has moved to a different
    // gameId. The priorGameId binding must reject this second start.
    await env.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore();
      await updateDoc(doc(adminDb, 'GudongOnlineGame', startRoomDocId), {
        status: 'waiting', gameId: startGameId, rev: 2
      });
    });
    await assertFails(updateDoc(startRoomRef, {
      status: 'playing', gameId: 'g_replayed_after_succession', rev: 3
    }), 'a start permit cannot be replayed across gameIds');

    // A completed room cannot be changed back to gameplay without another
    // fresh Worker-issued permit; a stale permit is tied to its prior gameId.
    await env.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore();
      await updateDoc(doc(adminDb, 'GudongOnlineGame', startRoomDocId), {
        status: 'gameover', rev: 2
      });
      await updateDoc(doc(adminDb, 'GudongRoomSecurity', startRoomDocId), {
        startPermit: null
      });
    });
    await assertFails(updateDoc(startRoomRef, {
      status: 'playing', gameId: 'g_restart_without_permit', rev: 3
    }));

    // Server-owned room lifecycle fields and force-close tombstones cannot be
    // overwritten by an old or malicious tab.
    await assertFails(updateDoc(startRoomRef, { lastActivityAt: Date.now() }));
    await env.withSecurityRulesDisabled(async context => {
      const adminDb = context.firestore();
      await updateDoc(doc(adminDb, 'GudongRoomSecurity', startRoomDocId), { forcedClosed: true });
    });
    await assertFails(updateDoc(startRoomRef, { status: 'waiting', rev: 2 }));

    console.log('Firestore Rules v10.11.75 emulator regression PASS');
  } finally {
    await env.cleanup();
  }
}

main().catch(error => {
  console.error('Firestore Rules v10.11.75 emulator regression FAIL', error);
  process.exitCode = 1;
});
