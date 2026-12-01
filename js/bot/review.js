/* ============================================================================
 * bot/review.js — AI Deduction Mind-Map（終局推理覆盤・基於原版擴充首家鐵律與跨輪排除）
 *
 * 覆盤內容全部取自賽中寫入的 round.mind[botId]（當時的推理依據、後驗機率、查驗矛盾、
 * 發言計畫），再對照終局揭曉的真相產生「事後檢討」，不是事後編故事。
 * 本模組只產生資料結構，HTML 由 ui/gameover.js 渲染。
 * ========================================================================== */
(function (root) {
  'use strict';
  const GD = root.GD || (root.GD = {});
  const { U } = GD;
  const B = n => `【${n}】`;
  const real = v => (v ? '真品' : '贗品');

  /** 整理在 bot 發言當下，場上已經發言過的前置位與後置位玩家宣稱摘要 */
  function buildPriorSpeechesNote(room, rd, bot) {
    const speeches = rd.speeches || [];
    const mySpIdx = speeches.findIndex(s => s.playerId === bot.id);
    const priorSpeeches = mySpIdx >= 0 ? speeches.slice(0, mySpIdx) : speeches;
    if (!priorSpeeches.length) return '（我是本輪第一位發言，尚無其他已發言玩家的宣稱資訊）';

    const myPassIdx = rd.passOrder.indexOf(bot.id);
    const preItems = [];
    const postItems = [];

    priorSpeeches.forEach(s => {
      if (s.playerId === bot.id) return;
      const spk = U.byId(room, s.playerId);
      if (!spk) return;
      const passIdx = rd.passOrder.indexOf(s.playerId);
      const posLabel = passIdx >= 0 ? U.nth(passIdx) : '未知順位';
      const colorName = U.colorOf(spk).name;

      // 優先從發言解析結構 (s.p.claims) 或電腦決策 (rd.mind) 提取宣稱
      const speakerMind = rd.mind && rd.mind[s.playerId] || {};
      const canonicalClaims = speakerMind.geminiCognition && Array.isArray(speakerMind.geminiCognition.approvedClaims)
        ? speakerMind.geminiCognition.approvedClaims : speakerMind.claims;
      const claims = (s.p && s.p.claims && s.p.claims.length) ? s.p.claims : (canonicalClaims || []);

      let actDesc = '';
      if (claims.length) {
        actDesc = `宣稱${claims.map(c => `${B(c.beast)}${c.real ? '真' : '假'}`).join('、')}`;
      } else if (s.p && s.p.blind) {
        actDesc = '宣稱被偷襲';
      } else if (s.p && s.p.blocked) {
        actDesc = '宣稱無法查驗';
      } else if (s.pass) {
        actDesc = '選擇過麥';
      } else {
        actDesc = s.summary ? s.summary : '未明確報出獸首真偽';
      }

      const entry = `${posLabel}: [${colorName}] ${actDesc}`;
      if (myPassIdx >= 0 && passIdx >= 0 && passIdx < myPassIdx) {
        preItems.push({ passIdx, text: entry });
      } else {
        postItems.push({ passIdx, text: entry });
      }
    });

    preItems.sort((a, b) => a.passIdx - b.passIdx);
    postItems.sort((a, b) => a.passIdx - b.passIdx);
    const all = [...preItems.map(x => x.text), ...postItems.map(x => x.text)];
    return all.length ? `（${all.join('，')}）` : '';
  }

  /** 單輪覆盤：把當時的推理說成「有理有據」的句子 */
  function reviewRound(room, bot, r) {
    const rd = room.rounds[r], m = rd.mind[bot.id];
    const log = rd.turnLogs[bot.id] || { inspect: [] };
    const sp = rd.speeches.find(s => s.playerId === bot.id);
    const ballot = rd.votes[bot.id] || {};
    const vr = rd.voteResults;
    const good = GD.isGood(bot.role);
    const out = { round: r + 1, steps: [], speech: sp ? sp.text : null, speechSource: sp ? sp.source : null, geminiNote: m && m.geminiNote };

    /* ① 資訊：我知道什麼 */
    const seen = (log.inspect || []).map(i => i.resultText).join('、');
    out.steps.push({ k: '我掌握的資訊', v: log.blind
      ? `第 ${r + 1} 輪我在${U.nth(rd.passOrder.indexOf(bot.id))}遭偷襲致盲，什麼都看不到${log.fangTargetId ? '' : '。'}`
      : `${U.nth(rd.passOrder.indexOf(bot.id))}查驗：${seen || '無獸首查驗'}${log.fangTargetId ? `；方震查驗${U.tag(U.byId(room, log.fangTargetId))}為${log.fangCamp === 'evil' ? '壞人' : '好人'}` : ''}${log.ability && log.ability !== '無技能操作' ? `；技能：${log.ability}` : ''}` });

    /* ①-b 傳遞動機：為什麼把手機傳給他（決策當下寫入 log.passWhy；尾家無人可傳）*/
    {
      const nxt = U.byId(room, log.nextPlayerId);
      const isTail = rd.passOrder.length && rd.passOrder[rd.passOrder.length - 1] === bot.id;
      const who = nxt ? `把手機傳給${U.tag(nxt)}（${GD.isGood(nxt.role) ? '好人陣營' : '壞人陣營'}【${nxt.role}】）` : '';
      if (nxt && log.passWhy) {
        out.steps.push({ k: '傳遞動機', v: `${who}。動機：${log.passWhy}。` });
      } else if (isTail) {
        out.steps.push({ k: '傳遞動機', v: `我是第 ${r + 1} 輪的尾家，手機不用再傳，由我結束查驗進入發言，下一回合也由我起手。` });
      }
    }

    /* ② 矛盾：前手 vs 我（含緊鄰直踩、首家不反轉鐵律與跨輪排除法） */
    if (m && m.conflicts.length) {
      const elimSet = new Set(m.eliminatedFromLaoIds || []);
      const interSet = new Set(m.laoIntersectIds || []);
      m.conflicts.forEach(c => {
        const spk = U.byId(room, c.speakerId);
        // ★ 完整列出所有前置區間人選，移除原本的 .slice(0, 4) 截斷
        const mids = (c.between || []).map(id => U.tag(U.byId(room, id))).filter(Boolean);
        const spkReal = spk ? (GD.isGood(spk.role) ? '好人' : '壞人') : '?';
        const elimTags = (c.between || []).filter(id => elimSet.has(id)).map(id => U.tag(U.byId(room, id))).filter(Boolean);
        const interTags = (c.between || []).filter(id => interSet.has(id)).map(id => U.tag(U.byId(room, id))).filter(Boolean);
        const crossNote = (elimTags.length > 0 && interTags.length > 0)
          ? `；結合前輪老朝奉反轉區間交叉比對，可把${elimTags.join('、')}排除，將老朝奉鎖定在${interTags.join('、')}之中`
          : '';

        let inferClause = '';
        if (c.isAdjacent && c.speakerPos < c.myPos) {
          inferClause = `因為${U.nth(c.speakerPos)}直接傳給我${U.nth(c.myPos)}，中間完全沒別人，我直接斷定不是${U.tag(spk)}在說謊騙票，就是他本人按下了老朝奉擾亂。`;
        } else if (c.speakerPos === 0 && c.speakerPos < c.myPos) {
          inferClause = `因為第一位（首家）絕對不會被擾亂反轉，因此若${U.tag(spk)}不是壞人說謊，就必定是排在我前面的行動者（${mids.join('、')}）有人啟動了老朝奉擾亂，把我${U.nth(c.myPos)}的查驗視野反轉了${crossNote}。`;
        } else {
          inferClause = `因此我推測${mids.length > 1 ? `中間（${mids.join('、')}）有人啟動老朝奉反轉，或` : ''}他本人在說謊${crossNote}。`;
        }

        let revealClause = '';
        if (spk && !GD.isGood(spk.role)) {
          revealClause = `【事後揭曉】${U.tag(spk)}真身是${spk.role}（${spkReal}）——我的懷疑正確。`;
        } else if (c.speakerPos === 0) {
          revealClause = `【事後揭曉】${U.tag(spk)}真身是${spk && spk.role}（${spkReal}）——他是首家不會被反轉，確實是後續傳遞區間內的老朝奉啟動了擾亂，把我${U.nth(c.myPos)}看到的結果反轉了。`;
        } else if (c.myPos === 0) {
          revealClause = `【事後揭曉】${U.tag(spk)}真身是${spk && spk.role}（${spkReal}）——我是首家看到真身，他在${U.nth(c.speakerPos)}其實是被擾亂反轉而不自知。`;
        } else {
          revealClause = `【事後揭曉】${U.tag(spk)}真身是${spk && spk.role}（${spkReal}）——我們之間的傳遞區間被老朝奉擾亂切開，導致好人視野相反。`;
        }

        out.steps.push({
          k: '發現查驗矛盾',
          v: `第 ${r + 1} 輪我發現前手${U.tag(spk)}在${U.nth(c.speakerPos)}報${B(c.beast)}${c.claim ? '真' : '假'}，但我在${U.nth(c.myPos)}看到的是${c.saw ? '真' : '假'}，${inferClause}${revealClause}`
        });
      });
    }

    /* ③ 推論：世界線後驗 */
    if (m) {
      const laoIdx = m.laoAt.map((p, i) => [p, i]).sort((a, b) => b[0] - a[0])[0];
      const actual = rd.beasts.map(b => `${B(b.name)}${b.isReal ? '真' : '假'}`).join(' ');
      out.steps.push({ k: '世界線推演', v: `綜合我的查驗與全場宣稱，我估計 ${m.post.map(b => `${B(b.name)}為真 ${Math.round(b.p * 100)}%`).join('、')}` +
        (laoIdx && laoIdx[0] > 0.12 && laoIdx[1] < 8 ? `；並認為老朝奉在${U.nth(laoIdx[1])}擾亂的機率約 ${Math.round(laoIdx[0] * 100)}%` : '') +
        `。【事後揭曉】實際為 ${actual}${rd.laoActive ? '，本輪老朝奉確實啟動過擾亂' : '，本輪沒有擾亂'}。` });

      /* ④ 發言動機：為什麼這樣說 ＋ 當時接收到的前/後置位已發言玩家宣稱資訊 */
      const myPosTxt = rd.passOrder.indexOf(bot.id) >= 0 ? `我在${U.nth(rd.passOrder.indexOf(bot.id))}查驗，` : '';
      const heardNote = buildPriorSpeechesNote(room, rd, bot);
      const autonomousReason = m.geminiCognition && m.geminiCognition.selfPlan && m.geminiCognition.selfPlan.rationale;
      const autonomousMode = m.geminiCognition && m.geminiCognition.strategyMode;
      const baseWhy = autonomousReason ? String(autonomousReason) : (m.why || []).join('；');
      const modeNote = autonomousMode === 'misdirect' || m.mode === 'lie' ? '。（這是刻意設計的誤導策略，並非查驗資料錯誤。）' : '。';
      out.steps.push({ k: '發言動機', v: `${myPosTxt}${baseWhy}${modeNote}${heardNote}` });

      // v10：把決策時的票數預測、前二機率、分票結果和保真得分估值顯示在覆盤，方便與實際開票比較。
      const vf = m.voteForecast;
      if (vf && Array.isArray(vf.ranking) && vf.ranking.length) {
        const rows = vf.ranking.map(x => `${B(x.name)}預估 ${Number(x.expectedVotes || 0).toFixed(1)} 票（已落 ${Number(x.observedVotes || 0)} 票、前二機率 ${Math.round((Number(x.pTopTwo) || 0) * 100)}%）`);
        out.steps.push({
          k: '全局算票預測',
          v: `決策時預估：${rows.join('；')}。這是依公開發言與已落票推算，不是已開票結果。`
        });
      }
      const projection = m.scoreProjection;
      if (projection) {
        out.steps.push({
          k: '保真得分估值',
          v: `決策時保真分數約 ${Number(projection.expectedSavedReal || 0).toFixed(1)} 分（公開第二名確真累積 ${Number(projection.publicRank2RealPoints || 0).toFixed(0)} 分；封存第一名期望貢獻 ${Number(projection.hiddenRank1Expected || 0).toFixed(1)} 分）；距 ${projection.winScore} 分門檻約差 ${Number(projection.pointsNeededBeforeRoleBonuses || 0).toFixed(1)} 分。此為估值，最後還要計入鑑人與角色任務。`
        });
      }
      const bm = m.ballotModel;
      if (bm && Array.isArray(bm.after)) {
        const after = bm.after.map(x => `${B(x.name)}約 ${Number(x.expectedVotes || 0).toFixed(1)} 票／前二 ${Math.round((Number(x.pTopTwo) || 0) * 100)}%`);
        out.steps.push({
          k: '分票方案覆盤',
          v: `目標錨點【${bm.anchor || m.beast || '?'}】；實際花費 ${Number(bm.spent || 0)} 票、保留 ${Number(bm.held || 0)} 票；模型目標 ${bm.objective || '依陣營評估'}。套用本次票型後的估算：${after.join('；')}。`
        });
      }
    }

    /* ⑤ 投票 */
    const ballotTxt = Object.entries(ballot).filter(([, n]) => n > 0).map(([k, n]) => `${B(k)}${n}票`).join('、') || '全數保留至下輪';
    let verdict = '';
    Object.keys(ballot).forEach(name => {
      const b = rd.beasts.find(x => x.name === name);
      if (!b) return;
      verdict += good
        ? (b.isReal ? `${B(name)}確為真品，這票投對了。` : `${B(name)}實為贗品，這票被騙了。`)
        : (b.isReal ? `${B(name)}其實是真品，我反而幫好人加了分。` : `${B(name)}是贗品，成功抬轎。`);
    });
    out.steps.push({ k: '投票與結果', v: `我投了 ${ballotTxt}。${verdict}${vr ? `開票後第二名 ${B(vr.rank2.name)} 公開為${real(vr.rank2.isReal)}，第一名 ${B(vr.rank1.name)}（${vr.rank1.votes} 票）被封存${vr.rank1.isReal ? '，實為真品' : '，實為贗品'}。` : ''}` });
    return out;
  }

  /** 終局鑑人決策說明：決策期證據與事後全員技能稽核分開呈現。 */
  function reviewFinal(room, bot) {
    const tid = room.personVotes[bot.id], tgt = U.byId(room, tid), f = bot.final || {};
    const d = f.deduction || null;
    const targetRole = d && d.targetRole || (bot.role === '老朝奉' ? '許願' : bot.role === '藥不然' ? '方震' : GD.isGood(bot.role) ? '老朝奉' : '好人誘餌');
    const hit = (() => {
      if (!tgt) return '';
      if (bot.role === '老朝奉') return tgt.role === '許願' ? '——命中許願！' : `——抓錯了，${tgt.name} 不是許願。`;
      if (bot.role === '藥不然') return tgt.role === '方震' ? '——命中方震！' : `——抓錯了，${tgt.name} 不是方震。`;
      if (bot.role === '鄭國渠') return '（鄭國渠的鑑人票本就無效）';
      return tgt.role === '老朝奉' ? '——命中老朝奉！' : `——抓錯了，${tgt.name} 其實是${tgt.role}。`;
    })();
    const sus = (f.top || []).map(t => {
      const p = U.byId(room, t.id); if (!p) return null;
      return { tag: U.tag(p), role: p.role, evil: t.evil, score: t.score, evidence: t.evidence, probs: t.probs, reasons: t.reasons };
    }).filter(Boolean);

    const deductionRows = [];
    if (d) {
      if (d.eliminationNarrative) deductionRows.push({ k: '當時的鑑人思路', v: d.eliminationNarrative });
      deductionRows.push({ k: '刪除法・第一步：硬證據先排除', v: d.hardExcluded && d.hardExcluded.length
        ? d.hardExcluded.map(item => `${item.tag}（真身【${item.role || '未揭曉'}】）：${item.reason}`).join('；')
        : '目前沒有足以直接刪人的硬證據；不因單一機率門檻、一次驗不到或模型猜測就把人刪掉。' });
      deductionRows.push({ k: '刪除法・第二步：逐人核對剩餘候選', v: `硬排除後還有 ${(d.ranked || []).length} 人。以下依決策當時同一份分數與證據排序；弱線索只降順位，不等於已證明該玩家不是【${targetRole}】。` });
      (d.ranked || []).forEach((entry, index) => {
        const player = U.byId(room, entry.id);
        const evidence = (entry.evidence || []).map(item => `${item.strength === 'medium' ? '中度' : '弱'}線索：${item.text}`).join('；') || '沒有足夠具體線索';
        const position = entry.id === d.selectedId ? '最後選中' : '保留在候選池，順位較後';
        deductionRows.push({ k: `第 ${index + 1} 位・${entry.tag}（${position}）`, v: `賽後真身【${player && player.role || '未知'}】；當時${targetRole}後驗 ${Math.round(Number(entry.roleProbability) || 0)}%；同一排序分 ${Number(entry.score).toFixed(2)}。${evidence}` });
        // 黃煙煙／木戶加奈的一次困惑回合，賽後可從實際查驗 log 證明；不能在局中偷看，亦不能把它誤講成藥不然偷襲。
        if (targetRole === '許願' && player && ['黃煙煙', '木戶加奈'].includes(player.role)) {
          (room.rounds || []).forEach((rd, roundIndex) => {
            const log = rd && rd.turnLogs && rd.turnLogs[player.id];
            const confused = (log && log.inspect || []).filter(item => item && item.kind === 'confused');
            if (confused.length) {
              deductionRows.push({ k: `事後校正・${entry.tag}第 ${roundIndex + 1} 輪`, v: `真身【${player.role}】的查驗紀錄明確標記為「困惑回合」：${confused.map(item => item.resultText || `【${item.beastName}】無法查驗`).join('、')}。這是黃煙煙／木戶加奈的一次無法查驗技能，不是藥不然偷襲，也不是許願的雙查驗能力。這項私密 log 只能在賽後核對；局中只能把玩家公開說法列為待驗線索。` });
            }
          });
        }
      });
    } else {
      deductionRows.push({ k: '刪除法', v: f.why || '舊版紀錄沒有保存候選排序，無法還原當時的逐人刪除依據。' });
    }

    // 事後才能使用全員 turnLogs 與真實角色：這一段只用於驗證決策，不回灌 AI 當時推理。
    const auditIds = new Set((d && d.ranked || []).map(entry => entry.id));
    (d && d.hardExcluded || []).forEach(entry => auditIds.add(entry.id));
    room.players.forEach(player => auditIds.add(player.id));
    const audit = [...auditIds].map(id => U.byId(room, id)).filter(Boolean).map(player => {
      const lines = [];
      (room.rounds || []).forEach((rd, roundIndex) => {
        const log = rd && rd.turnLogs && rd.turnLogs[player.id] || {};
        const inspect = (log.inspect || []).map(item => {
          if (!item || !item.beastName) return '';
          const shown = typeof item.displayedReal === 'boolean' ? (item.displayedReal ? '看見真品' : '看見贗品') : '無法取得真偽';
          const cause = item.kind === 'blocked' ? '鄭國渠封鎖' : item.kind === 'blind' ? '藥不然偷襲致盲' : item.kind === 'confused' ? '本角色一次困惑回合' : '';
          const flipped = item.flipped === true ? '；賽後確認受到老朝奉擾亂反轉' : '';
          return `【${item.beastName}】${shown}${cause ? `（${cause}）` : ''}${flipped}${item.resultText ? `；畫面紀錄：${item.resultText}` : ''}`;
        }).filter(Boolean);
        const skills = [];
        if (log.skillTag) skills.push(`技能標籤 ${String(log.skillTag)}`);
        if (log.ability && log.ability !== '無技能操作') skills.push(`技能紀錄 ${String(log.ability)}`);
        if (log.fangTargetId) {
          const checked = U.byId(room, log.fangTargetId);
          skills.push(`方震查驗${checked ? U.tag(checked) : '未知玩家'}（${log.fangCamp === 'good' ? '好人' : log.fangCamp === 'evil' ? '壞人' : '結果不明'}）`);
        }
        if (log.ambushTargetId) {
          const checked = U.byId(room, log.ambushTargetId);
          skills.push(`偷襲目標 ${checked ? U.tag(checked) : '未知玩家'}${Array.isArray(log.ambushIds) && log.ambushIds.length > 1 ? `；連帶影響 ${log.ambushIds.map(id => U.tag(U.byId(room, id))).filter(Boolean).join('、')}` : ''}`);
        }
        if (rd && rd.blockedBeast) skills.push(`本輪封鎖獸首【${rd.blockedBeast}】`);
        if (rd && rd.laoActive) skills.push('本輪老朝奉擾亂已啟動');
        if (log.blind && !skills.some(value => /偷襲|致盲/.test(value))) skills.push(`遭偷襲致盲（${log.blindTiming || '時點未記錄'}）`);
        if (log.blocked) skills.push('技能遭封鎖');
        const ballotRecord = rd && rd.votes && rd.votes[player.id];
        const ballot = Object.entries(ballotRecord || {}).filter(([, count]) => Number(count) > 0)
          .map(([beast, count]) => `【${beast}】${count}票`).join('、');
        const passPos = rd && Array.isArray(rd.passOrder) ? rd.passOrder.indexOf(player.id) : -1;
        const speechPos = rd && Array.isArray(rd.speechOrder) ? rd.speechOrder.indexOf(player.id) : -1;
        const facts = [];
        if (passPos >= 0) facts.push(`傳遞順位第${passPos + 1}位`);
        if (speechPos >= 0) facts.push(`公開發言順位第${speechPos + 1}位`);
        if (inspect.length) facts.push(`獸首查驗 ${inspect.join('、')}`);
        if (skills.length) facts.push(`技能 ${skills.join('、')}`);
        if (ballot) facts.push(`實際投票 ${ballot}`);
        else if (ballotRecord) facts.push('實際投票：棄票／零票');
        if (!facts.length) facts.push('沒有留下可核對的查驗／技能／投票紀錄');
        lines.push(`第${roundIndex + 1}輪：${facts.join('；')}`);
      });
      return { tag: U.tag(player), role: player.role || '未知', text: lines.join('。') };
    });
    if (audit.length) {
      deductionRows.push({ k: '賽後全員查驗・技能・投票稽核', v: '以下是對局結束後才可查看的完整紀錄；它用來驗證推理，不代表 AI 當時能讀取其他人的私密查驗。' });
      audit.forEach(item => deductionRows.push({ k: `${item.tag}（真身【${item.role}】）`, v: item.text }));
    }

    const chosenExplanation = tgt
      ? `我把鑑人票投給${U.tag(tgt)}（真身【${tgt.role}】）。當時目標是【${targetRole}】；${f.why || '依當時候選排序做出指認'}${hit}`
      : '未留下鑑人紀錄';
    const afterCheck = tgt
      ? `【事後核對】${tgt.role === targetRole || (targetRole === '好人誘餌' && GD.isGood(tgt.role)) ? '本次指認符合目標陣營／角色。' : `抓錯了：${tgt.name}真身是${tgt.role}，不是【${targetRole}】。這是真相揭曉後的核對，不是當時可用的推理證據。`}`
      : '';
    return { text: [chosenExplanation, afterCheck].filter(Boolean).join(' '), suspects: sus, deductionRows, deduction: d };
  }

  /** 總結：本局這位電腦的表現（給學習引擎的前言）*/
  function reflection(room, bot) {
    const facts = (GD.Learning && GD.Learning.ballotFacts) ? GD.Learning.ballotFacts(room, bot) : { real: 0, fake: 0, duped: [] };
    const good = GD.isGood(bot.role);
    if (good) {
      if (facts.duped.length) {
        const d = facts.duped[0], liar = U.byId(room, d.liarId);
        return `我是好人陣營的【${bot.role}】。第 ${d.round} 輪被 ${U.tag(liar)}（真身【${liar && liar.role}】）帶風向，投了 ${d.n} 票給贗品${B(d.beast)}，這是本局最大的失誤。`;
      }
      return facts.fake ? `我是【${bot.role}】。三輪共 ${facts.real} 票投中真品、${facts.fake} 票落在贗品。` : `我是【${bot.role}】。三輪 ${facts.real} 張選票全數命中真品，沒有被騙票。`;
    }
    return facts.real > facts.fake
      ? `我是【${bot.role}】。三輪我投出 ${facts.real} 張真品票、${facts.fake} 張贗品票，偽裝有餘但干擾不足。`
      : `我是【${bot.role}】。三輪我有 ${facts.fake} 張票灌進贗品、僅 ${facts.real} 張投給真品，控盤成功。`;
  }

  function build(room, bot) {
    return {
      id: bot.id, name: bot.name, role: bot.role, tag: U.tag(bot), colorId: bot.colorId,
      title: (GD.Roster.byId(bot.botId) || {}).title || '',
      rounds: room.rounds.map((_, r) => reviewRound(room, bot, r)),
      reflection: reflection(room, bot),
      final: reviewFinal(room, bot),
      learning: room.learning && room.learning[bot.id] || null
    };
  }

  GD.Review = { build, reviewFinal, buildAll: room => room.players.filter(p => p.isBot).map(b => build(room, b)) };
  if (typeof module !== 'undefined' && module.exports) module.exports = GD.Review;
})(typeof window !== 'undefined' ? window : global);