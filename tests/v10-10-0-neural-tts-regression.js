'use strict';
const assert = require('assert');
const GD = require('./harness')();
const { Engine, TTS, Roster, Net } = GD;

assert(TTS, 'neural TTS layer must load after voice input');
const fs = require('fs');
const path = require('path');
const legacyVoiceSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'voice.js'), 'utf8');
assert(!legacyVoiceSource.includes('window.speechSynthesis.speak('),
  'voice input module must not expose a direct Google/system-speech playback path');

// 1. Every roster player has a stable botId-bound voice slot; roles do not affect it.
assert.strictEqual(Roster.list.length, 41);
const voiceKeys = Roster.list.map(bot => bot.voiceKey);
assert.strictEqual(new Set(voiceKeys).size, 41, 'all 41 bots must have unique stable voice keys');
for (const bot of Roster.list) {
  const profile = Roster.voiceProfile(bot.id);
  assert.strictEqual(profile.key, bot.id);
  assert(profile.direction && profile.style);
}

// 2. The presentation layer maps tactical focus to emotion without exposing camp/role data.
const bot = Roster.byId('bot_016');
const attack = TTS.performanceForBot(bot, '這一點我必須反駁。', { plan: { dialogueFocus: { type: 'suspect_pressure' } } });
assert.strictEqual(attack.emotion, 'assertive');
const defense = TTS.performanceForBot(bot, '你們漏看了一個關鍵。', { plan: { trustDisadvantage: { decision: 'explain-attack-blind-spots' } } });
assert.strictEqual(defense.emotion, 'defensive');
const pivot = TTS.performanceForBot(bot, '我不再替任何人掩護。', { plan: { confess: true } });
assert.strictEqual(pivot.emotion, 'defiant');
const hesitant = TTS.performanceForBot(bot, '我還不確定，先聽一下。', {});
assert.strictEqual(hesitant.emotion, 'hesitant');
assert.strictEqual(attack.voiceStyle, bot.voiceProfile.style);

// 3. Browser request contains only speech/presentation fields, never role, camp, private checks or mind.
const req = TTS.buildRequest('【鼠】是贗品。', 'bot_016', attack, 'cosyvoice');
assert.strictEqual(req.speaker_key, 'bot_016');
assert.strictEqual(req.emotion, 'assertive');
assert(!('role' in req) && !('camp' in req) && !('mind' in req) && !('private' in req));
assert(!JSON.stringify(req).includes('老朝奉'));
assert(!JSON.stringify(req).includes('許願'));

// 4. Voice and emotion are part of the cache key, preventing one speaker's clip being reused for another.
assert.notStrictEqual(TTS.cacheKey('你好', 'bot_016', attack, 'cosyvoice'), TTS.cacheKey('你好', 'bot_030', attack, 'cosyvoice'));
assert.notStrictEqual(TTS.cacheKey('你好', 'bot_016', attack, 'cosyvoice'), TTS.cacheKey('你好', 'bot_016', defense, 'cosyvoice'));

// 5. Migrate old v10.10.0 browser fallback to permanently OFF; no Google/system voice in this version.
GD.store.set('gudong_v10_tts_settings', { fallback: true, syncPlayback: false });
assert.strictEqual(TTS.settings().fallback, false, 'legacy default must not auto-enable Google/system voice');
assert.strictEqual(TTS.settings().fallbackOptIn, false);
assert.strictEqual(TTS.settings().fallback, false);
assert.strictEqual(TTS.settings().syncPlayback, false, 'synchronized playback remains user-selectable to avoid slowing normal game pace');
TTS.saveSettings({ fallback: false, syncPlayback: true });
assert.strictEqual(TTS.settings().fallback, false);
assert.strictEqual(TTS.settings().syncPlayback, true);
TTS.saveSettings({ fallback: true, syncPlayback: false });
assert.strictEqual(TTS.settings().fallback, false, 'even a stale/manual fallback flag must never enable Google/system voice');
TTS.saveSettings({ fallback: false, syncPlayback: false });
assert.strictEqual(TTS.settings().fallback, false, 'browser TTS fallback is permanently disabled');

// 6. Engine stores a public speech ID and expression-only performance metadata.
{
  const room = Engine.newRoom('V1010_TTS_ENGINE', 'human');
  Engine.fillBots(room);
  assert(Engine.start(room));
  const speaker = room.players.find(player => player.isBot);
  const rd = room.rounds[room.currentRoundIdx];
  room.status = 'discussion';
  rd.speechOrder = [speaker.id];
  rd.speechIndex = 0;
  room.currentSpeakerId = speaker.id;
  assert(Engine.speak(room, speaker.id, { text: '大家先核對一下。', source: 'bot', performance: attack }));
  const saved = rd.speeches[0];
  assert(saved.id && saved.id.startsWith('speech_'));
  assert.strictEqual(saved.performance.emotion, 'assertive');
}

// 7. Initial room snapshot is a playback cursor, and repeated Firebase room updates cannot replay a speech.
(async () => {
  const originalFetch = global.fetch;
  let healthCalls = 0;
  let speechCalls = 0;
  let browserSpeakCalls = 0;
  const oldSynthesis = global.speechSynthesis;
  const oldUtterance = global.SpeechSynthesisUtterance;
  const oldAudio = global.Audio;
  global.SpeechSynthesisUtterance = function MockUtterance(text) { this.text = text; };
  global.speechSynthesis = { getVoices: () => [], speak: () => { browserSpeakCalls++; }, cancel: () => {} };
  global.fetch = async (url) => {
    if (String(url).endsWith('/health')) {
      healthCalls++;
      return { ok: true, json: async () => ({ ok: true, engine: 'test', model_loaded: false }) };
    }
    speechCalls++;
    throw new Error('offline test');
  };
  try {
    GD.store.set(GD.CONFIG.STORAGE.tts, true);
    const room = {
      roomId: 'TTS_ROOM', gameId: 'TTS_GAME',
      players: [{ id: 'p-molly', botId: 'bot_016', name: 'Molly', isBot: true }],
      rounds: [{ speeches: [] }]
    };
    TTS._test.observeRoom(room); // first snapshot: do not speak history
    assert.strictEqual(TTS.getState().queued, 0);
    room.rounds[0].speeches.push({
      id: 'speech_tts_before_authorize', playerId: 'p-molly', source: 'gemini', text: '這票我有自己的判斷。',
      performance: attack, createdAt: Date.now()
    });
    TTS._test.observeRoom(room);
    await TTS.waitForIdle(5000);
    assert.strictEqual(speechCalls, 0, 'the browser must not probe localhost before user-initiated health test');

    const connection = await TTS.testConnection();
    assert.strictEqual(connection.ok, true);
    assert.strictEqual(TTS._test.isLocalServiceReady(), true);
    room.rounds[0].speeches.push({
      id: 'speech_tts_once', playerId: 'p-molly', source: 'gemini', text: '這票我有自己的判斷。',
      performance: attack, createdAt: Date.now()
    });
    TTS._test.observeRoom(room);
    TTS._test.observeRoom(room); // same room revision again must not duplicate
    assert.strictEqual(TTS._test.seenSpeechIds.has('speech_tts_once'), true);
    await TTS.waitForIdle(5000);
    assert.strictEqual(TTS.getState().queued, 0);
    assert.strictEqual(healthCalls, 1);
    assert.strictEqual(speechCalls, 1, 'one speechId must cause only one TTS request despite duplicate room updates');
    assert.strictEqual(browserSpeakCalls, 0, 'neural TTS failure must never invoke Google/system voice');

    // While muted, consume new speech IDs without queueing them; re-enabling must not replay backlog.
    GD.store.set(GD.CONFIG.STORAGE.tts, false);
    room.rounds[0].speeches.push({
      id: 'speech_tts_muted', playerId: 'p-molly', source: 'gemini', text: '這句在靜音期間應該略過。',
      performance: attack, createdAt: Date.now()
    });
    TTS._test.observeRoom(room);
    assert.strictEqual(TTS._test.seenSpeechIds.has('speech_tts_muted'), true);
    assert.strictEqual(TTS.getState().queued, 0);
    GD.store.set(GD.CONFIG.STORAGE.tts, true);
    TTS._test.observeRoom(room);
    await TTS.waitForIdle(5000);
    assert.strictEqual(speechCalls, 1, 're-enabling TTS must not replay speeches emitted while muted');

    // A terminal room update must stop the current queue and permanently ignore later speech in this game.
    TTS._test.pendingSpeechIds.add('speech_queued_at_gameover');
    TTS._test.queue.push({ speechId: 'speech_queued_at_gameover', text: '這句不可以在結束後再念。' });
    const finalRoom = { ...room, status: 'gameover', gameOver: { totalScore: 7 }, rounds: room.rounds };
    Net.commit(finalRoom); // the actual room commit layer must stop audio before UI redraw
    assert.strictEqual(TTS._test.isGameFinished(), true);
    assert.strictEqual(TTS.getState().queued, 0, 'game over must clear queued audio immediately');
    assert.strictEqual(TTS._test.pendingSpeechIds.has('speech_queued_at_gameover'), false);
    finalRoom.rounds[0].speeches.push({ id: 'speech_after_gameover', playerId: 'p-molly', source: 'gemini', text: '結束後不能新增播報。', performance: attack });
    TTS._test.observeRoom(finalRoom);
    assert.strictEqual(TTS.getState().queued, 0, 'new speech arriving after game over must be ignored');

    // Verify the real active-audio path is paused by Net.commit(gameover), not just queued items.
    let activeAudio = null;
    global.Audio = function MockAudio(url) {
      this.url = url;
      this.volume = 1;
      this.pauseCalls = 0;
      this.play = () => Promise.resolve();
      this.pause = () => { this.pauseCalls++; };
      activeAudio = this;
    };
    global.fetch = async (url) => {
      if (String(url).endsWith('/health')) {
        healthCalls++;
        return { ok: true, json: async () => ({ ok: true, engine: 'test', model_loaded: true }) };
      }
      speechCalls++;
      return { ok: true, blob: async () => new Blob([new Uint8Array(256)], { type: 'audio/mpeg' }) };
    };
    await TTS.testConnection(); // clear the earlier offline cooldown
    const activeRoom = {
      roomId: 'TTS_ACTIVE_ROOM', gameId: 'TTS_ACTIVE_GAME',
      players: [{ id: 'p-molly-active', botId: 'bot_016', name: 'Molly', isBot: true }],
      rounds: [{ speeches: [] }]
    };
    TTS._test.observeRoom(activeRoom);
    activeRoom.rounds[0].speeches.push({
      id: 'speech_audio_active', playerId: 'p-molly-active', source: 'gemini',
      text: '這句音檔播放中，結算時必須立刻停下。', performance: attack, createdAt: Date.now()
    });
    TTS._test.observeRoom(activeRoom);
    for (let i = 0; i < 100 && !activeAudio; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert(activeAudio, 'the mock neural audio must actually enter playback before game over');
    const activeFinal = { ...activeRoom, status: 'gameover', gameOver: { totalScore: 7 } };
    Net.commit(activeFinal);
    assert(activeAudio.pauseCalls > 0, 'Net.commit(gameover) must pause an actively playing neural audio element');
    assert.strictEqual(TTS.getState().queued, 0);
    await TTS.waitForIdle(1000);

    TTS._test.pendingSpeechIds.add('speech_waiter_test');
    const waiting = TTS.waitForSpeech('speech_waiter_test', 1000);
    setTimeout(() => TTS._test.completeSpeechId('speech_waiter_test'), 10);
    assert.strictEqual(await waiting, true, 'the optional synchronized mode can wait for one exact speechId to complete');
  } finally {
    global.fetch = originalFetch;
    global.speechSynthesis = oldSynthesis;
    global.SpeechSynthesisUtterance = oldUtterance;
    global.Audio = oldAudio;
    TTS.stop();
  }
  console.log('PASS v10.10.1 Neural TTS regression: 41 stable voice slots, performance-only emotion metadata, no role leakage, cache isolation, permanent browser-voice shutdown, synchronous game-over stop, engine IDs, Firebase speech dedupe, muted-backlog suppression, and serial queue.');
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
