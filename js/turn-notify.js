/* ============================================================================
 * js/turn-notify.js — 真人回合提示音與瀏覽器分頁提醒
 * 僅讀取正式房間狀態；不寫入房間資料、不改變任何遊戲流程。
 * ========================================================================== */
(function (root) {
  'use strict';
  const GD = root.GD;
  if (!GD) return;
  const C = GD.CONFIG;
  const DEFAULTS = Object.freeze({ soundEnabled: true, soundType: 'chime', tabMarquee: true, volume: 0.9 });
  // 10 種音色刻意做得很不一樣：鈴／鐘／三音提醒（原本 3 種），木魚、銅鑼、古箏、水滴、電子、金幣、敲門（新增 7 種）。
  const TYPES = new Set(['chime', 'bell', 'alert', 'wood', 'gong', 'pluck', 'drop', 'beep', 'coin', 'knock']);
  let audioContext = null, lastTurnKey = '', pendingSoundKey = '', titleTimer = null, titleFlip = false;
  let baseTitle = document.title, lastObservedRoom = null;

  function settings() {
    const saved = GD.store.get(C.STORAGE.turnNotify, {});
    return {
      soundEnabled: saved.soundEnabled !== false,
      soundType: TYPES.has(saved.soundType) ? saved.soundType : DEFAULTS.soundType,
      tabMarquee: saved.tabMarquee !== false,
      volume: Math.max(0.2, Math.min(1, Number(saved.volume ?? DEFAULTS.volume) || DEFAULTS.volume))
    };
  }
  function saveSettings(patch) {
    const next = { ...settings(), ...(patch || {}) };
    next.soundEnabled = next.soundEnabled !== false;
    next.soundType = TYPES.has(next.soundType) ? next.soundType : DEFAULTS.soundType;
    next.tabMarquee = next.tabMarquee !== false;
    next.volume = Math.max(0.2, Math.min(1, Number(next.volume) || DEFAULTS.volume));
    GD.store.set(C.STORAGE.turnNotify, next);
    updateTitleState(lastObservedRoom);
    return next;
  }
  function unlockAudio() {
    const AudioContextClass = root.AudioContext || root.webkitAudioContext;
    if (!AudioContextClass) return false;
    try {
      if (!audioContext) audioContext = new AudioContextClass();
      if (audioContext.state === 'suspended') {
        audioContext.resume().then(flushPendingSound).catch(() => {});
      } else flushPendingSound();
      return true;
    } catch (_) { return false; }
  }
  function tone(frequency, startAt, duration, waveform, volume, endFrequency, attack) {
    if (!audioContext) return;
    const oscillator = audioContext.createOscillator(), gain = audioContext.createGain();
    oscillator.type = waveform;
    oscillator.frequency.setValueAtTime(frequency, startAt);
    if (endFrequency) oscillator.frequency.exponentialRampToValueAtTime(endFrequency, startAt + duration);
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, volume), startAt + Math.min(attack || 0.025, duration / 2));
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);
    oscillator.connect(gain); gain.connect(audioContext.destination);
    oscillator.start(startAt); oscillator.stop(startAt + duration + 0.03);
  }
  // 帶通雜訊（打擊樂的「敲擊聲」本體）。
  function noise(startAt, duration, frequency, q, volume) {
    if (!audioContext) return;
    const length = Math.max(1, Math.floor(audioContext.sampleRate * duration));
    const buffer = audioContext.createBuffer(1, length, audioContext.sampleRate), data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
    const source = audioContext.createBufferSource(), filter = audioContext.createBiquadFilter(), gain = audioContext.createGain();
    source.buffer = buffer; filter.type = 'bandpass'; filter.frequency.value = frequency; filter.Q.value = q;
    gain.gain.setValueAtTime(Math.max(0.0002, volume), startAt);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);
    source.connect(filter); filter.connect(gain); gain.connect(audioContext.destination);
    source.start(startAt); source.stop(startAt + duration + 0.02);
  }
  function play(type, volume) {
    if (!audioContext || audioContext.state !== 'running') return false;
    const now = audioContext.currentTime + 0.04, v = Math.max(0.02, Math.min(0.9, Number(volume) || 0.9)) * 0.9;
    if (type === 'bell') {
      // 鐘聲：用非整數倍泛音疊出金屬感，不再是滑音笛聲（與音效 1 的「清脆鈴聲」拉開差距）。
      [[1, 1, 1.5], [2.76, 0.5, 1.1], [5.4, 0.3, 0.7], [8.93, 0.16, 0.4]].forEach(([ratio, gain, len]) => tone(587 * ratio, now, len, 'sine', v * 0.55 * gain, 587 * ratio * 0.997, 0.003));
    } else if (type === 'alert') {
      tone(880, now, 0.24, 'triangle', v, 1046); tone(740, now + 0.29, 0.24, 'triangle', v, 880);
      tone(988, now + 0.58, 0.48, 'triangle', v, 1175);
    } else if (type === 'wood') {            // 木魚：兩下短促的「叩、叩」
      [0, 0.24].forEach((dt, i) => { noise(now + dt, 0.06, 1100, 5, v * 0.9); tone(i ? 430 : 560, now + dt, 0.11, 'sine', v * 0.9, i ? 300 : 400, 0.003); });
    } else if (type === 'gong') {            // 銅鑼：低沉、悠長、帶泛音
      tone(98, now, 1.7, 'sine', v, 90, 0.012); tone(147, now, 1.4, 'sine', v * 0.6, 140, 0.012);
      tone(233, now, 1.1, 'sine', v * 0.42, 225, 0.012); tone(351, now, 0.8, 'sine', v * 0.25, 340, 0.012); noise(now, 0.28, 1600, 0.8, v * 0.3);
    } else if (type === 'pluck') {           // 古箏：五聲音階往上撥
      [523, 587, 784, 880].forEach((f, i) => tone(f, now + i * 0.13, 0.36, 'sawtooth', v * 0.3, f * 0.985, 0.004));
    } else if (type === 'drop') {            // 水滴：兩滴上揚的「噗、噗」
      tone(480, now, 0.15, 'sine', v, 1500, 0.005); tone(680, now + 0.22, 0.15, 'sine', v * 0.8, 2000, 0.005);
    } else if (type === 'beep') {            // 電子嗶嗶：三聲方波
      [0, 0.17, 0.34].forEach(dt => tone(1400, now + dt, 0.09, 'square', v * 0.32, undefined, 0.004));
    } else if (type === 'coin') {            // 金幣：「叮—鈴」兩段方波
      tone(988, now, 0.09, 'square', v * 0.36, undefined, 0.003); tone(1319, now + 0.09, 0.55, 'square', v * 0.36, 1310, 0.003);
    } else if (type === 'knock') {           // 敲門：三下低沉的「叩叩叩」
      [0, 0.2, 0.4].forEach(dt => { noise(now + dt, 0.09, 220, 1.4, v * 1.1); tone(120, now + dt, 0.12, 'sine', v * 0.9, 70, 0.004); });
    } else {
      tone(1046, now, 0.32, 'sine', v, 1318); tone(1568, now + 0.18, 0.52, 'sine', v * 0.7, 1760);
    }
    return true;
  }
  function flushPendingSound() {
    if (!pendingSoundKey || pendingSoundKey !== lastTurnKey) return;
    const s = settings();
    if (!s.soundEnabled || !audioContext || audioContext.state !== 'running' ||
        !lastObservedRoom || !isMyTurn(lastObservedRoom)) return;
    pendingSoundKey = '';
    play(s.soundType, s.volume);
  }
  function preview() {
    const s = settings();
    pendingSoundKey = '';
    if (!unlockAudio()) return false;
    if (audioContext.state === 'suspended') {
      audioContext.resume().then(() => play(s.soundType, s.volume)).catch(() => {});
      return true;
    }
    return play(s.soundType, s.volume);
  }
  function playStamp(kind) {
    if (!unlockAudio()) return false;
    const playNow = () => {
      if (!audioContext || audioContext.state !== 'running') return;
      const now = audioContext.currentTime + 0.025;
      if (kind === 'archive') {
        tone(150, now, 0.22, 'triangle', 0.48, 58);
        tone(480, now + 0.012, 0.12, 'sine', 0.16, 230);
      } else {
        tone(kind === 'fake' ? 360 : 760, now, 0.19, 'triangle', 0.3, kind === 'fake' ? 190 : 470);
        tone(kind === 'fake' ? 240 : 1040, now + 0.025, 0.12, 'sine', 0.14, kind === 'fake' ? 150 : 620);
      }
    };
    if (audioContext && audioContext.state === 'suspended') audioContext.resume().then(playNow).catch(() => {});
    else playNow();
    return true;
  }
  // 開票籌碼落下的短促「喀」聲。尊重使用者的提示音開關與音量；太密時自動略過，避免爆音。
  let lastChipAt = 0;
  function playChip(index) {
    const prefs = settings();
    if (!prefs.soundEnabled) return false;
    const nowMs = Date.now();
    if (nowMs - lastChipAt < 32) return false;
    lastChipAt = nowMs;
    if (!unlockAudio()) return false;
    const i = Math.max(0, Number(index) || 0), v = prefs.volume;
    const playNow = () => {
      if (!audioContext || audioContext.state !== 'running') return;
      const now = audioContext.currentTime + 0.005;
      const bright = 1500 + (i % 5) * 140;
      tone(bright, now, 0.055, 'triangle', 0.16 * v, bright * 0.62);
      tone(420 + (i % 3) * 30, now + 0.004, 0.07, 'sine', 0.12 * v, 260);
    };
    if (audioContext && audioContext.state === 'suspended') audioContext.resume().then(playNow).catch(() => {});
    else playNow();
    return true;
  }
  function stopTitleMarquee() {
    if (titleTimer) clearInterval(titleTimer);
    titleTimer = null; titleFlip = false;
    if (baseTitle) document.title = baseTitle;
  }
  function startTitleMarquee() {
    if (titleTimer) return;
    baseTitle = document.title || '古董局中局';
    titleFlip = false; document.title = '🔔 輪到你了！';
    titleTimer = setInterval(() => {
      titleFlip = !titleFlip;
      document.title = titleFlip ? '🔔 輪到你了！' : baseTitle;
    }, 900);
  }
  function currentTurn(room) {
    if (!room || !Array.isArray(room.players) || !Array.isArray(room.rounds)) return null;
    const meId = String(GD.Net && GD.Net.myId || '');
    if (!meId) return null;
    const me = room.players.find(p => p && String(p.id) === meId && !p.isBot && typeof p.seatIndex === 'number');
    if (!me) return null;
    const rd = room.rounds[room.currentRoundIdx];
    if (room.status === 'playing' && String(room.currentTurnPlayerId || '') === meId) {
      const passCount = rd && Array.isArray(rd.passOrder) ? rd.passOrder.length : 0;
      return { key: [room.gameId, room.currentRoundIdx, 'playing', meId, passCount].join('|') };
    }
    if (room.status === 'discussion' && String(room.currentSpeakerId || '') === meId) {
      return { key: [room.gameId, room.currentRoundIdx, 'discussion', meId, Number(rd && rd.speechIndex || 0)].join('|') };
    }
    return null;
  }
  function isMyTurn(room) { return !!currentTurn(room); }
  function updateTitleState(room) {
    const s = settings();
    if (!s.tabMarquee || !room || !isMyTurn(room)) { stopTitleMarquee(); return; }
    startTitleMarquee();
  }
  function handleRoom(room) {
    lastObservedRoom = room || null;
    const active = GD.Net && GD.Net.room ? GD.Net.room() : null;
    if (!room || !active || String(active.gameId || '') !== String(room.gameId || '') ||
        document.getElementById('board')?.hidden) {
      updateTitleState(null); return;
    }
    const turn = currentTurn(room);
    updateTitleState(room);
    if (!turn) { lastTurnKey = ''; pendingSoundKey = ''; return; }
    if (turn.key === lastTurnKey) return;
    lastTurnKey = turn.key;
    const s = settings();
    if (s.soundEnabled) {
      if (audioContext && audioContext.state === 'running') play(s.soundType, s.volume);
      else pendingSoundKey = turn.key;
    } else pendingSoundKey = '';
  }
  document.addEventListener('pointerdown', unlockAudio, { capture: true, passive: true });
  if (GD.bus && typeof GD.bus.on === 'function') GD.bus.on('room', handleRoom);
  GD.TurnNotify = { settings, saveSettings, unlockAudio, preview, playStamp, playChip, refresh: () => handleRoom(GD.Net && GD.Net.room ? GD.Net.room() : null) };
})(window);
