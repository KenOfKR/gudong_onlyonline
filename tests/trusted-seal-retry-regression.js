'use strict';



const assert = require('assert');
const fs = require('fs');
const path = require('path');
const retry = require('../js/core/firestore-retry');

(async function verifyBoundedRetryHelper() {
  let calls = 0;
  const delays = [];
  const result = await retry.runWithRetry(async () => {
    calls++;
    if (calls < 3) { const error = new Error('temporary'); error.code = 'unavailable'; throw error; }
    return 'ok';
  }, { maxAttempts: 3, baseMs: 1, maxMs: 4, onRetry: info => delays.push(info.delayMs) });
  assert.strictEqual(result, 'ok');
  assert.strictEqual(calls, 3);
  assert.deepStrictEqual(delays, [1, 2]);

  for (const code of ['permission-denied', 'resource-exhausted', 'quota-exceeded']) {
    let attempts = 0;
    await assert.rejects(retry.runWithRetry(async () => {
      attempts++;
      const error = new Error(code); error.code = code; throw error;
    }, { maxAttempts: 5, baseMs: 1 }));
    assert.strictEqual(attempts, 1, code + ' must stop after the first attempt');
  }

  let transientAttempts = 0;
  await assert.rejects(retry.runWithRetry(async () => {
    transientAttempts++;
    const error = new Error('still unavailable'); error.code = 'unavailable'; throw error;
  }, { maxAttempts: 3, baseMs: 1 }));
  assert.strictEqual(transientAttempts, 3, 'transient retries must respect the hard attempt cap');

  const controller = new AbortController();
  let cancelledAttempts = 0;
  const pending = retry.runWithRetry(async () => {
    cancelledAttempts++;
    const error = new Error('unavailable'); error.code = 'unavailable'; throw error;
  }, { maxAttempts: 4, baseMs: 1000, signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 5));
  controller.abort();
  await assert.rejects(pending, error => error && error.name === 'AbortError');
  assert.strictEqual(cancelledAttempts, 1, 'cancellation must stop before the next retry attempt');
  console.log('Firestore strict classification + bounded/backoff/cancellable retry PASS');
})().catch(error => { console.error(error); process.exitCode = 1; });
assert.deepStrictEqual(retry.classify({ code: 'permission-denied' }), { code: 'permission-denied', retryable: false });
assert.strictEqual(retry.classify(new Error('Missing or insufficient permissions')).retryable, false);
assert.strictEqual(retry.classify({ code: 'resource-exhausted' }).retryable, false);
assert.strictEqual(retry.classify({ code: 'unavailable' }).retryable, true);
assert.strictEqual(retry.classify({ code: 'failed-precondition' }).retryable, false,
  'failed-precondition is not a transient retry code');
assert.strictEqual(retry.classify({ code: 'internal' }).retryable, false);
assert.strictEqual(retry.classify({ code: 'unknown' }).retryable, false);
assert.strictEqual(retry.classify({ code: 'timeout' }).retryable, false);
assert.strictEqual(retry.classify({ code: 'aborted' }).retryable, true);
assert.strictEqual(retry.classify({ code: 'deadline-exceeded' }).retryable, true);
assert.strictEqual(retry.retryDelay(1), 1000);
assert.strictEqual(retry.retryDelay(2), 2000);
assert.strictEqual(retry.retryDelay(6), 30000);
assert.strictEqual(retry.retryDelay(9), 30000);
const root = path.join(__dirname, '..');
const firestoreRules = fs.readFileSync(path.join(root, 'FIRESTORE-RULES-v10.11.17-COMPLETE.rules'), 'utf8');
const security = fs.readFileSync(path.join(root, 'js/room-security.js'), 'utf8');
const net = fs.readFileSync(path.join(root, 'js/net.js'), 'utf8');
const memory = fs.readFileSync(path.join(root, 'js/bot/memory.js'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
const board = fs.readFileSync(path.join(root, 'js/ui/board.js'), 'utf8');
function body(source, start, end) {
  const a=source.indexOf(start), b=source.indexOf(end,a+start.length);
  assert(a>=0 && b>a, 'missing source region '+start);
  return source.slice(a,b);
}
const beastReady=body(security,'  function allBeastBallotsReady(','  function allPersonVotesReady(');
const personReady=body(security,'  function allPersonVotesReady(','  function sealPhaseKey(');
assert(!/\.get\s*\(/.test(beastReady), 'beast readiness must not re-read Firestore');
assert(!/\.get\s*\(/.test(personReady), 'person readiness must not re-read Firestore');
assert(net.includes('getRoundCommitmentIds(target, roundNum)'));
assert(net.includes('getPersonCommitmentIds(target)'));
assert(!net.includes('voteSealRound:'), 'Room packer must never write the legacy voteSealRound projection');
assert(net.includes('delete secret.voteSealRound'), 'legacy voteSealRound must be stripped from encrypted Room payloads');
assert(security.includes('roundSeals') && security.includes('isBeastSealed'),
  'immutable trusted round seals remain the sole round authority');
const progressPublisher=body(net,'  function publishVoteProgress(','  async function writeImmutableVoteDoc(');
assert(!/\.update\s*\(\s*\{\s*voteProgress\s*:/.test(progressPublisher),
  'vote progress must not independently update the shared room document during seal transactions');
assert(progressPublisher.includes('Net.actOnRoom(target,'),
  'vote progress must be serialized through the same room transaction queue as phase sealing');
assert(progressPublisher.includes('progress.submittedCount % 2 !== 0'),
  'vote progress writes must be limited to even milestones with final completion');
assert(!progressPublisher.includes("GD.bus.emit('room'") && !progressPublisher.includes('Net.persistLocal()'),
  'vote progress must rely on Net.commit after the shared-room transaction');
const markerWriter = body(net,'  async function writeImmutableVoteDoc(','  async function writeRoundBallotReceipt(');
const receiptWriter = body(net,'  async function writeRoundBallotReceipt(','  function sameBallot(');
assert(markerWriter.includes('runFirestoreWriteWithRetry') && markerWriter.includes('maxAttempts: 2'),
  'immutable marker transactions must use bounded shared transient retries');
assert(receiptWriter.includes('runFirestoreWriteWithRetry') && receiptWriter.includes('maxAttempts: 2'),
  'ballot receipt transactions must use bounded shared transient retries');
const writeRetry = body(net, '  async function runFirestoreWriteWithRetry(', '  async function writeImmutableVoteDoc(');
assert(writeRetry.includes('maxAttempts: 2') && writeRetry.includes('signal: controller && controller.signal'),
  'vote write backoff must be capped and cancellable on room leave');
assert(!net.includes('const confirmedSnap = await receiptRef.get()'),
  'successful own receipt write must not immediately read the same document');
assert(memory.includes('const MAX_REMOTE_CARDS = 120;') &&
  memory.includes("api.readCards('', MAX_REMOTE_CARDS)"),
  'each account must cap its one-time cloud memory-card load at 120 documents');
assert(net.includes('async readCards(role, limit = 120)') &&
  net.includes('Math.min(120, Number(limit) || 120)'),
  'memory API must enforce the remote-card read cap');
const activeSeals = body(security,'  function watchActiveSeals(room) {','  async function createSeal(');
assert(activeSeals.includes('Security.isCoordinator(room)') &&
  activeSeals.includes('Security.hasAuthority(room)') &&
  activeSeals.includes('if (coordinator && room.status ===') &&
  activeSeals.includes('watchKey !== desired.watchKey') &&
  activeSeals.includes('sealWatchers.has(desired.watchKey)'),
  'only the trusted coordinator must keep one current-phase seal listener');
const beastSeal=body(net,'  function sealRoundVotes(','  function maybeFinalizeRoundVotes(');
const personSeal=body(net,'  function sealPersonVotes(','  function maybeFinalizePersonVotes(');
assert((beastSeal.match(/GD\.RoomSecurity\.ensureTrustedSeals\(target\)/g) || []).length === 1,
  'beast phase must have exactly one trusted seal trigger after all immutable markers are present');
assert(!/ensureTrustedSeals\(target\)/.test(personSeal),
  'person phase must use its single atomic room-marker trigger, not a duplicate beast-seal trigger');
assert(beastSeal.includes('voteSealPermanentFailures') && personSeal.includes('personVoteSealPermanentFailures'));
const sealFailure = body(security,'  function recordSealFailure(','  async function ensureTrustedSeals(');
assert(sealFailure.includes('FirestoreRetry.retryDelay') &&
  sealFailure.includes('attempt > 3') && sealFailure.includes('!info.retryable'),
  'beast seal failure path must stop permanent errors and cap transient backoff');
assert(personSeal.includes('FirestoreRetry.retryDelay') && personSeal.includes('throwOnFinalError: true'),
  'person seal room-marker transaction must use bounded transient-only backoff');
assert(net.includes('throwFinalError = false') && net.includes('if (throwFinalError) throw e;'));
const sealCacheSync=body(security,'  function updateSealCacheAndRefreshRoom(','  function watchActiveSeals(');
assert(sealCacheSync.includes('cache.add(key)') && sealCacheSync.includes('Net.commit(latest)'),
  'a newly cached seal must immediately wake the room vote-subscription pipeline');
const activeSealWatcher=body(security,'  function watchActiveSeals(','  async function createSeal(');
assert(activeSealWatcher.includes('updateSealCacheAndRefreshRoom(room, desired.cache, desired.key, exists)'),
  'seal snapshots must use the same cache-transition notifier');
const trustedSealFlow=body(security,'  async function ensureTrustedSeals(','  async function transferAuthority(');
assert(trustedSealFlow.includes('updateSealCacheAndRefreshRoom(room, beastSealCache') &&
  trustedSealFlow.includes('updateSealCacheAndRefreshRoom(room, personSealCache'),
  'both beast and person seal creation must wake the coordinator room pipeline');
const createSeal=body(security,'  async function createSeal(','  function roundKey(');
assert(createSeal.includes('tx.get(sealRef)'), 'seal transaction must read its own immutable seal document for idempotency');
assert(createSeal.includes("const sealedGameId = String(room.gameId || '')"),
  'every seal must use the room gameId; beast roundNum must never be written as gameId');
assert(createSeal.includes('data.roundNum = roundNum'),
  'beast round number must be stored separately from gameId');
assert(!createSeal.includes('tx.get(roomRef)') && !createSeal.includes('tx.get(base)'),
  'seal transaction must not version-lock mutable room or trusted Root documents');
assert(!createSeal.includes('markerRefs') && !createSeal.includes('tx.get(ref)'),
  'seal transaction must not add updateTime preconditions for commitment markers');
assert(createSeal.includes('matchesExpectedSeal') && createSeal.includes('concurrentSeal'),
  'a competing tab that already created the same seal must be treated as idempotent success');
assert(createSeal.includes("if (code !== 'aborted') throw error;") &&
  !createSeal.includes("failed-precondition"),
  'only aborted conflicts may retry; failed-precondition must stop immediately');
assert(createSeal.includes("retryError.code = 'aborted'"),
  'exhausted seal write conflicts must enter the shared backoff retry path');

const startPermitGuard = body(firestoreRules, 'function hasValidWorkerStartPermit() {', '      allow read:');
assert(startPermitGuard.includes("let permit = rawPermit is map ? rawPermit : {};") &&
  startPermitGuard.includes("let rawPermit = authority.get('startPermit', {});"),
  'null or malformed Worker startPermit must be denied safely without Rules null-map evaluation errors');


const restore=body(net,'  async function restoreOwnVoteReceipt(','  // Publish only aggregate submission counts.');
assert(restore.includes('restoreOwnVoteCommitmentMarker'),
  'restoring an existing private receipt must repair its own missing commitment marker');
assert(net.includes("ownVoteMarkerRepairState.set(ownVoteRestoreKey(active, 'person', pid), 'complete')"),
  'successful person vote must mark its commitment repair complete');

const personSubscription=body(net,'  function syncPersonVoteSubscription(','  async function submitPersonVote(');
assert(personSubscription.includes('personCommitmentSignatures'),
  'person commitment metadata changes must be detected');
assert(personSubscription.includes('retryTrustedSeals'),
  'changed person commitment markers must reopen the trusted seal attempt');

const watcher=body(security,'  function watchAuthority(room) {','  function watchOwnBinding(room) {');
assert(watcher.includes('bindingsChanged') && watcher.includes('ensureTrustedSeals(latest)'),
  'trusted Root roster changes must re-evaluate a previously blocked person seal');

const trusted=body(security,'  async function ensureTrustedSeals(','  async function transferAuthority(');
assert(trusted.includes('sealFailureState.get(phaseKey)'));
assert(trusted.includes('recordSealFailure(room, phaseKey, error, stage)'));
assert(trusted.includes('Net.getRoundCommitmentIds') && trusted.includes('Net.getPersonCommitmentIds'));
const after=body(security,'  async function afterCommitted(','  // Only transactions initiated');
assert(after.includes('humanMembershipChanged') && after.includes('authorityCache.get(roomKey)'));
assert(after.includes('if (humanMembershipChanged && Security.isCoordinator(latest))'));
assert(pkg.scripts.test.includes('node tests/trusted-seal-retry-regression.js'));
const releaseVersion = fs.readFileSync(path.join(__dirname, '../VERSION.txt'), 'utf8').trim();
assert(index.includes('js/core/firestore-retry.js?v=' + releaseVersion));
assert(index.indexOf('js/core/firestore-retry.js') < index.indexOf('js/net.js'),
  'Firestore retry helper must load before Net');
const assetVersion = (text, file) => { const m = text.match(new RegExp(file.replace(/[.]/g, '\\.') + '\\?v=([0-9.]+)')); return m && m[1]; };
// Script URLs stay aligned between the page and the Service Worker manifest.
// The app-shell cache revision is independent so HTML-only changes can invalidate
// cached index.html without forcing unnecessary JavaScript URL changes.
for (const file of ['js/net.js', 'js/room-security.js', 'js/core/firestore-retry.js', 'js/core/engine.js']) {
  assert(assetVersion(index, file) && assetVersion(index, file) === assetVersion(sw, file), file + ' version differs between index.html and sw.js');
}
assert(sw.includes(`const CACHE_VERSION = 'gudong-v${releaseVersion}-shell';`),
  'Service Worker app-shell cache must match the current VERSION.txt');
assert(security.includes('const FirestoreRetry = GD.FirestoreRetry || null;'));
const retryTrustedSeals = body(security,'    retryTrustedSeals(room) {','    hasAuthority(room) {');
assert(retryTrustedSeals.includes('clearSealRetry(key)') &&
  retryTrustedSeals.indexOf('clearSealRetry(key)') < retryTrustedSeals.indexOf('ensureTrustedSeals(room)'),
  'manual trusted-seal retry must clear the terminal failure latch before retrying');
const clearSealRetry = body(security,'  function clearSealRetry(','  function recordSealFailure(');
assert(clearSealRetry.includes('sealFailureState.delete(phaseKey)') &&
  clearSealRetry.includes('sealRetryAttempts.delete(phaseKey)'),
  'manual trusted-seal retry must reset terminal state and bounded retry attempts');
assert(personSubscription.includes('syncPersonVoteSubscription') &&
  personSubscription.includes('sealPersonVotes') &&
  personSubscription.includes('maybeFinalizePersonVotes'),
  'person phase retry must re-enter both seal and immutable-receipt finalization paths');
const beastSubscription = body(net,'  function syncRoundVoteSubscription(','  function applyCachedPersonVotes(');
assert(beastSubscription.includes('sealRoundVotes') &&
  beastSubscription.includes('maybeFinalizeRoundVotes'),
  'beast phase retry must re-enter both seal and immutable-receipt finalization paths');


const manualSettlement = body(net,'  async function retryVoteSettlement(phase) {','  async function submitPersonVote(');
assert(manualSettlement.includes('isCoordinator(target)') && manualSettlement.includes('hasAuthority(target)'), 'manual settlement must require trusted coordinator');
assert(manualSettlement.includes('Number(progress.submittedCount) !== 8') && manualSettlement.includes('Number(progress.totalCount) !== 8') && manualSettlement.includes('Number(progress.pendingCount) !== 0'), 'manual settlement must require all eight confirmed submissions');
assert(manualSettlement.includes('retryTrustedSeals(target)') && manualSettlement.includes('syncRoundVoteSubscription(target)'), 'manual settlement must retry existing trusted seal and receipt pipeline');
assert(!manualSettlement.includes('Engine.vote(') && !manualSettlement.includes('Engine.personVote('), 'manual settlement must never fabricate ballots');
// The beast-phase control lives in console.js (it is part of the vote console); the person-phase control is rendered in the centre panel by board.js.
const consoleUi = fs.readFileSync(path.join(root, 'js/ui/console.js'), 'utf8');
assert(consoleUi.includes("settlementControlHtml(room, 'beast')") && board.includes("settlementControlHtml(room, 'person')"), 'both phases must render host fallback controls');
assert(/isBeast \? '確認八人投票並開票' : '確認八人指認並結算'/.test(board), 'person phase must keep its own settlement label');
assert(board.includes("UI.on('retry-settlement'"), 'fallback button must be wired');


(async function runSettlementSimulation() {
  const settlementSource = body(net, '  async function retryVoteSettlement(phase) {', '  async function submitPersonVote(');
  function makeHarness(status, phase) {
    const calls = { retry: 0, stop: 0, sync: 0 };
    let releaseRetry;
    const retryGate = new Promise(resolve => { releaseRetry = resolve; });
    const target = {
      roomId: 'SIM-ROOM', gameId: 'SIM-GAME', hostId: 'p1', status,
      currentRoundIdx: 0,
      players: Array.from({ length: 8 }, (_, i) => ({ id: 'p' + (i + 1), isBot: false })),
      rounds: [{ roundNum: 2 }],
      voteProgress: {
        gameId: 'SIM-GAME', phase,
        roundNum: 2, submittedCount: 8, totalCount: 8, pendingCount: 0
      }
    };
    const deps = {
      room: target, auth: { currentUser: { uid: 'uid-host' } },
      mode: 'online', db: {},
      GD: { RoomSecurity: {
        isCoordinator: () => true,
        hasAuthority: () => true,
        retryTrustedSeals: async () => { calls.retry++; await retryGate; }
      } },
      manualVoteSettlementInFlight: new Set(),
      automaticRoundAdvancePermanentFailures: new Set(), automaticRoundAdvanceAttempts: new Map(),
      automaticRoundAdvanceTimers: new Map(),
      voteSealPermanentFailures: new Set(), voteSealAttempts: new Map(), voteFinalizeAttempts: new Map(),
      voteFinalizePermanentFailures: new Set(), voteFinalizeRetryTimers: new Map(),
      personVoteSealPermanentFailures: new Set(), personVoteSealAttempts: new Map(),
      personVoteSealRetryTimers: new Map(), personVoteFinalizeAttempts: new Map(),
      personVoteFinalizePermanentFailures: new Set(), personVoteFinalizeRetryTimers: new Map(),
      voteSubscriptionPermanentFailures: new Set(), voteSubscriptionRetryAttempts: new Map(),
      voteSubscriptionRetryTimers: new Map(),
      stopRoundVoteSubscription: () => { calls.stop++; },
      syncRoundVoteSubscription: roomArg => { calls.sync++; assert.strictEqual(roomArg, target); },
      console: { error() {} }
    };
    const factory = new Function('deps', 'with (deps) { return (' + settlementSource + '); }');
    return { target, calls, deps, retry: factory(deps), releaseRetry };
  }

  // Both supported phases must execute the real production function body
  // with eight synthetic seats and a mocked trusted receipt pipeline.
  for (const scenario of [
    { status: 'voting', phase: 'beast' },
    { status: 'person_voting', phase: 'person' }
  ]) {
    const h = makeHarness(scenario.status, scenario.phase);
    const pending = h.retry(scenario.phase);
    await Promise.resolve();
    assert.strictEqual(h.calls.retry, 1, scenario.phase + ': trusted seal retry must be invoked');
    assert.strictEqual(h.calls.stop, 0, scenario.phase + ': do not interrupt before trusted retry completes');
    h.releaseRetry();
    const result = await pending;
    assert.deepStrictEqual(result, { ok: true, queued: true }, scenario.phase + ': eight-seat settlement should queue');
    assert.strictEqual(h.calls.stop, 1, scenario.phase + ': restart existing subscription');
    assert.strictEqual(h.calls.sync, 1, scenario.phase + ': re-enter existing receipt finalization pipeline');
  }

  // Seven confirmed submissions must fail closed without touching the pipeline.
  {
    const h = makeHarness('voting', 'beast');
    h.target.voteProgress.submittedCount = 7;
    const result = await h.retry('beast');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(h.calls.retry, 0);
    assert.strictEqual(h.calls.sync, 0);
  }

  // A phase/game mismatch and loss of trusted coordinator authority must fail closed.
  {
    const h = makeHarness('person_voting', 'person');
    h.target.voteProgress.gameId = 'STALE-GAME';
    assert.strictEqual((await h.retry('person')).ok, false);
    h.target.voteProgress.gameId = 'SIM-GAME';
    h.deps.GD.RoomSecurity.hasAuthority = () => false;
    assert.strictEqual((await h.retry('person')).ok, false);
    assert.strictEqual(h.calls.retry, 0);
  }

  // Concurrent repeat-clicks are rejected while the first trusted retry is in flight.
  {
    const h = makeHarness('voting', 'beast');
    const first = h.retry('beast');
    await Promise.resolve();
    const second = await h.retry('beast');
    assert.strictEqual(second.ok, false);
    assert.match(second.reason, /處理中/);
    assert.strictEqual(h.calls.retry, 1);
    h.releaseRetry();
    assert.strictEqual((await first).ok, true);
  }

  
const beastFinalize = body(net, '  function maybeFinalizeRoundVotes(', '  function scheduleVoteSubscriptionRetry(');
const personFinalize = body(net, '  function maybeFinalizePersonVotes(', '  function syncPersonVoteSubscription(');
assert(beastFinalize.includes('voteFinalizePermanentFailures') &&
  beastFinalize.includes('FirestoreRetry.classify(error)') &&
  beastFinalize.includes('if (!transientFailure') &&
  !/attempts <= 5/.test(beastFinalize),
  'beast finalization must stop on permanent errors and retry only bounded transient failures');
assert(personFinalize.includes('personVoteFinalizePermanentFailures') &&
  personFinalize.includes('FirestoreRetry.classify(error)') &&
  personFinalize.includes('if (!transientFailure') &&
  !/attempts <= 5/.test(personFinalize),
  'person finalization must stop on permanent errors and retry only bounded transient failures');
const autoAdvance = body(net, '  function maybeAdvanceSettledRound(', '  function syncRoundVoteSubscription(');
assert(autoAdvance.includes('automaticRoundAdvanceTimers') &&
  autoAdvance.includes('seatOrder * 1200') &&
  autoAdvance.includes('maxOuterAttempts: 1') &&
  autoAdvance.includes('transactionMaxAttempts: 2'),
  'automatic round advance must use cancellable per-room scheduling, seat-order staggering, and a reduced transaction budget');
assert(net.includes('!!(options && options.throwOnFinalError), options || {}'),
  'actOnRoom must pass the explicit transaction retry budget into the shared Net runner');


assert(memory.includes('cloudSyncRetryState') &&
  memory.includes('remoteLoadFailureState') &&
  memory.includes('FirestoreRetry.classify(error)') &&
  memory.includes('retryPendingCloudSync') &&
  memory.includes('return complete;'),
  'background memory sync must latch permanent Firestore errors and expose an explicit manual retry');
assert(net.includes('if (lifecycleToken !== roomLifecycleToken) return false;'),
  'a room change during backoff must prevent the next Firestore transaction attempt');
assert(net.includes('function cancelPendingRetryTimers()') &&
  net.includes('automaticRoundAdvanceTimers, voteFinalizeRetryTimers, personVoteFinalizeRetryTimers') &&
  net.includes('firestoreRetryControllers.forEach(controller =>') &&
  net.includes('cancelPendingRetryTimers();') &&
  net.includes('transaction retry cancelled after room lifecycle changed'),
  'leaving a room must cancel scheduled retry timers');
const immutableWriter = body(net, '  async function writeImmutableVoteDoc(', '  async function writeRoundBallotReceipt(');
const ballotWriter = body(net, '  async function writeRoundBallotReceipt(', '  function sameBallot(');
assert(immutableWriter.includes('runFirestoreWriteWithRetry') &&
  ballotWriter.includes('runFirestoreWriteWithRetry') &&
  writeRetry.includes('FirestoreRetry.runWithRetry') &&
  writeRetry.includes('maxAttempts: 2'),
  'immutable receipts and ballot transactions must use the strict shared transient allowlist');
assert(beastFinalize.includes('voteFinalizeInFlight.delete(key)') &&
  personFinalize.includes('personVoteFinalizeInFlight.delete(key)'),
  'failed settlement must always release the in-flight lock');


const cancelRetries = body(net, '  function cancelPendingRetryTimers() {', '  async function drainPendingRoomActions() {');
assert(cancelRetries.includes('voteSealPermanentFailures.clear()') &&
  cancelRetries.includes('voteSealAttempts.clear()') &&
  cancelRetries.includes('personVoteSealAttempts.clear()') &&
  cancelRetries.includes('ownVoteMarkerRepairAttempts.clear()'),
  'leaving a room must clear stale round latches and attempt counters');
const readRetry = body(net, '  async function readWithRetry(', '  // A spectator is deliberately not a player identity.');
assert(readRetry.includes('FirestoreRetry.runWithRetry') &&
  readRetry.includes('signal: controller && controller.signal'),
  'Firestore read retries must use the strict bounded and cancellable helper');
const roomListener = body(net, '  function subscribe(key) {', '  if (typeof root.addEventListener');
assert(roomListener.includes('roomSubscriptionRetryTimers') &&
  roomListener.includes('roomSubscriptionPermanentFailures') &&
  roomListener.includes('attempts > 3') &&
  roomListener.includes('info.retryable'),
  'main room listener must retry only transient errors with a hard cap and terminal latch');
const securityListener = body(security, '  function scheduleSecurityListenerRetry(', '  function watchAuthority(');
assert(securityListener.includes('FirestoreRetry.classify(error)') &&
  securityListener.includes('attempt > 3') &&
  securityListener.includes('retryDelay'),
  'trusted Root and seal listeners must use bounded transient-only backoff');
assert(net.includes('personVoteSealRetryTimers, voteSubscriptionRetryTimers, roomSubscriptionRetryTimers'),
  'leave must cancel every settlement and listener retry timer');

const manualReset = body(net, '  async function retryVoteSettlement(phase) {', '  async function submitPersonVote(');
assert(manualReset.includes('automaticRoundAdvancePermanentFailures.delete(key)') &&
  manualReset.includes('automaticRoundAdvanceAttempts.delete(key)') &&
  manualReset.includes('automaticRoundAdvanceTimers.delete(key)'),
  'manual retry must release a terminal automatic-advance latch');
assert(manualReset.includes('voteFinalizePermanentFailures.delete(key)') &&
  manualReset.includes('personVoteFinalizePermanentFailures.delete(key)') &&
  manualReset.includes('voteFinalizeRetryTimers.delete(key)') &&
  manualReset.includes('personVoteFinalizeRetryTimers.delete(key)'),
  'manual settlement must clear terminal latches and pending retry timers');

console.log('trusted seal retry/cache/diagnostic + 8-seat settlement simulation PASS');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});


// Exercise the actual production write wrapper and settlement locks, not only
// the shared retry classifier. Permission/quota must release the lock after one
// Firestore call; transient failures may schedule only bounded backoff.
(async function verifyActualFirestoreCallAndPendingRelease() {
  const writeRetrySource = body(net, '  async function runFirestoreWriteWithRetry(', '  async function writeImmutableVoteDoc(');
  const makeWriteRetry = controllers => new Function('FirestoreRetry', 'AbortController', 'firestoreRetryControllers',
    'return (' + writeRetrySource + ');')(retry, AbortController, controllers);

  for (const code of ['permission-denied', 'resource-exhausted']) {
    const controllers = new Set();
    const runWrite = makeWriteRetry(controllers);
    let calls = 0;
    await assert.rejects(runWrite(async () => {
      calls++;
      const error = new Error(code); error.code = code; throw error;
    }));
    assert.strictEqual(calls, 1, code + ': production Firestore write wrapper must call once');
    assert.strictEqual(controllers.size, 0, code + ': retry controller must be released');
  }

  {
    const controllers = new Set();
    const runWrite = makeWriteRetry(controllers);
    let calls = 0;
    const result = await runWrite(async () => {
      calls++;
      if (calls === 1) { const error = new Error('temporary'); error.code = 'unavailable'; throw error; }
      return 'written';
    });
    assert.strictEqual(result, 'written');
    assert.strictEqual(calls, 2, 'transient production writes retry once within the configured cap');
    assert.strictEqual(controllers.size, 0);
  }

  {
    const controllers = new Set();
    const runWrite = makeWriteRetry(controllers);
    let calls = 0;
    const pending = runWrite(async () => {
      calls++;
      const error = new Error('unavailable'); error.code = 'unavailable'; throw error;
    });
    await new Promise(resolve => setTimeout(resolve, 5));
    controllers.forEach(controller => controller.abort());
    await assert.rejects(pending, error => error && error.name === 'AbortError');
    assert.strictEqual(calls, 1, 'leaving the room cancels a pending retry before the next write');
    assert.strictEqual(controllers.size, 0);
  }

  function fakeTimers() {
    const timers = new Map();
    let nextId = 0;
    return {
      timers,
      setTimeout(fn, delay) { const id = ++nextId; timers.set(id, { fn, delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
      async fire(id) {
        const timer = timers.get(id);
        assert(timer, 'expected timer ' + id);
        timers.delete(id);
        timer.fn();
        await new Promise(resolve => setImmediate(resolve));
        return timer;
      }
    };
  }

  async function verifyFinalizeFailure(phase, code) {
    const timers = fakeTimers();
    const target = {
      roomId: 'SIM-ROOM', gameId: 'SIM-GAME',
      status: phase === 'beast' ? 'voting' : 'person_voting',
      currentRoundIdx: 0, personVoteSealGameId: 'SIM-GAME',
      players: Array.from({ length: 8 }, (_, i) => ({ id: 'p' + (i + 1), isBot: false })),
      rounds: [{ roundNum: 1, votes: {}, voteResults: null }],
      personVotes: {}
    };
    const receipts = Object.fromEntries(target.players.map(player => [player.id, {
      gameId: 'SIM-GAME', roundNum: 1, ballot: {}, targetId: 'p8'
    }]));
    const inFlight = new Set();
    const permanent = new Set();
    const attempts = new Map();
    const retryTimers = new Map();
    let calls = 0;
    const deps = {
      auth: { currentUser: { uid: 'uid-player' } },
      room: target, bgRoom: null,
      GD: {
        RoomSecurity: {
          hasAuthority: () => true, isBeastSealed: () => true,
          isCoordinator: () => true, isPersonSealed: () => true
        },
        bus: { emit() {} }
      },
      Net: { actOnRoom() { calls++; const error = new Error(code); error.code = code; return Promise.reject(error); } },
      FirestoreRetry: retry, clone: value => JSON.parse(JSON.stringify(value)),
      Engine: { vote() { return true; }, personVote() { return true; } },
      U: { byId() { return null; } },
      roundVoteCache: new Map([['SIM-GAME_r1', receipts]]),
      roundVoteKey: () => 'SIM-GAME_r1',
      personVoteCache: new Map([['SIM-GAME', receipts]]),
      voteFinalizeInFlight: inFlight,
      voteFinalizePermanentFailures: permanent,
      voteFinalizeAttempts: attempts,
      voteFinalizeRetryTimers: retryTimers,
      personVoteFinalizeInFlight: inFlight,
      personVoteFinalizePermanentFailures: permanent,
      personVoteFinalizeAttempts: attempts,
      personVoteFinalizeRetryTimers: retryTimers,
      room: target, bgRoom: null,
      setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
      console: { error() {}, warn() {} }
    };
    const source = phase === 'beast'
      ? body(net, '  function maybeFinalizeRoundVotes(', '  function scheduleVoteSubscriptionRetry(')
      : body(net, '  function maybeFinalizePersonVotes(', '  function syncPersonVoteSubscription(');
    const run = new Function('deps', 'with (deps) { return (' + source + '); }')(deps);
    run(target, receipts);
    await new Promise(resolve => setImmediate(resolve));
    const key = phase === 'beast' ? 'SIM-ROOM|SIM-GAME|1' : 'SIM-ROOM|SIM-GAME|person';
    assert.strictEqual(calls, 1, phase + '/' + code + ': settlement must issue only one denied transaction');
    assert.strictEqual(inFlight.size, 0, phase + '/' + code + ': pending/in-flight lock must always release');
    if (code === 'unavailable') {
      assert.strictEqual(permanent.has(key), false, phase + ': transient error is not permanently latched');
      assert.strictEqual(retryTimers.size, 1, phase + ': transient error schedules one bounded retry');
    } else {
      assert.strictEqual(permanent.has(key), true, phase + ': permission/quota failure must latch');
      assert.strictEqual(retryTimers.size, 0, phase + ': permission/quota must not leave a retry timer');
      assert.strictEqual(timers.timers.size, 0, phase + ': no hidden loading timer remains');
    }
  }

  for (const phase of ['beast', 'person']) {
    await verifyFinalizeFailure(phase, 'permission-denied');
    await verifyFinalizeFailure(phase, 'resource-exhausted');
    await verifyFinalizeFailure(phase, 'unavailable');
  }

  // The actual automatic-advance function must release its lock and latch a
  // permanent denial so later room snapshots cannot repeat the same write.
  async function verifyAutoAdvance(code) {
    const timers = fakeTimers();
    const target = {
      roomId: 'SIM-ROOM', gameId: 'SIM-GAME', status: 'voting', currentRoundIdx: 0,
      players: Array.from({ length: 8 }, (_, i) => ({ id: 'p' + (i + 1), isBot: false, seatIndex: i })),
      rounds: [{ roundNum: 1, voteResults: { settled: true } }]
    };
    const inFlight = new Set(), retryTimers = new Map(), attempts = new Map(), permanent = new Set();
    let calls = 0;
    const deps = {
      auth: { currentUser: { uid: 'uid-player' } }, mode: 'online', room: target, bgRoom: null,
      Net: { myId: 'p1', actOnRoom() { calls++; const error = new Error(code); error.code = code; return Promise.reject(error); } },
      GD: { RoomSecurity: {
        hasAuthority: () => true, isBeastSealed: () => true, hasBeastSeal: async () => true
      }, bus: { emit() {} } },
      Engine: { advance() { return true; } }, FirestoreRetry: retry,
      automaticRoundAdvanceInFlight: inFlight, automaticRoundAdvanceTimers: retryTimers,
      automaticRoundAdvanceAttempts: attempts, automaticRoundAdvancePermanentFailures: permanent,
      setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
      console: { warn() {} }
    };
    const source = body(net, '  function maybeAdvanceSettledRound(', '  function syncRoundVoteSubscription(');
    const run = new Function('deps', 'with (deps) { return (' + source + '); }')(deps);
    run(target);
    const first = [...timers.timers.keys()][0];
    const scheduled = timers.timers.get(first);
    await timers.fire(first);
    assert.strictEqual(inFlight.size, 0, code + ': automatic push lock must release');
    if (code === 'permission-denied' || code === 'resource-exhausted') {
      assert.strictEqual(calls, 1);
      assert(permanent.has('SIM-ROOM|SIM-GAME|1'));
      run(target);
      assert.strictEqual(timers.timers.size, 0, 'permission/quota latch blocks subsequent room-snapshot retries');
    } else {
      assert.strictEqual(calls, 1);
      assert.strictEqual(permanent.has('SIM-ROOM|SIM-GAME|1'), false);
      const retry = [...timers.timers.values()][0];
      assert(retry && retry.delay >= 8 * 1200, 'transient auto-advance retry waits for the full eight-seat sweep');
    }
    assert(scheduled.delay === 0, 'seat one starts first in the ordered takeover slots');
  }
  await verifyAutoAdvance('permission-denied');
  await verifyAutoAdvance('resource-exhausted');
  await verifyAutoAdvance('unavailable');

  assert(net.includes('roomSubscriptionRetryTimers') &&
    net.includes('roomSubscriptionPermanentFailures') &&
    net.includes('roomSubscriptionRetryAttempts'),
    'room listener must have bounded, cancellable transient retries and a terminal failure latch');
  assert(security.includes('scheduleSecurityListenerRetry') &&
    security.includes('listenerPermanentFailures') &&
    security.includes('attempt > 3'),
    'Root and Seal listeners must stop on permanent errors and cap transient reattachments');
  assert(net.includes('personVoteSealRetryTimers') &&
    body(net, '  function sealPersonVotes(', '  function maybeFinalizePersonVotes(').includes('if (!transientFailure'),
    'person seal must only reschedule after an explicitly transient error');

  console.log('production Firestore writes, finalizer lock release, manual recovery and auto-advance retry regression PASS');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
