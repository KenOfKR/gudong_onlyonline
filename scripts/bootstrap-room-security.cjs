'use strict';

// One-time migration tool for existing rooms before v10.11.4 Firestore Rules
// are published. Run with a Firebase Admin service-account JSON file.
// The script is intentionally create-only: any conflicting existing binding
// stops the migration rather than overwriting an identity.
//
// Usage:
//   npm install firebase-admin
//   node scripts/bootstrap-room-security.cjs ./serviceAccountKey.json 4536
//   node scripts/bootstrap-room-security.cjs ./serviceAccountKey.json 4536 <expected-host-auth-uid>

const fs = require('node:fs');
const path = require('node:path');
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');

async function main() {
  const keyPath = process.argv[2];
  const roomCode = String(process.argv[3] || '');
  const expectedHostUid = process.argv[4] ? String(process.argv[4]) : '';
  if (!keyPath || !roomCode) throw new Error('Usage: node bootstrap-room-security.cjs <serviceAccount.json> <roomCode> [expectedHostUid]');
  const serviceAccount = JSON.parse(fs.readFileSync(path.resolve(keyPath), 'utf8'));
  initializeApp({
  credential: cert(serviceAccount),
  projectId: serviceAccount.project_id || 'gudong-787878'
});
const db = getFirestore();
  const roomDocId = `v9_room_${roomCode}`;
  const roomRef = db.collection('GudongOnlineGame').doc(roomDocId);
  const securityRef = db.collection('GudongRoomSecurity').doc(roomDocId);

  await db.runTransaction(async tx => {
    const [roomSnap, securitySnap] = await Promise.all([tx.get(roomRef), tx.get(securityRef)]);
    if (!roomSnap.exists) throw new Error(`Room not found: GudongOnlineGame/${roomDocId}`);
    const room = roomSnap.data() || {};
    if (!room.roomId || !room.hostId || !room.hostAuthUid) {
      throw new Error('Room document is missing roomId/hostId/hostAuthUid. Refusing bootstrap.');
    }
    if (expectedHostUid && room.hostAuthUid !== expectedHostUid) {
      throw new Error('Current hostAuthUid does not match the expected host UID. Refusing bootstrap.');
    }
    const hostMapping = (room.playerAuth || []).find(p => p && p.id === room.hostId && p.uid === room.hostAuthUid);
    if (!hostMapping || !(room.playerIds || []).includes(room.hostId)) {
      throw new Error('Host UID is not mapped to the host player ID in the current public room metadata. Review the room in Firebase Console first.');
    }
    const humanMappings = Array.isArray(room.playerAuth) ? room.playerAuth : [];
    if (!humanMappings.length) throw new Error('No human playerAuth bindings found; refusing to create an empty authority root.');
    const seenUids = new Set();
    const seenPlayers = new Set();
    const bindingRefs = [];
    for (const item of humanMappings) {
      const playerId = String(item && item.id || '');
      const uid = String(item && item.uid || '');
      if (!/^p_[A-Za-z0-9_-]{1,100}$/.test(playerId) || !uid || !(room.playerIds || []).includes(playerId)) {
        throw new Error(`Invalid human seat mapping (${playerId || 'no player ID'}). Refusing bootstrap.`);
      }
      if (seenUids.has(uid) || seenPlayers.has(playerId)) throw new Error('Duplicate UID or player ID in playerAuth. Refusing bootstrap.');
      seenUids.add(uid); seenPlayers.add(playerId);
      bindingRefs.push({ playerId, uid,
        seat: securityRef.collection('seats').doc(playerId),
        user: securityRef.collection('uids').doc(uid) });
    }

    const existingBindings = await Promise.all(bindingRefs.flatMap(item => [tx.get(item.seat), tx.get(item.user)]));
    const authority = {
      roomDocId,
      roomId: String(room.roomId),
      gameId: String(room.gameId || ''),
      hostPlayerId: String(room.hostId),
      hostUid: String(room.hostAuthUid),
      heartbeatAt: Timestamp.now(),
      schema: 1
    };
    if (securitySnap.exists) {
      const old = securitySnap.data() || {};
      if (old.roomId !== authority.roomId || old.hostPlayerId !== authority.hostPlayerId || old.hostUid !== authority.hostUid) {
        throw new Error('A different GudongRoomSecurity authority already exists. No documents were modified.');
      }
    } else {
      tx.create(securityRef, authority);
    }

    for (let i = 0; i < bindingRefs.length; i++) {
      const item = bindingRefs[i];
      const seatSnap = existingBindings[i * 2];
      const userSnap = existingBindings[i * 2 + 1];
      const expectedSeat = { roomId: String(room.roomId), gameId: String(room.gameId || ''), playerId: item.playerId, authUid: item.uid, schema: 1 };
      if (seatSnap.exists) {
        const v = seatSnap.data() || {};
        if (v.playerId !== item.playerId || v.authUid !== item.uid || v.roomId !== room.roomId) throw new Error(`Seat binding conflict: ${item.playerId}`);
      } else tx.create(item.seat, expectedSeat);
      if (userSnap.exists) {
        const v = userSnap.data() || {};
        if (v.playerId !== item.playerId || v.authUid !== item.uid || v.roomId !== room.roomId) throw new Error(`UID binding conflict: ${item.uid}`);
      } else tx.create(item.user, expectedSeat);
    }
  });

  const verified = await securityRef.get();
  console.log(`Bootstrapped ${roomDocId}`);
  console.log(`Authority: ${verified.data().hostPlayerId} / ${verified.data().hostUid}`);
  console.log('Seat bindings were created or verified without overwriting conflicting identities.');
  console.log('After deploying v10.11.4, have each human player rejoin once to verify their own binding.');
  await (await import('firebase-admin/app')).deleteApp(
  (await import('firebase-admin/app')).getApp()
);
}

main().catch(error => {
  console.error('[bootstrap-room-security] FAILED:', error && error.message || error);
  process.exitCode = 1;
});
