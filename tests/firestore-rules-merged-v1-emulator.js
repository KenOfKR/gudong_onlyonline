'use strict';

// Emulator tests for the MERGED v1 + v2 rules candidate
// (candidate-rules/firestore.merged-v1-v2.rules).
//
// This file only exercises the v1 side (room ids like room_NNNN). The v2 vote
// suite is replayed unchanged against the same rules by
// tests/firestore-rules-v10.11.7-emulator.js via GD_RULES_FILE.
//
// Cases marked GAP document behaviour that is DIFFERENT from the previously
// deployed v1 rules and may break the legacy client. They assert the current
// (denied) behaviour and are reported separately so nobody mistakes them for
// a pass of the old behaviour. If a GAP case becomes allowed it is reported as
// "GAP RESOLVED" and does not fail the run.

const fs = require('node:fs');
const path = require('node:path');
const {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc, updateDoc, writeBatch } = require('firebase/firestore');

const projectId = 'demo-gudong-merged-v1-rules';
const rulesPath = path.resolve(process.env.GD_RULES_FILE ||
  path.join(__dirname, '..', 'candidate-rules', 'firestore.merged-v1-v2.rules'));
const rules = fs.readFileSync(rulesPath, 'utf8');

const ROOM = 'room_4444';
const uids = Array.from({ length: 8 }, (_, i) => 'u' + (i + 1));
const pids = Array.from({ length: 8 }, (_, i) => 'p_v1_' + (i + 1));
const OUTSIDER = 'u_outsider';

const results = [];

function roster(opts) {
  const o = opts || {};
  return pids.map((id, i) => ({
    id,
    name: 'P' + (i + 1),
    authUid: uids[i],
    role: '',
    seatIndex: i,
    lastSeenAt: o.lastSeenAt && o.lastSeenAt[i] !== undefined ? o.lastSeenAt[i] : Date.now(),
    deviceToken: 'dev-' + i
  }));
}

function roomBase(status, extra) {
  return Object.assign({
    roomId: ROOM,
    status,
    players: roster(),
    hostAuthUid: uids[0],
    hostId: pids[0],
    sealedRolesToken: 'token-original',
    startTimestamp: 1000,
    botClaimAuthUid: {},
    lastActivityTime: Date.now()
  }, extra || {});
}

async function seed(env, status, extra, withPrivate) {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'GudongOnlineGame', ROOM), roomBase(status, extra));
    if (withPrivate) {
      for (let i = 0; i < 8; i++) {
        await setDoc(doc(db, 'GudongOnlineGame', ROOM, 'private', pids[i]), {
          playerId: pids[i], authUid: uids[i], role: 'ROLE_' + i, assignedAt: 1000
        });
      }
      await setDoc(doc(db, 'GudongOnlineGame', ROOM, 'private', '_roleHistory'), {
        history: { [pids[0]]: [{ role: 'ROLE_0', camp: 'good' }] }, updatedAt: 1000
      });
    }
  });
}

async function check(name, fn, opts) {
  const gap = !!(opts && opts.gap);
  try {
    await fn();
    results.push({ name, ok: true, gap, note: '' });
  } catch (error) {
    if (gap) {
      // fn asserted "denied"; if it failed, the operation was allowed.
      results.push({ name, ok: true, gap, note: 'GAP RESOLVED (now allowed)' });
    } else {
      results.push({ name, ok: false, gap, note: String(error && error.message || error).slice(0, 220) });
    }
  }
}

async function main() {
  const env = await initializeTestEnvironment({ projectId, firestore: { rules } });
  const as = uid => env.authenticatedContext(uid).firestore();
  const roomRef = db => doc(db, 'GudongOnlineGame', ROOM);
  const privRef = (db, id) => doc(db, 'GudongOnlineGame', ROOM, 'private', id);

  try {
    // ---------------- A. the deal (waiting -> roles) ----------------
    await seed(env, 'waiting', {}, false);
    await check('A1 seated member deals: batch(private x8 + _roleHistory + room waiting->roles) succeeds', async () => {
      const db = as(uids[0]);
      const b = writeBatch(db);
      for (let i = 0; i < 8; i++) {
        b.set(privRef(db, pids[i]), { playerId: pids[i], authUid: uids[i], role: 'R' + i, assignedAt: 2000 });
      }
      b.set(privRef(db, '_roleHistory'), { history: {}, updatedAt: 2000 });
      b.update(roomRef(db), { status: 'roles', hostAuthUid: uids[0], startTimestamp: 2000, players: roster() });
      await assertSucceeds(b.commit());
    });

    await seed(env, 'waiting', {}, false);
    await check('A2 outsider (not in roster) cannot start the game', async () => {
      const db = as(OUTSIDER);
      await assertFails(updateDoc(roomRef(db), { status: 'roles', hostAuthUid: OUTSIDER, startTimestamp: 2000 }));
    });

    await seed(env, 'waiting', {}, false);
    await check('A3 member cannot write private role docs unless the same batch makes them hostAuthUid', async () => {
      const db = as(uids[1]);
      const b = writeBatch(db);
      b.set(privRef(db, pids[0]), { playerId: pids[0], authUid: uids[0], role: 'FORGED', assignedAt: 2000 });
      b.update(roomRef(db), { status: 'roles', hostAuthUid: uids[0], startTimestamp: 2000 });
      await assertFails(b.commit());
    });

    await seed(env, 'waiting', {}, false);
    await check('A4 outsider cannot write a private role doc while room is waiting', async () => {
      const db = as(OUTSIDER);
      await assertFails(setDoc(privRef(db, pids[0]), { playerId: pids[0], authUid: OUTSIDER, role: 'X', assignedAt: 2000 }));
    });

    // ---------------- B. private role confidentiality during the game ----------------
    await seed(env, 'voting', {}, true);
    await check('B1 owner can read own private role', async () => {
      await assertSucceeds(getDoc(privRef(as(uids[0]), pids[0])));
    });
    await check('B2 another member cannot read someone else\'s private role mid-game', async () => {
      await assertFails(getDoc(privRef(as(uids[1]), pids[0])));
    });
    await check('B3 outsider cannot read private role mid-game', async () => {
      await assertFails(getDoc(privRef(as(OUTSIDER), pids[0])));
    });
    await check('B4 signed-out user cannot read private role', async () => {
      await assertFails(getDoc(privRef(env.unauthenticatedContext().firestore(), pids[0])));
    });
    await check('B5 _roleHistory (holds THIS game\'s roles) is NOT readable by any member mid-game', async () => {
      await assertFails(getDoc(privRef(as(uids[1]), '_roleHistory')));
      await assertFails(getDoc(privRef(as(uids[0]), '_roleHistory')));
    });
    await check('B6 another member cannot overwrite a private role mid-game', async () => {
      await assertFails(updateDoc(privRef(as(uids[1]), pids[0]), { role: 'FORGED' }));
    });
    await check('B7 outsider cannot overwrite a private role mid-game', async () => {
      await assertFails(updateDoc(privRef(as(OUTSIDER), pids[0]), { role: 'FORGED' }));
    });
    await check('B8 owner cannot rewrite own role mid-game either (only authUid re-bind is allowed)', async () => {
      await assertFails(updateDoc(privRef(as(uids[0]), pids[0]), { role: 'CHANGED' }));
    });
    await check('B9 outsider cannot overwrite _roleHistory mid-game', async () => {
      await assertFails(setDoc(privRef(as(OUTSIDER), '_roleHistory'), { history: {}, updatedAt: 1 }));
    });

    await seed(env, 'waiting', {}, true);
    await check('B10 _roleHistory is readable by a signed-in user while waiting (previous game is public)', async () => {
      await assertSucceeds(getDoc(privRef(as(uids[2]), '_roleHistory')));
    });

    await seed(env, 'gameover', {}, true);
    await check('B11 at gameover any signed-in user may read all roles (replay)', async () => {
      await assertSucceeds(getDoc(privRef(as(uids[1]), pids[0])));
    });

    // ---------------- C. room document integrity while a game runs ----------------
    await seed(env, 'voting', {}, true);
    await check('C1 outsider cannot update a running room', async () => {
      await assertFails(updateDoc(roomRef(as(OUTSIDER)), { lastActivityTime: Date.now() }));
    });
    await check('C2 outsider cannot mark a fresh running room closed', async () => {
      await assertFails(updateDoc(roomRef(as(OUTSIDER)), { closed: true }));
    });
    await check('C3 member can make a normal update (lastActivityTime)', async () => {
      await assertSucceeds(updateDoc(roomRef(as(uids[3])), { lastActivityTime: Date.now() + 1 }));
    });
    await check('C4 member cannot change sealedRolesToken mid-game', async () => {
      await assertFails(updateDoc(roomRef(as(uids[3])), { sealedRolesToken: 'forged' }));
    });
    await check('C5 member cannot change startTimestamp mid-game', async () => {
      await assertFails(updateDoc(roomRef(as(uids[3])), { startTimestamp: 5 }));
    });
    await check('C6 delete is never allowed', async () => {
      const { deleteDoc } = require('firebase/firestore');
      await assertFails(deleteDoc(roomRef(as(uids[0]))));
    });

    const old = Date.now() - 7 * 3600 * 1000;
    await seed(env, 'voting', { lastActivityTime: old }, true);
    await check('C7 abandoned running room (>6h idle) may be closed by anyone', async () => {
      await assertSucceeds(updateDoc(roomRef(as(OUTSIDER)), { closed: true }));
    });

    // ---------------- D. idle-seat take-over (v1 only) ----------------
    const stale = Date.now() - 400000;
    await seed(env, 'voting', {}, true);
    await env.withSecurityRulesDisabled(async ctx => {
      await updateDoc(roomRef(ctx.firestore()), { players: roster({ lastSeenAt: { 1: stale } }) });
    });
    await check('D1 outsider may take over ONE seat whose lastSeenAt is >360s old (authUid/deviceToken/lastSeenAt only)', async () => {
      const players = roster({ lastSeenAt: { 1: stale } });
      players[1] = Object.assign({}, players[1], { authUid: OUTSIDER, deviceToken: 'new-dev', lastSeenAt: Date.now() });
      await assertSucceeds(updateDoc(roomRef(as(OUTSIDER)), { players, lastActivityTime: Date.now() }));
    });

    await seed(env, 'voting', {}, true);
    await check('D2 outsider cannot take over a seat that was active seconds ago', async () => {
      const players = roster();
      players[1] = Object.assign({}, players[1], { authUid: OUTSIDER, deviceToken: 'new-dev', lastSeenAt: Date.now() });
      await assertFails(updateDoc(roomRef(as(OUTSIDER)), { players, lastActivityTime: Date.now() }));
    });

    await env.withSecurityRulesDisabled(async ctx => {
      await updateDoc(roomRef(ctx.firestore()), { players: roster({ lastSeenAt: { 1: stale, 2: stale } }) });
    });
    await check('D3 outsider cannot take over two stale seats in one write', async () => {
      const players = roster({ lastSeenAt: { 1: stale, 2: stale } });
      players[1] = Object.assign({}, players[1], { authUid: OUTSIDER, lastSeenAt: Date.now() });
      players[2] = Object.assign({}, players[2], { authUid: OUTSIDER, lastSeenAt: Date.now() });
      await assertFails(updateDoc(roomRef(as(OUTSIDER)), { players, lastActivityTime: Date.now() }));
    });

    await seed(env, 'voting', {}, true);
    await check('D4 outsider cannot take over a seat AND change its role/name in the same write', async () => {
      const players = roster({ lastSeenAt: { 1: stale } });
      players[1] = Object.assign({}, players[1], { authUid: OUTSIDER, lastSeenAt: Date.now(), role: 'FORGED' });
      await assertFails(updateDoc(roomRef(as(OUTSIDER)), { players, lastActivityTime: Date.now() }));
    });

    // ---------------- E. known gaps vs the previously deployed v1 rules ----------------
    await seed(env, 'settling', {}, true);
    await check('E1 [GAP vs old rules] status "settling": other members cannot read private roles (old rules allowed)', async () => {
      await assertFails(getDoc(privRef(as(uids[1]), pids[0])));
    }, { gap: true });

    await seed(env, 'person_voting', {}, true);
    await env.withSecurityRulesDisabled(async ctx => {
      const pv = {};
      pids.forEach((id, i) => { pv[id] = 'target'; });
      await updateDoc(roomRef(ctx.firestore()), { personVotes: pv });
    });
    await check('E2 [GAP vs old rules] 8 personVotes cast: other members cannot read private roles (old rules allowed)', async () => {
      await assertFails(getDoc(privRef(as(uids[1]), pids[0])));
    }, { gap: true });

    await seed(env, 'voting', {}, true);
    await env.withSecurityRulesDisabled(async ctx => {
      await setDoc(privRef(ctx.firestore(), 'mock_p_1700_1'), { playerId: 'mock_p_1700_1', authUid: null, role: 'MOCKROLE', assignedAt: 1000 });
    });
    await check('E3 [GAP vs old rules] computer players (mock_p_) private doc not readable by members (old rules allowed)', async () => {
      await assertFails(getDoc(privRef(as(uids[0]), 'mock_p_1700_1')));
    }, { gap: true });

    await seed(env, 'voting', {}, true);
    await check('E4 [GAP vs old rules] v1 spectator (not in roster) cannot write the running room (e.g. spectators list)', async () => {
      await assertFails(updateDoc(roomRef(as(OUTSIDER)), { spectators: [{ id: 's1', name: 'viewer' }], lastActivityTime: Date.now() }));
    }, { gap: true });

    await seed(env, 'voting', {}, true);
    await env.withSecurityRulesDisabled(async ctx => {
      const players = roster();
      delete players[4].authUid; // legacy row without authUid
      await updateDoc(roomRef(ctx.firestore()), { players });
    });
    await check('E5 [GAP vs old rules] a legacy roster row without authUid cannot write the running room', async () => {
      await assertFails(updateDoc(roomRef(as('u5')), { lastActivityTime: Date.now() + 5 }));
    }, { gap: true });
  } finally {
    await env.cleanup();
  }

  const failed = results.filter(r => !r.ok);
  const gaps = results.filter(r => r.gap);
  for (const r of results) {
    console.log((r.ok ? (r.gap ? 'GAP ' : 'PASS') : 'FAIL') + '  ' + r.name + (r.note ? '  -> ' + r.note : ''));
  }
  console.log('\nrules file: ' + path.relative(process.cwd(), rulesPath));
  console.log('total ' + results.length + ', passed ' + (results.length - failed.length) +
    ', failed ' + failed.length + ', documented gaps ' + gaps.length);
  if (failed.length) process.exitCode = 1;
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
