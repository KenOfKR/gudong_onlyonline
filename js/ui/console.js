/* ============================================================================
 * ui/console.js — 中央下方「操作台」（支援觀戰者檢視開票與推進下一回合）
 * ========================================================================== */
(function (GD) {
  'use strict';
  const { U, UI, Net, Engine, Rules } = GD;
  const S = UI.state;
  const autoAdvanceScheduled = new Set();
  let lastInspectionRevealKey = '';
  let inspectionHoldUntil = 0;
  let inspectionHoldTimer = 0;
  let lastSkillRevealKey = '';
  let skillHoldUntil = 0;
  let skillHoldTimer = 0;

  function revealRoundKey(gameId, roundNum) {
    return `${String(gameId || '')}|${Number(roundNum)}`;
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
      const isFull = room.players.length >= 8;
      const allHumans = room.players.every(p => !p.isBot);
      const startBtns = isFull
        ? `<button class="btn red big block" data-act="startNow">🎮 ${allHumans ? '全真人 8 人就緒・立即開始遊戲' : '全員入座完畢・立即開始遊戲'} ➔</button>`
        : `<div class="col" style="gap:8px;width:100%">
             <button class="btn gold big block" disabled style="opacity:0.65;cursor:not-allowed">⏳ 等待真人掌眼人入座（目前 ${room.players.length} / 8 人，滿 8 人即可開始）</button>
             <button class="btn red block" data-act="fill">🤖 補滿電腦玩家並立即開局 ➔</button>
           </div>`;
      return UI.html(box, `<div class="center col"><b class="lg">已入座 ${room.players.length} / 8 位掌眼人</b>
        <p class="sm" style="margin:0">開局前可點「◀ 換座 ▶」調整發言序，並選擇印章顏色。多人連線時請其他玩家用同一個房號加入。</p>
        ${startBtns}</div>`);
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
          : me.role === '藥不然' && log.ambushTargetId
            ? log.ability
            : '';
      if (skillResult) {
        const skillKey = [room.gameId, rd.roundNum, me.id, skillResult].join('|');
        if (skillKey !== lastSkillRevealKey) {
          lastSkillRevealKey = skillKey;
          skillHoldUntil = Date.now() + 2000;
          clearTimeout(skillHoldTimer);
          skillHoldTimer = setTimeout(() => { if (UI.render) UI.render(); }, 2010);
        }
        if (Date.now() < skillHoldUntil) {
          return UI.html(box, `<div class="inspection-result"><div class="xs mute">技能結果</div><strong>${U.esc(skillResult)}</strong></div>`);
        }
      }
      if (latestInspection) {
        const inspectionKey = [room.gameId, rd.roundNum, me.id, latestInspection.beastName, latestInspection.resultText].join('|');
        if (inspectionKey !== lastInspectionRevealKey) {
          lastInspectionRevealKey = inspectionKey;
          inspectionHoldUntil = Date.now() + 1000;
          clearTimeout(inspectionHoldTimer);
          inspectionHoldTimer = setTimeout(() => { if (UI.render) UI.render(); }, 1010);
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
        const fb = log.inspect.length ? `<div class="live-text center">🔍 ${U.esc(log.inspect.map(i => i.resultText).join(' ｜ '))}</div>` : '';
        if (Rules.isBlind(me)) {
          return UI.html(box, `${fb}<div class="note evil center">💥 你遭到偷襲，技能被封鎖！</div><button class="btn gold block" data-act="skill" data-arg="skip">下一步：指定傳遞玩家 ➔</button>`);
        }
        let skill = `<div class="center sm">【${me.role}】沒有主動技能。</div><button class="btn gold block" data-act="skill" data-arg="skip">下一步：指定傳遞玩家 ➔</button>`;
        if (me.role === '方震') {
          const checkedSet = Engine.fangCheckedIds ? Engine.fangCheckedIds(room, me.id) : new Set();
          skill = log.fangTargetId
            ? `<div class="live-text center">${U.esc(log.ability)}</div><button class="btn gold block" data-act="skill" data-arg="skip">下一步 ➔</button>`
            : `<b class="red sm">【方震】請選擇查驗 1 位玩家的陣營（已查驗過的人已鎖定）</b>
               <div class="grid g4 wrapsm">${others.map(p => {
                 const isDone = checkedSet.has(p.id);
                 return colorBtn(p, 'skillFang', isDone ? '🔒已查驗' : '🔍查驗', isDone);
               }).join('')}</div>`;
        }
        else if (me.role === '老朝奉') skill = `<b class="red sm">【老朝奉】是否啟動擾亂（反轉其後好人的查驗）？</b>
          <div class="grid g2"><button class="btn red" data-act="skill" data-arg="lao:1">🎭 啟動擾亂</button><button class="btn" data-act="skill" data-arg="skip">不發動</button></div>`;
        else if (me.role === '藥不然') skill = `<b class="red sm">【藥不然】選擇偷襲 1 人（已行動者效果延到下回合）</b>
          <div class="grid g4 wrapsm">${others.map(p => colorBtn(p, 'skillYao', '🗡️偷襲')).join('')}</div><button class="btn block" data-act="skill" data-arg="skip">本輪不偷襲 ➔</button>`;
        else if (me.role === '鄭國渠') skill = `<b class="red sm">【鄭國渠】選擇封鎖 1 尊獸首（使其無法辨別）</b>
          <div class="grid g4">${rd.beasts.map(b => `<button class="btn red" data-act="skill" data-arg="zheng:${b.name}">⛓️ 封鎖【${b.name}】</button>`).join('')}</div><button class="btn block" data-act="skill" data-arg="skip">本輪不封鎖 ➔</button>`;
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
      const ownVoteStatus = typeof Net.ownVoteStatus === 'function' ? Net.ownVoteStatus(room, 'beast') : 'none';
      const myAvail = Engine.availableChips ? Engine.availableChips(room, me.id) : me.voteBank;
      if (rd.voteResults) {
        const a = rd.voteResults.rank1, b = rd.voteResults.rank2;
        return UI.html(box, `<div class="center b lg">📊 第 ${rd.roundNum} 回合開票結果</div>
          <div class="grid g2"><div class="note"><b class="gold">🥇 第一名（${a.votes} 票）</b><div class="xl b">【${a.name}】</div><div class="xs mute">🔒 真偽封存</div></div>
          <div class="note"><b class="jade">🥈 第二名（${b.votes} 票）</b><div class="xl b">【${b.name}】</div><b class="sm ${b.isReal ? 'jade' : 'red'}">${b.isReal ? '✓ 真品' : '✕ 贗品'}</b></div></div>
          <button class="btn red big block vote-advance" data-act="advance" disabled>${room.currentRoundIdx < 2 ? '進入下一回合（抽新獸首、籌碼累積）➔' : '進入終局鑑人 🎯'}</button>`);
      }
      if (ownVoteStatus === 'checking') return UI.html(box, `${progress}<div class="center b" style="padding:18px">🔎 正在確認你是否已提交本輪票單…<div class="xs mute" style="margin-top:6px">確認完成前暫時鎖定投票，避免重新整理後重複提交。</div></div>`);
      if (ownVoteStatus === 'error') return UI.html(box, `${progress}<div class="center b red" style="padding:14px">⚠️ 目前無法確認你自己的票單狀態，已暫時鎖定投票以避免重複提交。<button class="btn block" style="margin-top:8px" data-act="retryOwnVoteRestore" data-arg="beast">重新確認我的票單</button></div>`);
      if (rd.votes[me.id] !== undefined || ownVoteStatus === 'submitted') return UI.html(box, `${progress}<div class="center b jade">✓ 伺服器已確認收到你的投票（保留 ${me.voteBank} 票到下輪）。${Net.mode() === 'online' ? '等待其他玩家完成提交；票向尚未公開。' : '票向尚未公開。'}</div>`);
      if (S.voteSubmitting && Number(S.voteSubmitRound) === Number(rd.roundNum)) {
        return UI.html(box, `<div class="center b" style="padding:18px">⏳ 正在向伺服器確認你的投票…<div class="xs mute" style="margin-top:6px">請保持此頁開啟；收到確認前不會清除你的籌碼配置。</div></div>`);
      }
      const used = U.sum(Object.values(S.ballot)), keep = Math.max(0, myAvail - used);
      return UI.html(box, `${progress}<div class="row between wrap"><b class="sm">🗳️ 可用 <span class="red">${myAvail}</span> 票｜已配 ${used}｜保留 <span class="jade">${keep}</span></b><a href="#" class="xs red b" data-act="ballotReset">重設</a></div>
        <div class="grid g4 wrapsm">${rd.beasts.map(b => `<div class="panel sm center"><b class="xl">${b.name}</b><div class="row center"><button class="btn sq" data-act="ballot" data-arg="${b.name}|-1">−</button><b class="mono lg" style="min-width:22px">${S.ballot[b.name] || 0}</b><button class="btn gold sq" data-act="ballot" data-arg="${b.name}|1">＋</button></div></div>`).join('')}</div>
        <button class="btn red big block" data-act="ballotSend">確認投出 ${used} 票（保留 ${keep} 票）🗳️</button>`);
    }

    if (st === 'person_voting') {
      const ownVoteStatus = typeof Net.ownVoteStatus === 'function' ? Net.ownVoteStatus(room, 'person') : 'none';
      if (ownVoteStatus === 'checking') return UI.html(box, '<div class="center b" style="padding:18px">🔎 正在確認你是否已提交人物指認票…<div class="xs mute" style="margin-top:6px">確認完成前暫時鎖定指認，避免重新整理後重複提交。</div></div>');
      if (ownVoteStatus === 'error') return UI.html(box, '<div class="center b red" style="padding:14px">⚠️ 目前無法確認你自己的指認票狀態，已暫時鎖定以避免重複提交。<button class="btn block" style="margin-top:8px" data-act="retryOwnVoteRestore" data-arg="person">重新確認我的指認票</button></div>');
      if (room.personVotes[me.id] || ownVoteStatus === 'submitted') return UI.html(box, `<div class="center b jade">✓ 伺服器已確認收到你的指認票。${Net.mode() === 'online' ? '等待其他玩家完成提交；目標尚未公開。' : '目標尚未公開。'}</div>`);
      if (S.personVoteSubmitting) return UI.html(box, `<div class="center b" style="padding:18px">⏳ 正在向伺服器確認你的人物指認票…<div class="xs mute" style="margin-top:6px">收到確認前請保持此頁開啟。</div></div>`);
      const title = { '老朝奉': '你是【老朝奉】！指認誰是【許願】（抓中好人少 2 分）', '藥不然': '你是【藥不然】！指認誰是【方震】（抓中好人少 1 分）', '鄭國渠': '你是【鄭國渠】，你的鑑人票無效，仍請投票' }[me.role] || '🎯 指認誰是幕後黑手【老朝奉】？';
      return UI.html(box, `<b class="red sm">${title}</b><div class="grid g4 wrapsm">${room.players.filter(p => p.id !== me.id).map(p => colorBtn(p, 'pvote', '指認')).join('')}</div>`);
    }

    UI.html(box, '<div class="center b red">👇 向下捲動查看終局揭曉、全員查驗明細與推理覆盤 👇</div>');
  };

  /* ---------------- 動作 ---------------- */
  const act = fn => (arg, el) => { const me = UI.me(); if (me) Net.act(r => fn(r, me, arg, el)); };

  UI.on('startNow', () => Net.act(r => r.players.length === 8 && Engine.start(r)));

  UI.on('skill', act((r, me, a) => {
    if (a === 'skip') return Engine.skill(r, me.id, { kind: 'skip' });
    const [k, v] = a.split(':');
    return Engine.skill(r, me.id, k === 'lao' ? { kind: 'lao', active: v === '1' } : { kind: 'zheng', beast: v });
  }));
  UI.on('skillFang', act((r, me, id) => {
    const checked = Engine.fangCheckedIds ? Engine.fangCheckedIds(r, me.id) : new Set();
    if (checked.has(id)) { UI.toast('這位掌眼人前幾輪已經查驗過了！', 'warn'); return false; }
    return Engine.skill(r, me.id, { kind: 'fang', targetId: id });
  }));
  UI.on('skillYao', act((r, me, id) => Engine.skill(r, me.id, { kind: 'yao', targetId: id })));
  UI.on('pass', act((r, me, id) => Engine.pass(r, me.id, id || null)));
  // ★ 允許觀戰者也能點擊「進入下一回合」推進牌局
  UI.on('advance', () => Net.act(r => Engine.advance(r)));
  UI.on('pvote', async targetId => {
    const room = Net.room(), me = UI.me();
    if (!room || !me || S.personVoteSubmitting) return;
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
