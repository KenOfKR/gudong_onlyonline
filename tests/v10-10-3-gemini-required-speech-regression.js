'use strict';
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const base = path.resolve(__dirname, '..');
const driverSource = fs.readFileSync(path.join(base, 'js/bot/driver.js'), 'utf8');
const speechSource = fs.readFileSync(path.join(base, 'js/bot/speech.js'), 'utf8');
const configSource = fs.readFileSync(path.join(base, 'js/config.js'), 'utf8');

function makeHarness(geminiResponses, enabled = true) {
  const timers = [];
  const events = [];
  const spoken = [];
  const calls = { gemini: 0, localSpeech: 0, safeFallback: 0 };
  const bot = { id: 'bot_1', name: 'AI甲', isBot: true, role: '姬雲浮', genes: {} };
  const round = { passOrder: [], speeches: [], mind: {}, speechIndex: 0, speechOrder: ['bot_1'], votes: {}, beasts: [] };
  const room = {
    gameId: 'gemini-only-test', roomId: 'gemini-only-test', currentRoundIdx: 0,
    status: 'discussion', currentSpeakerId: 'bot_1', currentTurnPlayerId: null,
    hostId: null, players: [bot], spectators: [], rounds: [round], closed: false,
    currentSpeakerTurn: 0
  };
  const gd = {
    CONFIG: { BOT_DELAY_MS: { turn: 10, speech: 10, vote: 10 }, STORAGE: { useGemini: 'useGemini' } },
    Net: {
      mode: () => 'solo', room: () => room, bgRoom: () => null, myId: 'human',
      act: async fn => fn(room)
    },
    U: {
      byId: (r, id) => r.players.find(p => p.id === id) || null,
      curRound: r => r.rounds[r.currentRoundIdx],
      sum: values => values.reduce((a, b) => a + b, 0)
    },
    Engine: {
      afkContext: () => null,
      speak: (r, id, payload) => {
        spoken.push({ id, ...payload });
        r.rounds[r.currentRoundIdx].speeches.push({ playerId: id, text: payload.text, source: payload.source });
        r.currentSpeakerId = null;
        r.status = 'voting';
        return true;
      }
    },
    Strategy: {
      plan: () => ({ plan: { beast: '鼠', claims: [], dialogueFocus: { type: 'inspection_report', targetId: null } },
        A: { ctx: { genes: { deception: 0.5 }, isGood: true } } })
    },
    Speech: {
      buildPrompt: () => '請針對前手發言，生成具體台詞。',
      simplifyDialogue: text => text,
      compactForPublicSpeech: text => text,
      validate: () => ({ ok: true }),
      auditActionConsistency: () => ({ ok: true }),
      auditInformationDisclosure: () => ({ ok: true }),
      localSpeech: () => { calls.localSpeech++; return '本地罐頭台詞'; },
      safeFallbackSpeech: () => { calls.safeFallback++; return '重複的安全備援句'; }
    },
    Gemini: {
      state: { lastError: '模擬 Gemini 逾時', lastCallMs: 20000, lastAttempts: 2,
        lastAttemptModels: ['gemini-a', 'gemini-b'], lastModel: null,
        cooldownUntil: 0, circuitUntil: 0 },
      enabled: () => enabled,
      clean: text => text,
      generate: async () => {
        const index = calls.gemini++;
        const value = geminiResponses[Math.min(index, geminiResponses.length - 1)];
        return typeof value === 'function' ? value(gd) : value;
      }
    },
    Conversation: { injectTemporary: () => () => {} },
    Claims: { parse: () => ({ claims: [], speakerCalls: [], callBeasts: [] }) },
    bus: { on: () => {}, emit: (name, value) => events.push({ name, value }) },
    store: { get: () => true }
  };

  let nextTimerId = 1;
  const context = {
    window: { GD: gd },
    console: { error: () => {}, log: () => {}, warn: () => {} },
    JSON, Date, Math, Map, Set, Promise, Number, String, Array, Object, RegExp,
    setTimeout: (fn, delay) => { const item = { id: nextTimerId++, fn, delay }; timers.push(item); return item.id; },
    clearTimeout: id => { const index = timers.findIndex(t => t.id === id); if (index >= 0) timers.splice(index, 1); },
    setInterval: () => 1
  };
  vm.runInNewContext(configSource, context, { filename: 'config.js' });
  // Keep the test room's tiny config while preserving the version assertion separately.
  context.window.GD = gd;
  vm.runInNewContext(driverSource, context, { filename: 'driver.js' });
  gd.Driver.schedule();

  async function fireNext() {
    assert(timers.length, 'expected a scheduled speech or retry timer');
    const item = timers.shift();
    item.fn();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    return item.delay;
  }
  return { gd, room, round, timers, events, spoken, calls, fireNext };
}

(async () => {
  // 1) Repeated Gemini failure must leave the same speaker pending, never post local/safe filler.
  const failed = makeHarness([null]);
  for (let i = 0; i < 5; i++) {
    const delay = await failed.fireNext();
    assert.strictEqual(failed.room.currentSpeakerId, 'bot_1', 'speaker must not advance on Gemini failure');
    assert.strictEqual(failed.round.speechIndex, 0, 'speech index must not advance on Gemini failure');
    assert.strictEqual(failed.spoken.length, 0, 'no speech may be committed without Gemini');
    assert.strictEqual(failed.calls.localSpeech, 0, 'localSpeech must not be used');
    assert.strictEqual(failed.calls.safeFallback, 0, 'safeFallbackSpeech must not be used');
    assert(delay >= 10, 'retry must be scheduled, not silently skip the speaker');
  }
  assert.strictEqual(failed.calls.gemini, 5, 'Gemini must be retried for the same speaker');
  assert(failed.events.some(e => e.name === 'thinking' && e.value && e.value.waiting), 'waiting state must be published to UI');

  // 2) Once Gemini returns a valid answer, only that Gemini answer is committed.
  const success = makeHarness([null, '我先回應藍色【Darien】：你剛才說【馬】是假品，請問你是根據哪個查驗結果判斷？']);
  await success.fireNext();
  await success.fireNext();
  assert.strictEqual(success.spoken.length, 1, 'valid Gemini response should be committed once');
  assert.strictEqual(success.spoken[0].source, 'gemini', 'committed bot speech must be labelled gemini');
  assert(success.spoken[0].text.includes('請問'), 'Gemini answer should preserve substantive question');
  assert.strictEqual(success.calls.localSpeech, 0);
  assert.strictEqual(success.calls.safeFallback, 0);

  // 3) The fourth-failure auto-pass must not exist in the driver anymore.
  const driver = driverSource;
  assert(!driver.includes('（這輪先保留資訊，聽後面的人分析）'), 'legacy forced-pass fallback must be removed');
  assert(!driver.includes('Speech.safeFallbackSpeech'), 'Gemini-only speech path must not call safe fallback');
  assert(!driver.includes('Speech.localSpeech'), 'Gemini-only speech path must not call local speech');
  assert(configSource.includes("VERSION: '10.10.4'"), 'version must be bumped');
  assert(configSource.includes('GEMINI_CIRCUIT_FAILURES: 3'), 'circuit must tolerate two failed full cycles before opening');
  assert(configSource.includes('GEMINI_CIRCUIT_OPEN_MS: 30000'), 'circuit wait should be limited to 30 seconds');

  // 4) Gemini disabled must also wait; it must not silently generate a local bot line.
  const disabled = makeHarness(['這段不應該被呼叫'], false);
  await disabled.fireNext();
  assert.strictEqual(disabled.calls.gemini, 0, 'disabled Gemini must not call the API');
  assert.strictEqual(disabled.spoken.length, 0, 'disabled Gemini must not publish local speech');
  assert.strictEqual(disabled.room.currentSpeakerId, 'bot_1', 'disabled Gemini must hold the current speaker');
  assert(disabled.events.some(e => e.name === 'thinking' && e.value && e.value.waiting), 'disabled Gemini must publish waiting state');

  console.log('v10.10.4 Gemini-required speech regression PASS: no local fallback, no forced pass, same speaker waits and retries, valid Gemini response commits as gemini.');
})().catch(err => { console.error(err); process.exitCode = 1; });
