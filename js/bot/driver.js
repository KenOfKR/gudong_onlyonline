/* ============================================================================
 * bot/driver.js — 電腦玩家自動行動驅動器（絕對時間戳記防飄移版）
 * ========================================================================== */
(function (GD) {
  'use strict';
  const { U, Engine, Mind, Strategy, Speech, Gemini } = GD;
  const D = GD.CONFIG.BOT_DELAY_MS;
  const AFK_LIMIT_MS = 120000;    // 真人超時 2 分鐘未動開始進入警告

  let timer = null;
  let pendingTaskKey = null;
  const inflight = new Set();
  const attempts = new Map();
  // AI 發言採 Gemini-only：失敗時保留 currentSpeakerId，退避重試，不送出本地罐頭句。
  const speechRetries = new Map();

  const Driver = { thinking: null };

  /** 找出當前要驅動的房間 */
  function activeRoom() {
    if (!GD.Net) return null;
    return (GD.Net.room && GD.Net.room()) || (GD.Net.bgRoom && GD.Net.bgRoom()) || null;
  }

  function isDriver(room) {
    if (!room || room.closed) return false;
    if (GD.Net.mode && GD.Net.mode() === 'solo') return true;
    if (GD.Net.bgRoom && GD.Net.bgRoom() && GD.Net.bgRoom().roomId === room.roomId) return true;

    const humans = room.players.filter(p => !p.isBot);
    const specs = room.spectators || [];
    const me = GD.Net.myId;
    const beatFresh = Date.now() - (room.hostBeat || 0) < 25000;

    if (room.hostId === me) return true;

    if (humans.length > 0) {
      const hostInRoom = room.hostId && (humans.some(h => h.id === room.hostId) || specs.some(s => s.id === room.hostId)) && beatFresh;
      if (hostInRoom) return room.hostId === me;
      if (!humans.some(h => h.id === me)) return !beatFresh;
      return [...humans].sort((a, b) => (a.id < b.id ? -1 : 1))[0].id === me;
    }

    const hostInSpecs = room.hostId && specs.some(s => s.id === room.hostId) && beatFresh;
    if (hostInSpecs) return room.hostId === me;
    if (specs.length > 0 && specs.some(s => s.id === me)) return specs[0].id === me;

    return true;
  }

  /** AFK 狀態存在共用房間文件；只有 Driver 主機負責啟動／完成狀態轉移。 */
  function findAfkTask(room) {
    if (!room || !Engine.afkContext) return null;
    const ctx = Engine.afkContext(room);
    if (!ctx) return null;
    const now = Date.now();
    const rescue = room.afkRescue;
    if (!rescue || rescue.actionKey !== ctx.actionKey || rescue.targetId !== ctx.targetId) {
      if (now - ctx.startedAt >= AFK_LIMIT_MS) {
        return { type: 'afk-start', targetId: ctx.targetId, actionKey: ctx.actionKey,
          key: [room.gameId, 'afk-start', ctx.actionKey].join('|'), delay: 100 };
      }
      return null;
    }
    if (now >= Number(rescue.deadlineAt || Infinity)) {
      return { type: 'afk', targetId: ctx.targetId, actionKey: ctx.actionKey,
        key: [room.gameId, 'afk-takeover', ctx.actionKey, rescue.deadlineAt].join('|'), delay: 100 };
    }
    return null;
  }

  /** 找出當前輪到哪個電腦玩家、要做什麼；沒有則回傳 null */
  function nextTask(room) {
    const key = (...a) => [room.gameId, room.currentRoundIdx, room.status, ...a].join('|');
    const bot = id => { const p = U.byId(room, id); return p && p.isBot ? p : null; };

    const afkTask = findAfkTask(room);
    if (afkTask) return afkTask;

    switch (room.status) {
      case 'playing': { const b = bot(room.currentTurnPlayerId); return b && { type: 'turn', bot: b, key: key(b.id, U.curRound(room).passOrder.length), delay: D.turn }; }
      case 'discussion': {
        const b = bot(room.currentSpeakerId);
        if (!b) return null;
        const taskKey = key(b.id);
        const retry = speechRetries.get(taskKey);
        const waitMs = retry ? Math.max(0, Number(retry.nextAt || 0) - Date.now()) : 0;
        return { type: 'speech', bot: b, key: taskKey, delay: Math.max(D.speech, waitMs) };
      }
      case 'voting': {
        const rd = U.curRound(room);
        if (rd.voteResults) {
          return { type: 'advance', key: key('adv'), delay: 2000 };
        }
        return room.players.some(p => p.isBot && rd.votes[p.id] === undefined) ? { type: 'vote', key: key('all'), delay: D.vote } : null;
      }
      case 'person_voting':
        return room.players.some(p => p.isBot && !room.personVotes[p.id]) ? { type: 'pvote', key: key('all'), delay: D.vote } : null;
      case 'gameover':
        return room.gameOver && !room.learning ? { type: 'learn', key: key('learn'), delay: 400 } : null;
      default: return null;
    }
  }

  /* ----------------------------------------------------------------- 各類動作 */

  function withPublicVoiceContext(room, callback) {
    const restore = GD.Conversation && GD.Conversation.injectTemporary ? GD.Conversation.injectTemporary(room) : () => {};
    try { return callback(); } finally { restore(); }
  }

  function doTurn(room, botId) {
    return withPublicVoiceContext(room, () => {
      const bot = U.byId(room, botId);
      if (!bot || room.currentTurnPlayerId !== botId) return false;
      const log = Engine.log(room, botId);
      if (log.step === 'a') Strategy.inspectPicks(bot, room).forEach(n => Engine.inspect(room, botId, n));
      const A = Mind.analyze(bot, room);
      Engine.skill(room, botId, Strategy.skill(bot, room, A));
      return Engine.pass(room, botId, Strategy.nextPlayer(bot, room, A));
    });
  }

  async function doSpeech(botId, taskKey) {
    const cur = activeRoom();
    if (!cur) return false;
    const snap = JSON.parse(JSON.stringify(cur));
    const bot = U.byId(snap, botId);
    if (!bot || snap.currentSpeakerId !== botId) return false;
    const restoreConversation = GD.Conversation && GD.Conversation.injectTemporary ? GD.Conversation.injectTemporary(snap) : () => {};

    let plan = null, A = null, mind = null, text = null;
    let failure = '';
    let geminiMetrics = { elapsedMs: 0, attempts: 0, models: [], usedModel: null };
    const prior = speechRetries.get(taskKey) || { attempt: 0, elapsedMs: 0, totalAttempts: 0, models: [], lastFailure: '' };

    Driver.thinking = { botId, name: bot.name, via: 'gemini', waiting: false };
    GD.bus.emit('thinking', Driver.thinking);
    try {
      if (!Gemini || !Gemini.enabled || !Gemini.enabled()) {
        failure = 'Gemini 雲端發言目前未啟用；本輪 AI 發言暫停，啟用 Gemini 後會自動重試。';
      } else if (!Speech || !Speech.buildPrompt || !Speech.validate) {
        failure = '發言驗收模組未載入，不能安全產生 AI 發言。';
      } else {
        // 每次重試沿用同一份策略計畫，避免等待期間因重新抽樣而改變公開立場。
        if (prior.plan && prior.A) {
          plan = prior.plan;
          A = prior.A;
          snap.rounds[snap.currentRoundIdx].mind[botId] = prior.mind || snap.rounds[snap.currentRoundIdx].mind[botId];
        } else {
          const res = Strategy.plan(bot, snap);
          plan = res.plan;
          A = res.A;
          prior.plan = plan;
          prior.A = A;
          prior.mind = snap.rounds[snap.currentRoundIdx].mind[botId] || null;
        }
        mind = snap.rounds[snap.currentRoundIdx].mind[botId];

        let prompt = Speech.buildPrompt(bot, snap, plan, A);
        if (prior.lastFailure) {
          prompt += `\n\n【上一版 Gemini 回覆未通過程式驗收，請重新生成完整台詞】\n失敗原因：${prior.lastFailure}\n請針對這項原因直接修正台詞。必須回應目前指定的前手／對話焦點，不能使用空泛承接句、不能複製前手台詞，也不能改用本地模板。只輸出可直接在遊戲中公開說出的繁體中文台詞。`;
        }
        const raw = await Gemini.generate(prompt, {
          temperature: 0.48 + 0.22 * A.ctx.genes.deception * (A.ctx.isGood ? 0 : 1)
        });
        geminiMetrics = {
          elapsedMs: Number(Gemini.state.lastCallMs) || 0,
          attempts: Number(Gemini.state.lastAttempts) || 0,
          models: Array.isArray(Gemini.state.lastAttemptModels) ? Gemini.state.lastAttemptModels.slice() : [],
          usedModel: Gemini.state.lastModel || null
        };
        const rawCleaned = raw && Gemini.clean(raw);
        let candidateText = rawCleaned && Speech.simplifyDialogue ? Speech.simplifyDialogue(rawCleaned) : rawCleaned;

        if (candidateText && Speech.concreteVoteReplyForLatestSpeaker) {
          const tactical = Speech.concreteVoteReplyForLatestSpeaker(bot, snap, plan, A);
          const hasConcreteReply = tactical && candidateText.includes(tactical.speakerTag) &&
            candidateText.includes(`【${tactical.beast}】`) && /(?:查驗|親自查過|回報|票單|實際投|自述|公開說)/.test(candidateText);
          if (tactical && tactical.line && !hasConcreteReply) candidateText = `${candidateText.trim()}\n${tactical.line}`;
        }
        if (candidateText && Speech.compactForPublicSpeech) {
          candidateText = Speech.compactForPublicSpeech(candidateText, plan, bot, snap);
        }

        if (!candidateText) {
          failure = Gemini.state.lastError || 'Gemini 沒有回傳可用台詞。';
        } else {
          const validation = Speech.validate(candidateText, bot, snap, plan, A);
          if (!validation.ok) {
            failure = `Gemini 台詞未通過內容驗收：${validation.why || 'unknown'}`;
          } else {
            const actionAudit = Speech.auditActionConsistency
              ? Speech.auditActionConsistency(candidateText, bot, snap, plan, A)
              : { ok: true };
            if (!actionAudit.ok) {
              failure = `Gemini 台詞未落實策略目標：${actionAudit.why || 'unknown'}`;
            } else {
              const disclosureAudit = Speech.auditInformationDisclosure
                ? Speech.auditInformationDisclosure(candidateText, bot, snap, plan)
                : { ok: true };
              if (!disclosureAudit.ok) {
                failure = `Gemini 台詞違反資訊揭露規則：${disclosureAudit.why || 'unknown'}`;
              } else {
                text = candidateText;
                if (mind) {
                  mind.source = 'gemini';
                  mind.gemini = {
                    elapsedMs: prior.elapsedMs + geminiMetrics.elapsedMs,
                    attempts: prior.totalAttempts + geminiMetrics.attempts,
                    models: [...new Set([...(prior.models || []), ...geminiMetrics.models])],
                    usedModel: geminiMetrics.usedModel
                  };
                  mind.geminiNote = prior.attempt > 0 ? `經 ${prior.attempt} 次修正重試後通過驗收` : null;
                  const parsedFinal = GD.Claims && GD.Claims.parse ? GD.Claims.parse(text, snap, U.curRound(snap), botId) : {};
                  mind.speechActionAudit = {
                    ok: true,
                    why: null,
                    focus: plan && plan.dialogueFocus ? plan.dialogueFocus.type : null,
                    focusTargetId: plan && plan.dialogueFocus ? plan.dialogueFocus.targetId || null : null,
                    downgraded: false,
                    originalFailure: prior.lastFailure || null,
                    safeFallback: false,
                    disclosureAudit: true,
                    disclosureFailure: null,
                    publicClaims: (parsedFinal.claims || []).map(item => ({ beast: item.beast, real: item.real })),
                    publicCalls: [...new Set([...(parsedFinal.speakerCalls || parsedFinal.callBeasts || []), parsedFinal.callBeast].filter(Boolean))],
                    roleClaim: parsedFinal.selfRole || null
                  };
                }
              }
            }
          }
        }
      }
    } catch (err) {
      console.error('[driver Gemini-only speech]', bot.name, err);
      failure = err && err.message ? err.message : 'Gemini 發言流程發生未知錯誤。';
    } finally {
      restoreConversation();
      Driver.thinking = null;
      GD.bus.emit('thinking', null);
    }

    if (!text) {
      // 不把未通過驗收的文字送進 Engine.speak；currentSpeakerId 與 speechIndex 保持不變。
      const attempt = Number(prior.attempt || 0) + 1;
      const now = Date.now();
      const apiRetryAt = Math.max(Number(Gemini && Gemini.state && Gemini.state.cooldownUntil) || 0,
        Number(Gemini && Gemini.state && Gemini.state.circuitUntil) || 0);
      const exponentialBackoff = Math.min(30000, 1500 * Math.pow(2, Math.min(5, attempt - 1)));
      const retryAt = Math.max(apiRetryAt, now + exponentialBackoff);
      speechRetries.set(taskKey, {
        ...prior,
        attempt,
        elapsedMs: Number(prior.elapsedMs || 0) + geminiMetrics.elapsedMs,
        totalAttempts: Number(prior.totalAttempts || 0) + geminiMetrics.attempts,
        models: [...new Set([...(prior.models || []), ...geminiMetrics.models])],
        lastFailure: failure || 'Gemini 尚未產生通過驗收的台詞。',
        nextAt: retryAt
      });
      Driver.thinking = {
        botId,
        name: bot.name,
        via: 'gemini',
        waiting: true,
        attempt,
        reason: failure || 'Gemini 尚未產生通過驗收的台詞。',
        retryAt
      };
      GD.bus.emit('thinking', Driver.thinking);
      return false;
    }

    const voicePerformance = GD.TTS && typeof GD.TTS.performanceForBot === 'function'
      ? GD.TTS.performanceForBot(bot, text, { plan, mind, audit: { ok: true } }) : null;

    const committed = await GD.Net.act(room => {
      if (room.currentSpeakerId !== botId) return false;
      const rd = U.curRound(room);
      if (mind) rd.mind[botId] = mind;
      return Engine.speak(room, botId, { text, source: 'gemini', performance: voicePerformance });
    });

    if (committed) {
      speechRetries.delete(taskKey);
      Driver.thinking = null;
      GD.bus.emit('thinking', null);
    }

    if (committed && GD.TTS && GD.TTS.settings && GD.TTS.settings().syncPlayback && GD.TTS.waitForSpeech) {
      const latestRoom = activeRoom();
      const latestRound = latestRoom && U.curRound(latestRoom);
      const posted = latestRound && [...(latestRound.speeches || [])].reverse().find(item => item.playerId === botId);
      if (posted && posted.id) await GD.TTS.waitForSpeech(posted.id, 35000);
    }
    return committed;
  }

  const doVotes = room => withPublicVoiceContext(room, () => {
    const rd = U.curRound(room);
    if (!rd || rd.voteResults) return false;
    room.players.filter(p => p.isBot && rd.votes[p.id] === undefined)
      .forEach(b => Engine.vote(room, b.id, Strategy.ballot(b, room)));
    return true;
  });

  const doPersonVotes = room => withPublicVoiceContext(room, () => {
    room.players.filter(p => p.isBot && !room.personVotes[p.id]).forEach(b => {
      const d = Strategy.personVote(b, room);
      b.final = { why: d.why, followId: d.followId, top: d.top, deduction: d.deduction };
      Engine.personVote(room, b.id, d.targetId);
    });
    return true;
  });

  /* ----------------------------------------------------------------- 排程 */

  function schedule() {
    const room = activeRoom();
    if (!room || room.closed || !isDriver(room)) {
      clearTimeout(timer);
      pendingTaskKey = null;
      if (Driver.thinking) { Driver.thinking = null; GD.bus.emit('thinking', null); }
      return;
    }
    const task = nextTask(room);
    if (!task || inflight.has(task.key)) {
      if (!task) {
        clearTimeout(timer);
        pendingTaskKey = null;
        if (Driver.thinking) { Driver.thinking = null; GD.bus.emit('thinking', null); }
      }
      return;
    }
    if (Driver.thinking && Driver.thinking.botId && task.type === 'speech' && Driver.thinking.botId !== task.bot.id) {
      Driver.thinking = null;
      GD.bus.emit('thinking', null);
    }

    if (pendingTaskKey === task.key) return;

    clearTimeout(timer);
    pendingTaskKey = task.key;
    timer = setTimeout(() => {
      pendingTaskKey = null;
      run(task);
    }, task.delay);
  }

  async function run(task) {
    const room = activeRoom();
    if (!room || inflight.has(task.key)) return;
    inflight.add(task.key);
    let ok = false;
    try {
      switch (task.type) {
        case 'afk-start': ok = await GD.Net.act(r => Engine.beginAfkRescue && Engine.beginAfkRescue(r, task.targetId, task.actionKey)); break;
        case 'afk':     ok = await GD.Net.act(r => Engine.finishAfkTakeover && Engine.finishAfkTakeover(r, task.targetId, task.actionKey)); break;
        case 'turn':   ok = await GD.Net.act(r => doTurn(r, task.bot.id)); break;
        case 'speech': ok = await doSpeech(task.bot.id, task.key); break;
        case 'vote':   ok = await GD.Net.act(doVotes); break;
        case 'advance': ok = await GD.Net.act(r => Engine.advance(r)); break;
        case 'pvote':  ok = await GD.Net.act(doPersonVotes); break;
        case 'learn':  ok = await GD.Net.act(r => GD.Learning.finalize(r)); break;
      }
    } catch (e) {
      console.error('[driver]', task.type, e);
    }
    // Gemini 發言失敗時不消耗發言序號，也不以任何本地句子代替；保留同一位發言者並按退避時間重試。
    if (task.type === 'speech' && !ok) {
      inflight.delete(task.key);
      schedule();
      return;
    }

    const n = (attempts.get(task.key) || 0) + 1;
    attempts.set(task.key, n);
    if (!ok && n < 4) inflight.delete(task.key);       // 失敗且未達上限：允許重試
    else if (!ok) {                                    // 多次失敗：保底動作，標明 source: 'bot'
      inflight.delete(task.key);
      attempts.delete(task.key);
    }
    schedule();
  }

  Driver.schedule = schedule;
  Driver.isDriver = isDriver;
  Driver.reset = () => { clearTimeout(timer); pendingTaskKey = null; inflight.clear(); attempts.clear(); speechRetries.clear(); Driver.thinking = null; GD.bus.emit('thinking', null); };

  GD.bus.on('room', schedule);
  setInterval(schedule, 1000);
  GD.Driver = Driver;
})(window.GD);