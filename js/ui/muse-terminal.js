/* MUSE one-screen terminal. Public data only; private values remain local and masked. */
(function (GD) {
  'use strict';
  const { UI, Net, U, Engine } = GD;
  const Contract = GD.MuseTerminalContract;
  let frame = 0;
  let lastFrameKey = '';
  let titleTimer = null;
  let titleFlash = false;
  let selectedMarker = null;
  let lastRenderArgs = null;
  let lastPrivateScopeKey = '';
  const originalTitle = document.title;
  const humanTitle = () => document.documentElement.dataset.humanTitle || originalTitle;
  const museTitle = () => `古董局中局 v${GD.CONFIG.VERSION}｜MUSE 終端`;
  const esc = value => U.esc(String(value == null ? '' : value));
  function maskPrivatePanel() {
    lastPrivateScopeKey = '';
    const content = UI.byId('museTerminalPrivateContent');
    const toggle = document.querySelector && document.querySelector('[data-muse-terminal-private]');
    if (content) content.hidden = true;
    if (toggle) {
      toggle.setAttribute('aria-expanded', 'false');
      toggle.textContent = '顯示本機身分／私密筆記';
    }
  }
  UI.maskMuseTerminalPrivate = maskPrivatePanel;
  if (GD.bus && typeof GD.bus.on === 'function') {
    GD.bus.on('left', maskPrivatePanel);
    GD.bus.on('session-spectator-ready', maskPrivatePanel);
  }
  const currentFrame = () => String(frame);
  const phaseLabel = status => ({waiting:'等待入座',playing:'查驗／暗技',discussion:'陳詞',voting:'投票',person_voting:'鑑人',gameover:'結算'})[status] || '未知階段';
  const getTurnId = room => room.status === 'playing' ? room.currentTurnPlayerId : room.status === 'discussion' ? room.currentSpeakerId : '';
  const safePublicClaims = view => Array.isArray(view && view.speeches) ? view.speeches.flatMap(speech =>
    (speech.claims || []).map(claim => ({speaker:speech.speakerName || '玩家', beast:claim.beast, claim:claim.claim}))
  ) : [];
  function sanitizeDangerousQuickButtons() {
    if (!document.body.classList.contains('muse-mode')) return;
    const quick = UI.byId('quick');
    if (!quick || !quick.querySelectorAll) return;
    quick.querySelectorAll('[data-act="quick"]').forEach(button => {
      const phrase = String(button.getAttribute('data-arg') || '') + ' ' + String(button.textContent || '');
      const dangerous = /我\s*被\s*偷襲|裸報|危險/i.test(phrase) ||
        /^\s*【[^】]{1,24}】(?:真|假)[，,。！？!?]*\s*$/.test(String(button.getAttribute('data-arg') || ''));
      if (!dangerous) return;
      button.hidden = true;
      button.disabled = true;
      button.removeAttribute('data-act');
      button.removeAttribute('data-arg');
      button.setAttribute('aria-hidden', 'true');
    });
  }
  function render(room, me, rd) {
    const root = UI.byId('museTerminalTop');
    if (!root) return;
    sanitizeDangerousQuickButtons();
    lastRenderArgs = { room, me, rd };
    root.dataset.phase = String(room && room.status || 'waiting');
    if (!document.body.classList.contains('muse-mode')) {
      maskPrivatePanel();
      if (titleTimer) clearInterval(titleTimer);
      titleTimer = null;
      titleFlash = false;
      document.title = humanTitle();
      return;
    }
    const privateScopeKey = String(room && room.roomId || 'local') + '|' +
      String(room && room.gameId || 'game') + '|' + String(me && me.id || Net.myId || '');
    if (lastPrivateScopeKey && lastPrivateScopeKey !== privateScopeKey) maskPrivatePanel();
    lastPrivateScopeKey = privateScopeKey;
    const myId = String(me && me.id || Net.myId || '');
    const view = Contract && Contract.seatView(room, myId);
    if (!view) return;
    const nextFrameKey = Contract.frameKey(room, myId);
    if (nextFrameKey !== lastFrameKey) { frame += 1; lastFrameKey = nextFrameKey; }
    const turnId = getTurnId(room);
    const markerKey = 'gudong:muse-terminal-markers:v1:' + String(room.roomId || 'local') + ':' + String(room.gameId || 'game') + ':' + myId;
    const markerData = GD.store.get(markerKey, {}) || {};
    const turnPlayer = view.seats.find(player => String(player.id) === String(turnId));
    const mine = !!(me && (String(turnId) === myId));
    const ownColor = me ? U.colorOf(me) : null;
    const ownSeat = me && typeof me.seatIndex === 'number' && Number.isInteger(me.seatIndex) ? me.seatIndex + 1 : null;
    const ownText = me ? (ownColor.short || ownColor.name || '色未同步') + '／' + (me.name || '未命名') + '／' + ownSeat + '座／我' : '觀戰／未入座';
    const round = rd && rd.roundNum ? 'R' + rd.roundNum + '/3' : '等待首回合';
    const connection = Net.mode() === 'online' ? 'ONLINE' : 'LOCAL';
    const screen = 'F' + currentFrame();
    const activeSeatCount = view.seats.filter(player => player.id && !player.bot && !player.away && !player.vacant).length;
    const progress = room.voteProgress || {};
    const expectedProgressPhase = room.status === 'voting' ? 'beast' : 'person';
    const progressMatches = String(progress.gameId || '') === String(room.gameId || '') && progress.phase === expectedProgressPhase;
    const pendingCount = progressMatches ? Math.max(0, Number(progress.pendingCount) || 0) : null;
    const turnText = turnPlayer ? '#' + Number(turnPlayer.seat) + ' ' + (turnPlayer.name || '未命名')
      : room.status === 'voting' ? (pendingCount == null ? '等待取得獸首票提交進度' : '等待 ' + pendingCount + ' 位玩家提交獸首票')
      : room.status === 'person_voting' ? (pendingCount == null ? '等待取得終局指認進度' : '等待 ' + pendingCount + ' 位玩家提交終局指認')
      : room.status === 'waiting' ? (activeSeatCount < 8 ? '等待真人入座：' + activeSeatCount + '/8' : '等待房主啟動')
      : room.status === 'gameover' ? '本局已結束' : '尚未指定操作人';
    root.classList.toggle('is-my-turn', mine);
    if (mine && !titleTimer) {
      titleTimer = setInterval(() => {
        titleFlash = !titleFlash;
        document.title = titleFlash ? '🔴 輪到你了！' : museTitle();
      }, 650);
    } else if (!mine) {
      if (titleTimer) clearInterval(titleTimer);
      titleTimer = null;
      titleFlash = false;
      document.title = museTitle();
    }
    root.dataset.frame = currentFrame();
    root.dataset.frameKey = nextFrameKey;
    UI.html('museTerminalStatus', '<b>房 ' + esc(room.roomId || '本機') + '</b><b>v' + esc(GD.CONFIG.VERSION) + '</b><b class="muse-terminal-lamp">' + connection + '</b><b>' + esc(ownText) + '</b><b>' + esc(round) + '</b><b>' + esc(phaseLabel(room.status)) + '</b><b>輪到 ' + esc(turnText) + '</b><b>' + screen + '</b>');
    UI.text('museTerminalTurnAlert', mine ? '輪到你了' : '目前操作：' + turnText);
    const seats = view.seats.map(player => {
      if (!player.id) return '<li class="is-empty"><b>' + player.seat + '</b><span>空席</span></li>';
      const isMe = String(player.id) === myId;
      const active = String(player.id) === String(turnId);
      const status = player.vacant ? '空位' : player.away ? '暫離' : player.bot ? '電腦' : '真人';
      const marker = markerData[String(player.id)] || '';
      return '<li class="' + (active ? 'is-active' : '') + (isMe ? ' is-me' : '') + '" data-muse-seat="' + esc(player.id) + '"><b>' + player.seat + '</b><i></i><span>' + esc(player.name) + (isMe ? '（我）' : '') + (marker ? ' <em class="muse-terminal-personal-marker">' + esc(marker) + '</em>' : '') + '</span><small>' + status + '</small></li>';
    }).join('');
    UI.html('museTerminalSeats', seats);
    const spectatorRoot = UI.byId('museTerminalSpectators');
    if (spectatorRoot) {
      const spectators = Array.isArray(view.spectators) ? view.spectators : [];
      spectatorRoot.textContent = spectators.length
        ? '觀戰者（去重後 ' + spectators.length + '）：' + spectators.map(item => item.name).join('、')
        : '觀戰者：尚無（已排除重複 UID／座位玩家）';
    }
    const seatActions = UI.byId('museTerminalSeatActions');
    if (seatActions) {
      const isSeated = !!(me && typeof me.seatIndex === 'number' && Number.isInteger(me.seatIndex) && me.seatStatus !== 'vacant' && !me.isBot);
      const activeWindow = ['playing','discussion','voting','person_voting'].includes(String(room.status || ''));
      const vacantSeats = view.seats.filter(player => player.vacant);
      const coordinator = !!(GD.RoomSecurity && typeof GD.RoomSecurity.isCoordinator === 'function' && GD.RoomSecurity.isCoordinator(room));
      const takeoverRequests = room.seatTakeoverRequests && typeof room.seatTakeoverRequests === 'object'
        ? room.seatTakeoverRequests : {};
      const pendingSeatRequests = Object.keys(takeoverRequests).map(seatId => ({
        seatId,
        request: takeoverRequests[seatId],
        seat: (room.players || []).find(player => player && String(player.id || '') === String(seatId))
      })).filter(item => item.seat && item.seat.seatStatus === 'vacant' &&
        item.request && item.request.requestId && item.request.playerId);
      const hostTransfer = room.hostTransferRequest && typeof room.hostTransferRequest === 'object'
        ? room.hostTransferRequest : null;
      const canReviewHostTransfer = coordinator && hostTransfer && hostTransfer.requestId &&
        hostTransfer.playerId && hostTransfer.authUid;
      const seatRequestMarkup = coordinator && pendingSeatRequests.length
        ? '<b>空位接手申請：</b>' + pendingSeatRequests.map(item =>
          '<span class="muse-terminal-seat-review">' + esc(item.request.displayName || item.request.name || item.request.playerId || '觀戰玩家') +
          ' → #' + esc(Number(item.seat.seatIndex) + 1) + ' ' +
          '<button type="button" class="btn xs" data-muse-seat-approve="' + esc(item.seatId) +
          '" data-muse-seat-request-id="' + esc(item.request.requestId) + '">批准坐下</button>' +
          '<button type="button" class="btn xs red" data-muse-seat-reject="' + esc(item.seatId) +
          '" data-muse-seat-request-id="' + esc(item.request.requestId) + '">拒絕</button></span>'
        ).join('')
        : '';
      const hostTransferMarkup = canReviewHostTransfer
        ? '<b>房主權限移交：</b><button type="button" class="btn xs" data-muse-host-accept>同意接任</button><button type="button" class="btn xs red" data-muse-host-reject>拒絕接任</button>'
        : '';
      if (Net.mode() !== 'online') {
        seatActions.textContent = '本機房不提供線上坐下／房主接任。';
      } else if (coordinator && (pendingSeatRequests.length || canReviewHostTransfer)) {
        seatActions.innerHTML = seatRequestMarkup + hostTransferMarkup;
      } else if (!isSeated && activeWindow && vacantSeats.length) {
        seatActions.innerHTML = '<b>觀戰／可申請空位：</b>' + vacantSeats.map(player =>
          '<button type="button" class="btn xs" data-muse-seat-request="' + esc(player.id) + '">申請坐下 #' + player.seat + ' ' + esc(player.name || '空位') + '</button>'
        ).join('');
      } else if (!isSeated && activeWindow) {
        seatActions.textContent = '目前是觀戰身分；沒有可申請的空位。原座位恢復或由房主釋出後，這裡會顯示坐下申請。';
      } else if (isSeated && !coordinator) {
        seatActions.innerHTML = '<button type="button" class="btn xs gold" data-muse-host-claim>申請接任房主</button><span class="xs">原房主在線時須核准；逾時離線依 Worker 規則處理。</span>';
      } else if (isSeated) {
        seatActions.textContent = '目前由你擔任可信任房主。';
      } else {
        seatActions.textContent = '等待房間座位／授權狀態同步。';
      }
    }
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
      setOptions(seatSelect, ['<option value="">請選擇</option>','<option value="無">無</option>', ...view.seats.filter(player => player.id && String(player.id) !== myId).map(player => '<option value="' + esc(player.seat) + '">' + esc(player.seat + '座 ' + player.name) + '</option>')]);
      setOptions(targetSelect, ['<option value="">請選擇</option>', ...beasts.map(beast => '<option value="' + esc(beast.name) + '">' + esc(beast.name) + '</option>')]);
      const gateStatus = UI.byId('museR3GateStatus');
      if (gateStatus) {
        if (!activeR3) {
          gateStatus.textContent = '等待第三回合投票。';
          gateStatus.dataset.blocked = '0';
        } else if (gateStatus.dataset.blocked !== '1') {
          gateStatus.textContent = '請填完六項；正式投票送出時會再次驗證。';
        }
      }
    }
    UI.html('museTerminalBeasts', beasts.length ? beasts.map((beast,index) => '<span>' + (index+1) + '. ' + esc(beast.name || '未命名獸首') + '</span>').join('') : '<span>本輪獸首資料尚未公開</span>');
    const claims = safePublicClaims(view);
    UI.html('museTerminalClaims', claims.length ? claims.map(item => '<li><b>' + esc(item.speaker) + '</b>／' + esc(item.beast) + '：' + esc(item.claim) + '</li>').join('') : '<li>尚無可顯示的公開宣稱</li>');
    const identifications = Array.isArray(view.identifications) ? view.identifications : [];
    UI.html('museTerminalIdentifications', identifications.length
      ? identifications.map(item => '<li><b>' + esc(item.voterName) + '</b> 指認 <b>' + esc(item.targetName) + '</b>（' + esc(item.targetRole) + '）</li>').join('')
      : room.status === 'gameover' ? '<li>本局沒有公開指認紀錄</li>' : '<li>終局結算後公開</li>');
    const results = view.results;
    const margin = results && results.first && results.second
      ? Math.max(0, Number(results.first.votes || 0) - Number(results.second.votes || 0)) : null;
    const score = room.gameOver && Number.isFinite(Number(room.gameOver.totalScore)) ? Number(room.gameOver.totalScore) : null;
    UI.text('museTerminalMargin', margin == null ? '未開票：票數保密' : '公開第一／第二差 ' + margin + ' 票');
    UI.text('museTerminalScore', score == null ? '尚無公開終局分數' : '總分 ' + score + ' 分｜6 分門檻：' + (score >= 6 ? '已達成' : '尚差 ' + (6 - score) + ' 分'));
    const log = me && rd && rd.turnLogs && rd.turnLogs[me.id] || null;
    const handoffRoot = UI.byId('museTerminalHandoff');
    if (handoffRoot) {
      if (room.status === 'playing' && mine && log && log.step === 'c' && Engine && typeof Engine.remainingToAct === 'function') {
        const remaining = Engine.remainingToAct(room) || [];
        handoffRoot.innerHTML = remaining.length
          ? remaining.map(player => '<button type="button" class="btn xs red" data-act="pass" data-arg="' + esc(player.id) + '">交棒給 #' + esc(Number(player.seatIndex) + 1) + ' ' + esc(player.name || '玩家') + '</button>').join('')
          : '<button type="button" class="btn xs red" data-act="pass" data-arg="">全員查驗完畢，進入陳詞</button>';
      } else {
        handoffRoot.textContent = '交棒僅在本人回合步驟 3 可用；此按鈕與個人標記分開。';
      }
    }
    const actions = [];
    if (room.status === 'playing' && mine && log) {
      if (log.step === 'a') actions.push('查驗：選擇尚未查驗獸首');
      else if (log.step === 'b') actions.push('暗技：依角色權限使用或跳過');
      else actions.push('交棒：選擇尚未接棒的下一位玩家');
    } else if (room.status === 'discussion' && mine) actions.push('陳詞：完成公開陳詞或直接過');
    else if (room.status === 'voting') actions.push('投票：提交本人的密封票單');
    else if (room.status === 'person_voting') actions.push('終局：提交本人的密封指認');
    else if (room.status === 'waiting') actions.push('入座：確認暱稱、座位與版本後等待開局');
    else actions.push('目前沒有輪到本人的可操作指令');
    UI.html('museTerminalCommands', actions.map(item => '<li>' + esc(item) + '</li>').join(''));
    const privateFacts = UI.byId('museTerminalPrivateFacts');
    if (privateFacts) {
      const identity = me && me.role ? '你的身分：' + me.role : '目前沒有可顯示的座位身分（觀戰者／尚未入座）。';
      const teammate = me && (me.secretTeammateName || me.knownTeammateName)
        ? '；同伴線索：' + String(me.secretTeammateName || me.knownTeammateName) : '';
      privateFacts.textContent = identity + teammate + '。本機私密筆記僅存於此瀏覽器；不會寫入房間文件。';
    }
    const timelineRoot = UI.byId('museTerminalEvents');
    const timelineActive = document.activeElement && document.activeElement.getAttribute &&
      document.activeElement.getAttribute('data-muse-event-note') !== null;
    if (timelineRoot && !timelineActive) {
      const noteKeyBase = 'gudong:muse-terminal-events:v1:' + String(room.roomId || 'local') + ':' +
        String(room.gameId || 'game') + ':' + myId + ':';
      const timeline = Array.isArray(view.timeline) ? view.timeline : [];
      timelineRoot.innerHTML = timeline.length ? timeline.map(group =>
        '<section class="muse-terminal-event-round"><h4>R' + esc(group.round) + '／公開事件</h4>' +
        (group.events || []).map(item => {
          const noteKey = noteKeyBase + String(group.round) + ':' + String(item.id || '');
          const localSeen = GD.store.get(noteKey + ':seen', item.seen || '無公開內容') || item.seen || '無公開內容';
          const localThought = GD.store.get(noteKey + ':thought', '') || '';
          const localAction = GD.store.get(noteKey + ':action', '') || '';
          const field = (name, label, value, placeholder) =>
            '<label>' + label + '<textarea rows="1" maxlength="500" data-muse-event-note="' + esc(item.id) +
            '" data-muse-event-field="' + name + '" data-muse-event-round="' + esc(group.round) +
            '" placeholder="' + esc(placeholder) + '">' + esc(value) + '</textarea></label>';
          return '<article class="muse-terminal-event-unit" data-event-id="' + esc(item.id) + '">' +
            '<b>' + esc(item.actor || '系統') + '／' + esc(item.action || '事件') + '</b>' +
            field('seen', '看到的', localSeen, '記錄當時實際看到的資訊；只存本機。') +
            field('thought', '我的想法', localThought, '記錄你的推理；只存本機。') +
            field('action', '我的動作', localAction, '記錄你採取或準備採取的動作；只存本機。') +
            '</article>';
        }).join('') + '</section>'
      ).join('') : '<p>尚無公開事件；三輪資料會依房間同步逐步補齊。</p>';
    }
    const note = UI.byId('museTerminalNote');
    if (note && document.activeElement !== note) note.value = GD.store.get('gudong:muse-terminal-note:' + String(room.roomId || 'local') + ':' + String(room.gameId || 'game'), '') || '';
    UI.text('museTerminalMachine', 'MUSE/1 | room=' + String(room.roomId || 'local') + ' | game=' + String(room.gameId || 'none') + ' | round=' + String(rd && rd.roundNum || 0) + ' | phase=' + String(room.status || 'unknown') + ' | frame=' + screen + ' | privacy=local-private-only');
  }
  function bind() {
    const root = UI.byId('museTerminalTop');
    if (!root || root.dataset.bound === '1') return;
    root.dataset.bound = '1';
    // Capture-phase guard is a second line of defence if the shared quick
    // phrase panel is rebuilt after this terminal render.
    if (typeof document.addEventListener === 'function' &&
        document.documentElement.dataset.museQuickGuardBound !== '1') {
      document.documentElement.dataset.museQuickGuardBound = '1';
      document.addEventListener('click', event => {
        if (!document.body.classList.contains('muse-mode')) return;
        const button = event.target && event.target.closest ? event.target.closest('#quick [data-act="quick"]') : null;
        if (!button) return;
        const phrase = String(button.getAttribute('data-arg') || '') + ' ' + String(button.textContent || '');
        const dangerous = /我\s*被\s*偷襲|裸報|危險/i.test(phrase) ||
          /^\s*【[^】]{1,24}】(?:真|假)[，,。！？!?]*\s*$/.test(String(button.getAttribute('data-arg') || ''));
        if (!dangerous) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        button.hidden = true;
        button.disabled = true;
        button.removeAttribute('data-act');
        button.removeAttribute('data-arg');
        button.setAttribute('aria-hidden', 'true');
      }, true);
    }
    root.addEventListener('click', event => {
      const markerButton = event.target && event.target.closest ? event.target.closest('[data-muse-marker-pick]') : null;
      if (markerButton) {
        selectedMarker = markerButton.dataset.museMarkerPick;
        root.querySelectorAll('[data-muse-marker-pick]').forEach(button => {
          button.setAttribute('aria-pressed', button === markerButton ? 'true' : 'false');
        });
        const markerStatus = UI.byId('museTerminalMarkerStatus');
        if (markerStatus) markerStatus.textContent = selectedMarker ? '已選標記：' + selectedMarker + '；請點選上方八座' : '已選清除；請點選要移除標記的座位';
        event.preventDefault();
        return;
      }
      const seatTarget = event.target && event.target.closest ? event.target.closest('[data-muse-seat]') : null;
      if (seatTarget && selectedMarker !== null && document.body.classList.contains('muse-mode')) {
        const latest = Net.room(), viewer = UI.me();
        if (!latest || !viewer) return;
        const key = 'gudong:muse-terminal-markers:v1:' + String(latest.roomId || 'local') + ':' + String(latest.gameId || 'game') + ':' + String(viewer.id || Net.myId || '');
        const marks = GD.store.get(key, {}) || {};
        const playerId = String(seatTarget.dataset.museSeat || '');
        if (!playerId) return;
        if (selectedMarker) marks[playerId] = selectedMarker;
        else delete marks[playerId];
        GD.store.set(key, marks);
        if (lastRenderArgs) render(lastRenderArgs.room, lastRenderArgs.me, lastRenderArgs.rd);
        event.preventDefault();
        return;
      }
      const seatRequest = event.target.closest('[data-muse-seat-request]');
      if (seatRequest) {
        const seatId = String(seatRequest.getAttribute('data-muse-seat-request') || '');
        if (typeof UI.requestMuseSeatTakeover === 'function') {
          UI.requestMuseSeatTakeover(seatId);
        } else {
          // Compatibility fallback for an older board module; the MUSE bridge
          // above is preferred and does not depend on a rendered legacy button.
          const target = Array.from(document.querySelectorAll('.gd-seat-request-btn')).find(button =>
            String(button.getAttribute('data-seat-request-id') || '') === seatId);
          if (target) target.click();
          else UI.toast('座位授權模組尚未就緒；申請未送出，請重新同步房間。', 'warn');
        }
        event.preventDefault();
        return;
      }
      const seatApprove = event.target.closest('[data-muse-seat-approve]');
      const seatReject = event.target.closest('[data-muse-seat-reject]');
      if (seatApprove || seatReject) {
        const control = seatApprove || seatReject;
        const seatId = String(control.getAttribute(seatApprove ? 'data-muse-seat-approve' : 'data-muse-seat-reject') || '');
        const requestId = String(control.getAttribute('data-muse-seat-request-id') || '');
        if (typeof UI.reviewMuseSeatTakeover === 'function') {
          UI.reviewMuseSeatTakeover(!!seatApprove, seatId, requestId);
        } else {
          UI.toast('座位審核模組尚未就緒；未送出批准或拒絕。', 'warn');
        }
        event.preventDefault();
        return;
      }
      const hostClaim = event.target.closest('[data-muse-host-claim]');
      if (hostClaim) {
        const target = Array.from(document.querySelectorAll('[data-act="claim-host"]'))[0];
        if (target) target.click();
        else UI.toast('目前不符合接任資格，或房主授權狀態尚未同步。', 'warn');
        event.preventDefault();
        return;
      }
      const hostAccept = event.target.closest('[data-muse-host-accept]');
      const hostReject = event.target.closest('[data-muse-host-reject]');
      if (hostAccept || hostReject) {
        const selector = hostAccept ? '[data-act="accept-host-transfer"]' : '[data-act="reject-host-transfer"]';
        const target = Array.from(document.querySelectorAll(selector))[0];
        if (target) target.click();
        else UI.toast('接任申請已過期或房主狀態已改變，請重新同步。', 'warn');
        event.preventDefault();
        return;
      }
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
    root.addEventListener('input', event => {
      const field = event.target && event.target.closest ? event.target.closest('[data-muse-event-note]') : null;
      if (!field || !document.body.classList.contains('muse-mode')) return;
      const room = Net.room(), viewer = UI.me();
      if (!room) return;
      const key = 'gudong:muse-terminal-events:v1:' + String(room.roomId || 'local') + ':' +
        String(room.gameId || 'game') + ':' + String(viewer && viewer.id || Net.myId || '') + ':' +
        String(field.getAttribute('data-muse-event-round') || '') + ':' + String(field.getAttribute('data-muse-event-note') || '') +
        ':' + String(field.getAttribute('data-muse-event-field') || 'thought');
      GD.store.set(key, field.value);
    });

    const previewButton = UI.byId('museSpeechPreview');
    const sendButton = UI.byId('museSpeechSend');
    const speechPreview = UI.byId('museSpeechParsePreview');
    const speechModuleReady = () => !!(GD.MuseSpeech &&
      typeof GD.MuseSpeech.previewSpeech === 'function' &&
      typeof GD.MuseSpeech.submitSpeech === 'function');
    const syncSpeechAvailability = () => {
      const ready = speechModuleReady();
      if (previewButton) previewButton.disabled = !ready;
      if (sendButton) sendButton.disabled = !ready;
      if (!ready && speechPreview) speechPreview.textContent = 'MUSE 陳詞模組尚未載入；解析與送出均已停用，不會改走人類草稿流程。';
    };
    syncSpeechAvailability();
    GD.MuseTerminalSpeechReady = syncSpeechAvailability;

    if (previewButton) previewButton.addEventListener('click', () => {
      if (!speechModuleReady()) {
        syncSpeechAvailability();
        return;
      }
      const result = GD.MuseSpeech.previewSpeech();
      const blockers = (result && result.blockers || []).join('、') || '無';
      const warnings = (result && result.warnings || []).join('、') || '無';
      if (speechPreview) speechPreview.textContent = [
        '解析結果：' + (result && result.ok ? '可進入正式送出檢查' : '硬性阻擋'),
        '公開陳詞（三格）：' + String(result && result.publicText || '（空白）'),
        '阻擋：' + blockers,
        '提醒：' + warnings
      ].join('\\n');
    });

    if (sendButton) sendButton.addEventListener('click', () => {
      if (!speechModuleReady()) {
        syncSpeechAvailability();
        return;
      }
      // Direct MUSE module invocation. Never touch #draft or click the human send button.
      GD.MuseSpeech.submitSpeech(sendButton);
    });
  }
  UI.renderMuseTopTerminal = (room, me, rd) => { bind(); render(room, me, rd); };
})(window.GD);
