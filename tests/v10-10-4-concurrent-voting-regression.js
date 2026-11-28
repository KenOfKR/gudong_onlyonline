'use strict';

const assert = require('assert');
const GD = require('./harness')();
const { Engine, Net, CONFIG } = GD;

function copy(value) { return JSON.parse(JSON.stringify(value)); }

class MockFirestore {
  constructor() {
    this.docs = new Map();
    this.versions = new Map();
    this.docListeners = new Map();
    this.queryListeners = new Map();
    this.writeLog = [];
    this.queryAttachLog = [];
    this.failNextPath = null;
    this.pausePath = null;
    this.pausePromise = null;
    this.pauseConsumed = false;
    this.releasePausedWrite = null;
  }
  snapshot(path) {
    const value = this.docs.get(path);
    return { exists: value !== undefined, data: () => value === undefined ? undefined : copy(value), ref: this.doc(path) };
  }
  notify(path) {
    const snap = this.snapshot(path);
    (this.docListeners.get(path) || []).forEach(cb => queueMicrotask(() => cb(snap)));
    for (const [prefix, callbacks] of this.queryListeners.entries()) {
      if (path.startsWith(prefix + '/') && !path.slice(prefix.length + 1).includes('/')) {
        const docs = [...this.docs.entries()]
          .filter(([docPath]) => docPath.startsWith(prefix + '/') && !docPath.slice(prefix.length + 1).includes('/'))
          .map(([docPath, value]) => ({ id: docPath.slice(prefix.length + 1), data: () => copy(value) }));
        const querySnap = { docs, forEach(fn) { docs.forEach(fn); } };
        callbacks.forEach(cb => queueMicrotask(() => cb(querySnap)));
      }
    }
  }
  doc(path) {
    const self = this;
    return {
      path,
      get: async () => self.snapshot(path),
      set: async value => { self.docs.set(path, copy(value)); self.versions.set(path, (self.versions.get(path) || 0) + 1); self.writeLog.push(path); self.notify(path); },
      update: async patch => { const old = self.docs.get(path) || {}; self.docs.set(path, { ...copy(old), ...copy(patch) }); self.versions.set(path, (self.versions.get(path) || 0) + 1); self.writeLog.push(path); self.notify(path); },
      onSnapshot: cb => {
        const list = self.docListeners.get(path) || []; list.push(cb); self.docListeners.set(path, list);
        queueMicrotask(() => cb(self.snapshot(path)));
        return () => self.docListeners.set(path, (self.docListeners.get(path) || []).filter(x => x !== cb));
      },
      collection: name => self.collection(`${path}/${name}`)
    };
  }
  collection(path) {
    const self = this;
    const collection = {
      path,
      doc: id => self.doc(`${path}/${id}`),
      where: () => collection,
      onSnapshot: cb => {
        self.queryAttachLog.push(path);
        const list = self.queryListeners.get(path) || []; list.push(cb); self.queryListeners.set(path, list);
        const docs = [...self.docs.entries()]
          .filter(([docPath]) => docPath.startsWith(path + '/') && !docPath.slice(path.length + 1).includes('/'))
          .map(([docPath, value]) => ({ id: docPath.slice(path.length + 1), data: () => copy(value) }));
        queueMicrotask(() => cb({ docs, forEach(fn) { docs.forEach(fn); } }));
        return () => self.queryListeners.set(path, (self.queryListeners.get(path) || []).filter(x => x !== cb));
      }
    };
    return collection;
  }
  async runTransaction(updateFn) {
    // Optimistic read-version validation mirrors Firestore's transaction conflict behavior.
    for (let attempt = 0; attempt < 12; attempt++) {
      const readVersions = new Map();
      const writes = new Map();
      const tx = {
        get: async ref => {
          readVersions.set(ref.path, this.versions.get(ref.path) || 0);
          return this.snapshot(ref.path);
        },
        set: (ref, value) => writes.set(ref.path, copy(value))
      };
      const result = await updateFn(tx);
      await Promise.resolve();
      if (this.pausePath && writes.has(this.pausePath) && this.pausePromise && !this.pauseConsumed) {
        this.pauseConsumed = true;
        await this.pausePromise;
      }
      const conflict = [...readVersions.entries()].some(([path, version]) => (this.versions.get(path) || 0) !== version);
      if (conflict) continue;
      for (const [path, value] of writes.entries()) {
        if (this.failNextPath === path) {
          this.failNextPath = null;
          const error = new Error('unavailable: injected one-time write failure');
          error.code = 'unavailable';
          throw error;
        }
        this.docs.set(path, value);
        this.versions.set(path, (this.versions.get(path) || 0) + 1);
        this.writeLog.push(path);
        this.notify(path);
      }
      return result;
    }
    const error = new Error('aborted: mock transaction contention exceeded');
    error.code = 'aborted';
    throw error;
  }
}

async function main() {
  const mock = new MockFirestore();
  const db = {
    doc: path => mock.doc(path),
    collection: path => mock.collection(path),
    runTransaction: (fn, options) => mock.runTransaction(fn, options)
  };
  const authSession = {
    currentUser: { uid: 'uid-human_1' },
    onAuthStateChanged: cb => { cb(authSession.currentUser); return () => {}; },
    signInAnonymously: async () => authSession.currentUser
  };
  global.firebase = {
    apps: [1],
    firestore: () => db,
    auth: () => authSession
  };
  Net.init();

  const roomCode = 'VOTE_PARALLEL_8';
  const roomPath = `${CONFIG.ROOM_COLLECTION}/${CONFIG.ROOM_PREFIX}${roomCode}`;
  const room = Engine.newRoom(roomCode, 'human_1');
  for (let i = 1; i <= 8; i++) {
    assert(Engine.addPlayer(room, { id: `human_${i}`, name: `真人${i}`, isBot: false }));
  }
  const roles = ['老朝奉', '藥不然', '許願', '方震', '鄭國渠', '黃煙煙', '木戶加奈', '姬雲浮'];
  room.players.forEach((player, index) => { player.authUid = `uid-${player.id}`; player.role = roles[index]; });
  room.gameId = 'game_parallel_vote_001';
  room.status = 'voting';
  room.currentRoundIdx = 0;
  room.rounds = [Engine.drawRound(room, 1)];
  room.rounds[0].beasts = [
    { name: '鼠', isReal: true }, { name: '牛', isReal: true },
    { name: '虎', isReal: false }, { name: '兔', isReal: false }
  ];
  room.rounds[0].votes = {};
  room.rounds[0].voteResults = null;
  mock.docs.set(roomPath, copy(room));
  mock.versions.set(roomPath, 1);

  Net.myId = 'human_1';
  await Net.join({ code: roomCode, name: '真人1', asMode: 'online' });
  const publicRoom = mock.snapshot(roomPath).data();
  assert.strictEqual(publicRoom.hostAuthUid, 'uid-human_1', 'public room metadata must bind the coordinator to Firebase Auth');
  assert(publicRoom.playerAuth.some(entry => entry.id === 'human_8' && entry.uid === 'uid-human_8'),
    'public participant-to-auth binding must be available to Firestore security rules');

  // Only the authenticated host may read the room's full ballot receipt collection.
  const receiptCollectionPath = `${roomPath}/roundVoteReceipts/${room.gameId}_r1/players`;
  const commitmentCollectionPath = `${roomPath}/roundVoteCommitments/${room.gameId}_r1/players`;
  const receiptListenerCount = () => (mock.queryListeners.get(receiptCollectionPath) || []).length;
  const commitmentListenerCount = () => (mock.queryListeners.get(commitmentCollectionPath) || []).length;
  assert.strictEqual(commitmentListenerCount(), 1, 'host coordinator should subscribe to ballot-free commitment markers before seal');
  assert.strictEqual(receiptListenerCount(), 0, 'host coordinator must not query ballot contents before all players commit');
  authSession.currentUser = { uid: 'uid-human_2' };
  Net.commit(Net.room());
  assert.strictEqual(commitmentListenerCount(), 0, 'non-host clients must not subscribe to other players’ commitment markers');
  assert.strictEqual(receiptListenerCount(), 0, 'non-host clients must not subscribe to other players’ private ballots');
  authSession.currentUser = { uid: 'uid-human_1' };
  Net.commit(Net.room());
  assert.strictEqual(commitmentListenerCount(), 1, 'restored host identity should resume the commitment subscription');
  assert.strictEqual(receiptListenerCount(), 0, 'ballot contents remain unreadable until the seal is committed');

  // Eight distinct users submit at once. One player legally abstains with an empty ballot.
  const ballots = {
    human_1: { 鼠: 1 }, human_2: { 牛: 1 }, human_3: { 虎: 1 }, human_4: { 兔: 1 },
    human_5: { 鼠: 1 }, human_6: { 牛: 1 }, human_7: {}, human_8: {}
  };
  mock.failNextPath = `${receiptCollectionPath}/human_5`;
  // Hold the eighth marker while all eight users are submitting concurrently.
  // The coordinator may count the first seven markers, but it must not attach
  // a ballot query or seal the room before the final marker is committed.
  mock.pausePath = `${commitmentCollectionPath}/human_8`;
  mock.pauseConsumed = false;
  mock.pausePromise = new Promise(resolve => { mock.releasePausedWrite = resolve; });
  const submissions = Object.entries(ballots).map(([pid, ballot]) => {
    Net.myId = pid;
    authSession.currentUser = { uid: `uid-${pid}` };
    return Net.submitVote(ballot);
  });
  const waitForSeven = Date.now() + 4000;
  while (Date.now() < waitForSeven) {
    const count = [...mock.docs.keys()].filter(path => path.startsWith(commitmentCollectionPath + '/') && !path.slice(commitmentCollectionPath.length + 1).includes('/')).length;
    if (count >= 7) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const markerCountBeforeRelease = [...mock.docs.keys()].filter(path => path.startsWith(commitmentCollectionPath + '/') && !path.slice(commitmentCollectionPath.length + 1).includes('/')).length;
  assert.strictEqual(markerCountBeforeRelease, 7, 'seven markers should be visible while the eighth write is held');
  assert.strictEqual(receiptListenerCount(), 0, 'ballot query must remain detached before the eighth commitment');
  assert.strictEqual(Number(Net.room().voteSealRound) || 0, 0, 'room must not be sealed with only seven of eight human commitments');
  authSession.currentUser = { uid: 'uid-human_1' };
  Net.commit(Net.room());
  const voteAfk = Engine.afkContext(Net.room());
  assert.strictEqual(voteAfk && voteAfk.targetId, 'human_8', 'AFK rescue must skip the seven players whose ballot-free commitment markers are already present');
  // The old rules allow a zero-chip abstention to be replaced before the round
  // is sealed. Keep that behavior while the other players are still submitting.
  Net.myId = 'human_8';
  authSession.currentUser = { uid: 'uid-human_8' };
  const replaceAbstention = await Net.submitVote({ 鼠: 1 });
  assert(replaceAbstention && replaceAbstention.ok && replaceAbstention.replacedAbstention,
    'a zero-chip abstention may be replaced by a positive ballot before the public seal');
  mock.pausePath = null;
  mock.releasePausedWrite();
  const results = await Promise.all(submissions);
  authSession.currentUser = { uid: 'uid-human_1' };
  Net.commit(Net.room());
  results.forEach((result, index) => assert(result && result.ok, `submission ${index + 1} should receive server acknowledgement: ${JSON.stringify(result)}`));

  const receipts = [...mock.docs.entries()].filter(([path]) => path.startsWith(receiptCollectionPath + '/') && !path.slice(receiptCollectionPath.length + 1).includes('/'));
  assert.strictEqual(receipts.length, 8, 'all eight receipts must exist as independent player documents');
  const markers = [...mock.docs.entries()].filter(([path]) => path.startsWith(commitmentCollectionPath + '/') && !path.slice(commitmentCollectionPath.length + 1).includes('/'));
  assert.strictEqual(markers.length, 8, 'all eight ballot-free commitment markers must exist');
  markers.forEach(([, marker]) => {
    assert(!Object.prototype.hasOwnProperty.call(marker, 'ballot'), 'commitment markers must not contain vote direction');
    assert(!Object.prototype.hasOwnProperty.call(marker, 'totalSpent'), 'commitment markers must not leak chip count');
  });

  // Wait for the listener to collect all receipts and the single authoritative finalizer to write the tally.
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const stored = mock.snapshot(roomPath).data();
    if (stored && stored._sealed) {
      // Join/transaction paths pack the room. The public room object is maintained by Net.
    }
    const live = Net.room();
    const liveRound = live && live.rounds && live.rounds[live.currentRoundIdx];
    if (liveRound && liveRound.voteResults) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const finalRoom = Net.room();
  const finalRound = finalRoom.rounds[finalRoom.currentRoundIdx];
  assert.strictEqual(Number(finalRoom.voteSealRound), 1, 'room must publish the current-round seal before opening ballots');
  assert(mock.queryAttachLog.includes(receiptCollectionPath), 'host may attach a ballot query only after the seal is published');
  assert(finalRound.voteResults, 'round must be tallied after all eight immutable receipts are received');
  assert.strictEqual(Object.keys(finalRound.votes).length, 8, 'all eight player ballots, including abstention, must be preserved');
  assert.deepStrictEqual(finalRound.votes.human_7, {}, 'zero-chip abstention remains a valid submitted vote');
  assert.deepStrictEqual(finalRound.votes.human_8, { 鼠: 1 }, 'the pre-seal replacement of an initial abstention must be the ballot that gets tallied');
  const totalSubmitted = Object.values(finalRound.votes).reduce((sum, ballot) => sum + Object.values(ballot).reduce((n, v) => n + Number(v || 0), 0), 0);
  const totalTallied = Object.values(finalRound.voteResults.totals).reduce((sum, n) => sum + n, 0);
  assert.strictEqual(totalTallied, totalSubmitted, 'tally must include every submitted chip exactly once');


  // Ambiguous retries are idempotent. A positive ballot is immutable; the
  // legacy zero-chip abstention can only be replaced before the public seal.
  Net.myId = 'human_1';
  const sameRetry = await Net.submitVote(ballots.human_1);
  assert(sameRetry && sameRetry.ok && sameRetry.duplicate && sameRetry.serverConfirmed,
    'retrying the exact same ballot must return the original server acknowledgement');
  const changedRetry = await Net.submitVote({ 牛: 1 });
  assert(changedRetry && !changedRetry.ok, 'a different second ballot must be rejected');
  Net.myId = 'human_7';
  authSession.currentUser = { uid: 'uid-human_7' };
  const changedAbstentionRetry = await Net.submitVote({ 鼠: 1 });
  assert(changedAbstentionRetry && !changedAbstentionRetry.ok,
    'a submitted zero-chip abstention may not be changed after the round seal');

  const voteWrites = mock.writeLog.filter(path => path.startsWith(receiptCollectionPath + '/'));
  const markerWrites = mock.writeLog.filter(path => path.startsWith(commitmentCollectionPath + '/'));
  assert.strictEqual(voteWrites.length, 9, 'eight players write independent receipts, with one extra zero-abstention replacement');
  assert.strictEqual(new Set(voteWrites).size, 8, 'each player must write to a unique receipt document');
  assert.strictEqual(markerWrites.length, 8, 'each player must write exactly one independent commitment marker');
  assert.strictEqual(new Set(markerWrites).size, 8, 'each player must write to a unique commitment marker document');

  // The authoritative room document should be rewritten only for the final tally, not once per voter.
  const parentWrites = mock.writeLog.filter(path => path === roomPath);
  assert(parentWrites.length <= 4, `unexpected room-document write amplification during voting: ${parentWrites.length}`);

  const nextGameRoom = copy(finalRoom);
  nextGameRoom.status = 'gameover';
  nextGameRoom.voteSealRound = 3;
  assert(Engine.start(nextGameRoom), 'a new game may start in the same room after gameover');
  assert.strictEqual(Number(nextGameRoom.voteSealRound), 0, "new game must reset the previous game seal marker");
  assert.strictEqual(String(nextGameRoom.personVoteSealGameId || ''), '', 'new game must reset the previous person-vote seal marker');

  // The final person-identification vote used the same shared-room transaction
  // path in v10.10.3. Verify it now uses the same private receipt + blind marker
  // + all-player seal barrier, including an eight-way concurrent submission.
  Net.myId = 'human_1';
  authSession.currentUser = { uid: 'uid-human_1' };
  const enteredPersonVote = await Net.act(draft => {
    draft.status = 'person_voting';
    draft.personVotes = {};
    draft.personVoteSealGameId = '';
    draft.gameOver = null;
    return true;
  });
  assert(enteredPersonVote, 'test room should enter person-voting phase');
  const personReceiptPath = `${roomPath}/personVoteReceipts/${room.gameId}/players`;
  const personCommitmentPath = `${roomPath}/personVoteCommitments/${room.gameId}/players`;
  const personReceiptListenerCount = () => (mock.queryListeners.get(personReceiptPath) || []).length;
  const personMarkerListenerCount = () => (mock.queryListeners.get(personCommitmentPath) || []).length;
  assert.strictEqual(personMarkerListenerCount(), 1, 'host should subscribe to person-vote markers before seal');
  assert.strictEqual(personReceiptListenerCount(), 0, 'host must not query person-vote targets before seal');

  authSession.currentUser = { uid: 'uid-human_2' };
  Net.commit(Net.room());
  assert.strictEqual(personMarkerListenerCount(), 0, 'non-host must not query person-vote markers');
  authSession.currentUser = { uid: 'uid-human_1' };
  Net.commit(Net.room());
  assert.strictEqual(personMarkerListenerCount(), 1, 'host should resume person-vote marker subscription');

  const personTargets = Object.fromEntries(Array.from({ length: 8 }, (_, i) => {
    const pid = `human_${i + 1}`;
    const target = `human_${((i + 1) % 8) + 1}`;
    return [pid, target];
  }));
  mock.pausePath = `${personCommitmentPath}/human_8`;
  mock.pauseConsumed = false;
  mock.pausePromise = new Promise(resolve => { mock.releasePausedWrite = resolve; });
  const personSubmissions = Object.entries(personTargets).map(([pid, target]) => {
    Net.myId = pid;
    authSession.currentUser = { uid: `uid-${pid}` };
    return Net.submitPersonVote(target);
  });
  const personWait = Date.now() + 4000;
  while (Date.now() < personWait) {
    const count = [...mock.docs.keys()].filter(path => path.startsWith(personCommitmentPath + '/') && !path.slice(personCommitmentPath.length + 1).includes('/')).length;
    if (count >= 7) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const personMarkersBeforeRelease = [...mock.docs.keys()].filter(path => path.startsWith(personCommitmentPath + '/') && !path.slice(personCommitmentPath.length + 1).includes('/')).length;
  assert.strictEqual(personMarkersBeforeRelease, 7, 'seven person-vote markers should be visible before the eighth write');
  assert.strictEqual(personReceiptListenerCount(), 0, 'person-vote target query must stay detached before all markers arrive');
  assert.strictEqual(String(Net.room().personVoteSealGameId || ''), '', 'person-vote phase must not seal with only seven markers');
  authSession.currentUser = { uid: 'uid-human_1' };
  Net.commit(Net.room());
  const personAfk = Engine.afkContext(Net.room());
  assert.strictEqual(personAfk && personAfk.targetId, 'human_8', 'AFK rescue must skip the seven players whose person-vote commitment markers are already present');

  // Same-vote retry is safe and changing a committed target is rejected.
  Net.myId = 'human_1';
  authSession.currentUser = { uid: 'uid-human_1' };
  const samePersonRetry = await Net.submitPersonVote(personTargets.human_1);
  assert(samePersonRetry && samePersonRetry.ok && samePersonRetry.duplicate, 'same person-vote retry must be idempotent before final seal');
  const changedPersonRetry = await Net.submitPersonVote('human_3');
  assert(changedPersonRetry && !changedPersonRetry.ok, 'a changed person-vote target must be rejected');

  mock.pausePath = null;
  mock.releasePausedWrite();
  const personResults = await Promise.all(personSubmissions);
  authSession.currentUser = { uid: 'uid-human_1' };
  Net.commit(Net.room());
  personResults.forEach((result, index) => assert(result && result.ok, `person-vote submission ${index + 1} should be acknowledged: ${JSON.stringify(result)}`));

  const personReceiptDocs = [...mock.docs.entries()].filter(([path]) => path.startsWith(personReceiptPath + '/') && !path.slice(personReceiptPath.length + 1).includes('/'));
  const personMarkerDocs = [...mock.docs.entries()].filter(([path]) => path.startsWith(personCommitmentPath + '/') && !path.slice(personCommitmentPath.length + 1).includes('/'));
  assert.strictEqual(personReceiptDocs.length, 8, 'all eight private person-vote receipts must exist');
  assert.strictEqual(personMarkerDocs.length, 8, 'all eight person-vote commitment markers must exist');
  personMarkerDocs.forEach(([, marker]) => assert(!Object.prototype.hasOwnProperty.call(marker, 'targetId'), 'person-vote markers must not reveal target identity'));

  const personDeadline = Date.now() + 4000;
  while (Date.now() < personDeadline && Net.room().status !== 'gameover') await new Promise(resolve => setTimeout(resolve, 25));
  const personFinal = Net.room();
  assert.strictEqual(String(personFinal.personVoteSealGameId), String(personFinal.gameId), 'person-vote phase must publish its seal before opening receipts');
  assert(mock.queryAttachLog.includes(personReceiptPath), 'host may attach the person-vote receipt query only after seal');
  assert.strictEqual(Object.keys(personFinal.personVotes).length, 8, 'all eight person votes must reach the final score transaction');
  assert(personFinal.gameOver, 'final game scoring should occur after all sealed person-vote receipts are applied');

  const personParentWrites = mock.writeLog.filter(path => path === roomPath).length - parentWrites.length;
  assert(personParentWrites <= 4, `person-vote phase should use only a few coordinator writes, observed ${personParentWrites}`);

  console.log('PASS v10.10.4 two-phase concurrent voting regression: eight-way beast and person votes, both seven-of-eight privacy barriers, sealed host-only queries, retries, idempotency, zero-abstention pre-seal replacement, post-seal lock and one final tally.');
}

main().then(() => process.exit(0)).catch(error => {
  console.error(error && error.stack || error);
  process.exit(1);
});
