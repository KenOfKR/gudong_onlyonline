'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const board = fs.readFileSync(path.join(__dirname, '../js/ui/board.js'), 'utf8');
const start = board.indexOf('  async function handleKickAction(targetId) {');
const end = board.indexOf("\n\n  UI.on('kick'", start);
assert(start >= 0 && end > start, 'board.js must expose the expected kick action handler block');
const handlerSource = board.slice(start, end);

function makeRoom(status = 'playing') {
  return {
    roomId: '8888',
    status,
    hostId: 'host-player',
    players: [
      { id: 'host-player', name: '房主', isBot: false },
      { id: 'target-player', name: '待踢玩家', isBot: false }
    ],
    spectators: []
  };
}

function createHarness(options = {}) {
  const room = options.room || makeRoom(options.status || 'playing');
  const state = {
    toasts: [],
    actCalls: 0,
    confirmCalls: 0,
    releaseCalls: 0,
    driverResets: 0,
    driverSchedules: 0,
    committedRoom: null
  };
  const Net = {
    myId: 'host-player',
    mode: () => 'online',
    room: () => room,
    async act(mutator) {
      state.actCalls++;
      if (options.rejectTransaction) throw new Error('simulated Firestore transaction failure');
      const draft = JSON.parse(JSON.stringify(room));
      const accepted = mutator(draft);
      if (!accepted || options.forceFalseResult) return false;
      state.committedRoom = draft;
      return true;
    }
  };
  const GD = {
    RoomSecurity: {
      isCoordinator: options.coordinator === false
        ? () => false
        : candidate => String(candidate && candidate.hostId || '') === Net.myId,
      async releaseSeat(candidate, targetId) {
        state.releaseCalls++;
        if (options.rejectRelease) throw new Error('simulated Worker release failure');
        state.released = { roomId: candidate.roomId, targetId };
        return { status: 'vacant' };
      }
    },
    Driver: {
      reset() { state.driverResets++; },
      schedule() { state.driverSchedules++; }
    }
  };
  const UI = {
    async confirm(message) { state.confirmCalls++; state.confirmMessage = String(message); return options.confirm !== false; },
    toast(message, type) { state.toasts.push({ message: String(message), type }); }
  };
  const U = {
    byId(candidate, id) {
      return (candidate && candidate.players || []).find(player =>
        player && String(player.id) === String(id)
      ) || null;
    }
  };
  const Engine = {
    kickPlayer(candidate, actorId, targetId) {
      if (String(candidate.hostId || '') !== String(actorId || '')) return false;
      const index = candidate.players.findIndex(player =>
        player && String(player.id) === String(targetId)
      );
      if (index < 0) return false;
      if (candidate.status === 'waiting' || candidate.status === 'gameover') {
        candidate.players.splice(index, 1);
        return true;
      }
      const target = candidate.players[index];
      if (target.isBot) return false;
      target.replacedHumanId = target.id;
      target.id = 'bot-replacement';
      target.name = '接管電腦';
      target.isBot = true;
      return true;
    }
  };
  const confirm = () => options.confirm !== false;
  const handleKickAction = new Function(
    'Net', 'GD', 'UI', 'Engine', 'U', 'confirm',
    handlerSource + '\nreturn handleKickAction;'
  )(Net, GD, UI, Engine, U, confirm);
  return { handleKickAction, room, state };
}

(async function run() {
  {
    const h = createHarness();
    await h.handleKickAction('target-player');
    assert.strictEqual(h.state.confirmCalls, 1, 'kick action must use the in-app confirmation instead of browser confirm');
    assert.strictEqual(h.state.confirmMessage.includes('待踢玩家'), true, 'confirmation must identify the exact target');
    assert.strictEqual(h.state.releaseCalls, 1, 'online active-game kick must use the Worker seat-release endpoint');
    assert.strictEqual(h.state.actCalls, 0, 'online active-game kick must not race a separate client room write');
    assert.deepStrictEqual(h.state.released, { roomId: '8888', targetId: 'target-player' });
    assert(h.state.toasts.some(toast => toast.type === 'ok' && toast.message.includes('釋出為空位')),
      'successful active-game kick must announce the vacancy');
    assert.strictEqual(h.state.driverResets, 0, 'a vacancy must not restart the Bot driver');
  }

  {
    const h = createHarness({ status: 'waiting' });
    await h.handleKickAction('target-player');
    assert(h.state.committedRoom, 'waiting-room kick must commit');
    assert(!h.state.committedRoom.players.some(player => player.id === 'target-player'),
      'waiting-room kick must remove the exact target player');
    assert(h.state.toasts.some(toast => toast.type === 'ok' && toast.message.includes('踢出座位')),
      'successful waiting-room kick must show a success message');
  }

  {
    const aborted = createHarness({ status: 'waiting', forceFalseResult: true });
    await aborted.handleKickAction('target-player');
    assert.strictEqual(aborted.state.committedRoom, null, 'an aborted transaction must not be treated as committed');
    assert(aborted.state.toasts.some(toast =>
      toast.type === 'warn' && toast.message.includes('未完成')
    ), 'a transaction returning false must show a visible failure message');

    const unavailable = createHarness({ coordinator: false });
    await unavailable.handleKickAction('target-player');
    assert.strictEqual(unavailable.state.actCalls, 0, 'non-coordinator must not attempt a kick transaction');
    assert(unavailable.state.toasts.some(toast => toast.type === 'warn' && toast.message.includes('房主權限')),
      'non-coordinator must see why the kick was blocked');
  }

  {
    const h = createHarness({ status: 'waiting', rejectTransaction: true });
    await h.handleKickAction('target-player');
    assert(h.state.toasts.some(toast =>
      toast.type === 'warn' && toast.message.includes('simulated Firestore transaction failure')
    ), 'transaction exceptions must be surfaced instead of becoming a silent unhandled rejection');
  }

  {
    const h = createHarness();
    await h.handleKickAction('missing-player');
    assert.strictEqual(h.state.actCalls, 0, 'a missing target must not start a transaction');
    assert(h.state.toasts.some(toast => toast.type === 'warn' && toast.message.includes('已不在')),
      'a missing target must show an actionable stale-list message');
  }

  {
    const failedWorker = createHarness({ rejectRelease: true });
    await failedWorker.handleKickAction('target-player');
    assert(failedWorker.state.toasts.some(toast =>
      toast.type === 'warn' && toast.message.includes('simulated Worker release failure')
    ), 'Worker release errors must be surfaced');
  }

  console.log('PASS kick-action regression: Worker vacancy release, waiting-room removal, coordinator guard, missing target, transaction error feedback');
})().catch(error => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
