/* ============================================================================
 * ui/console.js — 中央下方「操作台」（支援觀戰者檢視開票與推進下一回合）
 * ========================================================================== */
(function (GD) {
  'use strict';
  const { U, UI, Net, Engine, Rules } = GD;
  const MuseContract = GD.MuseTerminalContract;
  const S = UI.state;
  const RESULT_HOLD_MS = 1000;
  const autoAdvanceScheduled = new Set();
  let lastInspectionRevealKey = '';
  let inspectionHoldUntil = 0;
  let inspectionHoldTimer = 0;
  let lastSkillRevealKey = '';
  let skillHoldUntil = 0;
  let skillHoldTimer = 0;
  let pendingSkillSelection = null;

  let startFailureMessage = '';
  let startFailureRoomId = '';

  function reportStartFailure(message) {
    startFailureMessage = String(message || '開局失敗：未取得伺服器成功確認。');
    const activeRoom = Net.room();
    startFailureRoomId = String(activeRoom && activeRoom.roomId || '');
    console.error('[startNow] ' + startFailureMessage);
    if (UI.toast) UI.toast(startFailureMessage, 'warn');
    if (UI.render) UI.render();
  }

  function revealRoundKey(gameId, roundNum) {
    return `${String(gameId || '')}|${Number(roundNum)}`;
  }

  function pendingSkillFor(room, me, rd) {
    const pending = pendingSkillSelection;
    if (!pending) return null;
    if (!room || !me || !rd || pending.gameId !== String(room.gameId || '') ||
        pending.roundNum !== Number(rd && rd.roundNum) ||
        pending.playerId !== String(me && me.id || '') ||
        room.status !== 'playing' || room.currentTurnPlayerId !== me.id ||
        Engine.log(room, me.id).step !== 'b') {
      pendingSkillSelection = null;
      return null;
    }
    return pending;
  }

  // 藥不然與老朝奉互相知道身分。偷襲老朝奉要多確認一次，被偷襲的老朝奉會看到特別的提示。
  // 終局鑑人：老朝奉與藥不然是彼此認識的同伴，防呆——互相不出現在對方的指認選項裡。
  const partnerRoleOf = me => me && me.role === '老朝奉' ? '藥不然' : me && me.role === '藥不然' ? '老朝奉' : '';
  UI.isPersonVoteBlocked = (room, me, targetId) => {
    const partnerRole = partnerRoleOf(me), target = room && room.players.find(p => p && String(p.id) === String(targetId));
    return !!(partnerRole && target && target.role === partnerRole);
  };
  const isLaoTarget = (room, id) => {
    const lao = room && room.players.find(p => p && p.role === '老朝奉');
    return !!lao && String(lao.id) === String(id);
  };
  UI.isLaoTarget = isLaoTarget;
  UI.ambushNotice = function (room, me) {
    if (!room || !me || !Rules.isBlind(me)) return '';
    if (me.role === '老朝奉') {
      const yao = room.players.find(p => p && p.role === '藥不然');
      const direct = yao && (room.rounds || []).some(r => r && r.turnLogs && r.turnLogs[yao.id] && String(r.turnLogs[yao.id].ambushTargetId || '') === String(me.id));
      if (direct) return '💔 藥不然狠心偷襲了你，他可能受到逼迫。';
    }
    return '';
  };

  function chooseSkillTarget(kind, target) {
    const room = Net.room(), me = UI.me(), rd = room && U.curRound(room);
    if (!room || !me || !rd || room.status !== 'playing' ||
        room.currentTurnPlayerId !== me.id || Engine.log(room, me.id).step !== 'b') return;
    const roleForKind = { fang: '方震', yao: '藥不然', zheng: '鄭國渠' };
    if (me.role !== roleForKind[kind]) return;
    if (kind === 'fang') {
      const checked = Engine.fangCheckedIds ? Engine.fangCheckedIds(room, me.id) : new Set();
      if (checked.has(String(target))) return UI.toast('這位掌眼人前幾輪已經查驗過了！', 'warn');
      if (!U.byId(room, target) || String(target) === String(me.id)) return;
    } else if (kind === 'yao') {
      if (!U.byId(room, target) || String(target) === String(me.id)) return;
    } else if (!rd.beasts.some(beast => beast.name === target)) return;
    pendingSkillSelection = {
      gameId: String(room.gameId || ''), roundNum: Number(rd.roundNum),
      playerId: String(me.id), kind, target: String(target)
    };
    UI.render();
  }

  function chooseLaoAction(active) {
    const room = Net.room(), me = UI.me(), rd = room && U.curRound(room);
    if (!room || !me || me.role !== '老朝奉' || !rd || room.status !== 'playing' ||
        room.currentTurnPlayerId !== me.id || Engine.log(room, me.id).step !== 'b') return;
    pendingSkillSelection = {
      gameId: String(room.gameId || ''), roundNum: Number(rd.roundNum),
      playerId: String(me.id), kind: 'lao', active: !!active
    };
    UI.render();
  }

  GD.bus.on('voteRevealComplete', reveal => {
    if (!reveal || !reveal.gameId || !Number.isFinite(Number(reveal.roundNum))) return;
    const key = revealRoundKey(reveal.gameId, reveal.roundNum);
    if (autoAdvanceScheduled.has(key)) return;
    autoAdvanceScheduled.add(key);
    const remainingPause = Math.max(0, 2000 - Math.max(0, Date.now() - Number(reveal.completedAt || Date.now())));
    setTimeout(async () => {
      document.querySelectorAll('#console .vote-advance').forEach(button => { button.disabled = false; });
      const active = Net.room();
      const rd = active && active.rounds && active.rounds[active.currentRoundIdx];
      if (!active || active.status !== 'voting' || String(active.gameId || '') !== String(reveal.gameId) ||
          !rd || Number(rd.roundNum) !== Number(reveal.roundNum) || !rd.voteResults) return;
      if (Net.mode() === 'online' &&
          !(GD.RoomSecurity && GD.RoomSecurity.isCoordinator && GD.RoomSecurity.isCoordinator(active))) return;
      const advanced = await Net.act(draft => {
        const current = draft.rounds && draft.rounds[draft.currentRoundIdx];
        if (draft.status !== 'voting' || String(draft.gameId || '') !== String(reveal.gameId) ||
            !current || Number(current.roundNum) !== Number(reveal.roundNum) || !current.voteResults) return false;
        return Engine.advance(draft);
      });
      if (!advanced && UI.toast) UI.toast('自動推進未完成，請使用下方按鈕繼續。', 'warn');
      if (!advanced && UI.render) UI.render();
    }, remainingPause);
  });

  const colorBtn = (p, act, label, disabled = false) => {
    const c = U.colorOf(p);
    const disAttr = disabled ? 'disabled style="background:' + c.hex + ';color:' + c.text + ';opacity:0.35;cursor:not-allowed;filter:grayscale(45%)"'
                             : `style="background:${c.hex};color:${c.text}"`;
    return `<button class="btn" ${disAttr} data-act="${act}" data-arg="${p.id}">${label ? U.esc(label) + '<br>' : ''}<b>${U.esc(p.name)}</b></button>`;
  };

  function voteProgressMarkup(room, phase, rd) {
    const progress = room && room.voteProgress;
    const roundNum = phase === 'beast' && rd ? Number(rd.roundNum) : null;
    const matches = progress && String(progress.phase) === phase &&
      String(progress.gameId || '') === String(room.gameId || '') &&
      (phase !== 'beast' || Number(progress.roundNum) === roundNum);
    if (matches) {
      const total = Math.max(0, Number(progress.totalCount) || 0);
      const submitted = Math.max(0, Math.min(total, Number(progress.submittedCount) || 0));
      const pending = Math.max(0, total - submitted);
      return `<div class="note center" style="margin:0 0 12px;padding:10px 12px;border:1px solid rgba(34,197,94,.28)">
        <div class="b">📊 投票進度：已提交 <span class="jade">${submitted} / ${total}</span></div>
        <div class="sm ${pending ? 'red' : 'jade'} b" style="margin-top:3px">${pending ? `尚有 ${pending} 位玩家未投票` : '全員已提交，正在封存票單'}</div>
        <div class="xs mute" style="margin-top:3px">只顯示提交人數，不公開票向、籌碼或指認目標</div>
      </div>`;
    }
    if (Net.mode() === 'online') {
      return `<div class="note center" style="margin:0 0 12px;padding:9px 12px"><span class="xs mute">正在同步全員投票進度…</span></div>`;
    }
    let submitted = 0, total = (room.players || []).length;
    if (phase === 'beast' && rd) submitted = Object.keys(rd.votes || {}).length;
    else if (phase === 'person') submitted = Object.keys(room.personVotes || {}).length;
    submitted = Math.max(0, Math.min(total, submitted));
    const pending = Math.max(0, total - submitted);
    return `<div class="note center" style="margin:0 0 12px;padding:10px 12px">
      <div class="b">📊 投票進度：已提交 <span class="jade">${submitted} / ${total}</span></div>
      <div class="sm ${pending ? 'red' : 'jade'} b" style="margin-top:3px">${pending ? `尚有 ${pending} 位玩家未投票` : '全員已提交'}</div>
    </div>`;
  }

  UI.renderConsole = function (room, me, rd) {
    const box = UI.byId('console');
    const st = room.status;

    // ★ 若不是房內的 8 位玩家（例如由房主手動移出並交由電腦接管）
    if (!me) {
      const isSpec = (room.spectators || []).some(s => s.id === Net.myId);
      // 若剛好處於「開票結果出爐」階段，讓觀戰者也能看到開票結果並點擊「進入下一回合」！
      if (st === 'voting' && rd && rd.voteResults) {
        const a = rd.voteResults.rank1, b = rd.voteResults.rank2;
        return UI.html(box, `<div class="center b lg">📊 第 ${rd.roundNum} 回合開票結果</div>
          <div class="grid g2"><div class="note"><b class="gold">🥇 第一名（${a.votes} 票）</b><div class="xl b">【${a.name}】</div><div class="xs mute">🔒 真偽封存</div></div>
          <div class="note"><b class="jade">🥈 第二名（${b.votes} 票）</b><div class="xl b">${b.name}</div><b class="sm ${b.isReal ? 'jade' : 'red'}">${b.isReal ? '✓ 真品' : '✕ 贗品'}</b></div></div>
          <button class="btn red big block vote-advance" data-act="advance" disabled>${room.currentRoundIdx < 2 ? '進入下一回合（抽新獸首、籌碼累積）➔' : '進入終局鑑人 🎯'}</button>`);
      }
      if (isSpec) {
        const progress = st === 'voting' && rd && !rd.voteResults
          ? voteProgressMarkup(room, 'beast', rd)
          : '';
        return UI.html(box, `${progress}<div class="mute center b" style="font-size:1.1rem;padding:15px;color:#9ca3af">👀 您目前為「觀戰者」（沒有投票權），可隨時觀看局勢。</div>`);
      }
      return UI.html(box, '<div class="mute center">您尚未入座</div>');
    }

    if (st === 'waiting') {
      const onlineRoom = Net.mode() === 'online' || String(room.mode || '').toLowerCase() === 'online';
      const humanPlayers = room.players.filter(player => player && !player.isBot &&
        String(player.seatStatus || 'active') === 'active');
      const humanSeats = onlineRoom
        ? new Set(humanPlayers.map(player => Number(player.seatIndex))
          .filter(index => Number.isInteger(index) && index >= 0 && index < 8)).size
        : humanPlayers.length;
      const seatIndexes = room.players.map(player => Number(player && player.seatIndex));
      const seatsUniqueAndValid = seatIndexes.length === 8 &&
        seatIndexes.every(index => Number.isInteger(index) && index >= 0 && index < 8) &&
        new Set(seatIndexes).size === 8;
      const isFull = humanSeats === 8 && room.players.length === 8 &&
        humanPlayers.length === 8 && (!onlineRoom || seatsUniqueAndValid);
      const trustedHost = !onlineRoom || (!!(GD.RoomSecurity &&
        GD.RoomSecurity.isCoordinator(room) && GD.RoomSecurity.hasAuthority(room)) &&
        !!me && String(room.hostId || '') === String(me.id || '') &&
        String(Net.myId || '') === String(room.hostId || ''));
      const startError = startFailureMessage && startFailureRoomId === String(room.roomId || '')
        ? `<div class="note center sm" role="alert" style="border:1px solid rgba(220,38,38,.55);white-space:normal;overflow-wrap:anywhere">${U.esc(startFailureMessage)}</div>`
        : '';
      const startControl = isFull && trustedHost
        ? `<button class="btn red big block" data-act="startNow">🎮 全真人 8 人就緒・立即開始遊戲 ➔</button>`
        : isFull
          ? `<div class="note center sm">8 位真人已入座，等待可信房主開始。</div>`
          : `<div class="note center sm">⏳ 等待真人掌眼人入座（目前 ${humanSeats} / 8 人，滿 8 位真人即可開始）</div>`;
      return UI.html(box, `<div class="center col"><b class="lg">真人入座 ${humanSeats} / 8</b>
        ${startError}
        <p class="sm" style="margin:0">開局前可點「◀ 換座 ▶」調整發言順序，並選擇印章顏色。多人連線時請其他玩家用同一個房號加入。</p>
        ${startControl}</div>`);
    }

    if (st === 'playing') {
      const cur = U.byId(room, room.currentTurnPlayerId);
      if (!cur || cur.id !== me.id) {
        return UI.html(box, `<div class="center b red">⏳ 等待【${U.esc(cur ? cur.name : '其他人')}】查驗獸首與施放技能…${cur && cur.isBot ? '<div class="xs mute">電腦思考中</div>' : ''}</div>`);
      }
      const log = Engine.log(room, me.id), quota = Rules.inspectQuota(me);
      const latestInspection = log.inspect && log.inspect[log.inspect.length - 1];
      const skillResult = me.role === '方震' && log.fangTargetId
        ? log.ability
        : me.role === '鄭國渠' && log.skillTag && String(log.skillTag).startsWith('⛓️封')
          ? `已封鎖【${rd.blockedBeast || ''}】`
          : me.role === '老朝奉' && log.skillTag === '🎭擾亂'
            ? log.ability
          : me.role === '藥不然' && log.ambushTargetId
            ? log.ability
            : '';
      if (skillResult) {
        const skillKey = [room.gameId, rd.roundNum, me.id, skillResult].join('|');
        if (skillKey !== lastSkillRevealKey) {
          lastSkillRevealKey = skillKey;
          skillHoldUntil = Date.now() + RESULT_HOLD_MS;
          clearTimeout(skillHoldTimer);
          skillHoldTimer = setTimeout(() => { if (UI.render) UI.render(); }, RESULT_HOLD_MS + 10);
        }
        if (Date.now() < skillHoldUntil) {
          return UI.html(box, `<div class="inspection-result"><div class="xs mute">技能結果</div><strong>${U.esc(skillResult)}</strong></div>`);
        }
      }
      if (latestInspection) {
        const inspectionKey = [room.gameId, rd.roundNum, me.id, latestInspection.beastName, latestInspection.resultText].join('|');
        if (inspectionKey !== lastInspectionRevealKey) {
          lastInspectionRevealKey = inspectionKey;
          inspectionHoldUntil = Date.now() + RESULT_HOLD_MS;
          clearTimeout(inspectionHoldTimer);
          inspectionHoldTimer = setTimeout(() => { if (UI.render) UI.render(); }, RESULT_HOLD_MS + 10);
        }
        if (inspectionKey === lastInspectionRevealKey && Date.now() < inspectionHoldUntil) {
          return UI.html(box, `<div class="inspection-result"><div class="xs mute">查驗結果</div><strong>${U.esc(latestInspection.resultText)}</strong></div>`);
        }
      }

      if (log.step === 'a') {
        return UI.html(box, `<div class="row between wrap"><b class="red sm">步驟 1：點牌桌中央的獸首查驗（${log.inspect.length}/${quota}）</b><span class="stamp">${me.role}</span></div>
          <div class="grid g4">${rd.beasts.map(b => {
            const f = log.inspect.find(i => i.beastName === b.name);
            const dis = f || log.inspect.length >= quota;
            return `<button class="btn ${f ? 'red' : ''}" ${dis ? 'disabled' : ''} data-act="inspect" data-arg="${b.name}"><b class="xl">${b.name}</b><br><span class="xs">${f ? U.esc(f.resultText.replace(/^【.】\s*/, '')) : '查驗'}</span></button>`;
          }).join('')}</div>`);
      }

      if (log.step === 'b') {
        const others = room.players.filter(p => p.id !== me.id);
        const pendingSkill = pendingSkillFor(room, me, rd);
        const fb = log.inspect.length ? `<div class="live-text center">🔍 ${U.esc(log.inspect.map(i => i.resultText).join(' ｜ '))}</div>` : '';
        if (Rules.isBlind(me)) {
          return UI.html(box, `${fb}<div class="note evil center">${U.esc(UI.ambushNotice(room, me)) || '💥 你遭到偷襲，技能被封鎖！'}</div><button class="btn gold block" data-act="skill" data-arg="skip">下一步：指定傳遞玩家 ➔</button>`);
        }
        let skill = `<div class="center sm">【${me.role}】沒有主動技能。</div><button class="btn gold block" data-act="skill" data-arg="skip">下一步：指定傳遞玩家 ➔</button>`;
        if (me.role === '方震') {
          const checkedSet = Engine.fangCheckedIds ? Engine.fangCheckedIds(room, me.id) : new Set();
          skill = log.fangTargetId
            ? `<div class="live-text center">${U.esc(log.ability)}</div><button class="btn gold block" data-act="skill" data-arg="skip">下一步 ➔</button>`
            : pendingSkill && pendingSkill.kind === 'fang'
              ? `<div class="note center"><b>確認查驗對象</b><div class="lg b mt">${U.esc((U.byId(room, pendingSkill.target) || {}).name || '')}</div><div class="row mt"><button class="btn jade grow" data-act="confirmSkill">確認施放</button><button class="btn" data-act="cancelSkill">重新選擇</button></div></div>`
              : `<b class="red sm">【方震】請選擇查驗 1 位玩家的陣營（已查驗過的人已鎖定）</b>
               <div class="grid g4 wrapsm">${others.map(p => colorBtn(p, 'skillFang', checkedSet.has(p.id) ? '🔒已查驗' : '選擇', checkedSet.has(p.id))).join('')}</div>`;
        }
        else if (me.role === '老朝奉') skill = pendingSkill && pendingSkill.kind === 'lao'
          ? `<div class="note center"><b>確認擾亂技能</b><div class="sm mt">${pendingSkill.active ? '啟動後續查驗反轉' : '本輪不發動'}</div><div class="row mt"><button class="btn red grow" data-act="confirmSkill">確認</button><button class="btn" data-act="cancelSkill">返回</button></div></div>`
          : `<b class="red sm">【老朝奉】是否啟動擾亂（反轉其後好人的查驗）？</b>
          <div class="grid g2"><button class="btn red" data-act="skillLaoPick" data-arg="1">啟動擾亂</button><button class="btn" data-act="skill" data-arg="skip">不發動</button></div>`;
        else if (me.role === '藥不然') skill = pendingSkill && pendingSkill.kind === 'yao'
          ? (pendingSkill.laoAsked ? `<div class="note evil center"><b class="lg">你忍心嗎？</b><div class="mt">【${U.esc((U.byId(room, pendingSkill.target) || {}).name || '')}】是你的秘密同伴老朝奉，偷襲他會讓他失去查驗與技能。</div><div class="row mt"><button class="btn red grow" data-act="confirmSkill">忍痛偷襲</button><button class="btn" data-act="cancelSkill">我再想想</button></div></div>` : `<div class="note center"><b>確認偷襲對象</b><div class="lg b mt">${U.esc((U.byId(room, pendingSkill.target) || {}).name || '')}</div><div class="row mt"><button class="btn red grow" data-act="confirmSkill">確認施放</button><button class="btn" data-act="cancelSkill">重新選擇</button></div></div>`)
          : `<b class="red sm">【藥不然】選擇偷襲 1 人（已行動者效果延到下回合）</b>
          <div class="grid g4 wrapsm">${others.map(p => colorBtn(p, 'skillYao', '選擇')).join('')}</div><button class="btn block" data-act="skill" data-arg="skip">本輪不偷襲 ➔</button>`;
        else if (me.role === '鄭國渠') skill = pendingSkill && pendingSkill.kind === 'zheng'
          ? `<div class="note center"><b>確認封鎖獸首</b><div class="lg b mt">【${U.esc(pendingSkill.target)}】</div><div class="row mt"><button class="btn red grow" data-act="confirmSkill">確認施放</button><button class="btn" data-act="cancelSkill">重新選擇</button></div></div>`
          : `<b class="red sm">【鄭國渠】選擇封鎖 1 尊獸首（使其無法辨別）</b>
          <div class="grid g4 beast-pick">${rd.beasts.map(b => `<button class="btn red" data-act="skillZheng" data-arg="${U.esc(b.name)}">選擇【${U.esc(b.name)}】</button>`).join('')}</div><button class="btn block" data-act="skill" data-arg="skip">本輪不封鎖 ➔</button>`;
        return UI.html(box, `${fb}${skill}`);
      }

      const left = Engine.remainingToAct(room);
      return UI.html(box, left.length
        ? `<b class="red sm">步驟 3：指定下一位接手查驗的玩家（也可直接點牌桌座位）</b><div class="grid g4 wrapsm">${left.map(p => colorBtn(p, 'pass')).join('')}</div>`
        : `<button class="btn red big block" data-act="pass" data-arg="">🏛️ 全員查驗完畢！由尾家左手邊開始順時針發言 ➔</button>`);
    }

    if (st === 'discussion') {
      const sp = U.byId(room, room.currentSpeakerId), mine = sp && sp.id === me.id;
      return UI.html(box, `<div class="center b ${mine ? 'red' : ''}">${mine ? '📢 輪到您發言！請在右側開啟語音或打字後，按下「送出發言」' : `🗣️ 正在聆聽【${U.esc(sp ? sp.name : '')}】發言…`}</div>`);
    }

    if (st === 'voting') {
      const progress = voteProgressMarkup(room, 'beast', rd);
      const settlement = UI.settlementControlHtml ? UI.settlementControlHtml(room, 'beast') : '';
      const ownVoteStatus = typeof Net.ownVoteStatus === 'function' ? Net.ownVoteStatus(room, 'beast') : 'none';
      const myAvail = Engine.availableChips ? Engine.availableChips(room, me.id) : me.voteBank;
      if (rd.voteResults) {
        const a = rd.voteResults.rank1, b = rd.voteResults.rank2;
        return UI.html(box, `<div class="center b lg">📊 第 ${rd.roundNum} 回合開票結果</div>
          <div class="grid g2"><div class="note"><b class="gold">🥇 第一名（${a.votes} 票）</b><div class="xl b">【${a.name}】</div><div class="xs mute">🔒 真偽封存</div></div>
          <div class="note"><b class="jade">🥈 第二名（${b.votes} 票）</b><div class="xl b">【${b.name}】</div><b class="sm ${b.isReal ? 'jade' : 'red'}">${b.isReal ? '✓ 真品' : '✕ 贗品'}</b></div></div>
          <button class="btn red big block vote-advance" data-act="advance" disabled>${room.currentRoundIdx < 2 ? '進入下一回合（抽新獸首、籌碼累積）➔' : '進入終局鑑人 🎯'}</button>`);
      }
      if (ownVoteStatus === 'checking') return UI.html(box, `${progress}${settlement}<div class="center b" style="padding:18px">🔎 正在確認你是否已提交本輪票單…<div class="xs mute" style="margin-top:6px">確認完成前暫時鎖定投票，避免重新整理後重複提交。</div></div>`);
      if (ownVoteStatus === 'error') return UI.html(box, `${progress}${settlement}<div class="center b red" style="padding:14px">⚠️ 目前無法確認你自己的票單狀態，已暫時鎖定投票以避免重複提交。<button class="btn block" style="margin-top:8px" data-act="retryOwnVoteRestore" data-arg="beast">重新確認我的票單</button></div>`);
      if (rd.votes[me.id] !== undefined || ownVoteStatus === 'submitted') return UI.html(box, `${progress}${settlement}<div class="center b jade">✓ 伺服器已確認收到你的投票（保留 ${me.voteBank} 票到下輪）。${Net.mode() === 'online' ? '等待其他玩家完成提交；票向尚未公開。' : '票向尚未公開。'}</div>`);
      if (S.voteSubmitting && Number(S.voteSubmitRound) === Number(rd.roundNum)) {
        return UI.html(box, `${progress}${settlement}<div class="center b" style="padding:18px">⏳ 正在向伺服器確認你的投票…<div class="xs mute" style="margin-top:6px">請保持此頁開啟；收到確認前不會清除你的籌碼配置。</div></div>`);
      }
      const used = U.sum(Object.values(S.ballot)), keep = Math.max(0, myAvail - used);
      return UI.html(box, `${progress}${settlement}<div class="row between wrap"><b class="sm">🗳️ 可用 <span class="red">${myAvail}</span> 票｜已配 ${used}｜保留 <span class="jade">${keep}</span></b><a href="#" class="xs red b" data-act="ballotReset">重設</a></div>
        <div class="grid g4 wrapsm ballot-grid">${rd.beasts.map(b => `<div class="panel sm center"><b class="xl">${b.name}</b><div class="row center"><button class="btn sq" data-act="ballot" data-arg="${b.name}|-1">−</button><b class="mono lg" style="min-width:22px">${S.ballot[b.name] || 0}</b><button class="btn gold sq" data-act="ballot" data-arg="${b.name}|1">＋</button></div></div>`).join('')}</div>
        <button class="btn red big block" data-act="ballotSend">確認投出 ${used} 票（保留 ${keep} 票）🗳️</button>`);
    }

    if (st === 'person_voting') {
      const ownVoteStatus = typeof Net.ownVoteStatus === 'function' ? Net.ownVoteStatus(room, 'person') : 'none';
      if (ownVoteStatus === 'checking') return UI.html(box, '<div class="center b" style="padding:18px">🔎 正在確認你是否已提交人物指認票…<div class="xs mute" style="margin-top:6px">確認完成前暫時鎖定指認，避免重新整理後重複提交。</div></div>');
      if (ownVoteStatus === 'error') return UI.html(box, '<div class="center b red" style="padding:14px">⚠️ 目前無法確認你自己的指認票狀態，已暫時鎖定以避免重複提交。<button class="btn block" style="margin-top:8px" data-act="retryOwnVoteRestore" data-arg="person">重新確認我的指認票</button></div>');
      if (room.personVotes[me.id] || ownVoteStatus === 'submitted') return UI.html(box, `<div class="center b jade">✓ 伺服器已確認收到你的指認票。${Net.mode() === 'online' ? '等待其他玩家完成提交；目標尚未公開。' : '目標尚未公開。'}</div>`);
      if (S.personVoteSubmitting) return UI.html(box, `<div class="center b" style="padding:18px">⏳ 正在向伺服器確認你的人物指認票…<div class="xs mute" style="margin-top:6px">收到確認前請保持此頁開啟。</div></div>`);
      const title = { '老朝奉': '你是【老朝奉】！指認誰是【許願】（抓中好人少 2 分）', '藥不然': '你是【藥不然】！指認誰是【方震】（抓中好人少 1 分）', '鄭國渠': '你是【鄭國渠】，你的鑑人票無效，仍請投票' }[me.role] || '🎯 指認誰是幕後黑手【老朝奉】？';
      return UI.html(box, `<b class="red sm">${title}</b><div class="grid g4 wrapsm">${room.players.filter(p => p.id !== me.id && !UI.isPersonVoteBlocked(room, me, p.id)).map(p => colorBtn(p, 'pvote', '指認')).join('')}</div>`);
    }

    UI.html(box, '<div class="center b red">👇 向下捲動查看終局揭曉、全員查驗明細與推理覆盤 👇</div>');
  };

  /* ---------------- 動作 ---------------- */
  const act = fn => (arg, el) => { const me = UI.me(); if (me) Net.act(r => fn(r, me, arg, el)); };

  UI.on('startNow', async () => {
    startFailureMessage = '';
    startFailureRoomId = '';
    const active = Net.room();
    const me = UI.me();
    if (!active || !me) {
      reportStartFailure('開局失敗：目前畫面沒有有效的房間或本人座位資料，請重新同步房間。');
      return;
    }
    const onlineRoom = Net.mode() === 'online' || String(active.mode || '').toLowerCase() === 'online';
    if (onlineRoom && (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(active) ||
        !GD.RoomSecurity.hasAuthority(active) ||
        String(active.hostId || '') !== String(me.id || '') ||
        String(Net.myId || '') !== String(active.hostId || ''))) {
      reportStartFailure('線上房間只能由目前已完成可信座位授權的房主開始對局。');
      return;
    }
    const activeSeatIndexes = active.players.map(player => Number(player && player.seatIndex));
    const validSeatIndexes = !onlineRoom || (activeSeatIndexes.length === 8 &&
      activeSeatIndexes.every(index => Number.isInteger(index) && index >= 0 && index < 8) &&
      new Set(activeSeatIndexes).size === 8);
    const validRoster = active.players.length === 8 && validSeatIndexes &&
      active.players.every(player => player && !player.isBot &&
        String(player.seatStatus || 'active') === 'active');
    if (!validRoster) {
      reportStartFailure('開局條件不符：必須 8 位真人全部有效入座、座位編號完整且不可重複；線上房間不補電腦。');
      return;
    }
    try {
      let preflight = null;
      if (onlineRoom) {
        if (!GD.RoomSecurity || typeof GD.RoomSecurity.preflightStart !== 'function') {
          reportStartFailure('開局授權失敗：目前版本沒有載入可信座位授權檢查器，已阻止開局。');
          return;
        }
        preflight = await GD.RoomSecurity.preflightStart(active);
        if (!preflight || preflight.ok !== true) {
          reportStartFailure(preflight && preflight.message || '全體真人座位授權檢查未通過，已阻止開局。');
          return;
        }
        await GD.RoomSecurity.authorizeStart(active);
      }
      const started = await Net.act(r => {
        const transactionOnline = Net.mode() === 'online' || String(r.mode || '') === 'online';
        if (transactionOnline &&
            (!GD.RoomSecurity || !GD.RoomSecurity.isPreflightCurrent(r, preflight))) return false;
        return r.players.length === 8 && Engine.start(r);
      }, onlineRoom ? {
        requireTrustedSeatAuthorization: true,
        seatAuthorizationPreflight: preflight,
        throwOnFinalError: true
      } : { throwOnFinalError: true });
      if (!started) {
        reportStartFailure(onlineRoom
          ? '線上開局交易未提交：Net/Firestore 回傳 false，請檢查座位名單、授權世代與房間狀態後再試。'
          : '開局未完成：房間狀態或玩家資料不符合開局條件。');
        return;
      }
      startFailureMessage = '';
      startFailureRoomId = '';
      if (UI.render) UI.render();
    } catch (error) {
      const code = error && error.code ? ' [' + String(error.code) + ']' : '';
      reportStartFailure('開局失敗' + code + '：' + String(error && error.message || error || '未知錯誤'));
    }
  });

  UI.on('skill', act((r, me, a) => {
    if (a === 'skip') return Engine.skill(r, me.id, { kind: 'skip' });
    const [k, v] = a.split(':');
    return Engine.skill(r, me.id, k === 'lao' ? { kind: 'lao', active: v === '1' } : { kind: 'zheng', beast: v });
  }));
  UI.on('skillFang', id => chooseSkillTarget('fang', id));
  UI.on('skillYao', id => chooseSkillTarget('yao', id));
  UI.on('skillZheng', beast => chooseSkillTarget('zheng', beast));
  UI.on('skillLaoPick', value => chooseLaoAction(value === '1'));
  UI.on('cancelSkill', () => { pendingSkillSelection = null; UI.render(); });
  UI.on('confirmSkill', async () => {
    const room = Net.room(), me = UI.me(), rd = room && U.curRound(room);
    const pending = pendingSkillFor(room, me, rd);
    if (!pending || !room || !me || !rd) {
      pendingSkillSelection = null;
      UI.toast('技能選擇已失效，請重新選擇。', 'warn');
      UI.render();
      return;
    }
    // 偷襲老朝奉：第一次按「確認施放」先問「你忍心嗎？」，第二次才真的送出。
    if (pending.kind === 'yao' && isLaoTarget(room, pending.target) && !pending.laoAsked) {
      pending.laoAsked = true;
      UI.render();
      return;
    }
    let validationError = '';
    try {
      const ok = await Net.act(r => {
        const currentRound = U.curRound(r);
        const currentPlayer = U.byId(r, me.id);
        if (r.status !== 'playing' || String(r.gameId || '') !== pending.gameId ||
            !currentRound || Number(currentRound.roundNum) !== pending.roundNum ||
            String(r.currentTurnPlayerId || '') !== pending.playerId ||
            !currentPlayer || Engine.log(r, me.id).step !== 'b') return false;
        if (pending.kind === 'fang') {
          const checked = Engine.fangCheckedIds ? Engine.fangCheckedIds(r, me.id) : new Set();
          if (!U.byId(r, pending.target) || checked.has(pending.target)) {
            validationError = '這位掌眼人前幾輪已經查驗過了，請重新選擇。';
            return false;
          }
          return Engine.skill(r, me.id, { kind: 'fang', targetId: pending.target });
        }
        if (pending.kind === 'yao') {
          if (!U.byId(r, pending.target)) return false;
          return Engine.skill(r, me.id, { kind: 'yao', targetId: pending.target });
        }
        if (pending.kind === 'lao') {
          return Engine.skill(r, me.id, { kind: 'lao', active: pending.active === true });
        }
        if (pending.kind === 'zheng') {
          if (!currentRound.beasts.some(beast => beast.name === pending.target)) return false;
          return Engine.skill(r, me.id, { kind: 'zheng', beast: pending.target });
        }
        return false;
      });
      if (ok) {
        pendingSkillSelection = null;
        UI.toast('技能已確認施放。', 'ok');
      } else {
        UI.toast(validationError || '技能沒有執行，請重新確認目標。', 'warn');
      }
    } catch (error) {
      UI.toast(`技能確認失敗：${error && error.message || '請檢查連線後重試。'}`, 'warn');
    }
    UI.render();
  });
  UI.on('pass', act((r, me, id) => Engine.pass(r, me.id, id || null)));
  // ★ 允許觀戰者也能點擊「進入下一回合」推進牌局
  UI.on('advance', () => Net.act(r => Engine.advance(r)));
  UI.on('pvote', async targetId => {
    const room = Net.room(), me = UI.me();
    if (!room || !me || S.personVoteSubmitting) return;
    if (UI.isPersonVoteBlocked(room, me, targetId)) return UI.toast('這位是你的秘密同伴，不能指認。', 'warn');
    S.personVoteSubmitting = true;
    S.personVoteTarget = String(targetId || '');
    UI.render();
    try {
      const result = await Net.submitPersonVote(targetId);
      if (result && result.ok) UI.toast(result.serverConfirmed ? '✓ 伺服器已確認收到人物指認票' : '✓ 人物指認票已記錄', 'ok');
      else UI.toast(result && result.reason || '人物指認票沒有送出成功，請重試。', 'warn');
    } catch (error) {
      UI.toast(`人物指認票提交失敗：${error && error.message || '未知錯誤'}`, 'warn');
    } finally {
      S.personVoteSubmitting = false;
      S.personVoteTarget = null;
      UI.render();
    }
  });

  UI.on('ballot', arg => {
    const room = Net.room(), me = UI.me(); if (!me || !room || S.voteSubmitting) return;
    const maxAvail = Engine.availableChips ? Engine.availableChips(room, me.id) : me.voteBank;
    const [name, d] = arg.split('|'), cur = S.ballot[name] || 0, used = U.sum(Object.values(S.ballot));
    if (+d > 0 && used >= maxAvail) return UI.toast(`您目前最多只有 ${maxAvail} 張可用籌碼`, 'warn');
    if (cur + +d < 0) return;
    S.ballot[name] = cur + +d;
    UI.render();
  });
  UI.on('ballotReset', () => { if (S.voteSubmitting) return; S.ballot = {}; UI.render(); });
  UI.on('retryOwnVoteRestore', async phase => {
    const room = Net.room();
    if (!room || !['beast', 'person'].includes(String(phase || ''))) return;
    try {
      await Net.restoreOwnVoteReceipt(room, String(phase), true);
    } finally {
      UI.render();
    }
  });
  UI.on('ballotSend', async () => {
    const room = Net.room(), me = UI.me();
    if (!room || !me || S.voteSubmitting) return;
    const round = U.curRound(room);
    if (!round || round.voteResults || round.votes[me.id] !== undefined) return;
    const ballot = { ...S.ballot };
    if (document.body.classList.contains('muse-mode') && Number(round.roundNum) === 3) {
      const read = id => { const node = UI.byId(id); return node ? String(node.value || '').trim() : ''; };
      const availableChips = Engine.availableChips ? Engine.availableChips(room, me.id) : Number(me.voteBank || 0);
      const gate = MuseContract && MuseContract.r3Gate({
        pan1R1:read('museR3Pan1R1'), pan1R2:read('museR3Pan1R2'),
        pan2:read('museR3Pan2'), pan3:read('museR3Pan3'),
        pan4Budget:read('museR3Pan4Budget'), pan4Target:read('museR3Pan4Target')
      }, {
        seatIds:(room.players || []).filter(player => player && !player.isBot && player.seatStatus !== 'vacant').map(player => String(Number(player.seatIndex) + 1)),
        viewerId:String(Number(me.seatIndex) + 1), beastNames:(round.beasts || []).map(beast => String(beast.name || '')),
        availableChips, ballotUsed:U.sum(Object.values(ballot))
      });
      if (!gate || !gate.ok) {
        const message = gate && gate.message || 'MUSE R3 檢核器不可用，已停止投票。';
        const status = UI.byId('museR3GateStatus');
        if (status) { status.textContent = message; status.dataset.blocked = '1'; }
        UI.toast(message, 'warn');
        return;
      }
      const status = UI.byId('museR3GateStatus');
      if (status) { status.textContent = '六項盤點完成；籌碼配置符合預算，正在提交密封票單。'; status.dataset.blocked = '0'; }
    }
    S.voteSubmitting = true;
    S.voteSubmitRound = round.roundNum;
    UI.render();
    try {
      const result = await Net.submitVote(ballot);
      if (result && result.ok) {
        S.ballot = {};
        UI.toast(result.serverConfirmed ? '✓ 伺服器已確認收到你的投票' : '✓ 投票已記錄', 'ok');
      } else {
        UI.toast(result && result.reason || '投票沒有送出成功；籌碼配置已保留，請重試。', 'warn');
      }
    } catch (error) {
      UI.toast(`投票提交失敗：${error && error.message || '未知錯誤'}；籌碼配置已保留。`, 'warn');
    } finally {
      S.voteSubmitting = false;
      S.voteSubmitRound = null;
      UI.render();
    }
  });
})(window.GD);
