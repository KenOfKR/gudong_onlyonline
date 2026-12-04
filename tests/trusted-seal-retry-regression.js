'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const retry = require('../js/core/firestore-retry');
assert.deepStrictEqual(retry.classify({ code: 'permission-denied' }), { code: 'permission-denied', retryable: false });
assert.strictEqual(retry.classify(new Error('Missing or insufficient permissions')).retryable, false);
assert.strictEqual(retry.classify({ code: 'resource-exhausted' }).retryable, false);
assert.strictEqual(retry.classify({ code: 'unavailable' }).retryable, true);
assert.strictEqual(retry.classify({ code: 'deadline-exceeded' }).retryable, true);
assert.strictEqual(retry.retryDelay(1), 1000);
assert.strictEqual(retry.retryDelay(2), 2000);
assert.strictEqual(retry.retryDelay(6), 30000);
assert.strictEqual(retry.retryDelay(9), 30000);
const root = path.join(__dirname, '..');
const security = fs.readFileSync(path.join(root, 'js/room-security.js'), 'utf8');
const net = fs.readFileSync(path.join(root, 'js/net.js'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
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
const beastSeal=body(net,'  function sealRoundVotes(','  function maybeFinalizeRoundVotes(');
const personSeal=body(net,'  function sealPersonVotes(','  function maybeFinalizePersonVotes(');
assert(!/ensureTrustedSeals\(target\)/.test(beastSeal), 'beast phase must have one trusted seal trigger');
assert(!/ensureTrustedSeals\(target\)/.test(personSeal), 'person phase must have one trusted seal trigger');
assert(beastSeal.includes('voteSealPermanentFailures') && personSeal.includes('personVoteSealPermanentFailures'));
assert(beastSeal.includes('FirestoreRetry.retryDelay') && personSeal.includes('FirestoreRetry.retryDelay'));
assert(beastSeal.includes('throwOnFinalError: true') && personSeal.includes('throwOnFinalError: true'));
assert(net.includes('throwFinalError = false') && net.includes('if (throwFinalError) throw e;'));
const trusted=body(security,'  async function ensureTrustedSeals(','  async function transferAuthority(');
assert(trusted.includes('sealFailureState.get(phaseKey)'));
assert(trusted.includes('recordSealFailure(room, phaseKey, error, stage)'));
assert(trusted.includes('Net.getRoundCommitmentIds') && trusted.includes('Net.getPersonCommitmentIds'));
const after=body(security,'  async function afterCommitted(','  // Only transactions initiated');
assert(after.includes('humanMembershipChanged') && after.includes('authorityCache.get(roomKey)'));
assert(after.includes('if (humanMembershipChanged && Security.isCoordinator(latest))'));
assert(pkg.scripts.test.includes('node tests/trusted-seal-retry-regression.js'));
assert(index.includes('js/core/firestore-retry.js?v=10.11.14'));
const assetVersion = (text, file) => { const m = text.match(new RegExp(file.replace(/[.]/g, '\\.') + '\\?v=([0-9.]+)')); return m && m[1]; };
// Script URLs stay aligned between the page and the Service Worker manifest.
// The app-shell cache revision is independent so HTML-only changes can invalidate
// cached index.html without forcing unnecessary JavaScript URL changes.
for (const file of ['js/net.js', 'js/room-security.js', 'js/core/firestore-retry.js', 'js/core/engine.js']) {
  assert(assetVersion(index, file) && assetVersion(index, file) === assetVersion(sw, file), file + ' version differs between index.html and sw.js');
}
assert(sw.includes("const CACHE_VERSION = 'gudong-v10.11.28-shell';"), 'Service Worker app-shell cache must be refreshed for the helper link style');
assert(security.includes('const FirestoreRetry = GD.FirestoreRetry || null;'));
console.log('trusted seal retry/cache/diagnostic regression PASS');
