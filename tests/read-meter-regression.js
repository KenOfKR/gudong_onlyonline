'use strict';
const assert = require('assert');
// Opt-in via localStorage, exactly like the browser.
const store = { gd_readmeter: '1' };
global.location = { search: '' };
global.localStorage = { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
global.setInterval = () => 0; // keep the test process from staying alive

class DocumentReference {
  constructor(path) { this.path = path; }
  get() { return Promise.resolve({ exists: true, data: () => ({ a: 1 }) }); }
  onSnapshot(cb) { cb({ exists: true }); cb({ exists: true }); return () => {}; }
}
class Query {
  constructor(path) { this.path = path; }
  get() { return Promise.resolve({ size: 3 }); }
  onSnapshot(cb) { cb({ size: 3, docChanges: () => [1, 2, 3] }); cb({ size: 3, docChanges: () => [1] }); return () => {}; }
}
class Transaction { get(ref) { return Promise.resolve({ exists: false, ref }); } }
global.firebase = { firestore: { DocumentReference, Query, Transaction } };

const meter = require('../js/core/read-meter.js');
assert(meter.enabled() === true);
assert(meter.install() === true && meter.install() === true, 'install must be idempotent');
meter.reset();

(async () => {
  const doc = new DocumentReference('GudongOnlineGame/v9_room_1111');
  const snap = await doc.get();
  assert.strictEqual(snap.data().a, 1, 'wrapped get must return the original result');
  await new Query('GudongOnlineGame').get();
  await new Transaction().get(new DocumentReference('GudongRoomSecurity/v9_room_1111/generations/g1/seats/p_x'));
  let seen = 0;
  const unsub = doc.onSnapshot(() => { seen += 1; });
  assert.strictEqual(seen, 2, 'wrapped listener must still deliver every snapshot');
  assert.strictEqual(typeof unsub, 'function');
  new Query('GudongOnlineGame/v9_room_1111/roundVoteCommitments').onSnapshot(() => {});
  await new Promise(r => setImmediate(r));

  const r = meter.report(false);
  const by = Object.fromEntries(r.rows.map(x => [x.category, x]));
  assert.strictEqual(by['get room-doc'].reads, 1);
  assert.strictEqual(by['query.get room-collection(lobby)'].reads, 3);
  assert.strictEqual(by['tx.get security/seats'].reads, 1);
  assert.strictEqual(by['listen room-doc'].reads, 2);
  assert.strictEqual(by['listen room/roundVoteCommitments'].reads, 4, 'initial 3 docs + 1 change');
  assert.strictEqual(r.totalClientReads, 1 + 3 + 1 + 2 + 4);

  // When disabled nothing is installed.
  store.gd_readmeter = '0';
  assert.strictEqual(meter.enabled(), false);
  console.log('read meter regression PASS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
