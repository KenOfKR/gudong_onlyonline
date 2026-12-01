/* ============================================================================
 * tts.js — v10.10.1 安靜播報與 Neural TTS 表演層
 *
 * 職責：
 *   1) 依 botId 綁定穩定聲線，不依角色身份切換聲音。
 *   2) 把公開戰術焦點轉成純表演 metadata，不帶入私密查驗／陣營資料。
 *   3) 依序播放 AI 發言；CosyVoice 本機優先、ElevenLabs 由本機閘道轉送，
 *      神經語音不可用時靜音略過，絕不自動改用瀏覽器女聲。
 *   4) 以 speechId 去重，IndexedDB 快取音檔，避免 Firebase 重繪重播。
 *   5) 本機服務只在使用者主動測試／啟用後呼叫，符合瀏覽器 Local Network Access 要求。
 * ========================================================================== */
(function (GD) {
  'use strict';

  const STORAGE_KEY = 'gudong_v10_tts_settings';
  const CACHE_DB = 'gudong-tts-cache-v1';
  const CACHE_STORE = 'audio';
  const CACHE_MAX_ENTRIES = 48;
  const CACHE_MAX_BYTES = 24 * 1024 * 1024;
  const MAX_QUEUE = 2;
  const NEURAL_FAILURE_COOLDOWN_MS = 30000;
  const DEFAULTS = Object.freeze({
    provider: 'cosyvoice',
    baseUrl: 'http://127.0.0.1:8000',
    fallback: false,
    emotion: true,
    rate: 1.0,
    volume: 1.0,
    cache: true,
    syncPlayback: false
  });

  const memoryCache = new Map();
  const seenSpeechIds = new Set();
  const queue = [];
  const pendingSpeechIds = new Set();
  const completedSpeechIds = new Set();
  const speechWaiters = new Map();
  let playing = false;
  let currentAudio = null;
  let currentObjectUrl = null;
  let activeGameKey = '';
  let initialisedRoom = false;
  let gameFinished = false;
  let currentSpeechId = '';
  let dbPromise = null;
  let failureNoticeShown = false;
  let neuralUnavailableUntil = 0;
  let localServiceReady = false;
  let currentFinish = null;
  let audioContext = null;
  let currentSource = null;
  let activeRequestController = null;
  let playbackGeneration = 0;

  const clamp = (value, min, max, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
  };
  const trimBaseUrl = value => String(value || DEFAULTS.baseUrl).trim().replace(/\/+$/, '');
  const validProvider = value => value === 'elevenlabs' ? 'elevenlabs' : 'cosyvoice';

  function settings() {
    const stored = GD.store && GD.store.get ? GD.store.get(STORAGE_KEY, {}) : {};
    return {
      ...DEFAULTS,
      ...(stored && typeof stored === 'object' ? stored : {}),
      provider: validProvider(stored && stored.provider),
      baseUrl: trimBaseUrl(stored && stored.baseUrl),
      // 舊版預設會在神經語音未啟動時自動使用 Google／系統女聲。
      // 只有使用者在設定中明確勾選並儲存，才允許瀏覽器語音備援。
      // Google／作業系統朗讀曾造成整局長篇播報；本版完全停用自動瀏覽器 TTS。
      fallback: false,
      fallbackOptIn: false,
      emotion: !(stored && stored.emotion === false),
      cache: !(stored && stored.cache === false),
      syncPlayback: stored && typeof stored.syncPlayback === 'boolean' ? stored.syncPlayback : DEFAULTS.syncPlayback,
      rate: clamp(stored && stored.rate, 0.85, 1.2, DEFAULTS.rate),
      volume: clamp(stored && stored.volume, 0, 1, DEFAULTS.volume)
    };
  }

  function saveSettings(next) {
    const current = settings();
    const merged = { ...current, ...(next || {}) };
    merged.provider = validProvider(merged.provider);
    merged.baseUrl = trimBaseUrl(merged.baseUrl);
    if (merged.provider !== current.provider || merged.baseUrl !== current.baseUrl) localServiceReady = false;
    // v10.10.1 起完全停用 Google／系統語音備援，避免神經 TTS 失敗後朗讀整局。
    merged.fallbackOptIn = false;
    merged.fallback = false;
    merged.emotion = merged.emotion !== false;
    merged.cache = merged.cache !== false;
    merged.syncPlayback = merged.syncPlayback === true;
    merged.rate = clamp(merged.rate, 0.85, 1.2, 1.0);
    merged.volume = clamp(merged.volume, 0, 1, 1.0);
    if (GD.store && GD.store.set) GD.store.set(STORAGE_KEY, merged);
    emitStatus('settings-saved', { provider: merged.provider });
    return merged;
  }

  function enabled() {
    return !(GD.store && GD.CONFIG && GD.CONFIG.STORAGE && GD.store.get(GD.CONFIG.STORAGE.tts, true) === false);
  }

  function emitStatus(state, detail = {}) {
    if (GD.bus && GD.bus.emit) GD.bus.emit('ttsstatus', { state, ...detail });
  }

  function fnv1a(text) {
    let h = 2166136261 >>> 0;
    const s = String(text);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function cacheKey(text, speakerKey, performance, provider) {
    const perf = performance || {};
    return `v10.10:${fnv1a(JSON.stringify({
      text: String(text || ''), speakerKey: String(speakerKey || 'default'), provider: provider || 'cosyvoice',
      emotion: perf.emotion || 'neutral', intensity: perf.intensity || 0.35,
      pace: perf.pace || 'normal', delivery: perf.delivery || 'conversational',
      voiceStyle: perf.voiceStyle || '', voiceDirection: perf.voiceDirection || '', rate: perf.rate || 1
    }))}`;
  }

  function openCache() {
    if (dbPromise) return dbPromise;
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    dbPromise = new Promise(resolve => {
      try {
        const request = indexedDB.open(CACHE_DB, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(CACHE_STORE)) {
            const store = db.createObjectStore(CACHE_STORE, { keyPath: 'key' });
            store.createIndex('updatedAt', 'updatedAt', { unique: false });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
        request.onblocked = () => resolve(null);
      } catch (error) { resolve(null); }
    });
    return dbPromise;
  }

  async function cacheGet(key) {
    if (memoryCache.has(key)) return memoryCache.get(key);
    const db = await openCache();
    if (!db) return null;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(CACHE_STORE, 'readonly');
        const req = tx.objectStore(CACHE_STORE).get(key);
        req.onsuccess = () => {
          const blob = req.result && req.result.blob;
          if (blob) memoryCache.set(key, blob);
          resolve(blob || null);
        };
        req.onerror = () => resolve(null);
      } catch (error) { resolve(null); }
    });
  }

  async function cachePut(key, blob) {
    if (!(blob instanceof Blob)) return;
    memoryCache.set(key, blob);
    if (memoryCache.size > 24) memoryCache.delete(memoryCache.keys().next().value);
    const db = await openCache();
    if (!db) return;
    await new Promise(resolve => {
      try {
        const tx = db.transaction(CACHE_STORE, 'readwrite');
        tx.objectStore(CACHE_STORE).put({ key, blob, bytes: blob.size || 0, updatedAt: Date.now() });
        tx.oncomplete = resolve;
        tx.onerror = resolve;
        tx.onabort = resolve;
      } catch (error) { resolve(); }
    });
    trimCache(db).catch(() => {});
  }

  async function trimCache(db) {
    if (!db) return;
    const records = await new Promise(resolve => {
      try {
        const tx = db.transaction(CACHE_STORE, 'readonly');
        const req = tx.objectStore(CACHE_STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      } catch (error) { resolve([]); }
    });
    records.sort((a, b) => Number(a.updatedAt || 0) - Number(b.updatedAt || 0));
    let total = records.reduce((sum, item) => sum + Number(item.bytes || (item.blob && item.blob.size) || 0), 0);
    let removeCount = Math.max(0, records.length - CACHE_MAX_ENTRIES);
    const removeKeys = [];
    for (const record of records) {
      if (removeCount <= 0 && total <= CACHE_MAX_BYTES) break;
      removeKeys.push(record.key);
      total -= Number(record.bytes || (record.blob && record.blob.size) || 0);
      removeCount--;
    }
    if (!removeKeys.length) return;
    await new Promise(resolve => {
      try {
        const tx = db.transaction(CACHE_STORE, 'readwrite');
        removeKeys.forEach(key => tx.objectStore(CACHE_STORE).delete(key));
        tx.oncomplete = resolve; tx.onerror = resolve; tx.onabort = resolve;
      } catch (error) { resolve(); }
    });
  }

  function voiceProfileFor(player) {
    const botId = String(player && (player.botId || player.id) || '');
    if (GD.Roster && typeof GD.Roster.voiceProfile === 'function') return GD.Roster.voiceProfile(botId);
    return { key: botId || 'default', style: 'conversational', direction: '自然、清晰的台灣華語口語' };
  }

  // 只輸出聲音表演資訊；不讀取或輸出 role、camp、私密查驗或隊友資訊。
  function performanceForBot(bot, text, context = {}) {
    const plan = context.plan || {};
    const focus = String(plan.dialogueFocus && plan.dialogueFocus.type || '');
    const style = String(plan.dialogueFocus && plan.dialogueFocus.style || '');
    const trust = plan.trustDisadvantage || {};
    const confess = !!plan.confess || trust.decision === 'jump-bad';
    let emotion = 'conversational';
    let intensity = 0.35;
    let pace = 'normal';
    let delivery = 'natural';

    if (confess) {
      emotion = 'defiant'; intensity = 0.88; pace = 'brisk'; delivery = 'bold';
    } else if (focus === 'suspect_pressure' || focus === 'challenge' || focus === 'soft_accusation' || focus === 'role_probe') {
      emotion = 'assertive'; intensity = 0.72; pace = 'brisk'; delivery = 'direct';
    } else if (focus === 'defend_identity' || focus === 'defend_vote' || focus === 'reply_defense' || trust.decision === 'explain-attack-blind-spots') {
      emotion = 'defensive'; intensity = 0.62; pace = 'measured'; delivery = 'firm';
    } else if (focus === 'reply_claim' || focus === 'inspection_report') {
      emotion = 'confident'; intensity = 0.48; pace = 'measured'; delivery = 'clear';
    } else if (focus === 'role_swap' || focus === 'reply_vote' || style === 'probing') {
      emotion = 'curious'; intensity = 0.48; pace = 'measured'; delivery = 'questioning';
    }

    const body = String(text || '');
    if (/(不確定|還不清楚|先聽|暫時保留|資訊不足)/.test(body) && !confess) {
      emotion = 'hesitant'; intensity = Math.min(intensity, 0.42); pace = 'slow'; delivery = 'thoughtful';
    } else if (/(呵呵|笑死|有夠好笑|開玩笑)/.test(body) && !confess) {
      emotion = 'amused'; intensity = Math.max(intensity, 0.5); delivery = 'playful';
    }

    const profile = voiceProfileFor(bot);
    const result = {
      emotion, intensity: Math.round(intensity * 100) / 100,
      pace, delivery, rate: pace === 'brisk' ? 1.06 : pace === 'slow' ? 0.94 : 1.0,
      voiceStyle: profile.style || 'conversational',
      voiceDirection: profile.direction || '自然、清晰的台灣華語口語'
    };
    return result;
  }

  function buildRequest(text, speakerKey, performance, provider) {
    const s = settings();
    const perf = performance || {};
    return {
      provider: provider || s.provider,
      text: String(text || '').replace(/[【】]/g, ''),
      speaker_key: String(speakerKey || 'default'),
      emotion: s.emotion ? String(perf.emotion || 'conversational') : 'neutral',
      intensity: s.emotion ? clamp(perf.intensity, 0, 1, 0.35) : 0,
      pace: s.emotion ? String(perf.pace || 'normal') : 'normal',
      delivery: s.emotion ? String(perf.delivery || 'natural') : 'natural',
      voice_style: String(perf.voiceStyle || 'conversational'),
      voice_direction: String(perf.voiceDirection || '自然、清晰的台灣華語口語'),
      rate: clamp(perf.rate, 0.85, 1.2, s.rate),
      format: 'wav'
    };
  }

  function completeSpeechId(speechId, success = true) {
    const id = String(speechId || '');
    if (!id) return;
    pendingSpeechIds.delete(id);
    completedSpeechIds.add(id);
    if (completedSpeechIds.size > 240) completedSpeechIds.delete(completedSpeechIds.values().next().value);
    const waiter = speechWaiters.get(id);
    if (waiter) {
      speechWaiters.delete(id);
      waiter(!!success);
    }
  }

  function waitForSpeech(speechId, timeoutMs = 35000) {
    const id = String(speechId || '');
    if (!id || completedSpeechIds.has(id) || !pendingSpeechIds.has(id)) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        speechWaiters.delete(id);
        resolve(false);
      }, Math.max(1000, Number(timeoutMs) || 35000));
      speechWaiters.set(id, ok => { clearTimeout(timer); resolve(!!ok); });
    });
  }

  async function requestNeuralAudio(text, speakerKey, performance) {
    const s = settings();
    const url = `${s.baseUrl}/v1/audio/speech`;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    activeRequestController = controller;
    const timer = controller ? setTimeout(() => controller.abort(), 90000) : null;
    try {
      if (!localServiceReady) throw new Error('請先在設定中按「測試本機服務」，完成瀏覽器本機網路授權');
      if (Date.now() < neuralUnavailableUntil) throw new Error('語音服務暫時進入冷卻，略過重複連線');
      let response;
      try { response = await fetch(url, {
        method: 'POST',
        mode: 'cors',
        headers: { 'Content-Type': 'application/json', 'Accept': 'audio/wav,audio/mpeg,audio/*' },
        body: JSON.stringify(buildRequest(text, speakerKey, performance, s.provider)),
        signal: controller ? controller.signal : undefined
      }); } catch (networkError) { localServiceReady = false; throw networkError; }
      if (!response.ok) {
        let reason = `TTS HTTP ${response.status}`;
        try { const body = await response.json(); reason = body.detail || body.error || reason; } catch (error) { /* response may be text */ }
        throw new Error(reason);
      }
      const blob = await response.blob();
      if (!blob || blob.size < 128) throw new Error('語音服務回傳空白或過小的音檔');
      neuralUnavailableUntil = 0;
      return blob;
    } finally {
      if (timer) clearTimeout(timer);
      if (activeRequestController === controller) activeRequestController = null;
    }
  }


  function unlockAudio() {
    if (typeof window === 'undefined') return Promise.resolve(false);
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextCtor) return Promise.resolve(false);
    try {
      if (!audioContext || audioContext.state === 'closed') audioContext = new AudioContextCtor();
      if (audioContext.state === 'suspended') return audioContext.resume().then(() => true).catch(() => false);
      return Promise.resolve(audioContext.state === 'running');
    } catch (error) { return Promise.resolve(false); }
  }

  async function playBlob(blob, volume) {
    // Prefer Web Audio: it can be unlocked once by a clear user gesture and then
    // play asynchronously generated buffers without racing the original click.
    if (audioContext && audioContext.state === 'running' && blob && typeof blob.arrayBuffer === 'function') {
      try {
        const encoded = await blob.arrayBuffer();
        const audioBuffer = await audioContext.decodeAudioData(encoded.slice(0));
        return await new Promise(resolve => {
          let done = false;
          const source = audioContext.createBufferSource();
          const gain = audioContext.createGain();
          const finish = ok => {
            if (done) return;
            done = true;
            try { source.onended = null; source.stop(); } catch (error) { /* already stopped */ }
            if (currentSource === source) currentSource = null;
            if (currentFinish === finish) currentFinish = null;
            resolve(!!ok);
          };
          source.buffer = audioBuffer;
          gain.gain.value = clamp(volume, 0, 1, 1);
          source.connect(gain);
          gain.connect(audioContext.destination);
          source.onended = () => finish(true);
          currentSource = source;
          currentFinish = finish;
          try { source.start(0); } catch (error) { finish(false); }
        });
      } catch (error) {
        emitStatus('audio-context-fallback', { error: String(error && error.message || error) });
      }
    }
    if (typeof Audio === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return false;
    return new Promise(resolve => {
      let done = false;
      let timeout = null;
      const finish = ok => {
        if (done) return;
        done = true;
        if (timeout) clearTimeout(timeout);
        if (currentAudio) {
          currentAudio.onended = currentAudio.onerror = currentAudio.onabort = null;
          try { currentAudio.pause(); } catch (error) { /* ignore */ }
          currentAudio = null;
        }
        if (currentObjectUrl) { try { URL.revokeObjectURL(currentObjectUrl); } catch (error) { /* ignore */ } currentObjectUrl = null; }
        if (currentFinish === finish) currentFinish = null;
        resolve(!!ok);
      };
      currentFinish = finish;
      try {
        currentObjectUrl = URL.createObjectURL(blob);
        currentAudio = new Audio(currentObjectUrl);
        currentAudio.preload = 'auto';
        currentAudio.volume = clamp(volume, 0, 1, 1);
        currentAudio.onended = () => finish(true);
        currentAudio.onerror = () => finish(false);
        currentAudio.onabort = () => finish(false);
        timeout = setTimeout(() => finish(false), 90000);
        const result = currentAudio.play();
        if (result && typeof result.catch === 'function') result.catch(() => finish(false));
      } catch (error) { finish(false); }
    });
  }

  async function speakOne(item, generation) {
    const s = settings();
    if (!enabled() || gameFinished) return false;
    const cacheId = cacheKey(item.text, item.speakerKey, item.performance, s.provider);
    let blob = s.cache ? await cacheGet(cacheId) : null;
    if (!blob) {
      try {
        blob = await requestNeuralAudio(item.text, item.speakerKey, item.performance);
        if (generation !== playbackGeneration) return false;
        if (s.cache) await cachePut(cacheId, blob);
        failureNoticeShown = false;
      } catch (error) {
        if (generation !== playbackGeneration) return false;
        emitStatus('neural-failed', { error: String(error && error.message || error), provider: s.provider });
        const failureMessage = String(error && error.message || '');
        if (!failureMessage.includes('進入冷卻') && !failureMessage.includes('請先在設定中按')) neuralUnavailableUntil = Date.now() + NEURAL_FAILURE_COOLDOWN_MS;
        // 不回退瀏覽器 SpeechSynthesis；失敗就略過這句，避免突然切換成 Google 女聲。
        return false;
      }
    }
    if (generation !== playbackGeneration || gameFinished) return false;
    const played = await playBlob(blob, s.volume);
    if (generation !== playbackGeneration || gameFinished) return false;
    if (played) {
      emitStatus('played', { speakerKey: item.speakerKey, speechId: item.speechId });
      return true;
    }
    return false;
  }

  async function pumpQueue() {
    if (playing || gameFinished) return;
    playing = true;
    const runGeneration = playbackGeneration;
    try {
      while (queue.length && runGeneration === playbackGeneration && !gameFinished) {
        const item = queue.shift();
        currentSpeechId = item.speechId;
        let success = false;
        try {
          emitStatus('speaking', { speakerKey: item.speakerKey, text: item.text, speechId: item.speechId });
          success = await speakOne(item, runGeneration) === true;
        } catch (error) {
          emitStatus('playback-error', { error: String(error && error.message || error) });
        } finally {
          completeSpeechId(item.speechId, success && runGeneration === playbackGeneration && !gameFinished);
          if (currentSpeechId === item.speechId) currentSpeechId = '';
        }
      }
    } finally {
      playing = false;
      // 若切換房間時舊佇列正好收尾，允許新房間排入的第一句重新啟動。
      if (queue.length && !gameFinished) pumpQueue();
      else emitStatus(gameFinished ? 'game-finished' : 'idle', { queued: queue.length });
    }
  }

  function makeSpeechId(speech, player, roundIndex, room) {
    if (speech && speech.id) return String(speech.id);
    const game = String(room && room.gameId || room && room.roomId || 'game');
    return [game, roundIndex, player && player.id, speech && speech.createdAt, fnv1a(speech && speech.text || '')].join(':');
  }

  function markExistingSpeeches(room) {
    (room && Array.isArray(room.rounds) ? room.rounds : []).forEach((round, ri) => {
      (round && Array.isArray(round.speeches) ? round.speeches : []).forEach(speech => {
        const player = GD.U && GD.U.byId ? GD.U.byId(room, speech.playerId) : null;
        seenSpeechIds.add(makeSpeechId(speech, player, ri, room));
      });
    });
  }

  function finishGame(room) {
    if (gameFinished) return false;
    markExistingSpeeches(room);
    gameFinished = true;
    // 直接中止目前音檔、未完成請求與所有待播項目。
    GD.TTS && GD.TTS.stop();
    emitStatus('game-finished', { gameKey: activeGameKey });
    return true;
  }

  function observeRoom(room) {
    if (!room || !Array.isArray(room.rounds)) return;
    const gameKey = `${room.roomId || ''}|${room.gameId || ''}`;
    if (gameKey !== activeGameKey) {
      if (activeGameKey) GD.TTS && GD.TTS.stop();
      activeGameKey = gameKey;
      seenSpeechIds.clear();
      queue.length = 0;
      initialisedRoom = false;
      gameFinished = false;
    }

    // Game Over 是語音生命週期的硬終點：不補播、不排隊，立即停止當前音訊。
    if (room.status === 'gameover' || !!room.gameOver) {
      finishGame(room);
      initialisedRoom = true;
      return;
    }
    if (gameFinished) return;

    if (!initialisedRoom) {
      // 首次看到既有房間時只建立播放游標，不倒播歷史發言。
      markExistingSpeeches(room);
      initialisedRoom = true;
      return;
    }
    const shouldPlay = enabled();

    room.rounds.forEach((round, ri) => {
      (round && Array.isArray(round.speeches) ? round.speeches : []).forEach(speech => {
        const player = GD.U && GD.U.byId ? GD.U.byId(room, speech.playerId) : null;
        const id = makeSpeechId(speech, player, ri, room);
        if (seenSpeechIds.has(id)) return;
        seenSpeechIds.add(id);
        if (!shouldPlay || !player || !player.isBot || speech.source === 'human' || !String(speech.text || '').trim()) {
          completeSpeechId(id, false);
          return;
        }
        if (queue.length >= MAX_QUEUE) {
          // 不建立長篇語音積壓：已在播放的一句完成後，最多只保留下一句。
          emitStatus('queue-full', { maxQueue: MAX_QUEUE, droppedSpeechId: id });
          completeSpeechId(id, false);
          return;
        }
        pendingSpeechIds.add(id);
        queue.push({
          speechId: id,
          text: String(speech.text || '').trim(),
          speakerKey: String(player.botId || player.name || 'default'),
          playerName: player.name || 'AI 玩家',
          performance: speech.performance || performanceForBot(player, speech.text, {})
        });
      });
    });
    if (queue.length) pumpQueue();
  }

  async function testConnection() {
    const s = settings();
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 7000) : null;
    try {
      const response = await fetch(`${s.baseUrl}/health`, {
        method: 'GET', mode: 'cors', headers: { 'Accept': 'application/json' },
        signal: controller ? controller.signal : undefined
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      localServiceReady = true;
      neuralUnavailableUntil = 0;
      emitStatus('connected', data);
      return { ok: true, data };
    } catch (error) {
      const message = String(error && error.message || error);
      localServiceReady = false;
      emitStatus('disconnected', { error: message });
      return { ok: false, error: message };
    } finally { if (timer) clearTimeout(timer); }
  }

  async function preview(options = {}) {
    const player = options.player || (GD.Roster && GD.Roster.list && GD.Roster.list[0]);
    const text = String(options.text || '各位先別急，我們把剛才的發言和票型再核對一次。');
    const speakerKey = String(options.speakerKey || (player && player.id) || 'default');
    const profile = player ? voiceProfileFor({ botId: player.id }) : {};
    const performance = options.performance || {
      emotion: options.emotion || 'curious', intensity: 0.5, pace: 'measured', delivery: 'natural',
      voiceStyle: profile.style || 'conversational', voiceDirection: profile.direction || '自然、清晰的台灣華語口語'
    };
    const speechId = `preview:${Date.now()}`;
    pendingSpeechIds.add(speechId);
    queue.push({ speechId, text, speakerKey, performance });
    if (!playing) pumpQueue();
    return true;
  }

  function waitForIdle(timeoutMs = 30000) {
    const started = Date.now();
    return new Promise(resolve => {
      const poll = () => {
        if (!playing && queue.length === 0) return resolve(true);
        if (Date.now() - started >= timeoutMs) return resolve(false);
        setTimeout(poll, 80);
      };
      poll();
    });
  }

  // Existing app compatibility: old callers can continue using Voice.speak().
  GD.TTS = {
    settings, saveSettings, enabled, observeRoom, onGameOver: finishGame, testConnection, preview, waitForIdle, waitForSpeech, unlockAudio,
    performanceForBot, buildRequest, cacheKey,
    getState: () => ({ playing, queued: queue.length, cacheMemoryEntries: memoryCache.size, gameFinished, fallback: settings().fallback }),
    stop() {
      playbackGeneration++;
      while (queue.length) completeSpeechId(queue.shift().speechId, false);
      if (currentSpeechId) { completeSpeechId(currentSpeechId, false); currentSpeechId = ''; }
      if (activeRequestController) { try { activeRequestController.abort(); } catch (error) { /* ignore */ } activeRequestController = null; }
      if (currentFinish) currentFinish(false);
      if (currentSource) { try { currentSource.stop(); } catch (error) { /* already stopped */ } currentSource = null; }
      if (currentAudio) { try { currentAudio.pause(); } catch (error) { /* ignore */ } }
      if (currentObjectUrl && typeof URL !== 'undefined') { try { URL.revokeObjectURL(currentObjectUrl); } catch (error) { /* ignore */ } currentObjectUrl = null; }
      speechWaiters.forEach(resolve => resolve(false));
      speechWaiters.clear();
      if (typeof window !== 'undefined' && window.speechSynthesis) window.speechSynthesis.cancel();
      emitStatus('stopped');
    },
    speak(text, options = {}) {
      if (!enabled() || !String(text || '').trim()) return false;
      return preview({ ...options, text });
    },
    _test: { makeSpeechId, observeRoom, finishGame, seenSpeechIds, queue, cacheKey, completeSpeechId, getNeuralCooldown: () => neuralUnavailableUntil, isLocalServiceReady: () => localServiceReady, pendingSpeechIds, completedSpeechIds, isGameFinished: () => gameFinished }
  };

  if (GD.Voice) {
    GD.Voice.speak = (text, options = {}) => GD.TTS.speak(text, options);
  }
  if (GD.bus) {
    GD.bus.on('joined', room => {
      GD.TTS.stop();
      activeGameKey = '';
      seenSpeechIds.clear();
      queue.length = 0;
      initialisedRoom = false;
      gameFinished = false;
      observeRoom(room);
    });
    GD.bus.on('room', observeRoom);
    GD.bus.on('left', () => { GD.TTS.stop(); initialisedRoom = false; activeGameKey = ''; });
  }
})(window.GD);
