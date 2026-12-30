/* ============================================================================
 * ui/speech.js — 發言面板
 *   1) 打字與快捷詞區常駐展開，非自己回合也能隨時打字或點選快捷詞/座位預備草稿。
 *   2) 還沒輪到自己時，「送出發言」與「直接過」按鈕同麥克風一樣呈現淡色鎖定狀態。
 *   3) 輪到自己並按下「送出發言」時，觸發 2.5 秒延遲倒數動畫（可立即送出或取消）。
 * ========================================================================== */
(function (GD) {
  'use strict';
  const { U, UI, Net, Engine, Voice } = GD;

  let myTurn = false;
  let sendTimer = null;
  let activeVoiceMode = null;
  let pendingVoiceCommand = null;
  let publishingSubtitle = false;
  let pendingSpeechFrameKey = '';

  const mic = () => UI.byId('mic');

  function cancelPendingSend() {
    if (sendTimer) {
      clearTimeout(sendTimer);
      sendTimer = null;
    }
    const sendBar = UI.byId('sendBar');
    if (sendBar) {
      sendBar.classList.remove('counting');
      sendBar.hidden = true;
    }
  }

  /* ---------------- 渲染 ---------------- */
  UI.renderSpeechPanel = function (room, me, rd) {
    const sp = U.byId(room, room.currentSpeakerId);
    const nowMyTurn = !!(me && room.status === 'discussion' && sp && sp.id === me.id);
    if (!nowMyTurn && myTurn) {
      cancelPendingSend();
    }
    myTurn = nowMyTurn;

    const hint = UI.byId('turnHint');
    let t = '非發言階段，您可先在下方預打草稿，輪到您時即可送出。';
    if (room.status === 'discussion') {
      t = myTurn
        ? '📢 輪到您了！可使用語音或下方打字框，確認後按「送出發言」。'
        : (sp && sp.isBot
          ? '🤖 電腦玩家正在準備發言，您可先在下方預打草稿。'
          : `🗣️ 目前由【${sp ? sp.name : ''}】發言，您可先在下方預打草稿。`);
    } else if (room.status === 'voting' || room.status === 'person_voting') {
      t = '發言已結束，請在操作台進行投票。';
    }
    if (hint && hint.textContent !== t) hint.textContent = t;
    if (hint) hint.className = 'note' + (myTurn ? ' evil' : '');

    // 麥克風狀態
    const m = mic();
    if (m) {
      m.disabled = !myTurn || !Voice.supported;
      if (!Voice.isListening()) {
        m.textContent = !Voice.supported ? '🎙️ 此瀏覽器不支援語音（請直接打字）' : '🎙️ 點擊開啟語音輸入（轉文字）';
      }
    }

    // 送出發言與直接過按鈕：還沒輪到時鎖定並轉淡色
    const btnType = UI.byId('btnSpeakType');
    const btnPass = UI.byId('btnSpeakPass');
    [btnType, btnPass].forEach(btn => {
      if (!btn) return;
      btn.disabled = !myTurn;
      btn.style.opacity = myTurn ? '1' : '0.4';
      btn.style.cursor = myTurn ? 'pointer' : 'not-allowed';
    });

    // 公開字幕改為手動輸入；不依賴瀏覽器語音辨識或麥克風權限。
    const activeRoom = ['playing', 'discussion', 'voting', 'person_voting'].includes(room.status);
    const canPublishSubtitle = !!(me && !me.isBot && activeRoom);
    const canVoice = !!(me && !me.isBot && activeRoom && Voice.supported);
    const subtitleInput = UI.byId('publicSubtitleInput');
    const subtitleBtn = UI.byId('publicSubtitleBtn');
    const commandBtn = UI.byId('voiceCommandBtn');
    if (subtitleInput) subtitleInput.disabled = !canPublishSubtitle;
    if (subtitleBtn) subtitleBtn.disabled = !canPublishSubtitle;
    if (commandBtn) { commandBtn.disabled = !canVoice; commandBtn.classList.toggle('on', activeVoiceMode === 'command'); }
    renderVoiceTranscriptLog(room, rd || U.curRound(room));

    // 常駐顯示打字與快捷詞區
    const typeBox = UI.byId('typeBox');
    if (typeBox) UI.show(typeBox, true);

    const curRd = rd || U.curRound(room);
    // Quick phrases preserve the exact current-round beasts array order.
    // 獸首真假快捷詞只在正式開局後顯示，名稱與順序完全依當回合四尊資料。
    // 不硬編「牛」，也不按生肖表重排；保留牌桌陣列順序並去除異常重複值。
    const gameHasStarted = ['playing', 'discussion', 'voting', 'person_voting', 'gameover'].includes(room.status);
    const seenBeastNames = new Set();
    const uniqueBeastNames = gameHasStarted && curRd && Array.isArray(curRd.beasts)
      ? curRd.beasts
        .map(beast => String(beast && beast.name || '').trim())
        .filter(name => {
          if (!name || seenBeastNames.has(name)) return false;
          seenBeastNames.add(name);
          return true;
        })
      : [];
    const beastQuickPhrases = uniqueBeastNames.flatMap(name => [
      `<button class="btn red" data-act="quick" data-arg="【${U.esc(name)}】真，">${U.esc(name)}真</button>`,
      `<button class="btn ink" data-act="quick" data-arg="【${U.esc(name)}】假，">${U.esc(name)}假</button>`
    ]);
    // 非獸首固定快捷詞仍可在大廳預打；獸首真假按鈕不會在未開局時出現。
    const fixedQuickPhrases = [
      '<button class="btn" data-act="quick" data-arg="我被偷襲，">我被偷襲</button>',
      '<button class="btn" data-act="quick" data-arg="我驗不到，">我驗不到</button>',
      '<button class="btn" data-act="quick" data-arg="大家一起投【">號召大家投</button>',
      '<button class="btn" data-act="quick" data-arg="老朝奉大家一起投">老朝奉投…</button>',
      '<button class="btn" data-act="quick" data-arg="許願投【">許願投…</button>',
      '<button class="btn" data-act="quick" data-arg="方震投【">方震投…</button>'
    ];
    UI.html('quick', [...beastQuickPhrases, ...fixedQuickPhrases].join(''));

    // Shortcuts stay inside the speech composer; never move into the hidden left column.
    const quick = UI.byId('quick');
    if (quick && typeBox && quick.parentElement !== typeBox) {
      typeBox.insertBefore(quick, typeBox.querySelector('.row'));
    }
  };

  GD.bus.on('thinking', t => {
    if (!t) { UI.html('thinking', ''); return; }
    const phase = ({ turn: '傳牌／技能／查驗行動', speech: '公開發言', vote: '獸首投票', person_vote: '最終人物指認' })[t.taskType] || '自主決策';
    if (t.waiting) {
      if (t.exhausted) {
        const requestTooLarge = t.failureCode === 'REQUEST_TOO_LARGE';
        const message = requestTooLarge
          ? '⚠️ Gemini 請求內容過大（HTTP 413），已停止對同一份內容反覆重送。'
          : '⏳ 電腦玩家這一步暫時未完成。';
        const button = t.retryAvailable
          ? '<button class="btn xs jade" data-act="retryGeminiSpeech" style="margin-left:6px">重新嘗試</button>'
          : requestTooLarge
            ? '<span class="xs mute">請求仍超過代理限制；請先縮短公開發言內容或提示上下文，再重新嘗試。</span>'
            : '<span class="xs mute">此 Bot 已耗盡安全重試額度，系統保留本局且不會代替它編票。</span>';
        UI.html('thinking', `<span>${message}</span> ${button}`);
      } else {
        const progress = t.progress && t.progress.total > 0 ? `（AI 決策 ${Math.min(t.progress.completed, t.progress.total)}/${t.progress.total}）` : '';
        UI.text('thinking', `⏳ 電腦玩家正在整理${phase}${progress}，請稍候。`);
      }
      return;
    }
    const progress = t.progress && t.progress.total > 0 ? `（AI 決策 ${Math.min(t.progress.completed, t.progress.total)}/${t.progress.total}）` : '';
    UI.text('thinking', `🤖 電腦玩家正在進行自主${phase}${progress}…`);
  });

  UI.on('retryGeminiSpeech', () => {
    const ok = GD.Driver && GD.Driver.retryCurrentGemini && GD.Driver.retryCurrentGemini();
    UI.toast(ok ? '已重新排入 Gemini 任務，會沿用原局面與決策脈絡。' : '目前無法重試：可能尚未達重試上限，或已用完人工重試額度。', ok ? 'ok' : 'warn');
  });

  /* ---------------- 語音模式 ---------------- */
  function stopActiveVoice() {
    if (Voice.isListening()) Voice.stop();
  }

  function startVoiceMode(mode, callback) {
    if (Voice.isListening()) Voice.abort();
    activeVoiceMode = mode;
    const ok = Voice.start((text, finalText) => {
      const completedMode = activeVoiceMode;
      activeVoiceMode = null;
      refreshVoiceButtons();
      callback(text, finalText, completedMode);
    });
    if (!ok) activeVoiceMode = null;
    refreshVoiceButtons();
    return ok;
  }

  function refreshVoiceButtons() {
    const micButton = mic();
    const commandBtn = UI.byId('voiceCommandBtn');
    if (micButton) {
      micButton.classList.toggle('live', activeVoiceMode === 'draft' && Voice.isListening());
      if (!Voice.isListening() || activeVoiceMode !== 'draft') {
        micButton.textContent = !Voice.supported ? '🎙️ 此瀏覽器不支援語音（請直接打字）' : '🎙️ 點擊開啟語音輸入（轉文字）';
      } else micButton.textContent = '⏹️ 停止收音並轉入陳詞草稿';
    }
    if (commandBtn) commandBtn.textContent = activeVoiceMode === 'command' && Voice.isListening() ? '⏹️ 停止語音操作' : '🎮 語音操作';
  }

  function toggleMic(e) {
    if (e) e.preventDefault();
    if (!myTurn) return UI.toast('還沒輪到您發言，可先在下方打字預備', 'warn');
    if (activeVoiceMode === 'draft' && Voice.isListening()) return stopActiveVoice();
    if (Voice.isListening()) return UI.toast('請先停止目前的語音模式，再切換陳詞輸入。', 'warn');
    startVoiceMode('draft', onTranscript);
  }

  function bindMic() {
    const m = mic();
    if (!m) return;
    m.addEventListener('click', toggleMic);
    m.addEventListener('contextmenu', e => e.preventDefault());
  }

  GD.bus.on('voiceend', () => {
    if (!Voice.isListening()) { activeVoiceMode = null; refreshVoiceButtons(); }
  });

  GD.bus.on('voice', v => {
    const live = UI.byId('liveText');
    if (live) {
      live.hidden = !v.listening && !v.interim;
      if (v.listening) {
        const label = activeVoiceMode === 'command' ? '語音指令辨識中' : '陳詞辨識中';
        live.textContent = v.interim ? `🎙️ ${label}：${v.interim}` : `🟢 ${label}，說完再按一次同一按鈕停止。`;
      }
    }
    refreshVoiceButtons();
  });
  GD.bus.on('voiceerror', msg => { UI.toast(msg, 'warn'); });

  /* ---------------- 逐字稿 → 自動校正並填入 #draft 輸入框 ---------------- */
  function onTranscript(raw) {
    const live = UI.byId('liveText');
    if (live) live.hidden = true;
    if (!raw || raw.replace(/\s/g, '').length < 1) return UI.toast('沒有聽到清楚內容，可再點一下麥克風重說或直接打字', 'warn');

    const corrected = Voice.correct ? Voice.correct(raw.trim()) : raw.trim();
    const ta = UI.byId('draft');
    if (ta) {
      const prev = ta.value.trim();
      ta.value = prev ? (prev + (/[，。！？、]$/.test(prev) ? '' : '，') + corrected) : corrected;
      ta.focus();
    }
    UI.toast('✓ 語音已轉為文字填入下方輸入框，請確認後按「送出發言」', 'ok');
  }

  /* ---------------- 預打草稿與 2.5 秒延遲送出 ---------------- */
  // 允許隨時插入快捷詞或點擊座位色名（不受 myTurn 限制）
  UI.insertDraft = txt => {
    const ta = UI.byId('draft');
    if (!ta) return;
    ta.value = Voice.correct ? Voice.correct((ta.value || '') + txt) : ((ta.value || '') + txt);
    ta.focus();
  };
  UI.on('quick', t => UI.insertDraft(t));

  function speechGateReason(room, me) {
    if (!room || !me) return '尚未取得有效房間或玩家身分';
    if (room.status !== 'discussion') return '目前不是公開陳詞階段，禁止送出陳詞';
    if (String(room.currentSpeakerId || '') !== String(me.id || '')) return '目前尚未輪到你發言，禁止送出陳詞';
    return '';
  }

  function museSpeechResultMismatch(raw, room, me) {
    const rd = room && U.curRound(room);
    const log = rd && rd.turnLogs && rd.turnLogs[me && me.id];
    const body = String(raw || '');
    return !!(log && Array.isArray(log.inspect) && log.inspect.some(item => {
      if (!item || item.displayedReal == null || !item.beastName || !body.includes(String(item.beastName))) return false;
      const saysReal = /真品|是真的|為真|是真/.test(body);
      const saysFake = /贗品|假的|為假|是假/.test(body);
      return item.displayedReal ? saysFake : saysReal;
    }));
  }

  async function executeSendSpeech() {
    cancelPendingSend();
    const room = Net.room(), me = UI.me(), ta = UI.byId('draft');
    if (!myTurn || !me || !room) return UI.toast('還沒輪到您發言', 'warn');
    if (document.body.classList.contains('muse-mode')) {
      const gateReason = speechGateReason(room, me);
      if (gateReason) return UI.toast(gateReason, 'warn');
    }
    if (Voice.isListening()) {
      if (activeVoiceMode === 'draft') { Voice.stop(); return UI.toast('先等語音辨識完成，再按一次送出。', 'warn'); }
      Voice.abort(); activeVoiceMode = null;
    }
    let raw = (ta ? ta.value.trim() : '');
    if (document.body.classList.contains('muse-mode')) {
      const fields = ['museSpeechStep1','museSpeechStep2','museSpeechStep3','museSpeechStep4'];
      const values = fields.map(id => String(UI.byId(id)?.value || '').trim());
      const labels = ['立場','證據','推論','保留'];
      const missing = labels.filter((label,index) => !values[index]);
      if (missing.length) return UI.toast('MUSE 陳詞不能送出，缺少：' + missing.join('、'), 'warn');
      raw = values.join('。');
      if (ta) ta.value = raw;
    }
    if (!raw) return UI.toast('請先輸入或語音說出您的發言內容，再按送出（若不發言請按「直接過」）', 'warn');
    if (document.body.classList.contains('muse-mode') && GD.MuseTerminalContract) {
      const currentKey = GD.MuseTerminalContract.frameKey(room, me.id);
      if (pendingSpeechFrameKey && pendingSpeechFrameKey !== currentKey) {
        pendingSpeechFrameKey = '';
        return UI.toast('畫面號已過期，房間狀態已改變；請重新確認陳詞。', 'warn');
      }
      const scan = GD.MuseTerminalContract.scanSpeech({
        ownTurn: room.status === 'discussion' && String(room.currentSpeakerId || '') === String(me.id),
        frameValid: !pendingSpeechFrameKey || pendingSpeechFrameKey === currentKey,
        text: raw,
        privateTerms: [me.role, me.secretTeammateName, me.knownTeammateName].filter(Boolean),
        resultMismatch: museSpeechResultMismatch(raw, room, me), identityReveal: false, contradiction: false
      });
      pendingSpeechFrameKey = '';
      if (!scan.ok) return UI.toast('陳詞被硬性擋下：' + scan.blockers.join('、'), 'warn');
      if (scan.warnings.length) UI.toast('陳詞提醒：' + scan.warnings.join('、') + '（仍可自行決定是否送出）', 'warn');
    }
    const { text } = Voice.prepare(raw, room);
    const ok = await Net.act(r => Engine.speak(r, me.id, { text, source: 'human' }));
    if (ok) {
      if (ta) ta.value = '';
      const live = UI.byId('liveText');
      if (live) live.hidden = true;
      UI.toast('✓ 發言已送出！', 'ok');
    } else {
      UI.toast('送出失敗，請再點一次送出發言', 'warn');
    }
  }

  function startDelayedSend() {
    const room = Net.room(), me = UI.me(), ta = UI.byId('draft');
    if (!myTurn || !me || !room) return UI.toast('還沒輪到您發言，草稿已保留', 'warn');
    if (document.body.classList.contains('muse-mode')) {
      const gateReason = speechGateReason(room, me);
      if (gateReason) return UI.toast(gateReason + '，草稿已保留', 'warn');
    }
    if (Voice.isListening()) {
      if (activeVoiceMode === 'draft') { Voice.stop(); return UI.toast('先等語音辨識完成，再按一次送出。', 'warn'); }
      Voice.abort(); activeVoiceMode = null;
    }
    const raw = (ta ? ta.value.trim() : '');
    if (!raw) return UI.toast('請先輸入或語音說出您的發言內容，再按送出（若不發言請按「直接過」）', 'warn');

    pendingSpeechFrameKey = document.body.classList.contains('muse-mode') && GD.MuseTerminalContract
      ? GD.MuseTerminalContract.frameKey(room, me.id) : '';
    cancelPendingSend();
    const sendBar = UI.byId('sendBar');
    if (sendBar) {
      sendBar.hidden = false;
      // 觸發重繪以重新播放 1 秒 CSS 動畫（要與下面的 setTimeout 相同）
      void sendBar.offsetWidth;
      sendBar.classList.add('counting');
    }
    sendTimer = setTimeout(() => {
      executeSendSpeech();
    }, 1000);
  }

  UI.on('speakType', startDelayedSend);
  UI.on('sendNow', executeSendSpeech);
  UI.on('sendCancel', () => {
    cancelPendingSend();
    if (Voice.isListening()) Voice.abort();
    activeVoiceMode = null;
    const live = UI.byId('liveText');
    if (live) live.hidden = true;
    UI.toast('已取消送出，您可繼續修改草稿', 'warn');
  });

  UI.on('speakPass', () => {
    cancelPendingSend();
    const me = UI.me();
    if (!myTurn || !me) return UI.toast('還沒輪到您發言', 'warn');
    if (document.body.classList.contains('muse-mode')) {
      const gateReason = speechGateReason(Net.room(), me);
      if (gateReason) return UI.toast(gateReason, 'warn');
    }
    if (Voice.isListening()) Voice.abort();
    activeVoiceMode = null;
    Net.act(r => Engine.speak(r, me.id, { text: '', pass: true, source: 'human' }));
  });


  function renderVoiceTranscriptLog(room, rd) {
    const box = UI.byId('voiceTranscriptLog');
    if (!box) return;
    const rows = (rd && Array.isArray(rd.voiceTranscripts) ? rd.voiceTranscripts : []).slice(-8).reverse();
    UI.html(box, rows.map(item => {
      const player = U.byId(room, item.playerId) || { name: item.speakerName || '玩家', colorId: item.colorId };
      const tag = U.esc(player.name || '玩家');
      const color = U.colorOf(player);
      const stamp = new Date(Number(item.createdAt) || Date.now()).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
      return `<div class="voice-transcript-row"><div class="voice-transcript-meta"><span style="color:${U.esc(color.hex)}">${tag}</span><time>${U.esc(stamp)}</time></div><div>${U.esc(item.text || '')}</div></div>`;
    }).join(''));
  }

  function maskMusePrivateSubtitle(value, me) {
    const terms = [me && me.role, me && me.secretTeammateName, me && me.knownTeammateName];
    return GD.MuseTerminalContract
      ? GD.MuseTerminalContract.maskPrivateText(value, terms)
      : String(value || '');
  }

  async function publishPublicSubtitle() {
    const room = Net.room(), me = UI.me();
    const input = UI.byId('publicSubtitleInput');
    const button = UI.byId('publicSubtitleBtn');
    const activeRoom = !!(room && ['playing', 'discussion', 'voting', 'person_voting'].includes(room.status));
    if (!activeRoom || !me || me.isBot) return UI.toast('請先加入正在進行的遊戲房間。', 'warn');
    if (publishingSubtitle) return;

    let text = String(input && input.value || '').trim();
    if (typeof document !== 'undefined' && document.body && document.body.classList.contains('muse-mode')) {
      const safeText = maskMusePrivateSubtitle(text, me);
      if (safeText !== text) UI.toast('公開前已自動遮蔽可辨識的本人私密字詞。', 'warn');
      text = safeText;
      if (input) input.value = text;
    }
    if (text.length < 2) return UI.toast('請先輸入至少 2 個字的公開字幕。', 'warn');
    if (text.length > 260) return UI.toast('公開字幕最多 260 字，請縮短內容後再發布。', 'warn');

    publishingSubtitle = true;
    if (button) button.disabled = true;
    try {
      const ok = await Net.publishVoiceTranscript(text);
      if (ok) {
        if (input) input.value = '';
        const currentRoom = Net.room() || room;
        renderVoiceTranscriptLog(currentRoom, U.curRound(currentRoom));
        UI.toast('公開字幕已同步給房內玩家，AI 會在下一次決策時讀取。', 'ok');
      } else {
        UI.toast('字幕未送出：請確認仍在遊戲房間，並稍後再試。', 'warn');
      }
    } catch (error) {
      UI.toast('字幕發布失敗：' + String(error && error.message || '請稍後再試'), 'warn');
    } finally {
      publishingSubtitle = false;
      const latestRoom = Net.room(), latestMe = UI.me();
      const canPublish = !!(latestRoom && latestMe && !latestMe.isBot &&
        ['playing', 'discussion', 'voting', 'person_voting'].includes(latestRoom.status));
      if (button) button.disabled = !canPublish;
      if (input) input.disabled = !canPublish;
    }
  }

  function bindPublicSubtitleButton() {
    const button = UI.byId('publicSubtitleBtn');
    const input = UI.byId('publicSubtitleInput');
    if (button) button.addEventListener('click', publishPublicSubtitle);
    if (input) input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        publishPublicSubtitle();
      }
    });
  }

  function showPendingVoiceCommand(command) {
    pendingVoiceCommand = { ...command, roomId: (Net.room() || {}).roomId, playerId: (UI.me() || {}).id };
    const panel = UI.byId('voiceCommandPanel');
    if (!panel) return;
    UI.html(panel, `<div class="voice-command-title">🎮 語音指令待確認</div><div>${U.esc(command.label || '執行遊戲操作')}</div><div class="row wrap mt"><button class="btn jade" data-act="voiceCommandConfirm">確認執行</button><button class="btn red" data-act="voiceCommandCancel">取消</button></div>`);
    UI.show(panel, true);
  }

  function clearPendingVoiceCommand() {
    pendingVoiceCommand = null;
    const panel = UI.byId('voiceCommandPanel');
    if (panel) { UI.show(panel, false); UI.html(panel, ''); }
  }

  async function executePendingVoiceCommand() {
    const command = pendingVoiceCommand;
    const room = Net.room(), me = UI.me();
    if (!command || !room || !me || command.roomId !== room.roomId || command.playerId !== me.id) {
      clearPendingVoiceCommand();
      return UI.toast('指令已失效，請重新說一次。', 'warn');
    }
    if (Voice.isListening()) Voice.abort();
    clearPendingVoiceCommand();
    let ok = false;
    try {
      if (command.type === 'sendSpeech') return executeSendSpeech();
      if (command.type === 'inspect') {
        const rd = U.curRound(room);
        if (room.status !== 'playing' || room.currentTurnPlayerId !== me.id || Engine.log(room, me.id).step !== 'a') throw new Error('現在不是你的查驗階段。');
        ok = await Net.act(r => Engine.inspect(r, me.id, command.beast));
      } else if (command.type === 'skill') {
        const log = Engine.log(room, me.id);
        if (room.status !== 'playing' || room.currentTurnPlayerId !== me.id || log.step !== 'b') throw new Error('現在不是你的技能操作階段。');
        const expectedRole = { lao: '老朝奉', zheng: '鄭國渠', yao: '藥不然', fang: '方震' }[command.kind];
        if (me.role !== expectedRole) throw new Error(`目前角色不是${expectedRole}，不能執行這項技能。`);
        if (command.kind === 'yao' && UI.isLaoTarget && UI.isLaoTarget(room, command.targetId)) throw new Error('這位是你的秘密同伴老朝奉。要偷襲他，請改用畫面上的按鈕，並回答「你忍心嗎？」。');
        const action = command.kind === 'lao' ? { kind: 'lao', active: true }
          : command.kind === 'zheng' ? { kind: 'zheng', beast: command.beast }
          : { kind: command.kind, targetId: command.targetId };
        ok = await Net.act(r => Engine.skill(r, me.id, action));
      } else if (command.type === 'pass') {
        const rd = U.curRound(room);
        if (room.status !== 'playing' || room.currentTurnPlayerId !== me.id || Engine.log(room, me.id).step !== 'c') throw new Error('現在還不能傳牌。');
        if (!Engine.remainingToAct(room).some(player => player.id === command.targetId)) throw new Error('這位玩家已經行動，不能再傳給他。');
        ok = await Net.act(r => Engine.pass(r, me.id, command.targetId));
      } else if (command.type === 'vote') {
        if (room.status !== 'voting') throw new Error('現在不是投票階段。');
        const available = Engine.availableChips(room, me.id);
        const spent = Object.values(command.ballot || {}).reduce((sum, n) => sum + Number(n || 0), 0);
        if (spent > available) throw new Error(`你目前只有 ${available} 枚可用籌碼。`);
        const rd = U.curRound(room);
        if (rd.votes && rd.votes[me.id] !== undefined) throw new Error('本輪已經投過票，不能再次提交。');
        const voteResult = await Net.submitVote(command.ballot || {});
        ok = !!(voteResult && voteResult.ok);
        if (!ok) throw new Error(voteResult && voteResult.reason || '伺服器尚未確認收到這張票。');
      } else if (command.type === 'personVote') {
        if (room.status !== 'person_voting') throw new Error('現在不是終局鑑人階段。');
        if (command.targetId === me.id) throw new Error('不能指認自己。');
        if (UI.isPersonVoteBlocked && UI.isPersonVoteBlocked(room, me, command.targetId)) throw new Error('這位是你的秘密同伴，不能指認。');
        ok = await Net.act(r => Engine.personVote(r, me.id, command.targetId));
      }
      if (!ok) throw new Error('遊戲核心拒絕了這項操作，可能是階段、技能或目標不符合規則。');
      UI.toast(`✓ 已執行：${command.label || '語音操作'}`, 'ok');
    } catch (err) {
      UI.toast(err && err.message ? err.message : '語音操作失敗。', 'warn');
    }
  }

  function onVoiceCommand(raw, finalText) {
    const phrase = String(finalText || '').trim();
    if (!phrase) return UI.toast('沒有辨識到完整指令。', 'warn');
    const command = (Voice.CommandInterceptor ? Voice.CommandInterceptor.parse : Voice.parseCommand)(phrase, Net.room(), UI.me());
    if (command.type === 'confirm') {
      if (!pendingVoiceCommand) return UI.toast('目前沒有待確認的語音指令。', 'warn');
      return executePendingVoiceCommand();
    }
    if (command.type === 'cancel') {
      clearPendingVoiceCommand();
      return UI.toast('已取消語音指令。', 'warn');
    }
    if (command.type === 'speechDraft') {
      UI.insertDraft(command.text);
      return UI.toast(command.label, 'ok');
    }
    if (command.type === 'invalid') return UI.toast(command.reason, 'warn');
    showPendingVoiceCommand(command);
  }

  function bindVoiceButton(id, mode, callback) {
    const button = UI.byId(id);
    if (!button) return;
    button.addEventListener('click', () => {
      const room = Net.room(), me = UI.me();
      if (!room || !me || me.isBot || !['playing', 'discussion', 'voting', 'person_voting'].includes(room.status)) {
        return UI.toast('請先加入正在進行的遊戲房間。', 'warn');
      }
      if (!Voice.supported) return UI.toast('此瀏覽器不支援語音辨識，請改用 Chrome／Edge 或文字輸入。', 'warn');
      if (activeVoiceMode === mode && Voice.isListening()) return stopActiveVoice();
      if (Voice.isListening()) return UI.toast('請先停止目前的語音模式，再切換語音指令。', 'warn');
      startVoiceMode(mode, callback);
    });
  }

  UI.on('voiceCommandConfirm', executePendingVoiceCommand);
  UI.on('voiceCommandCancel', () => { clearPendingVoiceCommand(); UI.toast('已取消語音指令。', 'warn'); });
  bindPublicSubtitleButton();
  bindVoiceButton('voiceCommandBtn', 'command', onVoiceCommand);
  function stopVoiceCapture() {
    if (Voice.isListening()) Voice.abort();
    activeVoiceMode = null;
    clearPendingVoiceCommand();
    refreshVoiceButtons();
    const live = UI.byId('liveText');
    if (live) live.hidden = true;
  }
  GD.bus.on('room', room => {
    if (!room) return;
    renderVoiceTranscriptLog(room, U.curRound(room));
    if (room.status === 'gameover' || room.status === 'waiting') stopVoiceCapture();
  });
  GD.bus.on('left', stopVoiceCapture);
  bindMic();
})(window.GD);
