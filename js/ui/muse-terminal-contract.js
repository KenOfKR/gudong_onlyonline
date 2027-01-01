/* MUSE terminal contract helpers. Presentation projection only; server-side Firestore isolation is still required. */
(function (GD) {
  'use strict';
  const own = (value, key) => value && Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
  const text = value => String(value == null ? '' : value);
  const publicPlayer = player => ({
    id: text(player && player.id),
    seat: Number.isInteger(Number(player && player.seatIndex)) ? Number(player.seatIndex) + 1 : null,
    name: text(player && player.name),
    color: text(player && (player.color || player.colorName)),
    bot: !!(player && player.isBot),
    away: !!(player && player.seatStatus === 'away'),
    vacant: !!(player && player.seatStatus === 'vacant'),
    seatStatus: text(player && player.seatStatus || 'active')
  });
  function dedupeSpectators(room) {
    const players = Array.isArray(room && room.players) ? room.players : [];
    const seated = players.filter(player => player && !player.isBot && player.seatStatus !== 'vacant');
    const seatedIds = new Set(seated.map(player => text(player.id)).filter(Boolean));
    const seatedUids = new Set(seated.map(player => text(player.authUid)).filter(Boolean));
    const seenIds = new Set(), seenUids = new Set(), seenNamesWithoutIdentity = new Set();
    return (Array.isArray(room && room.spectators) ? room.spectators : []).filter(spectator => {
      if (!spectator) return false;
      const id = text(spectator.id).trim(), uid = text(spectator.uid).trim();
      const name = text(spectator.name).trim().toLocaleLowerCase();
      if ((id && seatedIds.has(id)) || (uid && seatedUids.has(uid))) return false;
      // Track ID and UID independently: the same person may appear in one
      // stale row with only an ID and another row with only a UID.
      if ((id && seenIds.has(id)) || (uid && seenUids.has(uid))) return false;
      if (!id && !uid && (!name || seenNamesWithoutIdentity.has(name))) return false;
      if (id) seenIds.add(id);
      if (uid) seenUids.add(uid);
      if (!id && !uid) seenNamesWithoutIdentity.add(name);
      return true;
    }).map(spectator => ({id:text(spectator.id),uid:text(spectator.uid),name:text(spectator.name || '觀戰者')}));
  }
  function publicTimeline(room) {
    const players = Array.isArray(room && room.players) ? room.players : [];
    const rounds = Array.isArray(room && room.rounds) ? room.rounds : [];
    // Always keep the full three-round review scaffold, including rounds that
    // have not started or whose public snapshot has not arrived yet.
    return Array.from({length:3}, (_, index) =>
      rounds.find(item => item && Number(item.roundNum) === index + 1) || rounds[index] || null
    ).map((round, index) => {
      const roundNum = Number(round && round.roundNum || index + 1);
      const events = [];
      if (!round) {
        events.push({id:'r' + roundNum + ':pending',kind:'pending',actor:'系統',
          seen:'尚未取得本輪公開資料。',action:'等待本輪開始／資料同步'});
        return {round:roundNum,events};
      }
      const beasts = (round && Array.isArray(round.beasts) ? round.beasts : [])
        .map(beast => text(beast && beast.name).trim()).filter(Boolean);
      events.push({
        id:'r' + roundNum + ':start', kind:'round-start', actor:'系統',
        seen:beasts.length ? '本輪公開獸首：' + beasts.join('、') : '本輪開始；獸首資料尚未公開。',
        action:'回合開始'
      });
      const passOrder = Array.isArray(round && round.passOrder) ? round.passOrder : [];
      const seenPass = new Set();
      passOrder.forEach(playerId => {
        const id = text(playerId);
        if (!id || seenPass.has(id)) return;
        seenPass.add(id);
        const player = players.find(item => item && text(item.id) === id);
        events.push({
          id:'r' + roundNum + ':turn:' + id, kind:'turn', actor:text(player && player.name || '玩家'),
          seen:'公開流程顯示此玩家完成本輪行動序列。',
          action:'完成行動／交棒（不展開私密查驗內容）'
        });
      });
      (Array.isArray(round && round.speeches) ? round.speeches : []).forEach((speech, speechIndex) => {
        const playerId = text(speech && speech.playerId);
        const player = players.find(item => item && text(item.id) === playerId);
        events.push({
          id:'r' + roundNum + ':speech:' + (playerId || speechIndex), kind:'speech',
          actor:text(speech && (speech.actorNameAtTime || speech.speakerName) || player && player.name || '玩家'),
          seen:text(speech && (speech.text || speech.content) || '（空白陳詞）'),
          action:'公開陳詞'
        });
      });
      const results = round && round.voteResults;
      if (results) {
        const first = results.rank1, second = results.rank2;
        events.push({
          id:'r' + roundNum + ':settlement', kind:'settlement', actor:'系統',
          seen:'開票：' + (first ? text(first.name) + ' ' + Number(first.votes || 0) + ' 票' : '第一名未公開') +
            (second ? '；第二名 ' + text(second.name) + ' ' + Number(second.votes || 0) + ' 票' : ''),
          action:'獸首投票結算'
        });
      }
      return {round:roundNum,events};
    });
  }
  function seatView(room, viewerId) {
    const players = Array.isArray(room && room.players) ? room.players : [];
    const viewer = players.find(p => p && text(p.id) === text(viewerId)) || null;
    const round = room && Array.isArray(room.rounds) ? room.rounds[room.currentRoundIdx] : null;
    const seats = Array.from({length: 8}, (_, index) => {
      const player = players.find(p => p && Number(p.seatIndex) === index);
      return player ? publicPlayer(player) : { id:'', seat:index + 1, name:'', color:'', bot:false, away:false };
    });
    const beasts = (round && Array.isArray(round.beasts) ? round.beasts : []).map(beast => ({
      name: text(beast && beast.name),
      // Never project isReal or other sealed truth from the active round.
      opened: !!(round && round.voteResults && round.voteResults.rank2 &&
        text(round.voteResults.rank2.name) === text(beast && beast.name)),
    }));
    const speeches = (round && Array.isArray(round.speeches) ? round.speeches : []).map(speech => ({
      speakerId: text(speech && speech.playerId),
      speakerName: text(speech && (speech.actorNameAtTime || speech.speakerName)),
      text: text(speech && (speech.text || speech.content)),
      claims: (speech && speech.p && Array.isArray(speech.p.speakerClaims) ? speech.p.speakerClaims : [])
        .filter(c => c && typeof c.beast === 'string' && typeof c.real === 'boolean')
        .map(c => ({beast:c.beast, claim:c.real ? '宣稱真' : '宣稱假'}))
    }));
    const results = round && round.voteResults ? {
      first: round.voteResults.rank1 ? {name:text(round.voteResults.rank1.name), votes:Number(round.voteResults.rank1.votes || 0)} : null,
      second: round.voteResults.rank2 ? {name:text(round.voteResults.rank2.name), votes:Number(round.voteResults.rank2.votes || 0)} : null
    } : null;
    // Person-identification details become public only after the game is over.
    const identifications = room && room.status === 'gameover' && room.personVotes
      ? players.flatMap(voter => {
        const targetId = room.personVotes[voter.id];
        const target = players.find(player => player && text(player.id) === text(targetId));
        return target ? [{
          voterName:text(voter.name), targetName:text(target.name), targetRole:text(target.role)
        }] : [];
      })
      : [];
    return Object.freeze({
      roomId:text(room && room.roomId), gameId:text(room && room.gameId),
      version:text(room && room.version), status:text(room && room.status),
      round:Number(round && round.roundNum || 0), viewer:viewer ? {
        id:text(viewer.id), name:text(viewer.name), seat:Number(viewer.seatIndex) + 1,
        color:text(viewer.color || viewer.colorName)
      } : null,
      seats, beasts, speeches, results, identifications,
      spectators:dedupeSpectators(room),
      timeline:publicTimeline(room)
    });
  }
  function frameKey(room, viewerId) {
    const round = room && Array.isArray(room.rounds) ? room.rounds[room.currentRoundIdx] : null;
    const player = (room && room.players || []).find(p => p && text(p.id) === text(viewerId));
    const log = round && round.turnLogs && round.turnLogs[viewerId];
    return [text(room && room.gameId),text(room && room.status),Number(room && room.currentRoundIdx || 0),
      text(room && room.currentTurnPlayerId),text(room && room.currentSpeakerId),
      text(log && log.step),String(log && Array.isArray(log.inspect) ? log.inspect.length : 0),text(viewerId),text(player && player.seatIndex),text(player && player.role),text(player && player.seatStatus),String(!!(player && player.isBot))].join('|');
  }
  function createActionGate() {
    let pending = null, locked = false, lastReceipt = null;
    return {
      prepare(frame, action, preview) {
        if (locked) return {ok:false, reason:'locked'};
        pending = {frame:text(frame), action:text(action), preview:text(preview), token:String(Date.now()) + ':' + text(action)};
        return {ok:true, preview:pending.preview, token:pending.token};
      },
      confirm(frame, token) {
        if (locked) return {ok:false, reason:'locked'};
        if (!pending || pending.token !== token || pending.frame !== text(frame)) {
          pending = null; return {ok:false, reason:'stale-or-unprepared'};
        }
        locked = true;
        const action = pending; pending = null;
        return {ok:true, action:action.action, preview:action.preview, token:action.token};
      },
      settle(receipt) { if (!receipt || receipt.confirmed !== true || receipt.serverReadback !== true) return {ok:false,reason:'server-readback-required',locked:true}; lastReceipt = receipt; locked = false; return {ok:true,receipt:lastReceipt,locked:false}; },
      state() { return {locked, pending:!!pending, receipt:lastReceipt}; }
    };
  }
  function scanSpeech(input) {
    const value = input || {}, body = text(value.text).trim();
    const blockers = [], warnings = [];
    if (!value.ownTurn) blockers.push('不是你的陳詞回合');
    if (value.frameValid === false) blockers.push('畫面號已過期');
    if (!body) blockers.push('陳詞不可空白');
    if (body.length > 260) blockers.push('陳詞超過 260 字');
    const privateTerms = Array.isArray(value.privateTerms) ? value.privateTerms : [];
    if (privateTerms.some(term => text(term) && body.includes(text(term)))) blockers.push('含有私密字句');
    if (/我\s*被\s*偷襲/.test(body)) blockers.push('不可直接宣稱「我被偷襲」；請改用可核對的公開描述');
    const claimParts = body.split(/[。！？!?；;\n]+/).map(part => part.trim()).filter(Boolean)
      .map(part => part.replace(/[，,。！？!?；;]+$/g, '').trim()).filter(Boolean);
    const beastNames = Array.isArray(value.beastNames) ? value.beastNames.map(text).filter(Boolean) : [];
    const bareTruthOnly = claimParts.length > 0 && claimParts.every(part =>
      /^【[^】]{1,24}】(?:真|假)$/.test(part) ||
      beastNames.some(name => part === name + '真' || part === name + '假'));
    if (bareTruthOnly) blockers.push('不可裸報獸首真假；請補充證據與推論');
    if (/[#＃]\d+\s*(查|驗|襲|封|擾|傳|投|指|確認)/.test(body) || /(?:turn=|phase=|frame=|legal=)/i.test(body)) blockers.push('含有面板指令或機讀標記');
    if (value.resultMismatch) warnings.push('陳詞與實際查驗結果不同');
    if (value.identityReveal) warnings.push('可能暴露自己或同伴身分');
    if (value.contradiction) warnings.push('可能與先前說法矛盾');
    if (value.ambiguousParse) warnings.push('解析可能與原意不同，請核對預覽');
    return {ok:blockers.length===0, blockers, warnings, text:body};
  }
  function r3Gate(values, context) {
    const v=values || {}, c=context || {}, missing=[];
    if (!['真','贗'].includes(text(v.pan1R1))) missing.push('盤1-R1 真偽');
    if (!['真','贗'].includes(text(v.pan1R2))) missing.push('盤1-R2 真偽');
    if (!(text(v.pan2)==='無' || (Number.isInteger(Number(v.pan2)) && c.seatIds && c.seatIds.map(String).includes(text(v.pan2)) && Number(text(v.pan2))!==Number(c.viewerId)))) missing.push('盤2 對象');
    if (!text(v.pan3).trim()) missing.push('盤3 查驗記錄');
    const budget=Number(v.pan4Budget);
    if (!text(v.pan4Budget).trim() || !Number.isInteger(budget) || budget<0 || budget>Number(c.availableChips)) missing.push('盤4 籌碼預算');
    if (Number.isFinite(budget) && Number(c.ballotUsed || 0)>budget) missing.push('盤4 籌碼預算（低於已配置籌碼）');
    if (!text(v.pan4Target).trim() || (Array.isArray(c.beastNames) && !c.beastNames.map(String).includes(text(v.pan4Target)))) missing.push('盤4 投放目標');
    return {ok:missing.length===0, missing, message:missing.length ? '不能送：缺 ' + missing.join('、') : '盤點完成'};
  }
  function maskPrivateText(value, terms) {
    let output=text(value);
    const secrets=(Array.isArray(terms)?terms:[]).map(text).filter(term=>term.trim().length>=2).sort((a,b)=>b.length-a.length);
    secrets.forEach(secret=>{
      const needle=secret.toLocaleLowerCase();
      let lower=output.toLocaleLowerCase(), at=lower.indexOf(needle);
      while(at>=0){
        output=output.slice(0,at)+'〔私密資訊已遮蔽〕'+output.slice(at+secret.length);
        lower=output.toLocaleLowerCase();
        at=lower.indexOf(needle,at+'〔私密資訊已遮蔽〕'.length);
      }
    });
    return output;
  }
  function classifyFirebaseError(error) {
    const code=text(error && (error.code || error.message)).toLowerCase();
    if (/unavailable|deadline-exceeded|aborted/.test(code)) return {kind:'uncertain',message:'連線不穩，不確定有沒有送到',next:'先讀回紀錄，沒有才重送'};
    if (/permission-denied|unauthenticated/.test(code)) return {kind:'permission',message:'這個座位沒有寫入權',next:'停止重試；重新登入，請房主檢查座位綁定'};
    if (/resource-exhausted/.test(code)) return {kind:'quota',message:'額度用盡',next:'停止所有送出，通知房主'};
    if (/already-exists/.test(code)) return {kind:'duplicate',message:'這張票已存在',next:'讀回並顯示已交'};
    if (/not-found|failed-precondition/.test(code)) return {kind:'stale',message:'房間或狀態已改變',next:'重讀；房間失效就回大廳'};
    return {kind:'invalid',message:'面板送出的資料有問題',next:'停手，附錯誤碼回報'};
  }
  function entryGate(room, viewerId, clientVersion) {
    const player=(room && room.players || []).find(p=>p && text(p.id)===text(viewerId));
    if (!player || player.isBot || player.seatStatus==='vacant') return {ok:false,kind:'seat',message:'未驗到有效真人座位'};
    const expected=text(room && room.version), actual=text(clientVersion);
    if (expected && expected!==actual) return {ok:false,kind:'version',message:'版本不一致：房主 '+expected+'，你 '+actual+'，請強制重新整理'};
    return {ok:true,seat:Number(player.seatIndex)+1};
  }
  GD.MuseTerminalContract = {seatView,frameKey,createActionGate,scanSpeech,r3Gate,classifyFirebaseError,entryGate,maskPrivateText,dedupeSpectators,publicTimeline};
})(window.GD);
