/* ============================================================================
 * ui/board.js — 牌桌渲染（修正偷襲即時暴雷漏洞、第一名獸首封存顯示、原生捕獲踢人按鈕、人工 Bot 接管與觀戰座標修復）
 * ========================================================================== */
(function (GD) {
  'use strict';
  const { U, UI, Net, Engine, Rules } = GD;
  // Module-scope config binding used by board rendering and identity peek.
  const C = GD.CONFIG;
  const S = UI.state;
  const seatTakenFlashTimers = new Map();
  const seatRequestCooldowns = new Map();
  const seatRequestInFlight = new Set();
  const pendingSeatApplications = new Map();
  const seatActivationInFlight = new Set();
  const seatDecisionTimers = new Map();
  const seenHostTransferDecisions = new Set();
  const seatApplicationKey = roomId => `gudong:seat-application:v1:${String(roomId || '')}:${String(Net.localPlayerId ? Net.localPlayerId() : Net.myId || '')}`;
  const seatDecisionKey = roomId => `gudong:seat-decision:v1:${String(roomId || '')}:${String(Net.localPlayerId ? Net.localPlayerId() : Net.myId || '')}`;
  function saveSeatDecision(roomId, notice) {
    GD.store.set(seatDecisionKey(roomId), { roomId: String(roomId), ...notice, updatedAt: Date.now() });
  }
  function renderSeatDecision(roomId) {
    const notice = GD.store.get(seatDecisionKey(roomId), null);
    if (!notice || String(notice.roomId || '') !== String(roomId)) return '';
    const remaining = Math.max(0, Number(notice.retryAfterAt || 0) - Date.now());
    if (remaining > 0 && !seatDecisionTimers.has(String(roomId))) {
      const timer = setTimeout(() => {
        seatDecisionTimers.delete(String(roomId));
        UI.render();
      }, 1000);
      seatDecisionTimers.set(String(roomId), timer);
    }
    const cooldown = notice.status === 'rejected'
      ? (remaining > 0 ? `・冷卻剩餘 ${Math.ceil(remaining / 1000)} 秒` : '・冷卻已結束，可重新申請')
      : '';
    return ` <span class="xs seat-decision-notice" style="display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px;white-space:normal;color:${notice.status === 'rejected' ? '#b91c1c' : '#166534'};font-weight:800">${U.esc(notice.message || '')}${cooldown}<button type="button" class="btn" data-act="dismiss-seat-decision" data-arg="${U.esc(roomId)}" style="padding:1px 6px;font-size:10px">知道了</button></span>`;
  }

  const PHASE = {
    waiting: '等待掌眼人入座（滿 8 人發牌）',
    playing: '🔍 獸首查驗與暗技階段',
    discussion: '🗣️ 順時針陳詞（尾家左手邊先發言）',
    voting: '🗳️ 鑑寶籌碼投票（沒投完的票累積到下輪）',
    person_voting: '🎯 終局鑑人指認',
    gameover: '🏆 終局揭曉與對局覆盤'
  };

  const CHAIN_PERSONAL_MARKERS = ['⭕', '❌', '❓', '老', '藥', '鄭', '許', '方', '姬', '木', '黃', '壞', '好'];
  // 以同一局的全部三輪為範圍；24 個是原先使用者體感約 8 個的三倍。
  const MAX_CHAIN_PERSONAL_MARKS = 24;
  const chainMarkKey = (room, ownerId) => `gudong:chain-personal-marks:v1:${String(room.gameId || room.roomId || 'local')}:${String(ownerId || 'local')}`;
  const chainMarkSlot = (roundIndex, playerId) => `${roundIndex}|${playerId}`;

  function countChainMarks(marks) {
    return Object.values(marks || {}).reduce((total, values) => total +
      (Array.isArray(values) ? values.filter(x => CHAIN_PERSONAL_MARKERS.includes(x)).length : 0), 0);
  }

  function saveChainMark(key, roundIndex, playerId, marker, remove = false) {
    if (!CHAIN_PERSONAL_MARKERS.includes(marker) || !playerId || !Number.isInteger(Number(roundIndex)))
      return { ok: false, reason: 'invalid', count: 0 };
    // Personal-only UI storage: never attach this object to room, Net.act, or Firestore data.
    const marks = GD.store.get(key, {}) || {};
    const slot = chainMarkSlot(Number(roundIndex), playerId);
    const values = Array.isArray(marks[slot]) ? [...new Set(marks[slot].filter(x => CHAIN_PERSONAL_MARKERS.includes(x)))] : [];
    const exists = values.includes(marker);
    if (remove) marks[slot] = values.filter(x => x !== marker);
    else if (!exists && countChainMarks(marks) >= MAX_CHAIN_PERSONAL_MARKS) {
      return { ok: false, reason: 'limit', count: countChainMarks(marks) };
    } else if (!exists) marks[slot] = [...values, marker];
    if (!marks[slot].length) delete marks[slot];
    const count = countChainMarks(marks);
    const persisted = GD.store.set(key, marks);
    return { ok: true, count, persisted };
  }

  function bindChainMarkerEvents(container) {
    if (!container || container.dataset.chainMarkerEventsBound === '1') return;
    container.dataset.chainMarkerEventsBound = '1';

    container.addEventListener('click', e => {
      const remove = e.target.closest && e.target.closest('[data-chain-marker-remove]');
      if (remove) {
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        const room = Net.room(), me = UI.me();
        if (!room) return;
        const ownerId = me ? me.id : (Net.myId || 'local');
        saveChainMark(chainMarkKey(room, ownerId), remove.dataset.roundIndex, remove.dataset.playerId, remove.dataset.chainMarkerRemove, true);
        S.chainMarkerNotice = '';
        UI.render();
        return;
      }
      const picker = e.target.closest && e.target.closest('[data-chain-marker-pick]');
      if (picker) {
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        const marker = picker.dataset.chainMarkerPick;
        S.chainMarkerSelected = !marker || S.chainMarkerSelected === marker ? null : marker;
        UI.render();
        return;
      }
      const target = e.target.closest && e.target.closest('[data-chain-marker-target]');
      if (target && S.chainMarkerSelected) {
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        const room = Net.room(), me = UI.me();
        if (!room) return;
        const ownerId = me ? me.id : (Net.myId || 'local');
        const saved = saveChainMark(chainMarkKey(room, ownerId), target.dataset.roundIndex, target.dataset.playerId, S.chainMarkerSelected, false);
        S.chainMarkerNotice = saved.reason === 'limit' ? `已達 ${MAX_CHAIN_PERSONAL_MARKS} 個上限，點擊已放置的標記刪除後即可繼續。` : '';
        UI.render();
      }
    }, true);

    container.addEventListener('dragstart', e => {
      const picker = e.target.closest && e.target.closest('[data-chain-marker-pick]');
      if (!picker || !e.dataTransfer) return;
      const marker = picker.dataset.chainMarkerPick;
      if (!CHAIN_PERSONAL_MARKERS.includes(marker)) return;
      e.dataTransfer.setData('text/plain', marker);
      e.dataTransfer.effectAllowed = 'copy';
    });
    container.addEventListener('dragover', e => {
      const target = e.target.closest && e.target.closest('[data-chain-marker-target]');
      if (target && e.dataTransfer) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
    });
    container.addEventListener('drop', e => {
      const target = e.target.closest && e.target.closest('[data-chain-marker-target]');
      if (!target || !e.dataTransfer) return;
      const marker = e.dataTransfer.getData('text/plain');
      if (!CHAIN_PERSONAL_MARKERS.includes(marker)) return;
      e.preventDefault(); e.stopPropagation();
      const room = Net.room(), me = UI.me();
      if (!room) return;
      const ownerId = me ? me.id : (Net.myId || 'local');
      const saved = saveChainMark(chainMarkKey(room, ownerId), target.dataset.roundIndex, target.dataset.playerId, marker, false);
      S.chainMarkerNotice = saved.reason === 'limit' ? `已達 ${MAX_CHAIN_PERSONAL_MARKS} 個上限，點擊已放置的標記刪除後即可繼續。` : '';
      UI.render();
    });
  }

  function strokeOf(ch) {
    if (!ch) return 0;
    const mini = {'彥':9,'凡':3,'大':3,'鈞':12,'哥':10,'皓':12,'柚':9,'子':3,'修':10,'宏':7,'特':10,'朗':10,'普':12,'孫':10,'終':11,'山':3,'習':11,'近':7,'平':5,'馬':10,'陰':10,'久':3,'金':8,'正':5,'恩':10,'甄':14,'雪':11,'浮':10,'藥':18,'不':4,'然':12,'許':11,'願':19,'姬':10,'雲':12,'黃':12,'煙':13,'木':4,'戶':4,'加':5,'奈':8};
    if (mini[ch]) return mini[ch];
    if (/[\u4e00-\u9fa5]/.test(ch)) return 10 + (ch.charCodeAt(0) % 15);
    return 1;
  }

  function rankedCharsOf(p) {
    if (!p || !p.name) return ['？'];
    const s = String(p.name).trim();
    const zh = [...s.matchAll(/[\u4e00-\u9fa5]/g)].map((m, idx) => ({ ch: m[0], strokes: strokeOf(m[0]), idx }));
    if (zh.length > 0) {
      zh.sort((a, b) => (b.strokes - a.strokes) || (a.idx - b.idx));
      const unique = [];
      zh.forEach(x => { if (!unique.includes(x.ch)) unique.push(x.ch); });
      return unique;
    }
    const alnum = [...s.replace(/\s+/g, '')].map(c => c.toUpperCase());
    return alnum.length ? alnum : ['？'];
  }

  function buildPlayerCharMap(room) {
    const map = {}, rankedByPid = {}, topCharCounts = {};
    if (!room || !room.players) return map;
    const players = U.seated(room);

    players.forEach(p => {
      const r = rankedCharsOf(p);
      rankedByPid[p.id] = r;
      topCharCounts[r[0]] = (topCharCounts[r[0]] || 0) + 1;
    });

    const usedChars = new Set();
    players.forEach(p => {
      const r = rankedByPid[p.id];
      if (topCharCounts[r[0]] === 1) { map[p.id] = r[0]; usedChars.add(r[0]); }
    });

    players.forEach(p => {
      if (map[p.id]) return;
      const r = rankedByPid[p.id];
      if (r.length >= 2 && !usedChars.has(r[1])) { map[p.id] = r[1]; usedChars.add(r[1]); }
      else { const pick = r.find(c => !usedChars.has(c)) || r[1] || r[0]; map[p.id] = pick; usedChars.add(pick); }
    });
    return map;
  }

  function formatSkillTag(l, room) {
    if (!l) return '';
    if (l.fangTargetId) {
      const t = U.byId(room, l.fangTargetId);
      const tName = t ? t.name.slice(0, 3) : '';
      const thumb = l.fangCamp === 'good' ? '👍' : '👎';
      return `🔍${tName}${thumb}`;
    }
    return String(l.skillTag || '').replace(/^🔍驗/, '🔍');
  }

  UI.me = () => { const r = Net.room(); return r ? (U.byId(r, Net.myId) || null) : null; };

  UI.showBoard = () => { UI.show('home', false); UI.show('board', true); S.lastGame = null; UI.render(); if (typeof UI.syncMuseDrawerButton === 'function') UI.syncMuseDrawerButton(); };
  UI.showHome = () => {
    // Returning to the lobby always restores the human interface. MUSE is a board-only
    // presentation mode; its persisted preference must never hide the human lobby.
    document.body.classList.remove('muse-mode', 'muse-private-open');
    const featureGuide = UI.byId('museFeatureGuide'); if (featureGuide) featureGuide.hidden = true;
    if (document.documentElement.dataset.humanTitle) document.title = document.documentElement.dataset.humanTitle;
    const museDrawerButton = UI.byId('museConsoleToggle'); if (museDrawerButton) museDrawerButton.hidden = true;
    const museGalleryToggle = UI.byId('museGalleryToggle'); if (museGalleryToggle) museGalleryToggle.remove();
    const museDrawer = UI.byId('museConsole'); if (museDrawer) museDrawer.hidden = true;
    const musePlayer = UI.byId('gdFloatPlayer'), musePlayerBody = UI.byId('gdFloatBody'), musePlayerMin = UI.byId('bgmMinBtn');
    if (musePlayer && musePlayer.dataset.museCollapsedByMode === '1' && musePlayerBody && musePlayerMin) { musePlayerBody.style.display = 'flex'; musePlayerMin.textContent = '−'; musePlayer.style.width = '270px'; musePlayer.style.top = musePlayer.dataset.musePrevTop || '50%'; musePlayer.style.bottom = musePlayer.dataset.musePrevBottom || ''; musePlayer.style.transform = musePlayer.dataset.musePrevTransform || 'translateY(-50%)'; musePlayer.style.left = musePlayer.dataset.musePrevLeft || '14px'; delete musePlayer.dataset.museCollapsedByMode; delete musePlayer.dataset.musePrevTop; delete musePlayer.dataset.musePrevBottom; delete musePlayer.dataset.musePrevTransform; delete musePlayer.dataset.musePrevLeft; }
    GD.store.set('gudong:muse-mode:v1', false);
    const museButton = UI.byId('btnMuseMode');
    if (museButton) {
      museButton.textContent = '我是 MUSE';
      museButton.setAttribute('aria-pressed', 'false');
    }
    UI.show('board', false);
    UI.show('home', true);
    UI.initHome();
  };
  UI.on('home', () => { GD.Voice.abort(); Net.leave(); UI.showHome(); });
  GD.bus.on('session-superseded', event => {
    UI.toast('此分頁已被較新的登入工作階段取代，正在切換唯讀觀戰。', 'warn');
  });
  GD.bus.on('session-spectator-ready', event => {
    UI.toast('觀戰中：已確認觀戰登記與房間同步。', 'info');
    UI.render();
  });
  GD.bus.on('session-spectator-failed', event => {
    UI.toast(`觀戰切換失敗（${event && event.diagnosticCode || 'SPECTATOR_FAILED'}）：${event && event.message || '請重試。'}`, 'warn');
  });
  GD.bus.on('closed', () => { UI.toast('此房間已被關閉', 'warn'); Net.leave(); UI.showHome(); });
  UI.on('tab', t => {
    S.tab = t; UI.byId('board').dataset.tab = t;
    UI.$$('.mtabs .btn').forEach(b => b.classList.toggle('red', b.dataset.arg === t));
  });
  let mobileActionFocusKey = '';
  UI.on('peek', () => { S.peek = !S.peek; UI.render(); });
  UI.on('shift', async d => {
    const museMode = document.body.classList.contains('muse-mode');
    const delta = museMode ? (Number(d) >= 0 ? 2 : -2) : +d;
    const moved = await Net.act(r => Engine.shiftSeat(r, Net.myId, delta));
    if (museMode && !moved) UI.toast('目前無法移至非相鄰座位，請確認空位與房間狀態。', 'warn');
  });
  UI.on('color', id => Net.act(r => Engine.setColor(r, Net.myId, id)));

  // 獸首前的籌碼堆：一票一枚，票越多疊越高（高度被壓縮在固定範圍內，票數太多時每枚變薄）。
  const CHIP_DX = [-1.5, 1, -0.5, 1.5, 0];
  function chipStackHtml(list) {
    const n = list.length;
    if (!n) return '';
    const step = Math.max(2, Math.min(5, 56 / n));
    const toks = list.map((c, i) => {
      const col = U.colorOf(c);
      return `<i class="tok" style="--i:${i};--c:${col.hex};--dx:${CHIP_DX[i % 5]}px" data-c="${col.hex}" data-voter="${U.esc(c.voterId)}"></i>`;
    }).join('');
    return `<span class="chip-stack" aria-hidden="true" style="--n:${n};--step:${step.toFixed(2)}px">${toks}<em class="chip-count">${n}</em></span>`;
  }
  const clampRound = (i, room) => U.clamp(i, 0, Math.max(0, room.rounds.length - 1));
  const pickRound = (which, view) => {
    const room = Net.room(); if (!room) return;
    if (!S.pager) S.pager = GD.RoundPager.create();
    GD.RoundPager.pick(S.pager, which, clampRound(view, room));
    return S.pager[which].view;
  };
  UI.on('vround', i => { S.voteRound = pickRound('vote', +i); renderVotes(Net.room()); });
  UI.on('vroundStep', d => { S.voteRound = pickRound('vote', S.voteRound + +d); renderVotes(Net.room()); });
  UI.on('sround', i => { S.speechRound = pickRound('speech', +i); renderSpeeches(Net.room()); });
  UI.on('sroundStep', d => { S.speechRound = pickRound('speech', S.speechRound + +d); renderSpeeches(Net.room()); });

  UI.on('seat', pid => {
    const room = Net.room(), me = UI.me(); if (!room || !me) return;
    const p = U.byId(room, pid); if (!p) return;
    if (room.status === 'playing' && room.currentTurnPlayerId === me.id && Engine.log(room, me.id).step === 'c' && !U.curRound(room).passOrder.includes(pid)) {
      return Net.act(r => Engine.pass(r, me.id, pid));
    }
    if (UI.insertDraft) UI.insertDraft(U.tag(p));
  });

  UI.on('retry-settlement', async phase => {
    const result = await Net.retryVoteSettlement(phase);
    if (!result || !result.ok) { UI.toast(result && result.reason || '保底結算尚未完成。', 'warn'); return; }
    UI.toast(result.alreadyDone ? '這個階段已經完成結算。' : '已重新啟動可信封票與結算流程，請稍候同步。', 'ok');
  });

  UI.on('claim-host', async () => {
    const room = Net.room(), me = UI.me();
    if (!room || Net.mode() !== 'online' || !me || typeof me.seatIndex !== 'number' ||
        (GD.RoomSecurity && GD.RoomSecurity.isCoordinator(room))) return;
    if (!(await UI.confirm('送出接任房主申請？目前可信任房主在線時，必須由原房主確認；原房主逾時離線時，才會依 Worker 的逾時規則嘗試接管。'))) {
      UI.toast('已取消，接任申請未送出。');
      return;
    }
    try {
      await GD.RoomSecurity.claimAuthority(room);
      UI.toast('已送出接任申請，等待目前可信任房主確認。', 'ok');
    } catch (error) {
      UI.toast('接任申請失敗：' + String(error && error.message || error), 'warn');
    }
  });

  UI.on('accept-host-transfer', async () => {
    const room = Net.room();
    const request = room && room.hostTransferRequest;
    const target = request && (room.players || []).find(player =>
      player && !player.isBot && String(player.id || '') === String(request.playerId || '') &&
      String(player.authUid || '') === String(request.authUid || '')
    );
    if (!room || !target || !GD.RoomSecurity ||
        !GD.RoomSecurity.isCoordinator(room)) return;
    if (!(await UI.confirm('確定將可信任房主與電腦玩家協調權移交給「' + String(target.name || '玩家') + '」？'))) {
      UI.toast('已取消，房主權限尚未移交。');
      return;
    }
    try {
      await GD.RoomSecurity.acceptAuthorityTransfer(room);
      UI.toast('房主權限已完成移交。', 'ok');
    } catch (error) {
      UI.toast('房主移交失敗：' + String(error && error.message || error), 'warn');
    }
  });

  UI.on('reject-host-transfer', async () => {
    const room = Net.room();
    const request = room && room.hostTransferRequest;
    if (!room || !request || !GD.RoomSecurity ||
        !GD.RoomSecurity.isCoordinator(room)) return;
    if (!(await UI.confirm('確定拒絕這位玩家的房主接任申請？對方之後可以重新申請。'))) {
      UI.toast('已取消，接任申請仍保留。');
      return;
    }
    try {
      await GD.RoomSecurity.rejectAuthorityTransfer(room);
      UI.toast('已拒絕房主接任申請。', 'ok');
    } catch (error) {
      UI.toast('拒絕接任申請失敗：' + String(error && error.message || error), 'warn');
    }
  });

  GD.bus.on('room', updatedRoom => {
    const decision = updatedRoom && updatedRoom.hostTransferDecision;
    if (!decision || !decision.requestId || String(decision.playerId || '') !== String(Net.myId || '')) return;
    const key = String(updatedRoom.roomId || '') + '|' + String(decision.requestId);
    if (seenHostTransferDecisions.has(key)) return;
    seenHostTransferDecisions.add(key);
    if (decision.status === 'rejected') UI.toast('房主已拒絕你的接任申請。', 'warn');
    else if (decision.status === 'approved') UI.toast('房主已同意接任，正在同步可信授權。', 'ok');
  });

  async function handleKickAction(targetId) {
    const room = Net.room();
    if (!room) return;
    if (Net.mode() === 'online' &&
        (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(room) ||
         String(room.hostId || '') !== String(Net.myId || ''))) {
      UI.toast('房主權限正在同步，管理功能暫時無法使用，請稍後再試。', 'warn');
      return;
    }
    const inRoomTarget = U.byId(room, targetId);
    const backupTarget = !inRoomTarget && Array.isArray(room.seatBackup)
      ? room.seatBackup.find(player => player && String(player.id || '') === String(targetId)) : null;
    const target = inRoomTarget || backupTarget;
    if (!target) {
      UI.toast('這位玩家已不在目前房間名單，且沒有可復原的完整座位快照。', 'warn');
      return;
    }
    const missingFromRoster = !inRoomTarget;
    const targetName = String(target.name || '玩家');
    const waitingRemoval = room.status === 'waiting' || room.status === 'gameover';
    if (missingFromRoster && (waitingRemoval || Net.mode() !== 'online')) {
      UI.toast('只有進行中的線上對局可以從安全快照修復遺失座位。', 'warn');
      return;
    }
    const msg = missingFromRoster && target.seatStatus === 'vacant'
      ? `偵測到【${targetName}】的空位資料遺失。是否從安全快照還原原顏色與空位入口？`
      : missingFromRoster
        ? `偵測到【${targetName}】的座位資料遺失。是否從最後完整快照還原並釋出為空位，等待真人接手？`
        : waitingRemoval
          ? `確定要將【${targetName}】踢出座位嗎？`
          : `確定將【${targetName}】的座位釋出為空位嗎？原有遊戲資料會保留，並等待真人接手。`;
    if (!(await UI.confirm(msg))) return;

    try {
      if (!waitingRemoval && Net.mode() === 'online') {
        if (!GD.RoomSecurity || typeof GD.RoomSecurity.releaseSeat !== 'function') {
          throw new Error('座位釋出 API 尚未載入。');
        }
        await GD.RoomSecurity.releaseSeat(room, targetId);
        UI.toast(`已將【${targetName}】釋出為空位；等待真人申請並由房主審核。`, 'ok');
        return;
      }
      const ok = await Net.act(r => {
        // Re-check the trusted coordinator against the transaction's latest
        // room snapshot; a stale local host label must not authorize a kick.
        if (Net.mode() === 'online' &&
            (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(r))) return false;
        if (!U.byId(r, targetId)) return false;
        if (!Engine.kickPlayer(r, Net.myId, targetId)) return false;

        // Do not report success unless the transaction draft shows the exact
        // requested postcondition: removal in waiting/gameover, or Bot takeover
        // linked to the kicked human during an active game.
        if (r.status === 'waiting' || r.status === 'gameover') {
          return !(r.players || []).some(player => String(player && player.id || '') === String(targetId));
        }
        return false;
      });

      if (!ok) {
        UI.toast(`踢除【${targetName}】未完成：房間狀態可能已改變，或目前帳號已不具備房主權限。請重新整理後再試。`, 'warn');
        return;
      }
      if (GD.Driver) {
        GD.Driver.reset();
        GD.Driver.schedule();
      }
      UI.toast(`已將【${targetName}】踢出座位。`, 'ok');
    } catch (error) {
      UI.toast(`房主踢人失敗：${String(error && error.message || error || '未知錯誤')}`, 'warn');
    }
  }

  UI.on('kick', (targetId, el, e) => {
    if (e) e.stopPropagation();
    handleKickAction(targetId);
  });

  document.addEventListener('click', e => {
    const kBtn = e.target && e.target.closest && e.target.closest('.gd-kick-btn');
    if (!kBtn) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const targetId = kBtn.getAttribute('data-kick-id');
    if (targetId) handleKickAction(targetId);
  }, true);

  async function handleSeatRequest(seatId) {
    const room = Net.room();
    if (!room) { UI.toast('房間資料已失效，請重新整理後再申請。', 'warn'); return; }
    if (!GD.RoomSecurity || !GD.RoomSecurity.requestSeatTakeover) {
      UI.toast('房間授權模組尚未載入，申請未送出。請重新整理後再試。', 'warn'); return;
    }
    const requestKey = String(room.roomId || '') + ':' + String(seatId || '');
    if (seatRequestInFlight.has(requestKey)) return;
    if (!(await UI.confirm('確定要申請這個空位嗎？送出後將等待房主審核。'))) return;
    seatRequestInFlight.add(requestKey);
    try {
      const result = await GD.RoomSecurity.requestSeatTakeover(room, seatId);
      if (!result || result.status !== 'pending' || !result.requestId || !result.playerId) {
        throw new Error('伺服器未確認收到申請，請重新整理後查看空位狀態。');
      }
      const application = {
        roomId: String(room.roomId), playerId: String(result.playerId),
        requestId: String(result.requestId), state: 'pending'
      };
      if (document.body.classList.contains('muse-mode')) application.muse = true;
      pendingSeatApplications.set(String(room.roomId) + '|' + String(result.playerId), application);
      GD.store.set(seatApplicationKey(room.roomId), application);
      saveSeatDecision(room.roomId, { status: 'pending', playerId: String(result.playerId),
        message: '接手申請已送出，等待房主審核。', retryAfterAt: 0 });
      UI.render();
      UI.toast('已送出接手申請，等待房主審核。', 'ok');
    } catch (error) {
      const retryAfterMs = Math.max(0, Number(error && error.retryAfterMs) || 0);
      const seconds = retryAfterMs > 0 ? Math.ceil(retryAfterMs / 1000) : 0;
      if (retryAfterMs > 0) {
        seatRequestCooldowns.set(String(Net.myId || ''), Date.now() + retryAfterMs);
        UI.render();
      }
      UI.toast(seconds ? `請等待 ${seconds} 秒後再申請。` :
        '接手申請未送出：' + String(error && error.message || '未知錯誤'), 'warn');
    } finally {
      seatRequestInFlight.delete(requestKey);
    }
  }

  // MUSE terminal bridge: invoke the same trusted takeover flow directly,
  // without depending on the legacy seat button being present in the DOM.
  UI.requestMuseSeatTakeover = seatId => {
    if (!document.body.classList.contains('muse-mode')) {
      UI.toast('MUSE 座位申請只能在 MUSE 模式使用。', 'warn');
      return;
    }
    return handleSeatRequest(String(seatId || ''));
  };

  UI.reviewMuseSeatTakeover = (approve, seatId, requestId) => {
    if (!document.body.classList.contains('muse-mode')) {
      UI.toast('MUSE 座位審核只能在 MUSE 模式使用。', 'warn');
      return;
    }
    return handleSeatReview(!!approve, String(seatId || ''), String(requestId || ''));
  };

  // The requester receives the result from the shared room snapshot,
  // even when another player is the one pressing Approve/Reject.
  GD.bus.on('room', updatedRoom => {
    if (!updatedRoom || !updatedRoom.roomId) return;
    const persistedApplication = GD.store.get(seatApplicationKey(updatedRoom.roomId), null);
    if (persistedApplication && persistedApplication.state === 'pending' &&
        String(persistedApplication.roomId || '') === String(updatedRoom.roomId)) {
      pendingSeatApplications.set(String(updatedRoom.roomId) + '|' + String(persistedApplication.playerId || ''), persistedApplication);
    }
    for (const [key, application] of pendingSeatApplications) {
      if (application.roomId !== String(updatedRoom.roomId) || application.state !== 'pending') continue;
      const approvedSeat = (updatedRoom.players || []).find(player =>
        player && !player.isBot && player.seatStatus !== 'vacant' &&
        String(player.id || '') === application.playerId);
      if (approvedSeat) {
        if (application.muse === true) {
          const activationKey = String(updatedRoom.roomId) + '|' + String(application.playerId || '');
          if (seatActivationInFlight.has(activationKey)) continue;
          seatActivationInFlight.add(activationKey);
          application.state = 'activating';
          void (async () => {
            const previousId = String(Net.myId || '');
            try {
              if (typeof Net.setMyId !== 'function' ||
                  !GD.RoomSecurity || typeof GD.RoomSecurity.afterJoin !== 'function') {
                throw new Error('MUSE 座位授權同步模組尚未就緒。');
              }
              // The Worker has atomically replaced the vacant seat and created
              // the applicant UID binding. Switch this tab from observer ID to
              // that server-issued player ID, then run the same server-backed
              // Seat/UID verification used by a normal human join.
              Net.setMyId(application.playerId);
              await GD.RoomSecurity.afterJoin(updatedRoom);
              application.state = 'approved';
              pendingSeatApplications.delete(key);
              GD.store.remove(seatApplicationKey(updatedRoom.roomId));
              saveSeatDecision(updatedRoom.roomId, { status: 'approved', playerId: application.playerId,
                message: '房主已批准你的接手申請，真人座位與 Firebase 授權均已確認。', retryAfterAt: 0 });
              UI.render();
              UI.toast('房主已批准；已取得真人座位並完成 Firebase 授權。', 'ok');
            } catch (error) {
              Net.setMyId(previousId);
              application.state = 'pending';
              console.error('[muse-seat-takeover] approved seat authorization failed', error);
              UI.toast('房主已批准，但真人座位授權同步尚未完成；請重新整理房間，不要再次申請。', 'warn');
            } finally {
              seatActivationInFlight.delete(activationKey);
            }
          })();
          continue;
        }
        // Preserve the existing human-mode notification path byte-for-byte.
        application.state = 'approved';
        pendingSeatApplications.delete(key);
        GD.store.remove(seatApplicationKey(updatedRoom.roomId));
        saveSeatDecision(updatedRoom.roomId, { status: 'approved', playerId: application.playerId,
          message: '房主已批准你的接手申請，已取得座位。', retryAfterAt: 0 });
        UI.render();
        UI.toast('房主已批准你的接手申請，已取得座位。', 'ok');
        continue;
      }
      const durableDecision = (updatedRoom.seatTakeoverDecisions || {})[application.playerId];
      const retryAfter = Number(durableDecision && durableDecision.retryAfterAt ||
        (updatedRoom.seatTakeoverCooldowns || {})[application.playerId] || 0);
      if (durableDecision && durableDecision.status === 'rejected' &&
          String(durableDecision.requestId || '') === String(application.requestId || '')) {
        application.state = 'rejected';
        pendingSeatApplications.delete(key);
        GD.store.remove(seatApplicationKey(updatedRoom.roomId));
        const remaining = Math.max(0, retryAfter - Date.now());
        if (retryAfter > Date.now()) seatRequestCooldowns.set(String(Net.myId || ''), retryAfter);
        saveSeatDecision(updatedRoom.roomId, { status: 'rejected', playerId: application.playerId,
          message: '房主已拒絕你的接手申請。', retryAfterAt: retryAfter });
        UI.render();
        UI.toast(remaining > 0
          ? '房主已拒絕申請，冷卻剩餘 ' + Math.ceil(remaining / 1000) + ' 秒。'
          : '房主已拒絕申請；冷卻已結束，可以重新申請。', 'warn');
        continue;
      }
      if (retryAfter > Date.now()) {
        seatRequestCooldowns.set(String(Net.myId || ''), retryAfter);
        UI.render();
      }
    }
  });

  UI.on('dismiss-seat-decision', roomId => {
    if (String(roomId || '') !== String((Net.room() || {}).roomId || '')) return;
    const key = seatDecisionKey(roomId);
    GD.store.remove(key);
    const timer = seatDecisionTimers.get(String(roomId));
    if (timer) clearTimeout(timer);
    seatDecisionTimers.delete(String(roomId));
    UI.render();
  });

  async function handleSeatReview(approve, seatId, requestId) {
    const room = Net.room();
    if (!room || !GD.RoomSecurity) return;
    try {
      if (approve) await GD.RoomSecurity.approveSeatTakeover(room, seatId, requestId);
      else await GD.RoomSecurity.rejectSeatTakeover(room, seatId, requestId);
      UI.toast(approve ? '已同意接手申請。' : '已拒絕申請；該申請者 30 秒內不能再次申請。', 'ok');
    } catch (error) {
      UI.toast('處理接手申請失敗：' + String(error && error.message || error), 'warn');
    }
  }

  document.addEventListener('click', e => {
    const request = e.target && e.target.closest && e.target.closest('.gd-seat-request-btn');
    if (request) {
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      handleSeatRequest(request.getAttribute('data-seat-request-id'));
      return;
    }
    const approve = e.target && e.target.closest && e.target.closest('.gd-seat-approve-btn');
    const reject = e.target && e.target.closest && e.target.closest('.gd-seat-reject-btn');
    const control = approve || reject;
    if (!control) return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    handleSeatReview(!!approve, control.getAttribute('data-seat-id'), control.getAttribute('data-request-id'));
  }, true);

  UI.render = function () {
    const room = Net.room();
    if (!room || UI.byId('board').hidden) return;
    UI.byId('board').dataset.status = room.status || '';
    const me = UI.me(), rd = room.rounds[room.currentRoundIdx];

    // Bring the table forward once when a new action becomes available to this player.
    // Do not steal focus again while they browse another panel during the same action.
    const isSeated = me && typeof me.seatIndex === 'number';
    let actionKey = '';
    if (isSeated && room.status === 'playing' && room.currentTurnPlayerId === me.id) {
      const log = rd && rd.turnLogs && rd.turnLogs[me.id];
      actionKey = `turn:${room.gameId}:${room.currentRoundIdx}:${me.id}:${log && log.step || 'a'}`;
    } else if (isSeated && room.status === 'discussion' && room.currentSpeakerId === me.id) {
      actionKey = `speech:${room.gameId}:${room.currentRoundIdx}:${me.id}`;
    } else if (isSeated && room.status === 'voting' && !(rd && rd.votes && rd.votes[me.id] !== undefined) && !(typeof Net.ownVoteStatus === 'function' && Net.ownVoteStatus(room, 'beast') === 'submitted')) {
      actionKey = `vote:${room.gameId}:${room.currentRoundIdx}:${me.id}`;
    } else if (isSeated && room.status === 'person_voting' && !(room.personVotes && room.personVotes[me.id] !== undefined) && !(typeof Net.ownVoteStatus === 'function' && Net.ownVoteStatus(room, 'person') === 'submitted')) {
      actionKey = `person:${room.gameId}:${me.id}`;
    }
    if (actionKey && actionKey !== mobileActionFocusKey) {
      mobileActionFocusKey = actionKey;
      if (window.matchMedia('(max-width: 520px)').matches) {
        S.tab = 'table';
        UI.byId('board').dataset.tab = 'table';
        UI.$$('.mtabs .btn').forEach(button => button.classList.toggle('red', button.dataset.arg === 'table'));
      }
    } else if (!actionKey) {
      mobileActionFocusKey = '';
    }
    
    // ★ 關鍵防呆：判斷目前使用者是否在座位上（排除已轉觀戰的幽靈狀態）
    const isPlayer = me && typeof me.seatIndex === 'number';
    const ownBeastVotePending = !!(isPlayer && room.status === 'voting' &&
      !(rd && rd.votes && rd.votes[me.id] !== undefined) &&
      !(typeof Net.ownVoteStatus === 'function' && Net.ownVoteStatus(room, 'beast') === 'submitted'));
    const ownPersonVotePending = !!(isPlayer && room.status === 'person_voting' &&
      !(room.personVotes && room.personVotes[me.id] !== undefined) &&
      !(typeof Net.ownVoteStatus === 'function' && Net.ownVoteStatus(room, 'person') === 'submitted'));
    const isMyTurn = !!(isPlayer && (
      (room.status === 'playing' && String(room.currentTurnPlayerId || '') === String(me.id || '')) ||
      (room.status === 'discussion' && String(room.currentSpeakerId || '') === String(me.id || '')) ||
      ownBeastVotePending || ownPersonVotePending
    ));
    UI.byId('board').dataset.myTurn = isMyTurn ? '1' : '0';

    if (S.lastGame !== room.gameId) { S.lastGame = room.gameId; S.ballot = {}; }
    if (S.lastRound !== room.currentRoundIdx) { S.lastRound = room.currentRoundIdx; S.ballot = {}; }
    // 票型與陳詞紀錄顯示哪一回合，由 round-pager-state.js 統一決定（規則見該檔檔頭）。
    if (!S.pager) S.pager = GD.RoundPager.create();
    GD.RoundPager.update(S.pager, GD.RoundPager.factsOf(room));
    S.voteRound = S.pager.vote.view; S.speechRound = S.pager.speech.view;

    const specs = Array.isArray(room.spectators) ? room.spectators : [];
    // 被電腦暫代的原座位玩家只是暫時回到大廳，不是真正的觀戰者。
    // 真正加入觀戰的玩家沒有 seatOwner 標記，兩種狀態分開顯示。
    const seatedPlayers = (room.players || [])
      .filter(player => player && !player.isBot && player.seatStatus !== 'vacant');
    const seatedUids = new Set(seatedPlayers.filter(player => player.authUid)
      .map(player => String(player.authUid)));
    const seatedIds = new Set(seatedPlayers.map(player => String(player.id || '')));
    const dedupePresence = list => {
      const seen = new Set();
      return list.filter(person => {
        if (!person) return false;
        const uid = String(person.uid || '');
        // A UID or legacy player ID already occupying a seat must never also
        // be displayed as a spectator, even when an old presence row lacks UID.
        if ((uid && seatedUids.has(uid)) || seatedIds.has(String(person.id || ''))) return false;
        const key = uid || String(person.id || '');
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    };
    const lobbyWanderers = dedupePresence(specs.filter(s =>
      s && s.lobbyWander === true));
    const actualSpectators = dedupePresence(specs.filter(s =>
      s && s.lobbyWander !== true));
    const renderPeopleTag = (icon, label, people) => people.length
      ? `<span class="xs" style="margin-left:8px;color:#e5e7eb;font-weight:700;background:#6b7280;padding:2px 8px;border-radius:999px;display:inline-flex;align-items:center;gap:4px">${icon} ${label}：${people.map(s => U.esc(s.name)).join('、')}</span>`
      : '';
    const specHtml = [
      renderPeopleTag('👀', '觀戰者', actualSpectators),
      renderPeopleTag('🏃', '大廳遊蕩中', lobbyWanderers)
    ].join('');
    const ownSpectatorBadge = Net.isSpectator && Net.isSpectator(room)
      ? '<span class="session-spectator-badge" role="status">👀 觀戰中</span>' : '';
    const isTrustedCoordinator = Net.mode() === 'online' &&
      !!(GD.RoomSecurity && GD.RoomSecurity.isCoordinator(room));
    const canClaimHost = Net.mode() === 'online' && isPlayer && !isTrustedCoordinator;
    const transferRequest = room.hostTransferRequest && typeof room.hostTransferRequest === 'object'
      ? room.hostTransferRequest : null;
    const transferRequestedAt = Number(transferRequest && transferRequest.requestedAt) || 0;
    const transferRequestFresh = !!(transferRequest && transferRequest.requestId &&
      transferRequest.playerId && transferRequest.authUid && transferRequestedAt > 0 &&
      Date.now() - transferRequestedAt <= 120000 && transferRequestedAt <= Date.now() + 30000);
    const transferTarget = transferRequestFresh ? (room.players || []).find(player =>
      player && !player.isBot && String(player.id || '') === String(transferRequest.playerId) &&
      String(player.authUid || '') === String(transferRequest.authUid)
    ) : null;
    const claimHostHtml = canClaimHost && !transferRequestFresh
      ? ' <button type="button" class="btn gold" data-act="claim-host" style="margin-left:8px;padding:3px 9px;font-size:11px">申請接任房主</button>'
      : '';
    const acceptHostTransferHtml = isTrustedCoordinator && transferTarget
      ? ' <button type="button" class="btn gold" data-act="accept-host-transfer" style="margin-left:8px;padding:3px 9px;font-size:11px">同意 ' + U.esc(transferTarget.name || '玩家') + ' 接任</button><button type="button" class="btn red" data-act="reject-host-transfer" style="margin-left:5px;padding:3px 9px;font-size:11px">拒絕</button>'
      : '';
    const currentHost = (room.players || []).find(player =>
      player && !player.isBot && String(player.id || '') === String(room.hostId || ''));
    const lobbyWanderText = lobbyWanderers
      .map(spectator => `・${U.esc(spectator.name || '玩家')}在大廳遊蕩`).join('');
    const awayPlayers = (room.players || []).filter(player =>
      player && !player.isBot && player.seatStatus === 'away');
    const manualAwayNames = awayPlayers.filter(player => player.seatAwayReason === 'manual')
      .map(player => U.esc(player.name || '玩家'));
    const legacyAwayNames = awayPlayers.filter(player => player.seatAwayReason !== 'manual')
      .map(player => U.esc(player.name || '玩家'));
    const awayText = [
      manualAwayNames.length ? `・手動暫離：${manualAwayNames.join('、')}` : '',
      legacyAwayNames.length ? `・暫離／狀態待確認：${legacyAwayNames.join('、')}` : ''
    ].filter(Boolean).join('');
    const seatDecisionHtml = Net.mode() === 'online' ? renderSeatDecision(room.roomId) : '';
    UI.html('bRoom', `房號 ${room.roomId}${Net.mode() === 'online' ? '・連線' : '・單人'}${awayText}${lobbyWanderText}${specHtml}${ownSpectatorBadge}${claimHostHtml}${acceptHostTransferHtml}${seatDecisionHtml}`);

    const onlineLobby = Net.mode() === 'online' || String(room.mode || '').toLowerCase() === 'online';
    UI.byId('board').dataset.onlineLobby = onlineLobby ? '1' : '0';
    const onlineOccupiedPlayers = (room.players || []).filter(player =>
      player && !player.isBot && player.seatStatus !== 'vacant');
    const onlineSeatIndexes = new Set(onlineOccupiedPlayers.map(player => Number(player.seatIndex))
      .filter(index => Number.isInteger(index) && index >= 0 && index < 8));
    const readySeatIndexes = new Set(onlineOccupiedPlayers
      .filter(player => String(player.seatStatus || 'active') === 'active')
      .map(player => Number(player.seatIndex))
      .filter(index => Number.isInteger(index) && index >= 0 && index < 8));
    const lobbyVacancies = onlineLobby
      ? Math.max(0, 8 - onlineSeatIndexes.size)
      : (room.players || []).filter(player => player && player.seatStatus === 'vacant').length;
    const lobbyHumans = onlineLobby ? readySeatIndexes.size :
      (room.players || []).filter(player => player && !player.isBot).length;
    const lobbyAway = onlineLobby
      ? new Set(onlineOccupiedPlayers.filter(player => player.seatStatus === 'away')
        .map(player => Number(player.seatIndex))).size
      : 0;
    const lobbyBots = (room.players || []).filter(player => player && player.isBot).length;
    const vacancyPaused = !!(Engine.hasVacantOnlineSeats && Engine.hasVacantOnlineSeats(room));
    UI.text('bRound', onlineLobby && room.status === 'waiting'
      ? '等待真人入座'
      : (rd ? `第 ${rd.roundNum} 回合` : '大廳準備中'));
    UI.text('bPhase', onlineLobby && room.status === 'waiting'
      ? ''
      : vacancyPaused ? '⛔ 空位待真人接手，整局暫停' : (PHASE[room.status] || ''));
    const canStartRoom = !onlineLobby ||
      (!!(GD.RoomSecurity && GD.RoomSecurity.isCoordinator(room) &&
         GD.RoomSecurity.hasAuthority(room)) &&
       !!me && String(room.hostId || '') === String(me.id || '') &&
       String(Net.myId || '') === String(room.hostId || ''));
    UI.byId('board').dataset.onlineHost = onlineLobby && canStartRoom ? '1' : '0';
    UI.show('seatShift', room.status === 'waiting' && isPlayer);
    UI.show('colorBar', room.status === 'waiting' && isPlayer);

    const chips = UI.byId('bChips');
    chips.hidden = !(isPlayer && room.status !== 'waiting' && room.status !== 'gameover');
    if (isPlayer) chips.textContent = `🎟️ 可用籌碼 ${me.voteBank}`;
    
    UI.text('bRole', me && me.role ? (S.peek ? `🎴 我的身分：【${me.role}】` : '🎴 身分已隱藏（點擊查看）') : (isPlayer ? '🎴 等待發牌' : '👀 觀戰模式（無底牌）'));

    renderIntel(room, me);
    renderOval(room, me, rd);
    renderColors(room, me);
    renderChains(room, me);
    renderVotes(room);
    renderSpeeches(room);
    if (UI.renderConsole) UI.renderConsole(room, me, rd);
    if (UI.renderSpeechPanel) UI.renderSpeechPanel(room, me, rd);
    if (UI.renderGameOver) UI.renderGameOver(room, me);
    renderMuseStatusBar(room, me, rd, isPlayer);
    renderMuseTerminal(room, me, rd);
    if (document.body.classList.contains('muse-mode') && UI.renderMuseTopTerminal) UI.renderMuseTopTerminal(room, me, rd);
  };
  GD.bus.on('room', () => UI.render());

  function renderMuseStatusBar(room, me, rd, isPlayer) {
    if (!document.body.classList.contains('muse-mode')) return;
    const phaseNames = { waiting:'等待入座', playing:'查驗／暗技', discussion:'陳詞', voting:'投票', person_voting:'鑑人', gameover:'結算' };
    const phase = phaseNames[room.status] || '未知階段';
    const players = Array.isArray(room.players) ? room.players : [];
    const turnId = room.status === 'playing' ? room.currentTurnPlayerId : room.status === 'discussion' ? room.currentSpeakerId : '';
    const turnPlayer = players.find(player => player && String(player.id) === String(turnId));
    const turnLabel = turnPlayer
      ? `#${Number(turnPlayer.seatIndex)+1} ${turnPlayer.name || '未命名'}`
      : room.status === 'voting' || room.status === 'person_voting' ? '全員提交中'
      : room.status === 'waiting' ? '等待開局' : room.status === 'gameover' ? '結算完成' : '尚未指定';
    const ownColor = isPlayer && me ? U.colorOf(me) : null;
    const ownLabel = isPlayer && me
      ? `${ownColor && ownColor.name || '顏色未同步'}【${me.name || '未命名'}】我｜真人座位`
      : '觀戰中｜非玩家座位';
    const roundLabel = rd && rd.roundNum ? `第 ${rd.roundNum} 回合` : '等待首回合';
    UI.text('bRound', `v${C.VERSION}｜${roundLabel}｜${ownLabel}`);
    UI.text('bPhase', `${phase}｜輪到：${turnLabel}`);

    let todo = '目前沒有待辦';
    if (room.status === 'waiting') {
      const occupied = new Set(players.filter(player => player && !player.isBot && player.seatStatus !== 'away' && player.seatStatus !== 'vacant').map(player => Number(player.seatIndex))).size;
      todo = `開局待辦：缺 ${Math.max(0,8-occupied)} 位真人入座`;
    } else if (room.status === 'playing') {
      if (isPlayer && String(room.currentTurnPlayerId || '') === String(me && me.id || '')) {
        const log = rd && rd.turnLogs && rd.turnLogs[me.id] || { step:'a' };
        todo = log.step === 'a' ? '你的待辦：完成查驗' : log.step === 'b' ? '你的待辦：暗技或跳過' : '你的待辦：選下一位並交棒';
      } else todo = turnPlayer ? `等待 #${Number(turnPlayer.seatIndex)+1} 操作` : '待辦：確認目前操作人';
    } else if (room.status === 'discussion') {
      todo = isPlayer && String(room.currentSpeakerId || '') === String(me && me.id || '')
        ? '你的待辦：提交陳詞或直接過' : '待辦：等待目前發言者';
    } else if (room.status === 'voting' || room.status === 'person_voting') {
      const progress = room.voteProgress || {};
      todo = Number(progress.pendingCount) > 0
        ? `待辦：尚缺 ${Number(progress.pendingCount)} 人提交`
        : progress.phase ? '待辦：等待可信主持端結算' : '待辦：確認提交進度';
    } else if (room.status === 'gameover') todo = '待辦：檢視公開結算';
    const chips = UI.byId('bChips');
    if (chips) { chips.hidden = false; chips.textContent = todo; }
  }

  function renderMuseTerminal(room, me, rd) {
    const root = UI.byId('museConsole');
    if (!root || !document.body.classList.contains('muse-mode')) return;
    const phaseNames = { waiting:'等待入座', playing:'獸首查驗／暗技', discussion:'公開陳詞', voting:'獸首投票', person_voting:'終局鑑人', gameover:'結算覆盤' };
    const phase = ({ waiting:'等待入座', playing:'獸首查驗／暗技', discussion:'公開陳詞', voting:'獸首投票', person_voting:'終局鑑人', gameover:'結算覆盤' })[room.status] || '未知階段';
    const players = Array.isArray(room.players) ? room.players : [];
    const turnId = room.status === 'playing' ? room.currentTurnPlayerId : room.status === 'discussion' ? room.currentSpeakerId : '';
    const turnPlayer = players.find(p => p && String(p.id) === String(turnId));
    const turnLabel = turnPlayer ? `#${Number(turnPlayer.seatIndex)+1} ${turnPlayer.name || '未命名'}` : room.status === 'voting' || room.status === 'person_voting' ? '全員提交中' : room.status === 'waiting' ? '等待開局' : '尚未指定操作人';
    const playerAtSeat = seatIndex => players.find(player => player && Number(player.seatIndex) === seatIndex);
    const activeHumanCount = players.filter(player => player && !player.isBot && player.seatStatus !== 'away' && player.seatStatus !== 'vacant').length;
    const missingSeatLabels = Array.from({length:8}, (_, seatIndex) => {
      const player = playerAtSeat(seatIndex);
      if (!player) return `${seatIndex+1}號空席`;
      if (player.isBot) return `${seatIndex+1}號目前是電腦玩家，缺真人`;
      if (player.seatStatus === 'away' || player.seatStatus === 'vacant') return `${seatIndex+1}號玩家暫離／空缺`;
      return '';
    }).filter(Boolean);
    let todo = '目前沒有待處理條件';
    let gateBlocked = false;
    if (room.status === 'waiting') {
      gateBlocked = missingSeatLabels.length > 0 || activeHumanCount < 8;
      todo = gateBlocked
        ? `不能開始：缺 ${missingSeatLabels.length ? missingSeatLabels.join('、') : '真人玩家'}；目前 ${activeHumanCount}/8 位真人；開局條件：8 位真人入座`
        : '入座條件已滿：8 位真人就位，待房主啟動開局';
    } else if (room.status === 'playing') {
      if (me && String(room.currentTurnPlayerId) === String(me.id)) {
        const log = rd && rd.turnLogs && rd.turnLogs[me.id] || { step:'a', inspect:[] };
        todo = log.step === 'a' ? '你的待辦：完成查驗' : log.step === 'b' ? '你的待辦：執行暗技或確認跳過' : '你的待辦：選擇下一位並交棒';
      } else if (turnPlayer) {
        gateBlocked = true;
        todo = `等待 #${Number(turnPlayer.seatIndex)+1} ${turnPlayer.name || '未命名'} 完成操作`;
      } else {
        gateBlocked = true;
        todo = '缺操作人：本回合尚未指定玩家，請房主檢查回合狀態';
      }
    } else if (room.status === 'discussion') {
      if (String(room.currentSpeakerId) === String(me && me.id)) todo = '你的待辦：提交陳詞或直接過';
      else if (turnPlayer) { gateBlocked = true; todo = `等待 #${Number(turnPlayer.seatIndex)+1} ${turnPlayer.name || '未命名'} 發言`; }
      else { gateBlocked = true; todo = '缺發言者：本輪尚未指定玩家，請房主檢查陳詞順序'; }
    } else if (room.status === 'voting' || room.status === 'person_voting') {
      const progress = room.voteProgress || {};
      const expectedPhase = room.status === 'voting' ? 'beast' : 'person';
      const progressMatches = String(progress.gameId || '') === String(room.gameId || '') && progress.phase === expectedPhase;
      if (progressMatches && Number(progress.pendingCount) > 0) {
        gateBlocked = true;
        todo = `尚缺 ${Number(progress.pendingCount)} 位玩家提交${room.status === 'voting' ? '本輪獸首票' : '終局指認票'}（個別票單不公開）`;
      } else if (progressMatches && Number(progress.pendingCount) === 0 && Number(progress.submittedCount) === Number(progress.totalCount)) {
        todo = '全員提交完成：等待可信主持端結算（個別票單仍保密）';
      } else {
        gateBlocked = true;
        todo = `缺提交進度：尚未取得本階段有效的全員提交狀態；個別票單仍保密`;
      }
    } else if (room.status === 'gameover') todo = '檢視已公開的結算與推理紀錄';
    const ownColor = me ? U.colorOf(me) : null;
    const ownStatus = me ? `${ownColor && (ownColor.short || ownColor.name) || '色未同步'}【${me.name || '未命名'}】第${Number(me.seatIndex)+1}座・我・真人` : '觀戰／未入座';
    const compactTodo = todo.length > 14 ? todo.slice(0,14) + '…' : todo;
    const statusPrefix = `MUSE｜v${GD.CONFIG.VERSION}｜${ownStatus}｜${phase}｜輪到：${turnLabel}｜`;
    const statusLine = `${statusPrefix}待辦：${compactTodo}`;
    const statusButton = UI.byId('museConsoleToggle');
    if (statusButton) { statusButton.innerHTML = `${U.esc(statusPrefix)}<span class="muse-status-todo">待辦：${U.esc(compactTodo)}</span>`; statusButton.title = statusLine + '（點擊開啟 MUSE 資訊）'; statusButton.setAttribute('aria-label', statusLine); }
    if (root.hidden) return;
    UI.text('musePhase', phase);
    UI.text('museStatus', `房間 ${room.roomId || '本機'} · 第 ${rd ? rd.roundNum : '—'}／3 輪 · ${phaseNames[room.status] || phase}`);
    UI.text('museSeatStatus', me ? `第 ${Number(me.seatIndex)+1} 座 · ${ownColor && ownColor.name || '顏色未同步'} · 真人` : '觀戰中／未入座');
    UI.text('museTurnWho', turnLabel);
    UI.text('museTurnPhase', phaseNames[room.status] || phase);
    UI.text('museTodoGate', todo);
    const gateNode = UI.byId('museTodoGate');
    if (gateNode && gateNode.classList) gateNode.classList.toggle('is-blocked', gateBlocked);

    const museRoomKey = String(room.roomId || room.id || 'local');
    const museGameKey = String(room.gameId || 'game');
    const viewerId = String(me && me.id || Net.myId || 'local');
    const suspicionKey = `gudong:muse-seat-suspicion:v1:${encodeURIComponent(museRoomKey)}:${encodeURIComponent(museGameKey)}:${encodeURIComponent(viewerId)}`;
    const suspicionData = GD.store.get(suspicionKey, {}) || {};
    if (!root.dataset.museSuspectBound) {
      root.dataset.museSuspectBound = '1';
      root.addEventListener('click', event => {
        const button = event.target && event.target.closest ? event.target.closest('[data-muse-suspect]') : null;
        if (!button || !document.body.classList.contains('muse-mode')) return;
        const playerId = button.dataset.museSuspect;
        const key = button.dataset.museSuspectScope;
        if (!playerId || !key) return;
        event.preventDefault();
        event.stopPropagation();
        const marks = GD.store.get(key, {}) || {};
        if (marks[playerId]) delete marks[playerId]; else marks[playerId] = true;
        GD.store.set(key, marks);
        UI.render();
      }, true);
    }
    UI.html('museSeats', Array.from({length:8}, (_, seatIndex) => {
      const player = players.find(item => item && Number(item.seatIndex) === seatIndex);
      if (!player) return `<div class="muse-seat-card is-empty"><b>${String(seatIndex+1).padStart(2,'0')}</b><span>空席</span></div>`;
      const color = U.colorOf(player);
      const suspect = !!suspicionData[String(player.id)];
      const current = String(player.id) === String(turnId);
      const isMe = String(player.id) === viewerId;
      return `<div class="muse-seat-card ${current ? 'is-current' : ''} ${isMe ? 'is-me' : ''}">
        <span class="muse-seat-color" style="background:${color.hex};color:${color.text}">${U.esc(color.short || color.name || '色')}</span>
        <span class="muse-seat-name"><b>${String(seatIndex+1).padStart(2,'0')} · ${U.esc(player.name || '未命名')}${isMe ? ' <em class="muse-me-badge">我</em>' : ''}</b><small>${player.seatStatus === 'away' ? '暫離' : player.isBot ? 'BOT' : '真人'} · ${U.esc(color.name || '')}</small></span>
        <button type="button" class="muse-suspect-toggle ${suspect ? 'is-suspect' : ''}" data-muse-suspect="${U.esc(String(player.id))}" data-muse-suspect-scope="${U.esc(suspicionKey)}" aria-pressed="${suspect ? 'true' : 'false'}">${suspect ? '★ 嫌疑' : '＋ 嫌疑'}</button>
      </div>`;
    }).join(''));

    const roundSpeeches = rd && Array.isArray(rd.speeches) ? rd.speeches : [];
    const claimByBeast = {};
    (rd && Array.isArray(rd.beasts) ? rd.beasts : []).forEach(beast => { claimByBeast[beast.name] = []; });
    const claimSummaries = roundSpeeches.map((speech, index) => {
      const speakerName = speech.actorNameAtTime || speech.speakerName || (U.byId(room, speech.playerId) || {}).name || '玩家';
      const claims = speech.p && Array.isArray(speech.p.speakerClaims) ? speech.p.speakerClaims
        : speech.p && Array.isArray(speech.p.claims) ? speech.p.claims : [];
      const validClaims = claims.filter(claim => claim && Object.prototype.hasOwnProperty.call(claimByBeast, claim.beast) && typeof claim.real === 'boolean');
      validClaims.forEach(claim => claimByBeast[claim.beast].push({ speakerName, real: claim.real }));
      const summary = validClaims.map(claim => `${claim.beast}${claim.real ? '真' : '假'}`).join('、');
      const actorIsBot = typeof speech.actorIsBotAtTime === 'boolean' ? speech.actorIsBotAtTime : speech.source !== 'human';
      const speechId = String(speech.id || `${speech.playerId || speakerName}-${rd.roundNum}-${index}`);
      const annotationKey = `gudong:muse-speech-note:v1:${encodeURIComponent(museRoomKey)}:${encodeURIComponent(museGameKey)}:${Number(rd.roundNum)||0}:${encodeURIComponent(speechId)}`;
      const annotation = !actorIsBot ? (GD.store.get(annotationKey, {}) || {}) : {};
      const tags = Array.isArray(annotation.tags) ? annotation.tags : [];
      const stance = ['信','不信'].includes(annotation.stance) ? annotation.stance : '';
      const controls = !actorIsBot ? `<details class="muse-private-annotation"><summary>私人註解（僅本機）</summary>
        <div class="muse-speech-tools"><label>判斷 <select data-muse-speech-stance data-muse-speech-key="${U.esc(annotationKey)}"><option value="">未判斷</option><option value="信" ${stance==='信'?'selected':''}>信</option><option value="不信" ${stance==='不信'?'selected':''}>不信</option></select></label>
        ${['宣稱','嫌疑','待核'].map(tag=>`<label class="muse-speech-tag"><input type="checkbox" data-muse-speech-tag="${U.esc(tag)}" data-muse-speech-key="${U.esc(annotationKey)}" ${tags.includes(tag)?'checked':''}> ${tag}</label>`).join('')}
        </div><textarea rows="2" maxlength="1200" placeholder="只記錄在自己的瀏覽器，不會公開給其他玩家…" data-muse-speech-note data-muse-speech-key="${U.esc(annotationKey)}">${U.esc(annotation.note || '')}</textarea></details>` : '';
      return `<article class="muse-claim-entry ${actorIsBot?'is-bot':'is-human'}"><span class="muse-claim-speaker">${U.esc(speakerName)}</span><span class="muse-claim-summary">${U.esc(summary || '未提出獸首真假宣稱')}</span>${controls}</article>`;
    });
    UI.html('museBeasts', rd && Array.isArray(rd.beasts) && rd.beasts.length ? rd.beasts.map((beast, index) => {
      const claims = claimByBeast[beast.name] || [];
      const claimHtml = claims.length ? claims.map(claim => `<span class="muse-beast-claim ${claim.real ? 'claim-real' : 'claim-fake'}"><b>${U.esc(claim.speakerName)}</b> 宣稱${claim.real ? '真' : '假'}</span>`).join('') : '<span class="muse-no-claim">尚無公開宣稱</span>';
      return `<article class="muse-beast-card"><header><b>${index+1}. ${U.esc(beast.name)}</b><span>公開宣稱</span></header><div class="muse-beast-claims">${claimHtml}</div></article>`;
    }).join('') : '<div class="muse-panel-placeholder">開局後填入獸首、查驗與公開宣稱資料。</div>');
    UI.html('museClaims', claimSummaries.length ? claimSummaries.join('') : '<div class="muse-claim-empty">尚無本輪宣稱</div>');

    const results = rd && rd.voteResults;
    if (results && results.rank1 && results.rank2) {
      const firstVotes = Number(results.rank1.votes ?? (results.totals && results.totals[results.rank1.name]) ?? 0);
      const secondVotes = Number(results.rank2.votes ?? (results.totals && results.totals[results.rank2.name]) ?? 0);
      const margin = Math.max(0, firstVotes - secondVotes);
      UI.html('museVote', `<div class="muse-vote-summary"><b>第一名（封存）</b><strong>${U.esc(results.rank1.name)} · ${firstVotes} 票</strong><b>第二名</b><strong>${U.esc(results.rank2.name)} · ${secondVotes} 票</strong><b>第一與第二差距</b><strong class="muse-vote-margin">${margin} 票</strong></div><div class="muse-vote-counts">${(rd.beasts || []).map(beast => `<div><b>${U.esc(beast.name)}</b><strong>${Number(results.totals && results.totals[beast.name] || 0)} 票</strong></div>`).join('')}</div>`);
    } else {
      UI.html('museVote', room.status === 'waiting' ? '<div class="muse-panel-placeholder">開局後填入票型統計、第一與第二名差距；個人票單仍保密。</div>' : `<div class="muse-vote-locked">${room.status === 'voting' ? '投票進行中' : '尚未開票'} · 個人票單與即時票數保密</div>`);
    }

    const myLog = me && rd && rd.turnLogs && rd.turnLogs[me.id] || null;
    const ownAmbushActive = !!(me && Rules && Rules.isBlind(me));
    const blocked = rd && rd.blockedBeast ? `已封鎖【${U.esc(rd.blockedBeast)}】` : '本輪未顯示封鎖目標';
    const ambush = ownAmbushActive
      ? `本人已受偷襲影響${me.isPermanentlyAmbushed ? '（永久）' : ''}`
      : '本人目前未揭露偷襲效果（其他玩家狀態不公開）';
    const disruption = rd && rd.laoActive
      ? '擾亂已發動：好人查驗結果反轉；姬雲浮免疫'
      : '本輪尚未顯示擾亂效果';
    UI.html('museEffects', room.status === 'waiting' ? '<div class="muse-panel-placeholder">開局後填入封鎖、偷襲與擾亂的可見效果邊界。</div>' : `<div class="muse-effect-row effect-block"><b>⛓ 封鎖</b><span>${blocked}</span></div><div class="muse-effect-row effect-ambush"><b>🗡 偷襲</b><span>${ambush}</span></div><div class="muse-effect-row effect-disrupt"><b>🎭 擾亂</b><span>${disruption}</span></div>`);

    const markerOwner = me && me.id || Net.myId || 'local';
    const markerData = GD.store.get(chainMarkKey(room, markerOwner), {}) || {};
    const markerLines = Object.entries(markerData).flatMap(([slot, values]) => {
      if (!Array.isArray(values) || !values.length) return [];
      const [roundIndex, playerId] = String(slot).split('|');
      const target = U.byId(room, playerId);
      return [`R${Number(roundIndex)+1} ${target ? U.esc(target.name) : '玩家'}：${values.map(U.esc).join(' ')}`];
    });
    UI.html('museMarkers', markerLines.length ? markerLines.map(line=>`<div>› ${line}</div>`).join('') : '尚無個人標記（由「順序」面板管理）');
    root.querySelectorAll('[data-muse-note]').forEach(node=>{ const key='gudong:muse-note:'+node.dataset.museNote; if (document.activeElement !== node) node.value=GD.store.get(key,'') || ''; });
  }

  function renderIntel(room, me) {
    const box = UI.byId('intel');
    if (!me || !me.role) return UI.html(box, '<div class="panel-h"><span>🕵️ 個人掌眼筆記</span></div><div class="xs mute">觀戰模式或開局前不顯示個人底牌與暗技紀錄。</div>');
    if (!S.peek) return UI.html(box, '<div class="panel-h"><span>🕵️ 個人掌眼筆記</span></div><div class="note">🔒 已遮蔽，點上方「我的身分」展開</div>');
    const m = GD.ROLES[me.role];
    let h = `<div class="panel-h"><span>🕵️ 個人掌眼筆記</span><span class="xs ${GD.isGood(me.role) ? '' : 'red'}">${m.campText}</span></div>
      <div class="row" style="align-items:flex-start"><img src="${GD.Art.url(me.role)}" alt="${me.role}" style="width:52px;height:56px;object-fit:cover;border:2px solid var(--ink);border-radius:6px">
      <div class="xs"><b class="sm">【${me.role}】${m.badge}</b><br>${m.desc}</div></div><div class="col mt scroll" style="max-height:200px;gap:5px">`;
    if (me.role === '老朝奉' || me.role === '藥不然') {
      const pr = me.role === '老朝奉' ? '藥不然' : '老朝奉', pt = room.players.find(p => p.role === pr);
      if (pt) h += `<div class="note evil">🤝 秘密同伴：${U.tag(pt)} 是【${pr}】</div>`;
    }
    if (Rules.isBlind(me)) h += `<div class="note evil">${UI.ambushNotice && UI.ambushNotice(room, me) ? U.esc(UI.ambushNotice(room, me)) + '　你目前無法查驗與施放技能。' : `💥 你目前${me.isPermanentlyAmbushed ? '永久失明' : '遭偷襲'}，無法查驗與施放技能`}</div>`;
    
    if (room.status === 'gameover' && me.pendingAmbush) {
      h += '<div class="note evil">⚠️ 你已被偷襲，效果將在下回合生效</div>';
    }

    room.rounds.forEach(rd => {
      const l = rd.turnLogs[me.id]; if (!l) return;
      if (l.inspect.length) h += `<div class="note"><b>R${rd.roundNum} 查驗</b>：${U.esc(l.inspect.map(i => i.resultText).join('、'))}</div>`;
      if (l.ability && l.ability !== '無技能操作') h += `<div class="note red"><b>R${rd.roundNum} 技能</b>：${U.esc(l.ability)}</div>`;
    });
    UI.html(box, h + '</div>');
  }

  function settlementControlHtml(room, phase) {
    const me = UI.me();
    if (Net.mode() !== 'online' || !me || String(room.hostId || '') !== String(me.id || '') || !GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(room)) return '';
    const progress = room.voteProgress || {}, isBeast = phase === 'beast', round = room.rounds && room.rounds[room.currentRoundIdx];
    const matching = String(progress.gameId || '') === String(room.gameId || '') && progress.phase === phase && (!isBeast || Number(progress.roundNum) === Number(round && round.roundNum));
    const count = matching ? Math.max(0, Math.min(8, Number(progress.submittedCount) || 0)) : 0;
    const ready = matching && count === 8 && Number(progress.totalCount) === 8 && Number(progress.pendingCount) === 0 && room.players.length === 8;
    const label = isBeast ? '確認八人投票並開票' : '確認八人指認並結算';
    return '<div class="vote-settlement-control"><button type="button" class="btn gold" data-act="retry-settlement" data-arg="' + phase + '" ' + (ready ? '' : 'disabled') + ' title="' + (ready ? '重新執行既有可信封票與結算流程' : '必須收到八位玩家的提交確認才能使用') + '">' + label + '</button></div>';
  }
  UI.settlementControlHtml = settlementControlHtml;

  function renderOval(room, me, rd) {
    // A table always has eight physical positions. U.seated() is a sorted player list,
    // not a compressed seat layout: preserve empty slots at their actual seatIndex.
    const players = Array(8).fill(null);
    U.seated(room).forEach(p => {
      const index = Number(p.seatIndex);
      // Never shift a duplicate/malformed seat into another player's physical
      // position. The encrypted seatBackup below will preserve the true color
      // and let the trusted host repair the missing index.
      if (Number.isInteger(index) && index >= 0 && index < 8 && !players[index]) players[index] = p;
    });
    const backupBySeat = new Map((Array.isArray(room.seatBackup) ? room.seatBackup : [])
      .filter(player => player && Number.isInteger(Number(player.seatIndex)))
      .map(player => [Number(player.seatIndex), player]));
    const isPlayer = me && typeof me.seatIndex === 'number';
    const mySeat = isPlayer ? me.seatIndex : 0; // ★ 防止觀戰者抽出 NaN 導致圓形崩潰
    
    let centerContentHtml = '', ovalRevealKey = '';
    if (room.status === 'person_voting') {
      centerContentHtml = `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;padding:18px 8px;text-align:center">
        <div style="font-size:1.35rem;font-weight:900;color:var(--red);letter-spacing:2px">🎯 終局鑑人指認階段</div>
        <div class="xs b mute" style="margin-top:4px">三回合獸首鑑定已結束，請於下方操作台投出鑑人票</div>${settlementControlHtml(room, 'person')}
      </div>`;
    } else if (room.status === 'gameover' && room.gameOver) {
      const xuWon = room.gameOver.xuWon;
      const winColor = xuWon ? '#c5a059' : '#b91c1c';
      const winGlow = xuWon ? '0 2px 8px rgba(80,52,10,0.35)' : '0 0 18px rgba(239,68,68,0.65)';
      centerContentHtml = `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;padding:14px 6px;text-align:center">
        <div style="font-size:26px;font-weight:900;color:${winColor};text-shadow:${winGlow};letter-spacing:2px;line-height:1.25">
          ${xuWon ? '🎉 許願陣營獲勝！' : '😈 老朝奉陣營獲勝！'}
        </div>
        <div class="mono b" style="font-size:16px;margin-top:4px;color:var(--ink)">總分 ${room.gameOver.totalScore} 分</div>
      </div>`;
    } else if (rd) {
      const log = (isPlayer && rd.turnLogs[me.id]) || { inspect: [], step: 'a' };
      const mine = isPlayer && room.status === 'playing' && room.currentTurnPlayerId === me.id && log.step === 'a';
      const quota = isPlayer ? Rules.inspectQuota(me) : 0;

      const beastsHtml = rd.beasts.map(b => {
        const seen = isPlayer ? (log.inspect || []).find(i => i.beastName === b.name) : null;
        const canPick = mine && !seen && log.inspect.length < quota;
        let seal = '';

        if (rd.voteResults) {
          if (rd.voteResults.rank1.name === b.name) {
            seal = 'archive';
          } else if (rd.voteResults.rank2.name === b.name) {
            seal = rd.voteResults.rank2.isReal ? 'true' : 'fake';
          }
        }
        // 開票後每一票都是公開資料（voteResults.chips）；開票前沒有這份資料，所以不會提前洩漏票型。
        const voteChips = rd.voteResults && rd.voteResults.chips && rd.voteResults.chips[b.name] || [];
        const countLabel = rd.voteResults ? `，${voteChips.length} 票` : '';
        return `<button class="beast ${seal ? 'seal-' + seal : ''} ${canPick ? 'pick' : ''}" data-seal-kind="${seal}" data-act="inspect" data-arg="${b.name}" aria-label="${b.name}${seal === 'true' ? '，真品' : seal === 'fake' ? '，贗品' : seal === 'archive' ? '，封存' : ''}${countLabel}" title="${canPick ? '點擊查驗' : b.name}" style="cursor:pointer"><b class="zodiac-name">${b.name}</b>${chipStackHtml(voteChips)}</button>`;
      }).join('');
      const revealKey = rd.voteResults ? `${room.gameId || room.roomId}-${rd.roundNum}` : '';
      ovalRevealKey = revealKey;
      centerContentHtml = `<div class="beasts" ${revealKey ? `data-reveal-key="${U.esc(revealKey)}"` : ''}>${beastsHtml}</div>`;
    } else {
      centerContentHtml = `<div class="beasts"><div style="grid-column:1/-1;text-align:center;font-size:11px;font-weight:800">開局後當場抽出四尊獸首</div></div>`;
    }

    let seats = '';
    for (let i = 0; i < 8; i++) {
      const p = players[i], rel = (i - mySeat + 8) % 8, ang = (90 + rel * 45) * Math.PI / 180;
      const left = 50 + 45 * Math.cos(ang), top = 50 + 43 * Math.sin(ang);
      if (!p) {
        const backup = backupBySeat.get(i);
        if (backup) {
          const backupColor = U.colorOf(backup);
          const isActiveGame = ['playing', 'discussion', 'voting', 'person_voting'].includes(String(room.status || ''));
          const canRepair = isActiveGame && Net.mode() === 'online' && !!me &&
            String(room.hostId || '') === String(me.id || '') &&
            !!(GD.RoomSecurity && GD.RoomSecurity.isCoordinator(room)) &&
            String(backup.id || '') !== String(room.hostId || '');
          const repairControl = canRepair
            ? `<button type="button" class="btn red gd-kick-btn" data-kick-id="${U.esc(backup.id)}" title="從安全快照修復並釋出此空席" style="position:absolute;bottom:-18px;left:50%;transform:translateX(-50%);white-space:nowrap;padding:2px 7px;font-size:10px;z-index:32">修復空席</button>`
            : '';
          seats += `<div class="seat empty" style="left:${left}%;top:${top}%"><div class="chip" style="background:${backupColor.hex};color:${backupColor.text};border-color:${backupColor.hex}"><small>${U.esc(backupColor.short || backupColor.name)}</small></div><span class="seat-state-label is-empty">空</span>${repairControl}</div>`;
        } else if (room.status === 'waiting') {
          // A waiting room may legitimately have fewer than eight player rows.
          // These are ordinary joinable vacancies, not corrupted released seats.
          seats += `<div class="seat empty" data-seat-index="${i}" style="left:${left}%;top:${top}%"><div class="chip"><small>第 ${i + 1} 席</small></div><span class="seat-state-label is-empty">空</span></div>`;
        } else {
          // During an active game, a missing physical seat must have a trusted
          // seatBackup; without it, keep the integrity warning visible.
          seats += `<div class="seat empty" data-seat-index="${i}" style="left:${left}%;top:${top}%"><div class="chip"><span>資料異常</span></div></div>`;
        }
        continue;
      }
      const c = U.colorOf(p), isMe = isPlayer && p.id === me.id;
      const acting = (room.status === 'playing' && room.currentTurnPlayerId === p.id) || (room.status === 'discussion' && room.currentSpeakerId === p.id);
      const done = rd && rd.passOrder.includes(p.id) &&
      room.status === 'playing' && !!room.currentTurnPlayerId &&
      String(room.currentTurnPlayerId) !== String(p.id || '');
      const showRole = p.role && room.status === 'gameover';
      const tail = rd && rd.passOrder.length === 8 && rd.passOrder[7] === p.id, first = rd && rd.passOrder[0] === p.id;

      const isWinner = room.status === 'gameover' && room.gameOver && p.role && (GD.isGood(p.role) === !!room.gameOver.xuWon);
      let winnerSeatHalo = '', winnerChipGlow = '', winnerRoleStyle = '';
      if (isWinner) {
        if (room.gameOver.xuWon) {
          winnerSeatHalo = 'background:radial-gradient(circle, rgba(34,197,94,0.55) 0%, rgba(16,185,129,0.28) 55%, transparent 76%);padding:6px;border-radius:16px;';
          winnerChipGlow = 'box-shadow:0 0 14px 4px rgba(34,197,94,0.9), 0 0 26px 8px rgba(16,185,129,0.55);outline:2.5px solid #4ade80;';
          winnerRoleStyle = 'background:#14532d;color:#fef3c7;border:1px solid #4ade80;box-shadow:0 0 8px rgba(34,197,94,0.8);';
        } else {
          winnerSeatHalo = 'background:radial-gradient(circle, rgba(239,68,68,0.58) 0%, rgba(185,28,28,0.3) 55%, transparent 76%);padding:6px;border-radius:16px;';
          winnerChipGlow = 'box-shadow:0 0 14px 4px rgba(239,68,68,0.92), 0 0 26px 8px rgba(185,28,28,0.6);outline:2.5px solid #f87171;';
          winnerRoleStyle = 'background:#7f1d1d;color:#fef3c7;border:1px solid #7f1d1d;box-shadow:0 0 8px rgba(239,68,68,0.8);';
        }
      }

      const onlineCoordinator = Net.mode() === 'online' &&
        !!(GD.RoomSecurity && GD.RoomSecurity.isCoordinator(room));
      const canShowKick = Net.mode() === 'online'
        ? (onlineCoordinator && room.status !== 'gameover' && !!me &&
          room.hostId === me.id && !p.isBot && !isMe)
        : ((room.status === 'waiting') ||
          (room.status !== 'gameover' && !!me && room.hostId === me.id && !p.isBot && !isMe));
      const kickBtn = canShowKick
        ? `<button type="button" class="btn red gd-kick-btn" data-kick-id="${p.id}" title="${room.status === 'waiting' ? '踢除此座位玩家' : '經真人確認後交由電腦接管'}" style="position:absolute;top:-10px;right:-10px;width:22px;height:22px;padding:0;line-height:20px;text-align:center;border-radius:50%;z-index:30;font-size:11px;font-weight:900;box-shadow:0 2px 5px rgba(0,0,0,0.45);cursor:pointer">✕</button>`
        : '';
      const seatRequest = room.seatTakeoverRequests && room.seatTakeoverRequests[String(p.id)];
      const seatStatus = String(p.seatStatus || 'active');
      const takenAt = Number(p.seatTakenAt || 0);
      const takenKey = `${room.roomId}|${p.id}|${takenAt}`;
      const showTaken = takenAt > 0 && Date.now() - takenAt < 2000;
      if (showTaken && !seatTakenFlashTimers.has(takenKey)) {
        const timer = setTimeout(() => {
          seatTakenFlashTimers.delete(takenKey);
          UI.render();
        }, Math.max(0, 2000 - (Date.now() - takenAt)) + 20);
        seatTakenFlashTimers.set(takenKey, timer);
      }
      const takeoverWindow = ['playing', 'discussion', 'voting', 'person_voting'].includes(String(room.status || ''));
      const canRequestVacantSeat = Net.mode() === 'online' && takeoverWindow &&
        seatStatus === 'vacant' && !isPlayer;
      // Exactly one primary seat-state label is rendered: an applicant sees
      // the actionable 坐下 label instead of a second 空 label.
      const seatStatusStamp = seatStatus === 'away'
        ? '<span class="seat-state-label is-away">暫離</span>'
        : seatStatus === 'vacant' && !canRequestVacantSeat
          ? '<span class="seat-state-label is-empty">空</span>'
          : showTaken
            ? '<span class="seat-state-label is-taken">已接手</span>'
            : '';
      const publicCooldownUntil = Number((room.seatTakeoverCooldowns || {})[String(Net.myId || '')] || 0);
      const localCooldownUntil = Number(seatRequestCooldowns.get(String(Net.myId || '')) || 0);
      const cooldownUntil = Math.max(publicCooldownUntil, localCooldownUntil);
      const cooldownMs = Math.max(0, cooldownUntil - Date.now());
      const cooldownTimerKey = `cooldown:${room.roomId}:${Net.myId}:${cooldownUntil}`;
      if (cooldownMs > 0 && !seatTakenFlashTimers.has(cooldownTimerKey)) {
        const timer = setTimeout(() => {
          seatTakenFlashTimers.delete(cooldownTimerKey);
          seatRequestCooldowns.delete(String(Net.myId || ''));
          UI.render();
        }, cooldownMs + 30);
        seatTakenFlashTimers.set(cooldownTimerKey, timer);
      }
      const requestSeatControl = canRequestVacantSeat
        ? cooldownMs > 0
          ? `<span class="seat-state-label is-cooldown">冷卻 ${Math.ceil(cooldownMs / 1000)} 秒</span>`
          : `<button type="button" class="seat-state-label is-request gd-seat-request-btn" data-seat-request-id="${U.esc(p.id)}" aria-label="申請坐下">坐下</button>`
        : '';
      const hostCanReview = Net.mode() === 'online' && takeoverWindow && onlineCoordinator && !!me &&
        String(room.hostId || '') === String(me.id || '') && seatRequest && seatStatus === 'vacant';
      const hostReviewControl = hostCanReview
        ? `<span style="position:absolute;bottom:-24px;left:50%;transform:translateX(-50%);white-space:nowrap;z-index:33;display:flex;align-items:center;gap:3px;background:#fff;padding:2px 4px;border:1px solid #d97706;border-radius:6px"><b style="font-size:10px;color:#92400e">${U.esc(seatRequest.displayName || seatRequest.name || '玩家')} 申請</b><button type="button" class="btn gd-seat-approve-btn" data-seat-id="${U.esc(p.id)}" data-request-id="${U.esc(seatRequest.requestId || '')}" style="padding:2px 5px;font-size:10px">同意</button><button type="button" class="btn red gd-seat-reject-btn" data-seat-id="${U.esc(p.id)}" data-request-id="${U.esc(seatRequest.requestId || '')}" style="padding:2px 5px;font-size:10px">不同意</button></span>`
        : seatRequest
          ? '<span style="position:absolute;bottom:-15px;left:50%;transform:translateX(-50%);white-space:nowrap;background:#fff;color:#92400e;border:1px solid #d97706;padding:2px 6px;font-size:10px;z-index:31">申請中</span>'
          : '';



      const seatFooter = room.status === 'gameover'
        ? (showRole ? `<span class="seat-footer role-footer" style="${winnerRoleStyle}">${U.esc(p.role)}</span>` : '')
        : first ? '<span class="seat-footer first">首家</span>'
          : tail ? '<span class="seat-footer tail">尾家</span>' : '';
      seats += `<div class="seat ${acting ? 'act' : ''}" style="left:${left}%;top:${top}%;z-index:2;${winnerSeatHalo}" data-act="seat" data-arg="${p.id}" title="點擊插入：${U.esc(U.tag(p))}">
        ${kickBtn}
        ${seatStatusStamp}
        ${requestSeatControl}
        ${hostReviewControl}
        ${seatFooter}
        <div class="chip" style="background:${c.hex};color:${c.text};${winnerChipGlow}"><small>${c.short}${isMe ? '（我）' : ''}${p.isBot ? '' : ' 👤'}</small><span>${U.esc(p.name)}</span>${done ? '<div class="done">✓</div>' : ''}</div>
        </div>`;
    }
    // 上一回合的開票動畫（籌碼飛行＋蓋章＋蓋完後 1 秒）還沒播完時，先不要把桌面換成下一回合的獸首；播完會自動重畫。
    if (GD.VoteRevealHold && GD.VoteRevealHold.blocks(ovalRevealKey)) return;
    UI.html('oval', `<div class="felt">${centerContentHtml}</div>${seats}`);
  }

  UI.on('inspect', name => {
    const room = Net.room(), me = UI.me();
    if (!room || !me) return;
    const isPlayer = typeof me.seatIndex === 'number';
    if (!isPlayer) return;
    
    const rd = U.curRound(room);
    const log = (rd && rd.turnLogs && rd.turnLogs[me.id]) || { inspect: [], step: 'a' };
    const quota = Rules.inspectQuota(me);
    const canInspectNow = room.status === 'playing' && room.currentTurnPlayerId === me.id && log.step === 'a' &&
      !(log.inspect || []).some(i => i.beastName === name) && (log.inspect || []).length < quota;

    if (canInspectNow) return Net.act(r => Engine.inspect(r, me.id, name));
    if (UI.insertDraft) UI.insertDraft(`${name}】`);
  });

  function renderColors(room, me) {
    const isPlayer = me && typeof me.seatIndex === 'number';
    if (room.status !== 'waiting' || !isPlayer) return;
    const used = {}; room.players.forEach(p => { used[p.colorId] = p; });
    UI.html('colors', GD.SEAL_COLORS.map(c => {
      const o = used[c.id], blocked = o && o.id !== me.id && !o.isBot;
      return `<button class="${me.colorId === c.id ? 'mine' : ''}" ${blocked ? 'disabled' : ''} data-act="color" data-arg="${c.id}" style="background:${c.hex};color:${c.text}">${c.short}${me.colorId === c.id ? '✓' : ''}</button>`;
    }).join(''));
  }

  function renderChains(room, me) {
    const over = room.status === 'gameover';
    const isPlayer = me && typeof me.seatIndex === 'number';
    const ownerId = me ? me.id : (Net.myId || 'local');
    const markerScope = `${room.gameId || room.roomId || 'local'}|${ownerId}`;
    if (S.chainMarkerScope !== markerScope) {
      S.chainMarkerScope = markerScope;
      S.chainMarkerSelected = null;
    }
    const markerKey = chainMarkKey(room, ownerId);
    const personalMarks = GD.store.get(markerKey, {}) || {};
    const markerTools = UI.byId('chainMarkerTools');
    // index.html 內先放靜態符號，確保工具列不依賴遊戲資料或 renderChains 才能看見；
    // 舊版 HTML 若沒有按鈕，才由此處補上。
    if (markerTools && !markerTools.querySelector('[data-chain-marker-pick="⭕"]')) {
      UI.html('chainMarkerTools', `<div class="chain-marker-tools"><span class="xs b">個人標記</span>${CHAIN_PERSONAL_MARKERS.map(marker =>
        `<button type="button" class="chain-marker-tool" data-chain-marker-pick="${marker}" draggable="true" title="拖曳到玩家；手機先點符號再點玩家">${marker}</button>`
      ).join('')}<button type="button" class="chain-marker-cancel" data-chain-marker-pick="" title="取消選取">取消</button><span class="xs b chain-marker-count" data-chain-marker-count>0/${MAX_CHAIN_PERSONAL_MARKS}</span></div>`);
    }
    if (markerTools) markerTools.querySelectorAll('[data-chain-marker-pick]').forEach(button => {
      button.classList.toggle('selected', !!button.dataset.chainMarkerPick && button.dataset.chainMarkerPick === S.chainMarkerSelected);
    });
    if (markerTools && !markerTools.querySelector('[data-chain-marker-count]')) {
      const count = document.createElement('span');
      count.className = 'xs b chain-marker-count';
      count.dataset.chainMarkerCount = '1';
      markerTools.querySelector('.chain-marker-tools')?.appendChild(count);
    }
    const markerCount = countChainMarks(personalMarks);
    const markerCountNode = markerTools && markerTools.querySelector('[data-chain-marker-count]');
    if (markerCountNode) markerCountNode.textContent = `${markerCount}/${MAX_CHAIN_PERSONAL_MARKS}`;
    if (markerTools) {
      let notice = markerTools.querySelector('[data-chain-marker-notice]');
      if (!notice) {
        notice = document.createElement('span');
        notice.className = 'xs chain-marker-notice';
        notice.dataset.chainMarkerNotice = '1';
        markerTools.querySelector('.chain-marker-tools')?.appendChild(notice);
      }
      notice.textContent = S.chainMarkerNotice || '';
    }
    const charMap = buildPlayerCharMap(room);
    const colsHtml = [0, 1, 2].map(i => {
      const rd = room.rounds[i];
      if (!rd || !rd.passOrder.length) {
        return `<div class="note" style="display:flex;flex-direction:column;align-items:center;padding:6px 4px;min-width:0">
          <div class="xs b" style="margin-bottom:4px">R${i + 1}</div>
          <div class="xs mute">未開始</div>
        </div>`;
      }
      const nodes = rd.passOrder.map((pid, k) => {
        const p = U.byId(room, pid); if (!p) return '';
        const c = U.colorOf(p);
        const ch = charMap[p.id] || rankedCharsOf(p)[0];
        const l = rd.turnLogs[pid], see = over || (isPlayer && me.id === pid);
        const cur = room.status === 'playing' && room.currentRoundIdx === i && room.currentTurnPlayerId === pid;
        const ringStyle = cur
          ? 'outline:2.5px solid #dc2626;box-shadow:0 0 8px rgba(220,38,38,0.85);transform:scale(1.08);'
          : 'border:1.5px solid rgba(30,22,16,0.65);';

        const sTag = formatSkillTag(l, room);
        const markSlot = chainMarkSlot(i, pid);
        const personalMarksHtml = (Array.isArray(personalMarks[markSlot]) ? personalMarks[markSlot] : [])
          .filter(marker => CHAIN_PERSONAL_MARKERS.includes(marker))
          .map(marker => `<button type="button" class="chain-personal-mark" data-chain-marker-remove="${marker}" data-round-index="${i}" data-player-id="${U.esc(pid)}" title="點擊移除此個人標記">${marker}</button>`).join('');
        const isFangSkill = !!(l && (l.fangTargetId || String(sTag).startsWith('🔍')));
        const badgeBg = isFangSkill ? '#14532d' : '#7f1d1d';
        const skillBadge = (see && sTag)
          ? `<span style="font-size:16px;font-weight:900;background:${badgeBg};color:#fef3c7;padding:2px 6px;border-radius:5px;white-space:nowrap;line-height:1.25;box-shadow:0 1px 3px rgba(0,0,0,0.35)">${U.esc(sTag)}</span>`
          : '';

        let affectedIcons = '';
        if (over && l) {
          const insList = l.inspect || [];
          const wasBlinded = !!(l.blind || insList.some(x => x.kind === 'blind'));
          const wasBlocked = insList.some(x => x.kind === 'blocked');
          const laoIdx = rd.passOrder.findIndex(id => rd.turnLogs[id] && rd.turnLogs[id].skillTag === '🎭擾亂');
          const wasFlipped = insList.some(x => x.flipped === true || (
            x.kind === 'ok' && rd.laoActive && laoIdx >= 0 && k > laoIdx && GD.isGood(p.role) && p.role !== '姬雲浮'
          ));
          const icons = [];
          if (wasBlinded) icons.push('<span title="實際受到偷襲技能影響" style="background:transparent;font-size:17px;line-height:1">🙈</span>');
          if (wasBlocked) icons.push('<span title="實際受到封印技能影響" style="background:transparent;font-size:17px;line-height:1">⛓️</span>');
          if (wasFlipped) icons.push('<span title="實際受到擾亂技能影響" style="background:transparent;font-size:17px;line-height:1">🎭</span>');
          if (icons.length) {
            affectedIcons = `<span style="display:inline-flex;align-items:center;gap:2px;background:transparent">${icons.join('')}</span>`;
          }
        }

        const arrowDown = k < rd.passOrder.length - 1 ? `<div class="mute" style="font-size:10px;line-height:1;margin:1px 0">↓</div>` : '';
        return `<div style="display:flex;flex-direction:column;align-items:center">
          <div style="display:flex;align-items:center;justify-content:center;gap:3px;flex-wrap:wrap">
            <span data-act="seat" data-arg="${p.id}" data-chain-marker-target="1" data-round-index="${i}" data-player-id="${U.esc(pid)}" title="${U.esc(c.name + '・' + p.name)}（第 ${k + 1} 棒；可在此放置個人標記）"
              style="width:28px;height:28px;border-radius:50%;background:${c.hex};color:${c.text};display:inline-flex;align-items:center;justify-content:center;font-weight:900;font-size:13px;cursor:pointer;flex-shrink:0;${ringStyle}">${U.esc(ch)}</span>
            ${personalMarksHtml}
            ${affectedIcons}
            ${skillBadge}
          </div>
          ${arrowDown}
        </div>`;
      }).join('');
      return `<div class="note" style="display:flex;flex-direction:column;align-items:center;padding:6px 4px;min-width:0">
        <div class="xs b" style="margin-bottom:4px;border-bottom:1px dashed rgba(0,0,0,0.2);width:100%;text-align:center;padding-bottom:2px">R${i + 1}</div>
        <div style="display:flex;flex-direction:column;align-items:center;width:100%">${nodes}</div>
      </div>`;
    }).join('');

    const markerPanel = UI.byId('chainMarkerPanel') || UI.byId('chains');
    bindChainMarkerEvents(markerPanel);
    // 工具列與時序內容使用不同且穩定的 DOM 容器，避免 renderChains 覆寫工具列或事件根節點。
    UI.html('chains', `<div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;align-items:start">${colsHtml}</div>`);
  }

  function renderVotes(room) {
    if (!room || !room.rounds.length) { UI.html('votePager', ''); return UI.html('voteBody', '<div class="xs mute">開局後才會抽出當回合四尊獸首</div>'); }
    S.voteRound = clampRound(S.voteRound, room);
    const rd = room.rounds[S.voteRound], vr = rd.voteResults, over = room.status === 'gameover';
    UI.html('votePager', UI.pager('vround', S.voteRound, room.rounds.length));
    UI.html('voteBody', `<div class="col" style="gap:5px">${rd.beasts.map(b => {
      const n = vr ? vr.totals[b.name] : 0, chips = vr ? vr.chips[b.name] : [];
      let badge = '';
      if (over) badge = `<b class="${b.isReal ? 'jade' : 'red'}">[${b.isReal ? '真品' : '贗品'}]</b>`;
      else if (vr && vr.rank1.name === b.name) badge = '<b class="gold">[🥇封存]</b>';
      else if (vr && vr.rank2.name === b.name) badge = `<b class="${vr.rank2.isReal ? 'jade' : 'red'}">[🥈${vr.rank2.isReal ? '真品' : '贗品'}]</b>`;
      const dots = chips.map(c => `<span class="dot" style="background:${(GD.SEAL_COLORS.find(x => x.id === c.colorId) || GD.SEAL_COLORS[0]).hex}" title="${U.esc(c.voterName)}"></span>`).join('');
      return `<div class="vote-row" data-act="chips" data-arg="${rd.roundNum}|${b.name}"><span class="row" style="gap:5px"><b class="lg zodiac-name">${b.name}</b>${badge}<span>${dots}</span></span><b class="mono sm">${vr ? n + ' 票' : '未開票'}</b></div>`;
    }).join('')}</div>`);
  }
  UI.on('chips', arg => {
    const [rn, name] = arg.split('|'), room = Net.room(), rd = room.rounds[+rn - 1];
    if (!rd || !rd.voteResults) return UI.toast(`第 ${rn} 回合尚未開票`);
    const by = {};
    rd.voteResults.chips[name].forEach(c => { by[c.voterId] = (by[c.voterId] || 0) + 1; });
    const rows = Object.entries(by).map(([id, n]) => `<div class="row between">${UI.seal(U.byId(room, id))}<b class="red mono">${n} 票</b></div>`).join('');
    UI.modal(`<div class="panel-h"><span>第 ${rn} 回合【${name}】籌碼明細</span><button class="btn red" data-act="close">✕</button></div><div class="col">${rows || '<div class="mute">沒有人投給它</div>'}</div>`);
  });

  function renderSpeeches(room) {
    if (!room || !room.rounds.length) { UI.html('speechPager', ''); return UI.html('speechBody', '<div class="xs mute">開局後，全場發言會即時記錄在這裡。</div>'); }
    S.speechRound = clampRound(S.speechRound, room);
    const rd = room.rounds[S.speechRound];
    UI.html('speechPager', UI.pager('sround', S.speechRound, room.rounds.length));
    UI.html('speechBody', rd.speeches.length ? rd.speeches.map(sp => {
      const p = U.byId(room, sp.playerId);
      const actorIsBot = typeof sp.actorIsBotAtTime === 'boolean' ? sp.actorIsBotAtTime : sp.source !== 'human';
      const isHuman = !actorIsBot;
      const actorName = sp.actorNameAtTime || sp.speakerName || (p && p.name) || '玩家';
      const actorColor = sp.actorColorAtTime || sp.colorId || (p && p.colorId);
      const sealPlayer = p ? { ...p, name: actorName, colorId: actorColor || p.colorId } : null;
      const historicalSource = sp.actorSourceAtTime || sp.source;
      return `<div class="say ${isHuman ? 'human' : ''} ${historicalSource === 'gemini' ? 'gem' : ''}">
        <div class="row between">${sealPlayer ? UI.seal(sealPlayer, `data-act="seat" data-arg="${p.id}" style="cursor:pointer"`) : `<span class="pill">${U.esc(actorName)}</span>`}<span class="xs mono mute">R${rd.roundNum} ${U.esc(sp.time || '')}</span></div>
        <div class="sm">${U.esc(sp.text)}</div></div>`;
    }).join('') : `<div class="xs mute center" style="padding:20px 0">第 ${rd.roundNum} 回合尚無發言</div>`);
  }

  GD.ChainMarkers = { count: countChainMarks, save: saveChainMark, max: MAX_CHAIN_PERSONAL_MARKS };


})(window.GD);
