/* MUSE one-screen terminal. Public data only; private values remain local and masked. */
(function (GD) {
  'use strict';
  const { UI, Net, U } = GD;
  const Contract = GD.MuseTerminalContract;
  let frame = 0;
  let lastFrameKey = '';
  let titleTimer = null;
  let titleFlash = false;
  let privateLoadKey = '';
  let privateLoadState = { status:'idle', data:null, message:'私密資料尚未讀取' };
  const originalTitle = document.title;
  const esc = value => U.esc(String(value == null ? '' : value));
  const currentFrame = () => String(frame);
  const phaseLabel = status => ({waiting:'等待入座',playing:'獸首查驗／暗技',discussion:'公開陳詞',voting:'獸首投票',person_voting:'終局鑑人',gameover:'結算覆盤'})[status] || '未知階段';
  const getTurnId = room => room.status === 'playing' ? room.currentTurnPlayerId : room.status === 'discussion' ? room.currentSpeakerId : '';
  const safePublicClaims = view => Array.isArray(view && view.speeches) ? view.speeches.flatMap(speech =>
    (speech.claims || []).map(claim => ({speaker:speech.speakerName || '玩家', beast:claim.beast, claim:claim.claim}))
  ) : [];
  function render(room, me, rd) {
    const root = UI.byId('museTerminalTop');
    if (!root) return;
    if (!document.body.classList.contains('muse-mode')) {
      if (titleTimer) clearInterval(titleTimer);
      titleTimer = null;
      titleFlash = false;
      document.title = originalTitle;
      return;
    }
    const myId = String(me && me.id || Net.myId || '');
    const view = Contract && Contract.seatView(room, myId);
    if (!view) return;
    const nextFrameKey = Contract.frameKey(room, myId);
    if (nextFrameKey !== lastFrameKey) { frame += 1; lastFrameKey = nextFrameKey; }
    const turnId = getTurnId(room);
    const turnPlayer = view.seats.find(player => String(player.id) === String(turnId));
    const mine = !!(me && (String(turnId) === myId));
    const ownColor = me ? U.colorOf(me) : null;
    const ownSeat = me && Number.isInteger(Number(me.seatIndex)) ? Number(me.seatIndex) + 1 : null;
    const ownText = me ? (ownColor.short || ownColor.name || '色未同步') + '／' + (me.name || '未命名') + '／' + ownSeat + '座／我' : '觀戰／未入座';
    const round = rd && rd.roundNum ? 'R' + rd.roundNum + '/3' : '等待首回合';
    const connection = Net.mode() === 'online' ? 'ONLINE' : 'LOCAL';
    const screen = 'F' + currentFrame();
    const turnText = turnPlayer ? '#' + Number(turnPlayer.seat) + ' ' + (turnPlayer.name || '未命名') : room.status === 'voting' || room.status === 'person_voting' ? '全員提交中' : room.status === 'waiting' ? '等待開局' : '尚未指定';
    root.classList.toggle('is-my-turn', mine);
    if (mine && !titleTimer) {
      titleTimer = setInterval(() => {
        titleFlash = !titleFlash;
        document.title = titleFlash ? '🔴 輪到你了！' : originalTitle;
      }, 650);
    } else if (!mine && titleTimer) {
      clearInterval(titleTimer);
      titleTimer = null;
      titleFlash = false;
      document.title = originalTitle;
    }
    root.dataset.frame = currentFrame();
    root.dataset.frameKey = nextFrameKey;
    UI.html('museTerminalStatus', '<b>房 ' + esc(room.roomId || '本機') + '</b><b>v' + esc(GD.CONFIG.VERSION) + '</b><b class="muse-terminal-lamp">' + connection + '</b><b>' + esc(ownText) + '</b><b>' + esc(round) + '</b><b>' + esc(phaseLabel(room.status)) + '</b><b>輪到 ' + esc(turnText) + '</b><b>' + screen + '</b>');
    UI.text('museTerminalTurnAlert', mine ? '輪到你了' : '目前操作：' + turnText);
    const seats = view.seats.map(player => {
      if (!player.id) return '<li class="is-empty"><b>' + player.seat + '</b><span>空席</span></li>';
      const isMe = String(player.id) === myId;
      const active = String(player.id) === String(turnId);
      const status = player.away ? '暫離' : player.bot ? '電腦' : '真人';
      return '<li class="' + (active ? 'is-active' : '') + (isMe ? ' is-me' : '') + '"><b>' + player.seat + '</b><i></i><span>' + esc(player.name) + (isMe ? '（我）' : '') + '</span><small>' + status + '</small></li>';
    }).join('');
    UI.html('museTerminalSeats', seats);
    const beasts = view.beasts;
    const r3Panel = UI.byId('museR3Checklist');
    if (r3Panel) {
      const activeR3 = room.status === 'voting' && Number(rd && rd.roundNum || 0) === 3;
      r3Panel.hidden = !activeR3;
      const seatSelect = UI.byId('museR3Pan2');
      const targetSelect = UI.byId('museR3Pan4Target');
      const setOptions = (select, options) => {
        if (!select) return;
        const signature = options.join('');
        if (select.dataset.optionsSignature !== signature) {
          const previous = select.value;
          select.innerHTML = options.join('');
          select.dataset.optionsSignature = signature;
          if (Array.from(select.options || []).some(option => option.value === previous)) select.value = previous;
        }
      };
      setOptions(seatSelect, ['<option value="">請選擇</option>','<option value="無">無</option>', ...view.seats.filter(player => player.id && String(player.id) !== myId).map(player => '<option value="' + esc(player.id) + '">' + esc(player.seat + '座 ' + player.name) + '</option>')]);
      setOptions(targetSelect, ['<option value="">請選擇</option>', ...beasts.map(beast => '<option value="' + esc(beast.name) + '">' + esc(beast.name) + '</option>')]);
      const gateStatus = UI.byId('museR3GateStatus');
      if (gateStatus) gateStatus.textContent = activeR3 ? '請填完六項；正式投票送出時會再次驗證。' : '等待第三回合投票。';
    }
    UI.html('museTerminalBeasts', beasts.length ? beasts.map((beast,index) => '<span>' + (index+1) + '. ' + esc(beast.name || '未命名獸首') + '</span>').join('') : '<span>本輪獸首資料尚未公開</span>');
    const claims = safePublicClaims(view);
    UI.html('museTerminalClaims', claims.length ? claims.map(item => '<li><b>' + esc(item.speaker) + '</b>／' + esc(item.beast) + '：' + esc(item.claim) + '</li>').join('') : '<li>尚無可顯示的公開宣稱</li>');
    const results = view.results;
    const margin = results && results.first && results.second
      ? Math.max(0, Number(results.first.votes || 0) - Number(results.second.votes || 0)) : null;
    const score = room.gameOver && Number.isFinite(Number(room.gameOver.totalScore)) ? Number(room.gameOver.totalScore) : null;
    UI.text('museTerminalMargin', margin == null ? '未開票：票數保密' : '公開第一／第二差 ' + margin + ' 票');
    UI.text('museTerminalScore', score == null ? '尚無公開終局分數' : '距 6 分門檻 ' + Math.max(0, 6 - score) + ' 分');
    const log = me && rd && rd.turnLogs && rd.turnLogs[me.id] || null;
    const actions = [];
    if (room.status === 'playing' && mine && log) {
      if (log.step === 'a') actions.push('查驗：選擇尚未查驗獸首');
      else if (log.step === 'b') actions.push('暗技：依角色權限使用或跳過');
      else actions.push('交棒：選擇下一位非相鄰限制內玩家');
    } else if (room.status === 'discussion' && mine) actions.push('陳詞：完成公開陳詞或直接過');
    else if (room.status === 'voting') actions.push('投票：提交本人的密封票單');
    else if (room.status === 'person_voting') actions.push('終局：提交本人的密封指認');
    else if (room.status === 'waiting') actions.push('入座：確認暱稱、座位與版本後等待開局');
    else actions.push('目前沒有輪到本人的可操作指令');
    UI.html('museTerminalCommands', actions.map(item => '<li>' + esc(item) + '</li>').join(''));
    const privateFacts = UI.byId('museTerminalPrivateFacts');
    if (privateFacts) {
      const data = privateLoadState.data;
      privateFacts.textContent = data
        ? ['本人身分：' + (data.role || '未記錄'), '互知同伴：' + (data.knownTeammate || '無／未提供'), '本人查驗：' + (Array.isArray(data.inspectionHistory) ? data.inspectionHistory.map(item => item.beastName + ' ' + item.result).join('、') : '無')].join('｜')
        : privateLoadState.message;
    }
    const privateKey = [room.roomId || '', room.gameId || '', myId].join(':');
    if (Net.mode() === 'online' && privateKey !== privateLoadKey && typeof Net.loadMusePrivateProjection === 'function') {
      privateLoadKey = privateKey;
      privateLoadState = {status:'loading',data:null,message:'正在從伺服器讀取本人私密資料…'};
      Promise.resolve().then(() => Net.loadMusePrivateProjection()).then(result => {
        if (privateLoadKey !== privateKey || !document.body.classList.contains('muse-mode')) return;
        if (result && result.ok && result.confirmed) {
          privateLoadState = {status:'ready',data:result.data || null,message:result.data ? '本人私密資料已由伺服器讀回' : '伺服器尚無本人私密資料紀錄'};
        } else {
          privateLoadState = {status:'error',data:null,message:'本人私密資料讀取失敗：' + String(result && result.reason || 'UNKNOWN')};
        }
        render(room, me, rd);
      }).catch(error => {
        if (privateLoadKey !== privateKey) return;
        privateLoadState = {status:'error',data:null,message:'本人私密資料讀取失敗：' + String(error && error.code || error && error.message || 'UNKNOWN')};
        render(room, me, rd);
      });
    }
    const speechFields = ['museSpeechStep1','museSpeechStep2','museSpeechStep3','museSpeechStep4'].map(id => UI.byId(id));
    const speechPreview = UI.byId('museSpeechParsePreview');
    const buildMuseSpeech = () => speechFields.map(field => String(field && field.value || '').trim()).filter(Boolean).join('。');
    const inspectMuseSpeech = () => {
      const room = Net.room(), me = UI.me(), body = buildMuseSpeech();
      if (!document.body.classList.contains('muse-mode')) return {ok:false,blockers:['非 MUSE 模式']};
      const scan = Contract.scanSpeech({
        ownTurn:!!(room && me && room.status === 'discussion' && String(room.currentSpeakerId || '') === String(me.id)),
        frameValid:true,text:body,
        privateTerms:[me && me.role,me && me.secretTeammateName,me && me.knownTeammateName].filter(Boolean)
      });
      return scan;
    };
    const previewButton = UI.byId('museSpeechPreview');
    if (previewButton) previewButton.addEventListener('click', () => {
      const scan = inspectMuseSpeech();
      if (speechPreview) speechPreview.textContent = [
        '解析結果：' + (scan.ok ? '可進入正式送出檢查' : '硬性阻擋'),
        '合併陳詞：' + buildMuseSpeech(),
        '阻擋：' + (scan.blockers || []).join('、') || '無',
        '提醒：' + (scan.warnings || []).join('、') || '無'
      ].join('\n');
    });
    const sendButton = UI.byId('museSpeechSend');
    if (sendButton) sendButton.addEventListener('click', () => {
      const scan = inspectMuseSpeech();
      if (!scan.ok) {
        if (speechPreview) speechPreview.textContent = '禁止送出：' + scan.blockers.join('、');
        return;
      }
      const draft = UI.byId('draft');
      const actualSend = UI.byId('btnSpeakType');
      if (!draft || !actualSend) return;
      draft.value = buildMuseSpeech();
      draft.dispatchEvent(new Event('input',{bubbles:true}));
      actualSend.click();
    });
    const note = UI.byId('museTerminalNote');
    if (note && document.activeElement !== note) note.value = GD.store.get('gudong:muse-terminal-note:' + String(room.roomId || 'local') + ':' + String(room.gameId || 'game'), '') || '';
    UI.text('museTerminalMachine', 'MUSE/1 | room=' + String(room.roomId || 'local') + ' | game=' + String(room.gameId || 'none') + ' | round=' + String(rd && rd.roundNum || 0) + ' | phase=' + String(room.status || 'unknown') + ' | frame=' + screen + ' | privacy=seat-view-projection');
  }
  function bind() {
    const root = UI.byId('museTerminalTop');
    if (!root || root.dataset.bound === '1') return;
    root.dataset.bound = '1';
    root.addEventListener('click', event => {
      const toggle = event.target.closest('[data-muse-terminal-private]');
      if (!toggle) return;
      const content = UI.byId('museTerminalPrivateContent');
      if (!content) return;
      content.hidden = !content.hidden;
      toggle.setAttribute('aria-expanded', content.hidden ? 'false' : 'true');
      toggle.textContent = content.hidden ? '顯示本機私密筆記' : '遮蔽本機私密筆記';
    });
    const note = UI.byId('museTerminalNote');
    if (note) note.addEventListener('input', () => {
      if (!document.body.classList.contains('muse-mode')) return;
      const room = Net.room();
      GD.store.set('gudong:muse-terminal-note:' + String(room && room.roomId || 'local') + ':' + String(room && room.gameId || 'game'), note.value);
    });
  }
  UI.renderMuseTopTerminal = (room, me, rd) => { bind(); render(room, me, rd); };
})(window.GD);
