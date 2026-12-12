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
  const TYPES = new Set(['chime', 'bell', 'alert']);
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
  function tone(frequency, startAt, duration, waveform, volume, endFrequency) {
    if (!audioContext) return;
    const oscillator = audioContext.createOscillator(), gain = audioContext.createGain();
    oscillator.type = waveform;
    oscillator.frequency.setValueAtTime(frequency, startAt);
    if (endFrequency) oscillator.frequency.exponentialRampToValueAtTime(endFrequency, startAt + duration);
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, volume), startAt + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);
    oscillator.connect(gain); gain.connect(audioContext.destination);
    oscillator.start(startAt); oscillator.stop(startAt + duration + 0.03);
  }
  function play(type, volume) {
    if (!audioContext || audioContext.state !== 'running') return false;
    const now = audioContext.currentTime + 0.04, v = Math.max(0.02, Math.min(0.9, Number(volume) || 0.9)) * 0.9;
    if (type === 'bell') {
      tone(660, now, 0.55, 'sine', v, 990); tone(880, now + 0.22, 0.65, 'sine', v * 0.72, 1175);
    } else if (type === 'alert') {
      tone(880, now, 0.24, 'triangle', v, 1046); tone(740, now + 0.29, 0.24, 'triangle', v, 880);
      tone(988, now + 0.58, 0.48, 'triangle', v, 1175);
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
