'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'js/ui/console.js'), 'utf8');
const startAt = source.indexOf('  async function handleStartNow() {');
const startEnd = source.indexOf("  UI.on('startNow', handleStartNow);", startAt);
assert(startAt >= 0 && startEnd > startAt, 'the registered production start handler must be extractable');
const handlerSource = source.slice(startAt, startEnd) +
  '\nthis.handleStartNow = handleStartNow;\nthis.getStartInFlight = () => startInFlight;';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function runScenario() {
  const pendingPreflight = deferred();
  const toasts = [];
  let actCalls = 0;
  let room = {
    roomId: '7896', mode: 'online', status: 'waiting', hostId: 'player-1',
    players: Array.from({ length: 8 }, (_, index) => ({
      id: 'player-' + (index + 1), name: index === 0 ? '黃仁勳' : '真人' + (index + 1),
      isBot: false, seatStatus: 'active', seatIndex: index
    }))
  };
  const GD = { RoomSecurity: {
    isCoordinator: () => true,
    hasAuthority: () => true,
    preflightStart: () => pendingPreflight.promise,
    authorizeStart: async () => true,
    isPreflightCurrent: () => true
  }};
  const Net = {
    myId: 'player-1',
    room: () => room,
    mode: () => 'online',
    act: async () => { actCalls++; return false; }
  };
  const UI = {
    me: () => room.players[0],
    toast: (message, kind) => toasts.push({ message, kind })
  };
  const sandbox = { GD, Net, UI, Engine: { start: () => true }, console, Promise, Set, Number, String };
  vm.runInNewContext(handlerSource, sandbox);
  const first = sandbox.handleStartNow();
  await Promise.resolve();
  assert(toasts.some(item => item.message.includes('正在確認')),
    'the first Start click must immediately show visible progress');
  const beforeSecond = toasts.length;
  await sandbox.handleStartNow();
  assert(toasts.length > beforeSecond &&
    toasts.at(-1).message.includes('進行中'),
    'a repeated click must receive visible feedback and must not start a second request');
  pendingPreflight.resolve({ ok: true, roomId: '7896' });
  await first;
  assert.equal(actCalls, 1, 'the 8/8 host scenario must attempt exactly one transaction');
  assert(toasts.some(item => item.message.includes('開局未成功') && item.kind === 'warn'),
    'when Net.act resolves false online, the host must see an actionable failure instead of silence');
  assert.equal(sandbox.getStartInFlight(), false,
    'the in-flight guard must be released so the host can retry');

  // The next click must be accepted after failure; a second false result still
  // produces a visible warning and does not leave the button permanently locked.
  await sandbox.handleStartNow();
  assert.equal(actCalls, 2, 'the host must be able to retry after a failed start');
  assert(toasts.some(item => item.message.includes('開局未成功')),
    'retry failure remains visible');
}

runScenario().then(() => {
  console.log('Start no-response regression (7896, 8/8 human host, repeated click, false transaction, visible failure, retry unlock): PASS');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
