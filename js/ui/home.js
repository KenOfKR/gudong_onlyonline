/* ============================================================================
 * ui/home.js — 首頁：角色圖鑑、暱稱/房號、開局入口、進行中房間列表、登入、設定
 *              ＋ 開場置中無邊框有聲影片 (goodong.mp4)
 *              ＋ 大廳專屬可拖曳漂浮半透明《破局》MP3 音樂播放器
 *              ＋ 規則書下方可摺疊《破局》歌詞面板
 * ========================================================================== */
(function (GD) {
  'use strict';
  const { U, UI, Net } = GD;
  const C = GD.CONFIG;
  let gi = 0;

  /* ==========================================================================
   * 🎬 開場無邊框影片 (goodong.mp4) ＆ 🎵 大廳專屬可拖曳漂浮《破局》播放器
   * ======================================================================== */
  const VIDEO_SOURCES = ['assets/goodong.mp4'];
  const AUDIO_SOURCES = ['assets/破局.mp3'];

  // ★ 請將完整歌詞其餘段落貼入下方字串中
  const LYRICS_TEXT = [
    '(Verse 1)',
    '青銅上的綠鏽 藏著哪朝的烽火',
    '溫潤的白瓷釉 掩飾過誰的落魄',
    '指尖輕拂過歲月 掌眼斷千秋的脈絡',
    '傳世的珍寶 幾件是真 幾件是傳說',
    '',
    '(Pre-Chorus)',
    '一分真 九分假 迷霧重重',
    '五脈的規矩 鎖不住貪婪的暗湧',
    '誰在幕後操盤 擺弄這歷史的時鐘',
    '我是局外人 卻早已深陷迷宮',
    '',
    '(Chorus)',
    '古董局中局 假作真時真亦空',
    '看破了金石字畫 看不破人心的黑洞',
    '破局而出 哪怕被當作異類嘲弄',
    '誓要拂去塵埃 還原那份清白的初衷',
    '',
    '(Verse 2)',
    '殘缺的古卷篇 拼湊出誰的因果',
    '神秘的佛頭笑 牽動了半生禪惑',
    '做舊的手法再精妙 總有破綻在角落',
    '尋真之路 哪怕前方是萬丈的業火',
    '',
    '(Bridge)',
    '真與假 善與惡 都在一念之間',
    '鑒的是古董 考驗的卻是尊嚴',
    '縱然天下人都被虛妄遮住了眼',
    '我也要燃起孤燈 照亮這長夜的底線',
    '',
    '(Chorus)',
    '古董局中局 假作真時真亦空',
    '看破了金石字畫 看不破人心的黑洞',
    '破局而出 哪怕被當作異類嘲弄',
    '誓要拂去塵埃 還原那份清白的初衷',
    '',
    '',
    '(Outro)',
    '局中局 夢中夢',
    '一眼看盡千年 誰才是真正的過客',
        
  ].join('\n');

  let bgmAudio = null;
  let floatPlayer = null;
  let introOverlay = null;
  let introVideo = null;
  let bgmLoop = true;
  let userPausedBgm = false;

  const fmtTime = sec => {
    if (!sec || !isFinite(sec) || sec < 0) return '00:00';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  function isInLobby() {
    const homeEl = UI.byId('home');
    return !!(homeEl && !homeEl.hidden);
  }

  /** 在大廳「📜 規則書」按鈕所在列的正下方插入可摺疊的《破局》歌詞區塊 */
  function injectLyricsBox() {
    if (document.getElementById('gdLyricsDetails')) return;
    const rulesBtn = document.querySelector('#home button[data-act="rules"]');
    if (!rulesBtn) return;
    const rulesRow = rulesBtn.parentElement;
    if (!rulesRow || !rulesRow.parentElement) return;

    const details = document.createElement('details');
    details.id = 'gdLyricsDetails';
    details.style.cssText = 'border-top:2px dashed var(--edge);padding-top:8px;margin-top:4px';
    details.innerHTML = `
      <summary class="sm b" style="cursor:pointer;color:var(--red);user-select:none;outline:none">
        🎵 《破局》
      </summary>
      <div style="font-size:14px; margin-top:8px; padding:10px 12px; background:var(--paper-hi); border:1px solid var(--edge); border-radius:8px; white-space:pre-line; line-height:1.75; color:var(--ink); max-height:240px; overflow-y:auto">${U.esc(LYRICS_TEXT)}</div>
    `;
    rulesRow.insertAdjacentElement('afterend', details);
  }

  /** 使漂浮視窗支援滑鼠與觸控拖曳，且不超出畫面邊界 */
  function makeDraggable(panelEl, handleEl) {
    let dragging = false;
    let startX = 0, startY = 0, origLeft = 0, origTop = 0;

    const clampPos = (left, top) => {
      const rect = panelEl.getBoundingClientRect();
      const maxL = Math.max(8, window.innerWidth - rect.width - 8);
      const maxT = Math.max(8, window.innerHeight - rect.height - 8);
      return {
        left: Math.min(Math.max(8, left), maxL),
        top: Math.min(Math.max(8, top), maxT)
      };
    };

    handleEl.addEventListener('pointerdown', e => {
      if (e.target.closest('button') || e.target.closest('input')) return;
      dragging = true;
      const rect = panelEl.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      origLeft = rect.left;
      origTop = rect.top;
      panelEl.style.right = 'auto';
      panelEl.style.bottom = 'auto';
      panelEl.style.transform = 'none';
      panelEl.style.left = `${origLeft}px`;
      panelEl.style.top = `${origTop}px`;
      handleEl.style.cursor = 'grabbing';
      if (handleEl.setPointerCapture) {
        try { handleEl.setPointerCapture(e.pointerId); } catch (_) {}
      }
      e.preventDefault();
    });

    window.addEventListener('pointermove', e => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      const pos = clampPos(origLeft + dx, origTop + dy);
      panelEl.style.left = `${pos.left}px`;
      panelEl.style.top = `${pos.top}px`;
    });

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      handleEl.style.cursor = 'grab';
    };
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);

    window.addEventListener('resize', () => {
      if (!panelEl.style.left || panelEl.style.left === 'auto') return;
      const pos = clampPos(parseFloat(panelEl.style.left) || 16, parseFloat(panelEl.style.top) || 16);
      panelEl.style.left = `${pos.left}px`;
      panelEl.style.top = `${pos.top}px`;
    });
  }

  /** 初始化大廳漂浮音樂播放器與開場無邊框影片 DOM */
  function initMediaSystem() {
    injectLyricsBox();
    if (document.getElementById('gdFloatPlayer')) return;

    // 1. 建立 Audio 物件
    bgmAudio = new Audio();
    bgmAudio.preload = 'auto';
    bgmAudio.loop = bgmLoop;
    bgmAudio.volume = parseFloat(localStorage.getItem('gd_bgm_vol') ?? '0.55');
    let audioSrcIdx = 0;
    bgmAudio.src = AUDIO_SOURCES[0];
    bgmAudio.addEventListener('error', () => {
      audioSrcIdx++;
      if (audioSrcIdx < AUDIO_SOURCES.length) bgmAudio.src = AUDIO_SOURCES[audioSrcIdx];
    });

    // 2. 建立可拖曳的漂浮半透明音樂播放器（掛在 document.body，絕不影響原網頁排版）
    floatPlayer = document.createElement('div');
    floatPlayer.id = 'gdFloatPlayer';
    floatPlayer.style.cssText = [
      'position:fixed',
      'left:14px',
      'top:50%',
      'transform:translateY(-50%)',
      'width:min(270px, calc(100vw - 28px))',
      'z-index:9000',
      'background:rgba(28, 20, 14, 0.82)',
      'backdrop-filter:blur(8px)',
      '-webkit-backdrop-filter:blur(8px)',
      'color:#f5d08a',
      'border:1.5px solid rgba(245, 208, 138, 0.45)',
      'border-radius:12px',
      'padding:9px 11px',
      'box-shadow:0 8px 28px rgba(0,0,0,0.55)',
      'user-select:none',
      'font-size:12px',
      'display:flex',
      'flex-direction:column',
      'gap:7px'
    ].join(';');

    floatPlayer.innerHTML = `
      <div id="gdFloatHeader" title="按住此處可任意拖曳移動視窗"
        style="display:flex;align-items:center;justify-content:space-between;cursor:grab;border-bottom:1px dashed rgba(245,208,138,0.28);padding-bottom:5px">
        <span style="font-weight:900;font-size:12.5px;color:#fde68a;letter-spacing:0.5px">⠿ 🎵 大廳配樂《破局》</span>
        <button type="button" id="bgmMinBtn" title="收合/展開面板"
          style="background:transparent;color:#fde68a;border:1px solid rgba(245,208,138,0.4);border-radius:4px;padding:0 5px;font-size:11px;cursor:pointer;line-height:1.4">−</button>
      </div>
      <div id="gdFloatBody" style="display:flex;flex-direction:column;gap:7px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
          <button type="button" id="bgmPlayBtn" class="btn gold" style="flex:1;padding:4px 8px;font-size:12px;font-weight:900">▶️ 播放</button>
          <button type="button" id="bgmLoopBtn" class="btn" style="padding:4px 8px;font-size:11.5px;background:rgba(20,83,45,0.9);color:#fef3c7;border-color:#4ade80" title="切換重複播放">🔁 循環：開</button>
        </div>
        <div style="display:flex;align-items:center;gap:6px">
          <span id="bgmCurTime" class="mono" style="font-size:11px;color:#fef3c7;min-width:34px;text-align:right">00:00</span>
          <input type="range" id="bgmSeek" min="0" max="100" value="0" step="0.1" style="flex:1;cursor:pointer;accent-color:#f59e0b;height:5px">
          <span id="bgmDurTime" class="mono" style="font-size:11px;color:#d6be96;min-width:34px">00:00</span>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <div style="display:flex;align-items:center;gap:4px;flex:1" title="調整音樂音量">
            <span id="bgmVolIcon" style="font-size:13px">🔊</span>
            <input type="range" id="bgmVol" min="0" max="1" step="0.02" value="${bgmAudio.volume}" style="flex:1;cursor:pointer;accent-color:#f59e0b;height:5px">
          </div>
          <button type="button" id="replayIntroBtn" class="btn red" style="padding:3px 8px;font-size:11.5px;font-weight:900;white-space:nowrap">🎬 重播片頭</button>
        </div>
      </div>
    `;
    document.body.appendChild(floatPlayer);

    const headerEl = document.getElementById('gdFloatHeader');
    const bodyEl = document.getElementById('gdFloatBody');
    const minBtn = document.getElementById('bgmMinBtn');
    const playBtn = document.getElementById('bgmPlayBtn');
    const loopBtn = document.getElementById('bgmLoopBtn');
    const seekBar = document.getElementById('bgmSeek');
    const curTimeEl = document.getElementById('bgmCurTime');
    const durTimeEl = document.getElementById('bgmDurTime');
    const volBar = document.getElementById('bgmVol');
    const volIcon = document.getElementById('bgmVolIcon');
    const replayBtn = document.getElementById('replayIntroBtn');
    const compactOnMobile = window.matchMedia('(max-width: 520px)').matches;
    if (compactOnMobile) {
      bodyEl.style.display = 'none';
      minBtn.textContent = '+';
      floatPlayer.style.width = '185px';
    }
    floatPlayer.style.top = `${Math.max(8, (window.innerHeight - floatPlayer.offsetHeight) / 2)}px`;

    makeDraggable(floatPlayer, headerEl);

    minBtn.addEventListener('click', () => {
      const collapsed = bodyEl.style.display === 'none';
      bodyEl.style.display = collapsed ? 'flex' : 'none';
      minBtn.textContent = collapsed ? '−' : '+';
      floatPlayer.style.width = collapsed ? '270px' : '185px';
    });

    const syncPlayBtn = () => {
      if (!playBtn) return;
      playBtn.textContent = bgmAudio.paused ? '▶️ 播放' : '⏸️ 暫停';
    };

    playBtn.addEventListener('click', () => {
      if (bgmAudio.paused) {
        userPausedBgm = false;
        bgmAudio.play().then(syncPlayBtn).catch(() => UI.toast('無法載入 assets/破局.mp3', 'warn'));
      } else {
        userPausedBgm = true;
        bgmAudio.pause();
        syncPlayBtn();
      }
    });

    loopBtn.addEventListener('click', () => {
      bgmLoop = !bgmLoop;
      bgmAudio.loop = bgmLoop;
      loopBtn.textContent = bgmLoop ? '🔁 循環：開' : '➡️ 循環：關';
      loopBtn.style.background = bgmLoop ? 'rgba(20,83,45,0.9)' : 'rgba(75,85,99,0.85)';
      loopBtn.style.borderColor = bgmLoop ? '#4ade80' : '#9ca3af';
    });

    bgmAudio.addEventListener('loadedmetadata', () => {
      seekBar.max = bgmAudio.duration || 100;
      durTimeEl.textContent = fmtTime(bgmAudio.duration);
    });

    bgmAudio.addEventListener('timeupdate', () => {
      if (!seekBar.dataset.dragging) {
        seekBar.max = bgmAudio.duration || 100;
        seekBar.value = bgmAudio.currentTime || 0;
      }
      curTimeEl.textContent = fmtTime(bgmAudio.currentTime);
      if (bgmAudio.duration) durTimeEl.textContent = fmtTime(bgmAudio.duration);
    });

    bgmAudio.addEventListener('play', syncPlayBtn);
    bgmAudio.addEventListener('pause', syncPlayBtn);
    bgmAudio.addEventListener('ended', syncPlayBtn);

    seekBar.addEventListener('pointerdown', () => { seekBar.dataset.dragging = '1'; });
    seekBar.addEventListener('pointerup', () => { delete seekBar.dataset.dragging; });
    seekBar.addEventListener('input', () => {
      curTimeEl.textContent = fmtTime(parseFloat(seekBar.value));
    });
    seekBar.addEventListener('change', () => {
      delete seekBar.dataset.dragging;
      if (bgmAudio.duration) bgmAudio.currentTime = parseFloat(seekBar.value);
    });

    volBar.addEventListener('input', () => {
      const v = parseFloat(volBar.value);
      bgmAudio.volume = v;
      bgmAudio.muted = (v === 0);
      localStorage.setItem('gd_bgm_vol', String(v));
      volIcon.textContent = v === 0 ? '🔇' : v < 0.4 ? '🔉' : '🔊';
    });

    replayBtn.addEventListener('click', () => openIntroVideo(true));

    // 3. 建立置中「無邊框」開場影片彈窗 (goodong.mp4)，預設直接開啟聲音，無額外開啟聲音標示
    introOverlay = document.createElement('div');
    introOverlay.id = 'gdIntroVideoOverlay';
    introOverlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.72);z-index:10000;display:none;align-items:center;justify-content:center;padding:16px;backdrop-filter:blur(3px)';
    introOverlay.innerHTML = `
      <div style="position:relative;width:min(92vw,960px);background:transparent;border:none;outline:none;display:flex;flex-direction:column;align-items:center">
        <button type="button" id="closeIntroVideoBtn" title="關閉影片"
          style="position:absolute;top:12px;right:12px;width:36px;height:36px;border-radius:50%;background:rgba(0,0,0,0.65);color:#fff;border:none;font-size:18px;font-weight:900;cursor:pointer;z-index:20;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 10px rgba(0,0,0,0.5)">✕</button>
        <video id="gdIntroVideo" playsinline preload="none"
          style="width:100%;max-height:84vh;display:block;background:transparent;border:none;outline:none;border-radius:8px;box-shadow:0 20px 60px rgba(0,0,0,0.85)"></video>
      </div>
    `;
    document.body.appendChild(introOverlay);

    introVideo = document.getElementById('gdIntroVideo');
    const closeBtn = document.getElementById('closeIntroVideoBtn');

    introVideo.addEventListener('error', () => {
      if (introOverlay && introOverlay.style.display === 'flex') {
        closeIntroVideo();
      }
    });

    closeBtn.addEventListener('click', closeIntroVideo);
    introOverlay.addEventListener('click', e => {
      if (e.target === introOverlay) closeIntroVideo();
    });
    introVideo.addEventListener('ended', closeIntroVideo);

    // 使用者於畫面首次點擊時，若影片正在等待有聲播放或《破局》待命中，立即觸發有聲播放
    const unlockAudioOnInteract = e => {
      if (!isInLobby()) return;
      if (introOverlay && introOverlay.style.display === 'flex') {
        if (e && e.target && e.target.id === 'closeIntroVideoBtn') return;
        if (introVideo && introVideo.paused) {
          introVideo.muted = false;
          introVideo.play().catch(() => {});
        }
        return;
      }
      if (bgmAudio && bgmAudio.paused && !userPausedBgm) {
        bgmAudio.play().catch(() => {});
      }
    };
    document.addEventListener('pointerdown', unlockAudioOnInteract);
  }

  /** 使用者手動按下重播時，才載入並播放片頭影片。 */
  function openIntroVideo(isManualReplay = false) {
    initMediaSystem();
    if (!introOverlay || !introVideo) return;

    if (bgmAudio && !bgmAudio.paused) bgmAudio.pause();

    introOverlay.style.display = 'flex';
    if (!introVideo.dataset.sourceLoaded) {
      introVideo.dataset.sourceLoaded = '1';
      introVideo.src = VIDEO_SOURCES[0];
    }
    introVideo.currentTime = 0;
    introVideo.muted = false;
    introVideo.volume = 0.85;

    const playPromise = introVideo.play();
    if (playPromise !== undefined) {
      playPromise.catch(() => {
        if (isManualReplay) {
          UI.toast('無法載入 assets/goodong.mp4', 'warn');
          closeIntroVideo();
        }
      });
    }
  }

  /** 關閉片頭影片（按叉叉或播完時觸發），並自動開始播放《破局》MP3 */
  function closeIntroVideo() {
    if (introVideo) {
      introVideo.pause();
      introVideo.currentTime = 0;
    }
    if (introOverlay) {
      introOverlay.style.display = 'none';
    }
    sessionStorage.setItem('gd_intro_played', '1');
    if (isInLobby() && !userPausedBgm) {
      tryPlayLobbyBgm();
    }
  }

  /** 在大廳顯示漂浮播放器並嘗試播放《破局》 */
  function tryPlayLobbyBgm() {
    initMediaSystem();
    if (floatPlayer) floatPlayer.style.display = 'flex';
    if (!bgmAudio || !isInLobby() || userPausedBgm) return;
    if (introOverlay && introOverlay.style.display === 'flex') return;
    bgmAudio.play().catch(() => {});
  }

  /** 進入房間時強制停止所有大廳音樂與影片，並隱藏漂浮播放器 */
  function stopAllLobbyMedia() {
    if (introVideo) introVideo.pause();
    if (introOverlay) introOverlay.style.display = 'none';
    if (bgmAudio) {
      bgmAudio.pause();
      bgmAudio.currentTime = 0;
    }
    if (floatPlayer) {
      floatPlayer.style.display = 'none';
    }
  }

  GD.bus.on('joined', stopAllLobbyMedia);
  GD.bus.on('left', () => {
    if (isInLobby()) {
      if (floatPlayer) floatPlayer.style.display = 'flex';
      if (!userPausedBgm) tryPlayLobbyBgm();
    }
  });
  GD.bus.on('room', r => {
    if (r && !isInLobby()) stopAllLobbyMedia();
  });

  /* ---------------- 角色圖鑑 ---------------- */
  function renderGallery() {
    const role = GD.ROLE_ORDER[gi], m = GD.ROLES[role];
    UI.byId('gPortrait').style.backgroundImage = `url("${GD.Art.url(role)}")`;
    const st = UI.byId('gCamp');
    st.textContent = m.campText; st.className = 'stamp ' + (m.camp === 'good' ? 'blue' : '');
    UI.text('gCount', `角色圖鑑 ${gi + 1} / 8`);
    UI.text('gTitle', `【${role}】${m.badge}`);
    UI.text('gWeapon', m.weapon);
    UI.text('gDesc', m.desc);
    UI.html('gDots', GD.ROLE_ORDER.map((r, i) => `<button class="btn ${i === gi ? 'red' : ''}" style="padding:2px 7px" data-act="galJump" data-arg="${i}">${r}</button>`).join(''));
  }
  UI.on('gal', d => { gi = (gi + (+d) + 8) % 8; renderGallery(); });
  UI.on('galJump', i => { gi = +i; renderGallery(); });
  GD.bus.on('art', renderGallery);

  /* ---------------- 輸入與狀態提示 ---------------- */
  const name = () => (UI.byId('inName').value.trim() || '掌眼人').slice(0, 10);
  const code = () => (UI.byId('inRoom').value.replace(/\D/g, '').padStart(4, '0').slice(-4));
  const ROOM_CODE_STORAGE_KEY = 'gudong:last-online-room-code:v1';
  const savedRoomCode = String(GD.store.get(ROOM_CODE_STORAGE_KEY, '') || '');
  if (/^\d{4}$/.test(savedRoomCode)) UI.byId('inRoom').value = savedRoomCode;
  UI.byId('inRoom').addEventListener('input', () => {
    const value = code();
    if (/^\d{4}$/.test(value)) GD.store.set(ROOM_CODE_STORAGE_KEY, value);
  });
  UI.on('roll', () => {
    const value = String(1000 + Math.floor(Math.random() * 9000));
    UI.byId('inRoom').value = value;
    GD.store.set(ROOM_CODE_STORAGE_KEY, value);
  });

  function renderHints() {
    const gem = GD.Gemini.enabled();
    const b = UI.byId('brainBadge');
    b.textContent = gem ? 'Gemini 雲端大腦' : 'Gemini 等待模式';
    b.className = 'stamp ' + (gem ? 'blue' : '');
    const firebaseStatus = typeof Net.firebaseStatus === 'function'
      ? Net.firebaseStatus() : { available: Net.onlineAvailable(), pending: false, error: '' };
    const firebaseHint = firebaseStatus.available
      ? '單人推演請使用「古董局中局小幫手」；多人連線需 8 位真人，線上不使用電腦玩家。'
      : firebaseStatus.pending
        ? '正在連線 Firebase 並完成匿名身分驗證，請稍候…'
        : '目前無法連線 Firebase，多人連線暫不可用' +
          (firebaseStatus.error ? '（' + firebaseStatus.error + '）' : '') +
          '；單人推演請使用「古董局中局小幫手」。';
    UI.text('modeHint', firebaseHint);
    UI.byId('btnOnline').disabled = false;
    UI.text('authHint', Net.user ? `已登入：${Net.user.name}` : '');
    UI.text('btnAuth', Net.user ? `${Net.user.name} ✓` : 'Google 登入');
  }
  GD.bus.on('auth', u => { if (u && !UI.byId('inName').value.trim()) UI.byId('inName').value = u.name; renderHints(); });

  /* ---------------- 開局（進入房間時自動停止大廳音樂並隱藏漂浮視窗） ---------------- */
  let enterInFlight = false;
  async function enter(asMode, fillBots, requireExistingRoom = false) {
    if (enterInFlight) {
      UI.toast('加入流程仍在處理中，請勿重複點擊。', 'warn');
      return;
    }
    enterInFlight = true;
    let joinSucceeded = false;
    const n = name();
    const roomCode = code();
    GD.store.set(C.STORAGE.name, n);
    if (/^\d{4}$/.test(roomCode)) GD.store.set(ROOM_CODE_STORAGE_KEY, roomCode);
    try {
      if (document.body.classList.contains('muse-mode')) {
        const confirmed = await UI.confirm(`確認進房？\n暱稱：${n}\n房號：${roomCode}\n版本：${C.VERSION}`);
        if (!confirmed) return;
      }
      stopAllLobbyMedia();
      if (document.body.classList.contains('muse-mode') && typeof UI.maskMuseTerminalPrivate === 'function') {
        UI.maskMuseTerminalPrivate();
      }
      if (asMode === 'online' && typeof Net.firebaseStatus === 'function') {
        const firebaseStatus = Net.firebaseStatus();
        if (firebaseStatus.pending) UI.toast('正在完成 Firebase 身分驗證並連線房間，請稍候…', 'warn');
        else if (!firebaseStatus.available) {
          throw new Error('Firebase 尚未就緒' +
            (firebaseStatus.error ? '（' + firebaseStatus.error + '）' : '') +
            '；請重新整理後再試。');
        }
      }
      if (asMode === 'online') {
        UI.toast('正在連線並恢復原本的真人座位…若連線逾時，畫面會顯示原因與重試方式。', 'warn');
      }
      const joined = await Net.join({ code: roomCode, name: n, asMode, fillBots, requireExistingRoom });
      joinSucceeded = true;
      if (asMode === 'online' && Net.mode() === 'solo') UI.toast('無法連線至雲端，已改用單人本機模式', 'warn');
      GD.UI.showBoard();
      if (fillBots) {
        const active = Net.room() || joined;
        if (active && active.status === 'waiting' && Array.isArray(active.players) && active.players.length === 8) {
          let preflight = null;
          if (Net.mode() === 'online') {
            if (!GD.RoomSecurity || typeof GD.RoomSecurity.preflightStart !== 'function') {
              UI.toast('無法確認全體真人座位授權，已阻止開局。', 'warn');
              return;
            }
            preflight = await GD.RoomSecurity.preflightStart(active);
            if (!preflight || preflight.ok !== true) {
              UI.toast(preflight && preflight.message || '全體真人座位授權檢查未通過，已阻止開局。', 'warn');
              return;
            }
            await GD.RoomSecurity.authorizeStart(active);
          }
          const started = await Net.act(r => {
            const transactionOnline = Net.mode() === 'online' || String(r.mode || '') === 'online';
            if (transactionOnline &&
                (!GD.RoomSecurity || !GD.RoomSecurity.isPreflightCurrent(r, preflight))) return false;
            return r.players.length === 8 && r.status === 'waiting' && GD.Engine.start(r);
          }, Net.mode() === 'online' ? {
            requireTrustedSeatAuthorization: true,
            seatAuthorizationPreflight: preflight
          } : {});
          if (!started && Net.mode() !== 'online') UI.toast('開局未完成，請確認房間人數與狀態後再試。', 'warn');
        }
      }
    } catch (e) {
      const raw = String(e && (e.message || e.code) || e || '未知錯誤');
      if (joinSucceeded) {
        console.error('Room join succeeded, but a post-join UI action failed:', e);
        UI.toast('已成功進房，但後續畫面更新未完成；請重新整理牌桌。', 'warn');
      } else if (document.body.classList.contains('muse-mode')) {
        const code = String(e && e.code || raw).toLowerCase();
        const sourceHint = String(e && (e.source || e.operation || e.origin) || '').toLowerCase();
        let source = '房間加入流程';
        let category = '其他驗證錯誤', next = '確認房號與房間狀態後重新加入';
        if (/version|版本不一致|未標示/.test(code + ' ' + raw.toLowerCase())) {
          source = '版本閘門';
          category = '版本不一致'; next = `確認房間版本與本機版本皆為 ${C.VERSION}；若房間版本較舊，請房主更新後重建房間`;
        } else if (/permission-denied|missing or insufficient permissions|unauthenticated/.test(code)) {
          source = 'Firebase';
          category = '權限拒絕'; next = '停止重試；重新登入 Google 帳號，並請房主檢查 Firebase Rules 與座位綁定';
        } else if (/resource-exhausted|quota|billing/.test(code)) {
          source = 'Firebase';
          category = '額度限制'; next = '停止送出，檢查 Firebase 用量與帳單額度';
        } else if (/unavailable|deadline-exceeded|network|timeout|failed to fetch|連線|網路/.test(code + ' ' + raw.toLowerCase())) {
          source = 'Firebase';
          category = '連線不確定'; next = '先重新讀取房間與座位狀態，不要直接重複送出';
        } else if (/worker|seat|takeover|authority|permit/.test(sourceHint + ' ' + code) ||
                   /WORKER_|SEAT_|AUTHORITY_|TAKEOVER_/.test(String(e && e.code || ''))) {
          source = 'Worker／座位授權';
          category = '授權或座位狀態';
          next = '保留錯誤碼，重新同步房間與座位授權後再試';
        }
        UI.toast(`MUSE ${source}失敗（${category}）：${raw}。下一步：${next}；確認狀態後可再次點擊加入重試。`, 'warn');
      } else {
        UI.toast('加入失敗：' + raw + '。請確認網路／登入狀態後，點擊「回到牌桌」重試。', 'warn');
      }
    } finally {
      enterInFlight = false;
    }
  }
  UI.on('online', () => enter('online', false));
  UI.on('join', (c, el) => {
    if (enterInFlight) {
      UI.toast('加入流程仍在處理中，請勿重複點擊。', 'warn');
      return;
    }
    UI.byId('inRoom').value = c;
    enter(el.dataset.mode === 'solo' ? 'solo' : 'online', false, el.dataset.mode !== 'solo');
  });

  /* ---------------- 進行中房間列表（30 分鐘自動清理）---------------- */
  const PH = { waiting: '等待入座', playing: '查驗中', discussion: '發言中', voting: '投票中', person_voting: '鑑人中', gameover: '已結束' };
  async function renderLobby() {
    UI.html('lobbyList', '<div class="xs mute">載入中…</div>');
    const list = await Net.lobby();
    const emptyMessage = Net.lobbyError
      ? `<div class="xs mute">大廳讀取失敗：${U.esc(Net.lobbyError)}。請稍後重試。</div>`
      : '<div class="xs mute">目前沒有進行中的房間。</div>';
    UI.html('lobbyList', list.length ? list.map(r => `
      <div class="lobby-item">
        <div><span class="code">${r.code}</span> <span class="tag" style="background:#fdf8ee">${r.source === 'online' ? '🌐 連線' : '💻 本機'}</span>
          <div class="xs mute">${PH[r.status] || r.status}・第 ${r.round} 回合・${r.source === 'online' ? '真人 ' + r.total + '/8' : r.total + '/8 人'}${r.vacancies ? '・空位 ' + r.vacancies : ''}${r.away && r.away.length ? '・暫離 ' + U.esc(r.away.join('、')) : ''}${r.bots ? '・電腦 ' + r.bots : ''}・${U.esc(r.humans.join('、') || '尚無真人')}・${U.ago(Date.now() - r.updatedAt)}</div></div>
        <button class="btn ${r.status === 'waiting' ? 'jade' : ''}" data-act="join" data-arg="${r.code}" data-mode="${r.source}">${r.status === 'waiting' ? '加入' : '回到牌桌'}</button>
      </div>`).join('') : emptyMessage);
  }
  UI.on('lobby', renderLobby);
  // Firebase initialization and anonymous Auth complete asynchronously after
  // the first home render. Refresh both the availability hint and cloud lobby
  // as soon as Auth becomes usable (or expose the exact initialization failure).
  GD.bus.on('firebase-state', () => {
    renderHints();
    if (!UI.byId('home').hidden) void renderLobby();
  });
  setInterval(() => { if (!UI.byId('home').hidden) renderLobby(); }, C.LOBBY_REFRESH_MS);

  /* ---------------- 登入 / 設定 ---------------- */
  // 每則真人留言的 MUSE 註解：依留言唯一鍵存入本機，重新整理／離開房間後仍可找回。
  const museAnnotationRoot = UI.byId('museConsole');
  if (museAnnotationRoot && !museAnnotationRoot.dataset.annotationBound) {
    museAnnotationRoot.dataset.annotationBound = '1';
    const saveSpeechAnnotation = (key, patch) => {
      if (!key || !key.startsWith('gudong:muse-speech-note:v1:')) return;
      const current = GD.store.get(key, {}) || {};
      GD.store.set(key, { ...current, ...patch, updatedAt: Date.now() });
    };
    museAnnotationRoot.addEventListener('change', event => {
      const target = event.target;
      const key = target && target.dataset && target.dataset.museSpeechKey;
      if (!key) return;
      if (target.matches('[data-muse-speech-stance]')) saveSpeechAnnotation(key, { stance: target.value });
      else if (target.matches('[data-muse-speech-tag]')) {
        const current = GD.store.get(key, {}) || {};
        const tags = new Set(Array.isArray(current.tags) ? current.tags : []);
        if (target.checked) tags.add(target.dataset.museSpeechTag); else tags.delete(target.dataset.museSpeechTag);
        saveSpeechAnnotation(key, { tags: [...tags] });
      }
    });
    museAnnotationRoot.addEventListener('input', event => {
      const target = event.target;
      if (target && target.matches('[data-muse-speech-note]')) saveSpeechAnnotation(target.dataset.museSpeechKey, { note: target.value });
    });
  }

  // Private MUSE notes and speech annotations use only GD.store (browser-local); never Net/Engine room payloads.
  const MUSE_MODE_KEY = 'gudong:muse-mode:v1';
  let museSpeechModuleLoading = false;
  let museSpeechModuleLoaded = false;
  let museSpeechFailClosedGuardBound = false;
  function museSpeechModuleReady() {
    return !!(museSpeechModuleLoaded && GD.MuseSpeech &&
      typeof GD.MuseSpeech.previewSpeech === 'function' &&
      typeof GD.MuseSpeech.submitSpeech === 'function');
  }
  function setMuseLegacySpeechControlsBlocked(blocked) {
    if (blocked && !document.body.classList.contains('muse-mode')) return;
    ['btnSpeakType','btnSpeakPass','publicSubtitleBtn'].forEach(id => {
      const button = UI.byId(id);
      if (!button) return;
      if (blocked) {
        if (button.dataset.museSpeechPrevDisabled == null) button.dataset.museSpeechPrevDisabled = button.disabled ? '1' : '0';
        button.disabled = true;
      } else if (button.dataset.museSpeechPrevDisabled != null) {
        button.disabled = button.dataset.museSpeechPrevDisabled === '1';
        delete button.dataset.museSpeechPrevDisabled;
      }
    });
  }
  function bindMuseSpeechFailClosedGuard() {
    if (museSpeechFailClosedGuardBound) return;
    museSpeechFailClosedGuardBound = true;
    document.addEventListener('click', event => {
      if (!document.body.classList.contains('muse-mode')) return;
      const target = event.target && event.target.closest ? event.target.closest('#btnSpeakType,#btnSpeakPass,#publicSubtitleBtn') : null;
      if (!target || museSpeechModuleReady()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setMuseLegacySpeechControlsBlocked(true);
      UI.toast('MUSE 陳詞模組尚未載入，已拒絕送出；不會退回人類草稿流程。', 'warn');
    }, true);
  }
  bindMuseSpeechFailClosedGuard();
  function loadMuseSpeechModule() {
    setMuseLegacySpeechControlsBlocked(true);
    if (museSpeechModuleReady()) {
      setMuseLegacySpeechControlsBlocked(false);
      if (typeof UI.render === 'function') UI.render();
      return;
    }
    if (museSpeechModuleLoading) return;
    museSpeechModuleLoading = true;
    const script = document.createElement('script');
    script.src = 'js/ui/muse-speech.js?v=' + String(GD.CONFIG.VERSION || '10.12.4');
    script.async = false;
    script.onload = () => {
      museSpeechModuleLoaded = true;
      museSpeechModuleLoading = false;
      if (museSpeechModuleReady()) {
        setMuseLegacySpeechControlsBlocked(false);
        if (typeof GD.MuseTerminalSpeechReady === 'function') GD.MuseTerminalSpeechReady();
        if (typeof UI.render === 'function') UI.render();
      } else {
        setMuseLegacySpeechControlsBlocked(true);
        UI.toast('MUSE 陳詞模組初始化不完整，送出已鎖定。', 'warn');
      }
    };
    script.onerror = () => {
      museSpeechModuleLoading = false;
      setMuseLegacySpeechControlsBlocked(true);
      UI.toast('MUSE 陳詞模組載入失敗，送出已鎖定；不會退回人類草稿流程。', 'warn');
    };
    document.head.appendChild(script);
  }
  const syncMusePlayerMode = enabled => {
    const player = UI.byId('gdFloatPlayer'), body = UI.byId('gdFloatBody'), min = UI.byId('bgmMinBtn');
    if (!player || !body || !min) return;
    if (enabled) {
      if (!player.dataset.museCollapsedByMode) {
        player.dataset.museCollapsedByMode = '1'; player.dataset.musePrevTop = player.style.top; player.dataset.musePrevBottom = player.style.bottom; player.dataset.musePrevTransform = player.style.transform; player.dataset.musePrevLeft = player.style.left;
      }
      body.style.display = 'none'; min.textContent = '+';
      player.style.width = '185px'; player.style.top = 'auto'; player.style.bottom = '28px'; player.style.transform = 'none'; player.style.left = '24px';
    } else if (player.dataset.museCollapsedByMode === '1') {
      body.style.display = 'flex'; min.textContent = '−';
      player.style.width = '270px'; player.style.top = player.dataset.musePrevTop || '50%'; player.style.bottom = player.dataset.musePrevBottom || ''; player.style.transform = player.dataset.musePrevTransform || 'translateY(-50%)'; player.style.left = player.dataset.musePrevLeft || '14px'; delete player.dataset.museCollapsedByMode; delete player.dataset.musePrevTop; delete player.dataset.musePrevBottom; delete player.dataset.musePrevTransform; delete player.dataset.musePrevLeft;
    }
  };
  const applyMuseMode = enabled => {
    if (!document.documentElement.dataset.humanTitle) document.documentElement.dataset.humanTitle = document.title;
    document.title = enabled ? `古董局中局 v${GD.CONFIG.VERSION}｜MUSE 終端` : document.documentElement.dataset.humanTitle;
    // Every mode transition starts with the MUSE private projection masked.
    if (typeof UI.maskMuseTerminalPrivate === 'function') UI.maskMuseTerminalPrivate();
    document.body.classList.toggle('muse-mode', !!enabled);
    // Fail closed independently of stylesheet loading/order. Only this mode transition
    // reveals MUSE-only DOM; inline !important also defeats accidental author CSS overrides.
    ['.muse-frame', '#museConsole', '#museTerminalTop'].forEach(selector => {
      const node = document.querySelector(selector);
      if (!node) return;
      if (enabled) {
        node.hidden = false;
        node.style.removeProperty('display');
      } else {
        node.hidden = true;
        node.style.setProperty('display', 'none', 'important');
      }
    });
    if (enabled) loadMuseSpeechModule();
    else setMuseLegacySpeechControlsBlocked(false);
    syncMusePlayerMode(!!enabled);
    document.body.classList.remove('muse-private-open');
    const button = UI.byId('btnMuseMode');
    if (button) { button.textContent = enabled ? '我是人類  ' : '我是 MUSE'; button.setAttribute('aria-pressed', enabled ? 'true' : 'false'); }
    const terminal = UI.byId('museConsole'); if (terminal) terminal.hidden = !enabled;
    const featureGuide = UI.byId('museFeatureGuide'); if (featureGuide) featureGuide.hidden = !enabled;
    let galleryToggle = UI.byId('museGalleryToggle');
    const lobby = UI.byId('home'), portrait = UI.byId('gPortrait');
    if (enabled && !galleryToggle && lobby && lobby.hidden === false && portrait) {
      galleryToggle = document.createElement('button');
      galleryToggle.type = 'button'; galleryToggle.className = 'btn muse-gallery-toggle';
      galleryToggle.id = 'museGalleryToggle'; galleryToggle.dataset.act = 'museGalleryToggle';
      portrait.appendChild(galleryToggle);
    }
    if (!enabled && galleryToggle) { galleryToggle.remove(); galleryToggle = null; }
    if (!enabled && typeof UI.setGalleryAutoPlayPaused === 'function') UI.setGalleryAutoPlayPaused(false);
    else if (enabled && typeof UI.isGalleryAutoPlayPaused === 'function' && galleryToggle) {
      galleryToggle.textContent = UI.isGalleryAutoPlayPaused() ? '繼續輪播' : '暫停輪播';
      galleryToggle.setAttribute('aria-pressed', UI.isGalleryAutoPlayPaused() ? 'true' : 'false');
    }
    document.body.classList.remove('muse-console-open');
    if (enabled) document.querySelectorAll('[data-muse-note]').forEach(node => { node.value = GD.store.get('gudong:muse-note:'+node.dataset.museNote, '') || ''; });
    if (UI.byId('board')?.hidden === false && typeof UI.render === 'function') UI.render();
  };
  UI.on('museMode', () => { const enabled = !document.body.classList.contains('muse-mode'); GD.store.set(MUSE_MODE_KEY, enabled); applyMuseMode(enabled); syncMuseDrawerButton(); });
  UI.on('museGalleryToggle', () => {
    if (!document.body.classList.contains('muse-mode') || typeof UI.setGalleryAutoPlayPaused !== 'function') return;
    const paused = UI.setGalleryAutoPlayPaused(!UI.isGalleryAutoPlayPaused());
    const button = UI.byId('museGalleryToggle');
    if (button) { button.textContent = paused ? '繼續輪播' : '暫停輪播'; button.setAttribute('aria-pressed', paused ? 'true' : 'false'); }
  });
  const syncMuseDrawerButton = () => {
    const board = UI.byId('board');
    const active = document.body.classList.contains('muse-mode') && board && board.hidden === false;
    const terminal = UI.byId('museConsole');
    if (terminal) terminal.hidden = !active;
    const legacyDrawerButton = UI.byId('museConsoleToggle');
    if (legacyDrawerButton) legacyDrawerButton.remove();
    document.body.classList.remove('muse-console-open');
  };
  if (GD.bus && typeof GD.bus.on === 'function') { GD.bus.on('room', syncMuseDrawerButton); GD.bus.on('left', syncMuseDrawerButton); }
  UI.syncMuseDrawerButton = syncMuseDrawerButton;
  UI.on('musePrivate', () => { document.body.classList.toggle('muse-private-open'); const button = document.querySelector('[data-act="musePrivate"]'); if (button) button.textContent = document.body.classList.contains('muse-private-open') ? '▾ 收起私密資料' : '▸ 私密資料（僅本機顯示）'; });
  document.querySelectorAll('[data-muse-note]').forEach(node => {
    const key = 'gudong:muse-note:' + node.dataset.museNote;
    node.addEventListener('input', () => {
      if (!document.body.classList.contains('muse-mode')) return;
      GD.store.set(key, node.value);
    });
  });
  UI.on('auth', () => {
    if (Net.user) {
      UI.modal(`<div class="panel-h"><span class="lg">Google 帳號</span><button class="btn red" data-act="close">✕</button></div>
        <div class="col center"><div class="b lg">${U.esc(Net.user.name)}</div><div class="mono xs mute">${U.esc(Net.user.email)}</div>
        <button class="btn red block" data-act="logout">登出</button></div>`);
    } else {
      UI.modal(`<div class="panel-h"><span class="lg">Google 登入</span><button class="btn red" data-act="close">✕</button></div>
        <div class="col"><p class="sm mute" style="margin:0">登入是選用功能，只用來帶入暱稱。需要部署在 https 網域，直接開啟本機檔案時瀏覽器會擋下彈窗。</p>
        <button class="btn gold big block" data-act="googleLogin">🌐 使用 Google 登入</button></div>`);
    }
  });
  UI.on('googleLogin', async () => {
    try { await Net.googleLogin(); UI.closeModal(); UI.toast('登入成功', 'ok'); }
    catch (e) { UI.toast('此環境無法使用 Google 登入（需 https 網域）', 'warn'); }
  });
  UI.on('logout', async () => { await Net.logout(); UI.closeModal(); });

  UI.on('settings', () => {
    const recs = GD.store.get(C.STORAGE.genes, {});
    const rows = Object.entries(recs).filter(([, r]) => r.games > 0).sort((a, b) => b[1].games - a[1].games).slice(0, 12).map(([id, r]) => {
      const bot = GD.Roster.byId(id), base = GD.Roster.baseGenes(id);
      return `<div class="note"><b>${U.esc(bot ? bot.name : id)}</b> <span class="xs mute">${r.games} 局・勝 ${r.wins}</span>
        <div class="xs mono">${GD.Genes.KEYS.map(k => { const d = U.round3(r.genes[k] - base[k]); return `${GD.Roster.GENE_LABELS[k]} ${r.genes[k].toFixed(2)}<span class="${d > 0 ? 'up' : d < 0 ? 'down' : ''}">(${d >= 0 ? '+' : ''}${d.toFixed(2)})</span>`; }).join('｜')}</div></div>`;
    }).join('');
    const gs = GD.Gemini.state;
    const gu = GD.Gemini.usageSnapshot ? GD.Gemini.usageSnapshot() : { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUSD: 0, byPurpose: {} };
    const approxTWD = Number(gu.estimatedCostUSD || 0) * Number(C.GEMINI_ESTIMATED_USD_TWD || 32.5);
    const activeGeminiRoom = (GD.Net && GD.Net.room && GD.Net.room()) || (GD.Net && GD.Net.bgRoom && GD.Net.bgRoom()) || null;
    const geminiBudget = GD.Gemini.budgetSnapshot ? GD.Gemini.budgetSnapshot(activeGeminiRoom && activeGeminiRoom.gameId) : null;
    const gameUsage = Object.entries(gu.byGame || {}).slice(-5).reverse().map(([gameId, usage]) =>
      `<div class="xs mono">${U.esc(gameId)}：${Number(usage.requests||0)} 次成功／${Number(usage.httpAttempts||0)} 次 HTTP（未計價 ${Number(usage.unpricedSuccessfulResponses||0)}）・${Number(usage.totalTokens||0).toLocaleString()} tokens・約 NT$${(Number(usage.estimatedCostUSD||0)*Number(C.GEMINI_ESTIMATED_USD_TWD||32.5)).toFixed(3)}</div>`).join('');
    const ts = GD.TTS ? GD.TTS.settings() : { provider: 'cosyvoice', baseUrl: 'http://127.0.0.1:8000', fallback: false, emotion: true, cache: true, syncPlayback: false, volume: 1 };
    const tn = GD.TurnNotify ? GD.TurnNotify.settings() : { soundEnabled: true, soundType: 'chime', tabMarquee: true, volume: 0.9 };
    const voiceOptions = (GD.Roster.list || []).map(bot => `<option value="${U.esc(bot.id)}">${U.esc(bot.name)}</option>`).join('');
    UI.modal(`<div class="panel-h"><span class="lg">⚙️ 設定</span><button class="btn red" data-act="close">✕</button></div>
      <div class="col sm">
        <label class="row b"><input type="checkbox" id="cfgGem" ${GD.Gemini.enabled() ? 'checked' : ''}> 七位電腦玩家的查驗、技能、傳牌、發言、獸首投票與人物指認均使用 Gemini 自主決策（不使用本地罐頭台詞／語音備援）</label>
        <div class="note">代理：<span class="mono xs">${U.esc(C.PROXY_URL)}</span><br>本次頁面工作階段 ${gs.calls} 次生成請求、${gs.httpAttempts} 次 HTTP 嘗試、成功 ${gs.ok} 次${gs.lastError ? `；最近一次失敗：${U.esc(gs.lastError)}` : ''}</div>
        <section class="panel col">
          <b class="red">Gemini 用量估算（本瀏覽器累計）</b>
          <div class="grid g2">
            <div class="note"><b>${Number(gu.totalTokens||0).toLocaleString()}</b><div class="xs mute">總 Token</div></div>
            <div class="note"><b>${Number(gu.requests||0)}</b><div class="xs mute">成功 HTTP 回應（含未計價）</div></div>
            <div class="note"><b>約 NT$${approxTWD.toFixed(3)}</b><div class="xs mute">依程式設定單價與匯率換算</div></div>
            <div class="note"><b>US$${Number(gu.estimatedCostUSD||0).toFixed(5)}</b><div class="xs mute">估算 API 費用</div></div>
          </div>
          <div class="xs mute">輸入 ${Number(gu.inputTokens||0).toLocaleString()} / 輸出含思考 ${Number(gu.outputTokens||0).toLocaleString()}（候選 ${Number(gu.candidateOutputTokens||0).toLocaleString()}、思考 ${Number(gu.thoughtsTokens||0).toLocaleString()}）/ 快取輸入 ${Number(gu.cachedInputTokens||0).toLocaleString()} tokens。</div>
          <div class="xs mute">生成呼叫 ${Number(gu.generationCalls||0)}・實際 HTTP ${Number(gu.httpAttempts||0)}・失敗 ${Number(gu.failedRequests||0)}・429 ${Number(gu.rateLimitedResponses||0)}・預算封鎖 ${Number(gu.budgetBlocked||0)}・成功但缺 usageMetadata ${Number(gu.unpricedSuccessfulResponses||0)}。成本依程式內官方單價估算，不等於 Google 帳單；缺 usageMetadata 的成功回應不估價。</div>
          ${geminiBudget ? `<div class="note xs">成本保護：本瀏覽器累計約 NT$${geminiBudget.globalCostTWD.toFixed(2)}／NT$${geminiBudget.lifetimeCapTWD}；${activeGeminiRoom ? `本場約 NT$${geminiBudget.gameCostTWD.toFixed(2)}／NT$${geminiBudget.gameCapTWD}，HTTP ${geminiBudget.gameAttempts}/${geminiBudget.gameAttemptCap}；瀏覽器累計 HTTP ${geminiBudget.lifetimeAttempts}/${geminiBudget.lifetimeAttemptCap}` : '目前沒有進行中的賽局'}。這是本機依 usageMetadata 計算的保護上限，不是 Google 帳戶的硬性扣款限制。</div>` : ''}
          ${gameUsage ? `<div class="xs mute">最近對局用量</div>${gameUsage}` : '<div class="xs mute">尚無成功的 Gemini 用量回報。</div>'}
        </section>
        <section class="panel col">
          <section class="panel col" id="turnNotifySettings">
          <b class="red">🔔 回合提醒</b>
          <label class="row sm"><input type="checkbox" id="cfgTurnSound" ${tn.soundEnabled ? 'checked' : ''}> 輪到我時播放提示音（預設開啟）</label>
          <label class="sm b">提示音種類
            <select class="input" id="cfgTurnSoundType">
              <option value="chime" ${tn.soundType === 'chime' ? 'selected' : ''}>音效 1｜清脆鈴聲</option>
              <option value="bell" ${tn.soundType === 'bell' ? 'selected' : ''}>音效 2｜雙音鐘聲</option>
              <option value="alert" ${tn.soundType === 'alert' ? 'selected' : ''}>音效 3｜明顯提醒</option>
              <option value="wood" ${tn.soundType === 'wood' ? 'selected' : ''}>音效 4｜木魚叩叩</option>
              <option value="gong" ${tn.soundType === 'gong' ? 'selected' : ''}>音效 5｜低沉銅鑼</option>
              <option value="pluck" ${tn.soundType === 'pluck' ? 'selected' : ''}>音效 6｜古箏撥弦</option>
              <option value="drop" ${tn.soundType === 'drop' ? 'selected' : ''}>音效 7｜水滴噗噗</option>
              <option value="beep" ${tn.soundType === 'beep' ? 'selected' : ''}>音效 8｜電子嗶嗶</option>
              <option value="coin" ${tn.soundType === 'coin' ? 'selected' : ''}>音效 9｜金幣叮鈴</option>
              <option value="knock" ${tn.soundType === 'knock' ? 'selected' : ''}>音效 10｜敲門聲</option>
            </select>
          </label>
          <label class="sm b">提示音音量 <span id="cfgTurnVolumeLabel">${Math.round(tn.volume * 100)}%</span>
            <input class="input" id="cfgTurnVolume" type="range" min="0.2" max="1" step="0.05" value="${tn.volume}">
          </label>
          <button class="btn gold" type="button" data-act="turnNotifyTest">🔊 試聽目前提示音</button>
          <label class="row sm"><input type="checkbox" id="cfgTurnMarquee" ${tn.tabMarquee ? 'checked' : ''}> 輪到我時，瀏覽器分頁標題顯示「🔔 輪到你了！」</label>
          <div class="xs mute">提示音與分頁提醒分開控制；設定會保存在這台裝置的瀏覽器。</div>
        </section>
        <div class="row between"><b class="red">🎭 AI 角色神經語音</b><span class="xs mute">v10.11.4</span></div>
          <label class="sm b">語音引擎
            <select class="input" id="cfgTtsProvider">
              <option value="cosyvoice" ${ts.provider === 'cosyvoice' ? 'selected' : ''}>CosyVoice 3（本機優先）</option>
              <option value="elevenlabs" ${ts.provider === 'elevenlabs' ? 'selected' : ''}>ElevenLabs（透過本機安全閘道）</option>
            </select>
          </label>
          <label class="sm b">本機語音服務網址
            <input class="input mono" id="cfgTtsBaseUrl" value="${U.esc(ts.baseUrl)}" placeholder="http://127.0.0.1:8000">
          </label>
          <label class="sm b">試聽角色
            <select class="input" id="cfgTtsSpeaker">${voiceOptions}</select>
          </label>
          <div class="grid g2">
            <label class="row sm"><input type="checkbox" id="cfgTtsEmotion" ${ts.emotion ? 'checked' : ''}> 啟用戰術情緒表演</label>
            <label class="row sm"><input type="checkbox" id="cfgTtsCache" ${ts.cache ? 'checked' : ''}> 快取已生成語音</label>
            <label class="row sm"><input type="checkbox" id="cfgTtsSync" ${ts.syncPlayback ? 'checked' : ''}> 同步播報（AI 念完才輪下一位）</label>
          </div>
          <label class="sm b">音量 <input class="input" id="cfgTtsVolume" type="range" min="0" max="1" step="0.05" value="${Number(ts.volume || 0).toFixed(2)}"></label>
          <div class="row wrap">
            <button class="btn jade" data-act="ttsCheck">測試本機服務</button>
            <button class="btn gold" data-act="ttsPreview">啟用播放並試聽</button>
            <button class="btn" data-act="ttsSave">儲存語音設定</button>
          </div>
          <div class="note xs" id="ttsStatus">第一次使用請按「測試本機服務」，Chrome 可能會要求允許此網站連接本機網路。ElevenLabs API Key 必須放在 tts_server/.env，不會送到瀏覽器。</div>
          <div class="xs mute">每位玩家以固定 botId 綁定聲線；目前專案提供 41 位聲線設定槽。未連上神經語音服務時會靜音略過，不會改用 Google／系統女聲。要讓 41 位都真正不同，需要為每位角色加入有使用授權的參考錄音或 ElevenLabs Voice ID。</div>
        </section>
        <div class="b red">🧬 電腦進化紀錄（前 12 位）</div>${rows || '<div class="xs mute">還沒有對局紀錄。打完一局後，電腦會依表現微調基因並寫入瀏覽器。</div>'}
        <button class="btn block" data-act="resetGenes">重置所有電腦基因為出廠值</button>
      </div>`);
    UI.byId('cfgGem').addEventListener('change', e => { GD.Gemini.setEnabled(e.target.checked); renderHints(); });
    const saveTurnNotifySettings = () => {
      if (!GD.TurnNotify) return;
      GD.TurnNotify.saveSettings({
        soundEnabled: !!UI.byId('cfgTurnSound')?.checked,
        soundType: UI.byId('cfgTurnSoundType')?.value || 'chime',
        volume: Number(UI.byId('cfgTurnVolume')?.value || 0.9),
        tabMarquee: !!UI.byId('cfgTurnMarquee')?.checked
      });
      const label = UI.byId('cfgTurnVolumeLabel');
      if (label) label.textContent = Math.round(Number(UI.byId('cfgTurnVolume')?.value || 0.9) * 100) + '%';
    };
    ['cfgTurnSound','cfgTurnSoundType','cfgTurnVolume','cfgTurnMarquee'].forEach(id => {
      const node = UI.byId(id);
      if (node) node.addEventListener('change', saveTurnNotifySettings);
    });
    const volumeNode = UI.byId('cfgTurnVolume');
    if (volumeNode) volumeNode.addEventListener('input', saveTurnNotifySettings);
  });

  UI.on('turnNotifyTest', () => {
    if (!GD.TurnNotify) return UI.toast('回合提醒模組尚未載入。', 'warn');
    GD.TurnNotify.unlockAudio();
    GD.TurnNotify.preview();
  });

  UI.on('ttsSave', () => {
    if (!GD.TTS) return UI.toast('語音模組尚未載入。', 'warn');
    const provider = UI.byId('cfgTtsProvider')?.value || 'cosyvoice';
    const baseUrl = UI.byId('cfgTtsBaseUrl')?.value || 'http://127.0.0.1:8000';
    const emotion = !!UI.byId('cfgTtsEmotion')?.checked;
    const cache = !!UI.byId('cfgTtsCache')?.checked;
    const syncPlayback = !!UI.byId('cfgTtsSync')?.checked;
    const volume = Number(UI.byId('cfgTtsVolume')?.value || 1);
    GD.TTS.saveSettings({ provider, baseUrl, emotion, cache, syncPlayback, volume });
    UI.toast('語音設定已儲存。', 'ok');
  });

  UI.on('ttsCheck', async () => {
    if (!GD.TTS) return UI.toast('語音模組尚未載入。', 'warn');
    const baseUrl = UI.byId('cfgTtsBaseUrl')?.value || 'http://127.0.0.1:8000';
    GD.TTS.saveSettings({ provider: UI.byId('cfgTtsProvider')?.value || 'cosyvoice', baseUrl });
    const status = UI.byId('ttsStatus');
    if (status) status.textContent = '正在測試本機語音服務…';
    const result = await GD.TTS.testConnection();
    if (status) status.textContent = result.ok
      ? `連線成功：${result.data.engine || 'TTS service'}；模型：${result.data.model_loaded ? '已載入' : '尚未載入'}；GPU：${result.data.device_name || (result.data.gpu_available ? '可用' : '未偵測到')}；已設定聲線：${result.data.speaker_profiles_configured || 0}/41。` 
      : `連線失敗：${result.error}。請確認服務已啟動、網址正確，並允許瀏覽器連線本機網路。`;
  });

  UI.on('ttsPreview', () => {
    if (!GD.TTS) return UI.toast('語音模組尚未載入。', 'warn');
    GD.TTS.unlockAudio && GD.TTS.unlockAudio();
    const baseUrl = UI.byId('cfgTtsBaseUrl')?.value || 'http://127.0.0.1:8000';
    GD.TTS.saveSettings({ provider: UI.byId('cfgTtsProvider')?.value || 'cosyvoice', baseUrl,
      emotion: !!UI.byId('cfgTtsEmotion')?.checked,
      cache: !!UI.byId('cfgTtsCache')?.checked, syncPlayback: !!UI.byId('cfgTtsSync')?.checked, volume: Number(UI.byId('cfgTtsVolume')?.value || 1) });
    const speaker = UI.byId('cfgTtsSpeaker')?.value || (GD.Roster.list[0] && GD.Roster.list[0].id);
    const bot = GD.Roster.byId(speaker);
    GD.TTS.preview({ player: bot, speakerKey: speaker, text: `${bot ? bot.name : '這位玩家'}：各位先別急，我們把剛才的發言和票型再核對一次。`, emotion: 'curious' });
  });
  UI.on('resetGenes', () => { if (confirm('確定要把所有電腦玩家的基因重置為出廠值嗎？')) { GD.Genes.reset(); UI.closeModal(); UI.toast('已重置', 'ok'); } });

  UI.on('tts', () => {
    GD.TTS && GD.TTS.unlockAudio && GD.TTS.unlockAudio();
    const on = GD.store.get(C.STORAGE.tts, true) === false;
    GD.store.set(C.STORAGE.tts, on);
    if (!on && GD.TTS && GD.TTS.stop) GD.TTS.stop();
    UI.text('btnTts', on ? '🔊' : '🔇');
    UI.toast(on ? '語音播報已開啟' : '語音播報已關閉');
  });

  GD.bus.on('ttsstatus', state => {
    const node = UI.byId('ttsStatus');
    if (node) {
      const labels = {
        connected: '本機語音服務已連線。', disconnected: `本機語音服務無法連線：${state.error || '未知錯誤'}`,
        speaking: `正在播放：${state.speakerKey || 'AI 玩家'}`, idle: '語音播放佇列已清空。',
        'neural-failed': `神經語音錯誤：${state.error || '未知錯誤'}`,
        'queue-full': '語音播放佇列已滿，為避免累積長篇播報，本句已略過。',
        'game-finished': '遊戲已結束，語音播放與待播佇列已停止。'
      };
      if (labels[state.state]) node.textContent = labels[state.state];
    }
    // 神經語音服務失敗時維持靜音略過；不彈出警告，避免每句發言反覆打斷遊戲。
  });

  UI.initHome = () => {
    UI.byId('inName').value = GD.store.get(C.STORAGE.name, '');
    UI.text('btnTts', GD.store.get(C.STORAGE.tts, true) === false ? '🔇' : '🔊');
    renderGallery(); renderHints(); renderLobby();
    applyMuseMode(GD.store.get(MUSE_MODE_KEY, false) === true);

    initMediaSystem();
    if (floatPlayer) floatPlayer.style.display = 'flex';
  };
  UI.renderHints = renderHints;
})(window.GD);
