/* ============================================================================
 * core/engine.js — 遊戲狀態機（修復計時基準，恢復真實時間戳）
 * ========================================================================== */
(function (GD) {
  'use strict';
  const { U, Rules, Claims } = GD;
  const C = GD.CONFIG;
  const Engine = {};

  function remapIdentityReferences(value, oldId, newId, parentKey = '') {
    if (!value || typeof value !== 'object') return value;
    const scalarKeys = new Set([
      'playerId', 'speakerId', 'sourcePlayerId', 'targetId', 'callSuspectId', 'fangTargetId',
      'ambushTargetId', 'nextPlayerId', 'voterId', 'ownerId', 'from', 'to', 'actorId',
      'focusTargetId', 'focusPlayerId', 'humanId', 'replacedHumanId', 'firstSpeakerId'
    ]);
    const arrayKeys = new Set(['asked', 'targetIds', 'candidateIds', 'sourcePlayerIds', 'speakerIds', 'ambushIds']);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (arrayKeys.has(parentKey) && String(value[i]) === String(oldId)) value[i] = newId;
        else remapIdentityReferences(value[i], oldId, newId, parentKey);
      }
      return value;
    }
    Object.keys(value).forEach(key => {
      if (key === String(oldId)) {
        value[newId] = value[key];
        delete value[key];
        return;
      }
      const item = value[key];
      if (scalarKeys.has(key) && item != null && String(item) === String(oldId)) value[key] = newId;
      else if (arrayKeys.has(key) && Array.isArray(item)) {
        value[key] = item.map(entry => String(entry) === String(oldId) ? newId : entry);
      } else remapIdentityReferences(item, oldId, newId, key);
    });
    return value;
  }

  function migratePlayerIdInRoom(room, oldId, newId, newName) {
    if (!oldId || !newId || oldId === newId) return;
    if (!room.seatTakeoverAudit) room.seatTakeoverAudit = [];
    if (room.hostId === oldId) room.hostId = newId;
    if (room.currentTurnPlayerId === oldId) room.currentTurnPlayerId = newId;
    if (room.currentSpeakerId === oldId) room.currentSpeakerId = newId;
    (room.rounds || []).forEach(rd => {
      const poIdx = (rd.passOrder || []).indexOf(oldId);
      if (poIdx >= 0) rd.passOrder[poIdx] = newId;
      if (rd.turnLogs && rd.turnLogs[oldId]) {
        rd.turnLogs[newId] = rd.turnLogs[oldId];
        delete rd.turnLogs[oldId];
      }
      Object.values(rd.turnLogs || {}).forEach(l => {
        if (l.fangTargetId === oldId) l.fangTargetId = newId;
        if (l.ambushTargetId === oldId) l.ambushTargetId = newId;
        if (Array.isArray(l.ambushIds)) {
          const ai = l.ambushIds.indexOf(oldId);
          if (ai >= 0) l.ambushIds[ai] = newId;
        }
        if (l.nextPlayerId === oldId) l.nextPlayerId = newId;
      });
      const sIdx = (rd.speechOrder || []).indexOf(oldId);
      if (sIdx >= 0) rd.speechOrder[sIdx] = newId;
      (rd.voiceTranscripts || []).forEach(message => {
        if (String(message.playerId) === String(oldId)) {
          if (message.actorNameAtTime == null) message.actorNameAtTime = message.speakerName || '';
          if (message.actorIsBotAtTime == null) message.actorIsBotAtTime = message.source !== 'voice' && message.source !== 'human';
          message.playerId = newId;
          // speakerName 是發生當下的歷史名稱，不跟著目前座位持有人改名。
        }
      });
      (rd.speeches || []).forEach(sp => {
        if (sp.playerId === oldId) {
          if (sp.actorNameAtTime == null) sp.actorNameAtTime = sp.speakerName || '';
          if (sp.actorIsBotAtTime == null) sp.actorIsBotAtTime = sp.source !== 'human';
          if (sp.actorSourceAtTime == null) sp.actorSourceAtTime = sp.source || (sp.actorIsBotAtTime ? 'bot' : 'human');
          if (sp.actorColorAtTime == null) sp.actorColorAtTime = sp.colorId || null;
          sp.playerId = newId;
        }
        if (sp.p) remapIdentityReferences(sp.p, oldId, newId);
      });
      if (rd.votes && rd.votes[oldId] !== undefined) {
        rd.votes[newId] = rd.votes[oldId];
        delete rd.votes[oldId];
      }
      if (rd.voteResults && rd.voteResults.chips) {
        Object.values(rd.voteResults.chips).forEach(arr => {
          (arr || []).forEach(c => {
            if (c.voterId === oldId) {
              c.voterId = newId;
              // 歷史票單姓名是當時紀錄，不隨座位接管後的新暱稱回寫。
            }
          });
        });
      }
      if (rd.voteAudit && rd.voteAudit[oldId] !== undefined) {
        rd.voteAudit[newId] = rd.voteAudit[oldId];
        delete rd.voteAudit[oldId];
      }
      if (rd.voteAudit) remapIdentityReferences(rd.voteAudit, oldId, newId);
      if (rd.mind) {
        if (rd.mind[oldId]) {
          rd.mind[newId] = rd.mind[oldId];
          delete rd.mind[oldId];
        }
        remapIdentityReferences(rd.mind, oldId, newId);
      }
    });
    if (room.personVotes) {
      if (room.personVotes[oldId]) {
        room.personVotes[newId] = room.personVotes[oldId];
        delete room.personVotes[oldId];
      }
      Object.entries(room.personVotes).forEach(([k, v]) => {
        if (v === oldId) room.personVotes[k] = newId;
      });
    }
  }

  Engine.newRoom = function (code, hostId) {
    const now = Date.now();
    return {
      v: 9, appVersion: GD.CONFIG && GD.CONFIG.VERSION || '', roomId: code, hostId: hostId || null,
      gameId: null, status: 'waiting', closed: false,
      currentRoundIdx: 0, currentTurnPlayerId: null, currentSpeakerId: null,
      turnStartTime: now, deck: [...GD.ZODIAC], players: [], spectators: [], rounds: [], personVotes: {}, voteSealRound: 0, personVoteSealGameId: '',
      gameOver: null, learning: null, plan: null, seatReservations: {}, rev: 0, createdAt: now, updatedAt: now
    };
  };

  const freeColor = room => {
    const used = new Set(room.players.map(p => p.colorId));
    return (GD.SEAL_COLORS.find(c => !used.has(c.id)) || GD.SEAL_COLORS[0]).id;
  };
  // Keep the eight physical seats stable. Repair only missing/invalid/duplicate indexes;
  // never compact valid seats merely because some positions are empty.
  function repairSeatIndexes(room) {
    if (!room || !Array.isArray(room.players)) return;
    const used = new Set(), pending = [];
    room.players.forEach(p => {
      const index = Number(p && p.seatIndex);
      if (Number.isInteger(index) && index >= 0 && index < 8 && !used.has(index)) {
        p.seatIndex = index;
        used.add(index);
      } else pending.push(p);
    });
    pending.forEach(p => {
      let free = -1;
      for (let i = 0; i < 8; i++) if (!used.has(i)) { free = i; break; }
      p.seatIndex = free;
      if (free >= 0) used.add(free);
    });
  }

  const freeSeat = room => {
    repairSeatIndexes(room);
    const used = new Set(room.players.map(p => p.seatIndex));
    for (let i = 0; i < 8; i++) if (!used.has(i)) return i;
    return -1;
  };

  function migratePlayerNameInRoom(room, id, newName) {
    if (!room || !id || !newName) return;
    (room.rounds || []).forEach(rd => {
      (rd.speeches || []).forEach(sp => {
        if (!sp || sp.playerId !== id) return;
        if (sp.actorNameAtTime == null) sp.actorNameAtTime = sp.speakerName || '';
        // speakerName is the current display alias for compatibility; immutable historic label is actorNameAtTime.
        sp.speakerName = newName;
      });
      const chips = rd.voteResults && rd.voteResults.chips;
      if (chips) Object.values(chips).forEach(arr => (arr || []).forEach(chip => {
        if (chip && chip.voterId === id) chip.voterName = newName;
      }));
    });
  }

  Engine.reclaimPlayer = function (room, oldId, newId, name, matchByName = true) {
    const cleanName = String(name || '掌眼人').trim();
    const target = room.players.find(p => p.id === oldId);
    if (!target) return false;
    const oldName = String(target.name || '');
    if (matchByName && room.status === 'waiting') {
      for (let i = room.players.length - 1; i >= 0; i--) {
        const p = room.players[i];
        if (p !== target && !p.isBot && String(p.name).trim() === cleanName) {
          room.players.splice(i, 1);
        }
      }
    }
    target.name = cleanName;
    if (oldId !== newId) {
      target.id = newId;
      migratePlayerIdInRoom(room, oldId, newId, cleanName);
    } else if (oldName !== cleanName) {
      // 名稱變更但 ID 不變時，同步可解析的顯示欄位；歷史 sp.text 保留原句，不擅自改寫。
      migratePlayerNameInRoom(room, oldId, cleanName);
    }
    if (room.spectators) {
      room.spectators = room.spectators.filter(s => s.id !== newId && s.id !== oldId && s.name !== cleanName);
    }
    return true;
  };

  Engine.addPlayer = function (room, { id, name, isBot = false, botId = null, matchByName = true }) {
    if (isBot && isOnlineRoom(room)) return null;
    const cleanName = String(name || '掌眼人').trim();
    const old = room.players.find(p => p.id === id) ||
                (!isBot && matchByName ? room.players.find(p => !p.isBot && String(p.name).trim() === cleanName) : null);
    if (old) {
      Engine.reclaimPlayer(room, old.id, id, cleanName, matchByName);
      return old;
    }
    if (room.status !== 'waiting' && room.status !== 'gameover') return null;
    repairSeatIndexes(room);
    if (room.players.length >= 8) {
      const bot = room.players.find(p => p.isBot);
      if (isBot || !bot) return null;
      room.players.splice(room.players.indexOf(bot), 1);
    }
    if (!room.seatReservations || typeof room.seatReservations !== 'object' || Array.isArray(room.seatReservations)) {
      room.seatReservations = {};
    }
    const reservation = room.seatReservations[String(id)];
    const preferredSeat = Number(reservation && reservation.seatIndex);
    const reservationAt = Number(reservation && reservation.updatedAt || 0);
    const reservationFresh = !!(reservation && reservationAt > 0 &&
      Date.now() - reservationAt <= Number(C.ROOM_STALE_MS || 1800000));
    const occupiedSeats = new Set(room.players.map(player => Number(player.seatIndex)));
    const canRestoreSeat = reservationFresh && Number.isInteger(preferredSeat) &&
      preferredSeat >= 0 && preferredSeat < 8 && !occupiedSeats.has(preferredSeat);
    const nextSeat = canRestoreSeat ? preferredSeat : freeSeat(room);
    delete room.seatReservations[String(id)];
    if (nextSeat < 0) return null;
    const p = {
      id, name: cleanName, isBot, botId, colorId: freeColor(room), seatIndex: nextSeat,
      role: '', voteBank: 0, isAmbushed: false, isPermanentlyAmbushed: false, pendingAmbush: false, pendingAmbushTiming: null, pendingAmbushSourceRound: null, pendingImmediateAmbush: false, pendingImmediateAmbushTiming: null, pendingImmediateAmbushSourceRound: null, pendingPermanentAmbush: false, activeAmbushTiming: null, activeAmbushSourceRound: null, confusedRound: -1
    };
    room.players.push(p);
    return p;
  };

  function isOnlineRoom(room) {
    const explicitMode = String(room && room.mode || '');
    if (explicitMode === 'online') return true;
    if (explicitMode === 'solo') return false;
    try {
      return !!(GD.Net && typeof GD.Net.mode === 'function' && GD.Net.mode() === 'online');
    } catch (_) {
      return false;
    }
  }

  Engine.normalizeOnlineSeats = function (room) {
    if (!room || !isOnlineRoom(room) || !Array.isArray(room.players)) return false;
    let changed = false;
    const activeGame = !['waiting', 'gameover'].includes(String(room.status || ''));
    if (!activeGame) {
      const botIds = new Set(room.players.filter(player => player && player.isBot).map(player => String(player.id || '')));
      if (botIds.size) {
        room.players = room.players.filter(player => !player || !player.isBot);
        if (Array.isArray(room.playerAuth)) {
          room.playerAuth = room.playerAuth.filter(row => row && !botIds.has(String(row.id || '')));
        }
        changed = true;
      }
      return changed;
    }

    (room.players || []).filter(player => player && player.isBot).forEach(player => {
      const oldBotId = String(player.id || '');
      const previousHumanId = String(player.replacedHumanId || '');
      const vacantId = previousHumanId || ('vacant_' + oldBotId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80));
      const vacantName = String(player.replacedHumanName || player.name || '空位');
      player.id = vacantId;
      player.name = vacantName;
      player.isBot = false;
      player.seatStatus = 'vacant';
      player.legacyBotVacancy = true;
      player.authUid = '';
      player.vacatedPlayerId = previousHumanId;
      player.vacatedPlayerName = vacantName;
      player.vacatedAt = Number(player.replacedAt || Date.now());
      delete player.botId;
      delete player.genes;
      delete player.replacedHumanId;
      delete player.replacedHumanName;
      delete player.replacedAt;
      delete player.replaceReason;
      delete player.reclaimable;
      delete player.replacedHumanWasHost;
      delete player.replacedHostSuccessorId;
      migratePlayerIdInRoom(room, oldBotId, vacantId, vacantName);
      if (Array.isArray(room.spectators)) {
        room.spectators = room.spectators.filter(s => String(s && s.id || '') !== previousHumanId);
      }
      changed = true;
    });
    if (changed && Array.isArray(room.playerAuth)) {
      const validIds = new Set(room.players.filter(player =>
        player && !player.isBot && player.seatStatus !== 'vacant'
      ).map(player => String(player.id || '')));
      room.playerAuth = room.playerAuth.filter(row => row && validIds.has(String(row.id || '')));
    }
    return changed;
  };

  Engine.fillBots = function (room) {
    if (!room || !Array.isArray(room.players)) return false;
    const onlineRoom = isOnlineRoom(room);
    // Online rooms are human-only. Never add Bots through this action.
    // Legacy Bot seats require a separate migration path.
    if (onlineRoom) return false;

    let botCount = room.players.filter(player => player && player.isBot).length;
    const maxBots = 8;
    const used = new Set(room.players.map(p => p.name));
    const pool = U.shuffle(GD.Roster.list.filter(b => !used.has(b.name)));
    while (room.players.length < 8 && botCount < maxBots && pool.length) {
      const b = pool.pop();
      if (Engine.addPlayer(room, { id: U.uid('bot_' + b.id), name: b.name, isBot: true, botId: b.id })) {
        botCount += 1;
      }
    }
    return room.players.length === 8;
  };

  Engine.setColor = function (room, pid, colorId) {
    const me = U.byId(room, pid);
    if (!me || room.status !== 'waiting') return false;
    const other = room.players.find(p => p.colorId === colorId && p.id !== pid);
    if (other && !other.isBot) return false;
    if (other) other.colorId = me.colorId;
    me.colorId = colorId;
    return true;
  };

  Engine.shiftSeat = function (room, pid, delta) {
    const me = U.byId(room, pid);
    const step = Number(delta) > 0 ? 1 : Number(delta) < 0 ? -1 : 0;
    if (!me || room.status !== 'waiting' || !step) return false;
    repairSeatIndexes(room);
    const from = Number(me.seatIndex);
    if (!Number.isInteger(from) || from < 0 || from > 7) return false;
    const target = (from + step + 8) % 8;
    const other = room.players.find(p => p.id !== pid && Number(p && p.seatIndex) === target);
    // Occupied seat: swap. Empty seat: move there and preserve the new gap.
    if (other) other.seatIndex = from;
    me.seatIndex = target;
    return true;
  };

  Engine.kickPlayer = function (room, pid, targetId) {
    const target = U.byId(room, targetId);
    if (!target) return false;
    if (room.status === 'waiting' || room.status === 'gameover') {
      const idx = room.players.findIndex(p => p.id === targetId);
      if (idx < 0) return false;
      room.players.splice(idx, 1);
      // The vacated physical seat remains empty; do not shift the remaining players.
      if (room.hostId === targetId) {
        const nextHost = room.players.find(p => !p.isBot) || room.players[0];
        room.hostId = nextHost ? nextHost.id : null;
      }
      return true;
    }
    // During an active game, manual seat removal is a host-only room-management action.
    // Non-host players cannot eject others; seat management is an explicit host action.
    if (!pid || room.hostId !== pid || targetId === pid || target.isBot) return false;
    // Online active-game seat release must go through the trusted Worker so
    // room vacancy and UID revocation are committed atomically.
    if (isOnlineRoom(room)) return false;
    return Engine.replaceWithBot(room, targetId, 'manual-kick');
  };

  Engine.replaceWithBot = function (room, pid, reason = 'manual-kick') {
    // Online seats are never delegated to Bots; only offline games retain this path.
    if (isOnlineRoom(room)) return false;
    const p = U.byId(room, pid);
    if (!p || p.isBot) return false;
    const oldId = p.id;
    const oldName = String(p.name || '掌眼人');
    const wasHost = room.hostId === oldId;
    const used = new Set(room.players.map(x => x.name));
    const pool = GD.Roster.list.filter(b => !used.has(b.name));
    const botDef = pool.length ? U.pick(pool) : GD.Roster.list[0];
    const now = Date.now();
    const normalizedReason = ['self-leave', 'afk-timeout', 'manual-kick'].includes(reason) ? reason : 'manual-kick';
    const reclaimable = normalizedReason === 'self-leave' || normalizedReason === 'afk-timeout' || normalizedReason === 'manual-kick';

    if (!room.spectators) room.spectators = [];
    if (!room.spectators.some(s => s.id === oldId)) room.spectators.push({
      id: oldId, name: oldName, seatOwner: true, reclaimable, replaceReason: normalizedReason, replacedAt: now
    });
    const newId = U.uid('bot_' + botDef.id);

    p.id = newId; p.name = botDef.name; p.isBot = true; p.botId = botDef.id;
    p.replacedHumanId = oldId;
    p.replacedHumanName = oldName;
    p.replacedAt = now;
    p.replaceReason = normalizedReason;
    p.reclaimable = reclaimable;
    p.replacedHumanWasHost = wasHost;
    p.replacedHostSuccessorId = null;
    if (GD.Genes) p.genes = GD.Genes.load(p.botId);

    if (wasHost) {
      const nextHuman = room.players.find(x => !x.isBot && x.id !== newId);
      if (nextHuman) {
        room.hostId = nextHuman.id;
        p.replacedHostSuccessorId = nextHuman.id;
      }
      // 無其他真人時保留原 hostId（觀戰者），讓原持有人回來後能恢復主機權。
    }
    if (!Array.isArray(room.seatTakeoverAudit)) room.seatTakeoverAudit = [];
    room.seatTakeoverAudit.push({ oldId, oldName, botId: newId, botName: botDef.name,
      reason: normalizedReason, reclaimable, wasHost, at: now });
    if (room.seatTakeoverAudit.length > 40) room.seatTakeoverAudit.splice(0, room.seatTakeoverAudit.length - 40);
    migratePlayerIdInRoom(room, oldId, newId, p.name);
    return true;
  };

  // 只有原本的持久 player ID 可以拿回自己的 bot 座位；不允許只靠暱稱冒領。
  // bot 接管期間已發生的操作全部保留，不回滾票單、技能或已完成的回合行動。
  Engine.reclaimBotSeat = function (room, humanId, name, restorePreviousHost = true) {
    if (isOnlineRoom(room)) return false;
    const cleanName = String(name || '掌眼人').trim();
    if (!room || !humanId || !['playing', 'discussion', 'voting', 'person_voting'].includes(room.status)) return false;
    if ((room.players || []).some(player => String(player.id) === String(humanId))) return false;
    // Seat ownership is proven by the returning player's immutable ID. Keep
    // reclaim available even if a host handoff left the Bot's public flag stale.
    const target = (room.players || []).find(player => player && player.isBot &&
      String(player.replacedHumanId || '') === String(humanId));
    if (!target) return false;

    const oldBotId = target.id;
    const now = Date.now();
    const restoreHost = restorePreviousHost && !!target.replacedHumanWasHost &&
      (!target.replacedHostSuccessorId || String(room.hostId) === String(target.replacedHostSuccessorId));

    target.id = humanId;
    target.name = cleanName;
    target.isBot = false;
    delete target.botId;
    delete target.genes;
    delete target.replacedHumanId;
    delete target.replacedHumanName;
    delete target.replacedAt;
    delete target.replaceReason;
    delete target.reclaimable;
    delete target.replacedHumanWasHost;
    delete target.replacedHostSuccessorId;

    migratePlayerIdInRoom(room, oldBotId, humanId, cleanName);
    room.spectators = (room.spectators || []).filter(s => String(s.id) !== String(humanId));
    room.turnStartTime = now;
    if (restoreHost) room.hostId = humanId;

    if (!Array.isArray(room.seatTakeoverAudit)) room.seatTakeoverAudit = [];
    room.seatTakeoverAudit.push({ action: 'reclaimed', humanId, playerName: cleanName,
      previousBotId: oldBotId, at: now });
    if (room.seatTakeoverAudit.length > 40) room.seatTakeoverAudit.splice(0, room.seatTakeoverAudit.length - 40);
    return true;
  };

  Engine.drawRound = function (room, roundNum) {
    if (!room.plan || !room.plan.rounds || !room.plan.rounds[roundNum - 1]) {
        if (!room.deck || room.deck.length < 4) room.deck = [...GD.ZODIAC];
        const deck = U.shuffle(room.deck);
        const names = deck.slice(0, 4);
        room.deck = deck.slice(4);
        const flags = U.shuffle([true, true, false, false]);
        const beasts = names.map((name, i) => ({ name, isReal: flags[i] })).sort((a, b) => GD.ZODIAC.indexOf(a.name) - GD.ZODIAC.indexOf(b.name));
        return { roundNum, beasts, passOrder: [], turnLogs: {}, laoActive: false, blockedBeast: null, speechOrder: [], speechIndex: 0, speeches: [], voiceTranscripts: [], votes: {}, voteResults: null, mind: {} };
    }
    const plannedRound = room.plan.rounds[roundNum - 1];
    return {
      roundNum, beasts: JSON.parse(JSON.stringify(plannedRound.beasts)), passOrder: [], turnLogs: {}, laoActive: false, blockedBeast: null,
      speechOrder: [], speechIndex: 0, speeches: [], voiceTranscripts: [], votes: {}, voteResults: null, mind: {}
    };
  };

  // Role dealing is deliberately isolated from U.rng(). The latter can be seeded
  // by deterministic Bot/simulation flows; allowing that stream to decide teams
  // can make the same seats repeatedly receive the same faction.
  function roleDealRandomInt(maxExclusive) {
    const max = Number(maxExclusive);
    if (!Number.isInteger(max) || max < 1 || max > 0x100000000) {
      throw new RangeError('角色抽選的亂數上限無效');
    }

    // GitHub Pages is HTTPS, so Web Crypto is available in normal production use.
    // Rejection sampling avoids modulo bias for bounds such as 3, 5, 7 and 8.
    try {
      const cryptoApi = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
      if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
        const range = 0x100000000;
        const limit = range - (range % max);
        const bucket = new Uint32Array(1);
        let value;
        do {
          cryptoApi.getRandomValues(bucket);
          value = bucket[0];
        } while (value >= limit);
        return value % max;
      }
    } catch (_) {
      // Fall through only for environments without an available Web Crypto API.
    }

    // Legacy/offline fallback. This intentionally bypasses U.rng() so a seeded
    // simulation stream cannot silently pin production role assignments.
    return Math.min(max - 1, Math.floor(Math.random() * max));
  }

  function shuffleRoleDeal(items, randomInt) {
    const shuffled = items.slice();
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      if (!Number.isInteger(j) || j < 0 || j > i) {
        throw new RangeError('角色抽選亂數回傳值超出範圍');
      }
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
  }

  // Two-stage deal: first draw exactly three player identities for the evil
  // faction, then independently shuffle role cards within each faction.
  // Player array order, seat index and seal color are never used as a draw seed.
  Engine.assignRoles = function (room, randomInt = roleDealRandomInt) {
    if (!room || !Array.isArray(room.players) || room.players.length !== 8 ||
        typeof randomInt !== 'function') return false;

    const roles = Array.isArray(GD.ROLE_ORDER) ? GD.ROLE_ORDER.slice() : [];
    if (roles.length !== 8 || new Set(roles).size !== 8) return false;

    const goodRoles = roles.filter(role => GD.isGood(role));
    const evilRoles = roles.filter(role => !GD.isGood(role));
    if (goodRoles.length !== 5 || evilRoles.length !== 3) return false;

    const playerIds = room.players.map(player => player && String(player.id || ''));
    if (playerIds.some(id => !id) || new Set(playerIds).size !== 8) return false;

    const shuffledPlayers = shuffleRoleDeal(room.players, randomInt);
    const evilIds = new Set(shuffledPlayers.slice(0, 3).map(player => String(player.id)));
    const shuffledGoodRoles = shuffleRoleDeal(goodRoles, randomInt);
    const shuffledEvilRoles = shuffleRoleDeal(evilRoles, randomInt);

    let goodIndex = 0;
    let evilIndex = 0;
    room.players.forEach(player => {
      player.role = evilIds.has(String(player.id))
        ? shuffledEvilRoles[evilIndex++]
        : shuffledGoodRoles[goodIndex++];
    });

    return goodIndex === 5 && evilIndex === 3;
  };

  Engine.start = function (room) {
    if (!room || !Array.isArray(room.players) ||
        room.players.length !== 8 || (room.status !== 'waiting' && room.status !== 'gameover')) return false;
    if (isOnlineRoom(room)) {
      const humanCount = room.players.filter(player => player && !player.isBot &&
        String(player.seatStatus || 'active') === 'active').length;
      const botCount = room.players.filter(player => player && player.isBot).length;
      const indexes = room.players.map(player => Number(player && player.seatIndex));
      // Online physical seats are immutable at start. Do not silently repair or
      // compact duplicate/missing indexes: pause and require the roster to be fixed.
      if (humanCount !== 8 || botCount !== 0 || room.players.length !== 8 ||
          room.players.some(player => !player || player.seatStatus === 'vacant' || player.seatStatus === 'away') ||
          indexes.some(index => !Number.isInteger(index) || index < 0 || index > 7) ||
          new Set(indexes).size !== 8) return false;
      // A player who left the waiting lobby no longer owns a seat in this match.
      // Clear legacy wanderer markers at the transition; true spectator sessions stay.
      room.spectators = (room.spectators || []).filter(spectator =>
        !spectator || spectator.lobbyWander !== true);
    } else {
      repairSeatIndexes(room);
    }
    if (!Engine.assignRoles(room)) return false;

    const deck = U.shuffle([...GD.ZODIAC]);
    const roundPlans = [];
    let currentDeck = deck;
    for (let i = 0; i < 3; i++) {
        const names = currentDeck.slice(0, 4);
        currentDeck = currentDeck.slice(4);
        const flags = U.shuffle([true, true, false, false]);
        const beasts = names.map((name, j) => ({ name, isReal: flags[j] })).sort((a, b) => GD.ZODIAC.indexOf(a.name) - GD.ZODIAC.indexOf(b.name));
        roundPlans.push({ beasts });
    }
    
    const starter = U.pick(room.players);
    room.plan = { rounds: roundPlans, starterId: starter.id };
    
    room.players.forEach(p => {
      p.voteBank = C.CHIPS_PER_ROUND;
      p.isAmbushed = p.isPermanentlyAmbushed = p.pendingAmbush = p.pendingImmediateAmbush = p.pendingPermanentAmbush = false;
      p.pendingAmbushTiming = p.pendingAmbushSourceRound = p.pendingImmediateAmbushTiming = p.pendingImmediateAmbushSourceRound = p.activeAmbushTiming = p.activeAmbushSourceRound = null;
      p.confusedRound = (p.role === '黃煙煙' || p.role === '木戶加奈') ? Math.floor(U.rng() * 3) : -1;
      p.genes = p.isBot && GD.Genes ? GD.Genes.load(p.botId) : undefined;
    });

    room.gameId = U.uid('g');
    const now = Date.now();
    room.startedAt = now;
    room.turnStartTime = now;
    
    const r1 = Engine.drawRound(room, 1);
    r1.passOrder = [room.plan.starterId];
    room.rounds = [r1];
    room.currentRoundIdx = 0;
    // The public seal marker is scoped to a game; reset it when a room starts a new game.
    room.voteSealRound = 0;
    room.personVoteSealGameId = '';
    room.currentTurnPlayerId = room.plan.starterId;
    room.currentSpeakerId = null;
    room.personVotes = {};
    room.gameOver = null;
    room.learning = null;
    room.status = 'playing';
    return true;
  };

  function ensureInPassOrder(rd, pid) {
    if (!Array.isArray(rd.passOrder)) rd.passOrder = [];
    if (pid && !rd.passOrder.includes(pid)) rd.passOrder.push(pid);
  }

  Engine.fangCheckedIds = function (room, pid) {
    const done = new Set();
    (room.rounds || []).forEach(r => {
      const l = r && r.turnLogs && r.turnLogs[pid];
      if (l && l.fangTargetId) done.add(l.fangTargetId);
    });
    return done;
  };

  function activateAmbushForTurn(room, player) {
    if (!player || (!player.pendingImmediateAmbush && !player.pendingAmbush && !player.pendingPermanentAmbush)) return false;
    const wasDeferred = !!player.pendingAmbush || player.pendingImmediateAmbushTiming === 'deferred';
    player.isAmbushed = true;
    if (player.pendingPermanentAmbush) player.isPermanentlyAmbushed = true;
    player.activeAmbushTiming = wasDeferred ? 'deferred' : (player.pendingImmediateAmbushTiming || 'immediate');
    player.activeAmbushSourceRound = player.pendingAmbushSourceRound || player.pendingImmediateAmbushSourceRound || null;
    player.pendingAmbush = false;
    player.pendingAmbushTiming = null;
    player.pendingAmbushSourceRound = null;
    player.pendingImmediateAmbush = false;
    player.pendingImmediateAmbushTiming = null;
    player.pendingImmediateAmbushSourceRound = null;
    player.pendingPermanentAmbush = false;
    // 若該玩家的 turn log 已被 UI／重連流程預先建立，必須同步更新，否則策略讀到舊的 blind=false/null。
    const rd = U.curRound(room);
    const existingLog = rd && rd.turnLogs && rd.turnLogs[player.id];
    if (existingLog) {
      existingLog.blind = true;
      existingLog.blindTiming = player.activeAmbushTiming;
      existingLog.blindSourceRound = player.activeAmbushSourceRound;
    }
    return true;
  }

  Engine.log = function (room, pid) {
    const rd = U.curRound(room);
    const p = U.byId(room, pid);
    // 防舊存檔／重連：只在目標真的成為當前行動者時啟動排程，絕不在偷襲者選定目標時曝光。
    if (room.status === 'playing' && room.currentTurnPlayerId === pid) {
      activateAmbushForTurn(room, p);
      ensureInPassOrder(rd, pid);
    }
    if (!rd.turnLogs[pid]) {
      rd.turnLogs[pid] = {
        inspect: [], ability: '無技能操作', skillTag: '', blind: Rules.isBlind(p),
        blindTiming: p && p.activeAmbushTiming || null,
        blindSourceRound: p && p.activeAmbushSourceRound || null,
        step: Rules.inspectQuota(p) === 0 ? 'b' : 'a'
      };
    }
    return rd.turnLogs[pid];
  };

  const myTurn = (room, pid, step) =>
    room.status === 'playing' && room.currentTurnPlayerId === pid && Engine.log(room, pid).step === step;

  Engine.inspect = function (room, pid, beastName) {
    if (!myTurn(room, pid, 'a')) return false;
    const rd = U.curRound(room), p = U.byId(room, pid), log = Engine.log(room, pid);
    ensureInPassOrder(rd, pid);
    const beast = rd.beasts.find(b => b.name === beastName);
    if (!beast || log.inspect.some(x => x.beastName === beastName)) return false;
    if (log.inspect.length >= Rules.inspectQuota(p)) return false;
    const res = Rules.inspect(beast, p, rd, room.currentRoundIdx);
    log.inspect.push(res);
    room.turnStartTime = Date.now();
    if (log.inspect.length >= Rules.inspectQuota(p)) log.step = 'b';
    return res;
  };

  Engine.skill = function (room, pid, action) {
    if (!myTurn(room, pid, 'b')) return false;
    const rd = U.curRound(room), p = U.byId(room, pid), log = Engine.log(room, pid);
    ensureInPassOrder(rd, pid);
    const done = () => { log.step = 'c'; room.turnStartTime = Date.now(); return true; };
    if (!action || action.kind === 'skip') return done();
    if (Rules.isBlind(p)) { log.ability = '技能被偷襲封鎖'; return done(); }

    const target = action.targetId ? U.byId(room, action.targetId) : null;
    switch (action.kind) {
      case 'fang': {
        if (p.role !== '方震' || !target || target.id === pid) return false;
        const alreadyChecked = Engine.fangCheckedIds(room, pid);
        if (alreadyChecked.has(target.id)) return false;
        log.fangTargetId = target.id;
        log.fangCamp = GD.isGood(target.role) ? 'good' : 'evil';
        const thumb = log.fangCamp === 'good' ? '👍' : '👎';
        log.ability = `查驗【${target.name}】陣營為：${log.fangCamp === 'good' ? '許願陣營（好人）' : '老朝奉陣營（壞人）'}`;
        log.skillTag = `🔍${target.name.slice(0, 2)}${thumb}`;
        break;
      }
      case 'lao':
        if (p.role !== '老朝奉') return false;
        if (action.active) { rd.laoActive = true; log.ability = '發動【擾亂】（其後好人查驗真偽反轉）'; log.skillTag = '🎭擾亂'; }
        break;
      case 'yao': {
        if (p.role !== '藥不然' || !target || target.id === pid) return false;
        // Gemini-controlled Yao must never submit an ambush against its fixed Lao
        // teammate. This is an AI safety guard, not a change to human game rules.
        const knownLaoPartner = p.isBot ? room.players.find(player => player && player.role === '老朝奉') : null;
        if (knownLaoPartner && String(target.id) === String(knownLaoPartner.id)) return false;
        log.ambushIds = Rules.applyAmbush(room, target);
        log.ambushTargetId = target.id;
        log.ability = `暗中偷襲【${target.name}】`;
        log.skillTag = `🗡️襲${target.name.slice(0, 2)}`;
        break;
      }
      case 'zheng':
        if (p.role !== '鄭國渠' || !rd.beasts.some(b => b.name === action.beast)) return false;
        rd.blockedBeast = action.beast;
        log.ability = `封鎖【${action.beast}】首`;
        log.skillTag = `⛓️封${action.beast}`;
        break;
      default: return false;
    }
    return done();
  };

  Engine.pass = function (room, pid, nextId) {
    if (!myTurn(room, pid, 'c')) return false;
    const rd = U.curRound(room), p = U.byId(room, pid), log = Engine.log(room, pid);
    ensureInPassOrder(rd, pid);
    room.players.forEach(pl => {
      if (rd.turnLogs[pl.id] && rd.turnLogs[pl.id].step === 'c' && !rd.passOrder.includes(pl.id)) {
        rd.passOrder.splice(Math.max(0, rd.passOrder.length - 1), 0, pl.id);
      }
    });
    const remaining = room.players.filter(x => !rd.passOrder.includes(x.id));
    if (remaining.length > 0) {
      const actualNextId = (remaining.length === 1 && !nextId) ? remaining[0].id : nextId;
      if (!remaining.some(x => x.id === actualNextId)) return false;
      rd.passOrder.push(actualNextId);
      log.nextPlayerId = actualNextId;
      room.currentTurnPlayerId = actualNextId;
      // 受襲者只有在真正接到手機、成為 currentTurnPlayerId 後，才看到致盲狀態。
      activateAmbushForTurn(room, U.byId(room, actualNextId));
      room.turnStartTime = Date.now();
    } else {
      startDiscussion(room, rd, pid);
    }
    p.isAmbushed = false;
    // 活躍致盲只屬於這一次接到手機的行動；歷史原因保留在本輪 turnLog，
    // 玩家層級的 active 欄位必須清空，否則下輪新 turnLog 會帶入舊時點。
    p.activeAmbushTiming = null;
    p.activeAmbushSourceRound = null;
    return true;
  };

  function startDiscussion(room, rd, tailId) {
    const seats = U.seated(room);
    const actualTailId = (rd.passOrder && rd.passOrder.length) ? rd.passOrder[rd.passOrder.length - 1] : tailId;
    const t = Math.max(0, seats.findIndex(p => p.id === actualTailId));
    rd.speechOrder = Array.from({ length: seats.length }, (_, i) => seats[(t + 1 + i) % seats.length].id);
    rd.speechIndex = 0;
    room.currentSpeakerId = rd.speechOrder[0];
    room.currentTurnPlayerId = null;
    room.turnStartTime = Date.now();
    room.status = 'discussion';
  }

  // Public voice captions are separate from formal turn speeches. They can be read by
  // other players and AI, but never increment speechIndex or alter the speaking order.
  Engine.recordVoiceTranscript = function (room, pid, rawText, messageId = null) {
    if (!room || ['waiting', 'gameover'].includes(room.status)) return false;
    const player = U.byId(room, pid);
    const rd = U.curRound(room);
    const text = String(rawText || '').trim();
    if (!player || player.isBot || !rd || text.length < 2 || text.length > 260) return false;
    if (!Array.isArray(rd.voiceTranscripts)) rd.voiceTranscripts = [];
    const now = Date.now();
    const previous = [...rd.voiceTranscripts].reverse().find(item => item && String(item.playerId) === String(pid));
    if (previous && now - (Number(previous.createdAt) || 0) < 1500) return false;
    if (rd.voiceTranscripts.some(item => item && messageId && String(item.id) === String(messageId))) return false;
    rd.voiceTranscripts.push({
      id: String(messageId || U.uid('vt')),
      playerId: player.id,
      speakerName: player.name,
      actorNameAtTime: player.name,
      actorIsBotAtTime: false,
      actorSourceAtTime: 'voice',
      actorColorAtTime: player.colorId,
      colorId: player.colorId,
      text,
      language: 'zh-TW',
      source: 'voice',
      scope: 'public',
      isFinal: true,
      createdAt: now
    });
    // Keep room document size bounded; AI can reason over the current round's latest captions.
    if (rd.voiceTranscripts.length > 32) rd.voiceTranscripts.splice(0, rd.voiceTranscripts.length - 32);
    // A public caption is activity, but must not reset the active player's turn deadline.
    return true;
  };

  Engine.speak = function (room, pid, { text, source = 'human', pass = false, performance = null }) {
    if (room.status !== 'discussion' || room.currentSpeakerId !== pid) return false;
    const rd = U.curRound(room), p = U.byId(room, pid);
    const body = pass ? '（過，先聽後面的人分析）' : String(text || '').trim();
    if (!body) return false;
    const parsed = pass ? Claims.parse('', room, rd, pid) : Claims.parse(body, room, rd, pid);
    const isHuman = p ? !p.isBot : (source === 'human');
    const normalizedSource = isHuman ? 'human' : (source === 'human' ? 'bot' : source);
    rd.speeches.push({
      id: U.uid('speech'), playerId: pid, speakerName: p.name, actorNameAtTime: p.name,
      actorIsBotAtTime: !!(p && p.isBot), actorSourceAtTime: normalizedSource, actorColorAtTime: p.colorId,
      colorId: p.colorId, text: body, source: normalizedSource,
      performance: performance && typeof performance === 'object' ? { ...performance } : null,
      p: parsed, createdAt: Date.now(),
      time: ''
    });
    room.turnStartTime = Date.now();
    rd.speechIndex++;
    if (rd.speechIndex >= rd.speechOrder.length) {
      room.status = 'voting'; room.currentSpeakerId = null;
      const phaseStartedAt = Date.now();
      rd.votePhaseAudit = {
        phase: 'beast-vote', status: 'started', stage: 'speech_complete',
        startedAt: phaseStartedAt, updatedAt: phaseStartedAt, expectedPlayers: (room.players || []).length,
        submittedPlayers: Object.keys(rd.votes || {}).length,
        missingPlayers: (room.players || []).filter(player => !rd.votes || rd.votes[player.id] === undefined).length,
        botDecisionCount: 0, commitAttempts: 0, errorClass: '', lastError: ''
      };
      (room.players || []).forEach(player => {
      });
      room.turnStartTime = phaseStartedAt;
    } else {
      room.currentSpeakerId = rd.speechOrder[rd.speechIndex];
      room.turnStartTime = Date.now();
    }
    return true;
  };

  Engine.availableChips = function (room, pid) {
    const rIdx = room.currentRoundIdx || 0;
    const totalGranted = (rIdx + 1) * (C.CHIPS_PER_ROUND || 2);
    let spentBefore = 0;
    for (let i = 0; i < rIdx; i++) {
      const prevVotes = (room.rounds[i] && room.rounds[i].votes && room.rounds[i].votes[pid]) || {};
      spentBefore += U.sum(Object.values(prevVotes).map(v => parseInt(v, 10) || 0));
    }
    return Math.max(0, totalGranted - spentBefore);
  };

  // Pure validation shared by online vote receipts and the authoritative round finalizer.
  // Empty ballots remain legal and count as a submitted abstention, exactly as before.
  Engine.prepareVote = function (room, pid, ballot) {
    if (!room || room.status !== 'voting') return { ok: false, reason: '目前不是投票階段。' };
    const rd = U.curRound(room), p = U.byId(room, pid);
    if (!p || !rd || rd.voteResults) return { ok: false, reason: '找不到有效座位，或本輪已經開票。' };

    const existing = rd.votes && rd.votes[pid];
    const existingSum = existing ? U.sum(Object.values(existing).map(v => parseInt(v, 10) || 0)) : 0;
    // Preserve the pre-existing rule: a positive ballot is final, but an earlier
    // zero-chip abstention may still be replaced before the round is sealed.
    if (existing !== undefined && existingSum > 0) return { ok: false, reason: '本輪已有實際籌碼投票，不能再次更改。' };

    const clean = {};
    let spend = 0;
    for (const [name, raw] of Object.entries(ballot || {})) {
      const n = parseInt(raw, 10) || 0;
      if (n <= 0) continue;
      if (!rd.beasts.some(b => b.name === name)) return { ok: false, reason: `本輪沒有【${name}】這尊獸首。` };
      clean[name] = n;
      spend += n;
    }

    const maxChips = Engine.availableChips(room, pid);
    if (spend > maxChips) return { ok: false, reason: `可用籌碼只有 ${maxChips} 枚，不能提交 ${spend} 枚。` };
    return { ok: true, ballot: clean, spend, maxChips, playerId: p.id, roundNum: rd.roundNum };
  };

  Engine.vote = function (room, pid, ballot) {
    const prepared = Engine.prepareVote(room, pid, ballot);
    if (!prepared.ok) return false;
    const rd = U.curRound(room), p = U.byId(room, pid);
    const clean = prepared.ballot;
    const spend = prepared.spend;
    const maxChips = prepared.maxChips;

    // Keep public statement, personal commitment, actual ballot and abstention as separate facts.
    // This is an audit trail only: it never forces the ballot to match the speech.
    const speech = [...(rd.speeches || [])].reverse().find(item => item && String(item.playerId) === String(pid));
    let parsedSpeech = {};
    try { parsedSpeech = speech ? Claims.parseRecord(speech, room, rd) : {}; } catch (_) {}
    const commitments = Array.isArray(parsedSpeech.voteCommitments) ? parsedSpeech.voteCommitments : [];
    const publicCalls = [...new Set([...(parsedSpeech.callBeasts || []), parsedSpeech.callBeast].filter(Boolean))];
    const promised = commitments.filter(item => item && item.binding !== false).map(item => ({ beast: item.beast, chips: Number(item.chips) || null, text: item.text || '', binding: true, kind: item.kind || 'explicit' }));
    const softIntents = Array.isArray(parsedSpeech.voteIntents) ? parsedSpeech.voteIntents.map(item => ({ beast: item.beast, binding: false, kind: item.kind || 'soft-intent', intensity: Number(item.intensity) || 0 })) : [];
    const fulfilled = promised.map(item => ({
      ...item,
      actualChips: Number(clean[item.beast]) || 0,
      honored: (Number(clean[item.beast]) || 0) > 0,
      fulfilledChips: item.chips == null ? ((Number(clean[item.beast]) || 0) > 0 ? null : 0)
        : Math.min(item.chips, Number(clean[item.beast]) || 0)
    }));
    if (!rd.voteAudit) rd.voteAudit = {};
    rd.voteAudit[pid] = {
      publicCalls, commitments: promised, softIntents, commitmentResults: fulfilled,
      actualBallot: { ...clean }, totalSpent: spend, abstained: spend === 0,
      abstentionReason: spend === 0 ? (parsedSpeech.abstentionReason || null) : null,
      recordedAt: Date.now()
    };
    rd.votes[pid] = clean;
    p.voteBank = maxChips - spend;
    if (rd.votePhaseAudit) {
      rd.votePhaseAudit = { ...rd.votePhaseAudit, status: rd.voteResults ? 'tallied' : 'collecting',
        updatedAt: Date.now(), submittedPlayers: Object.keys(rd.votes || {}).length,
        missingPlayers: (room.players || []).filter(player => !rd.votes || rd.votes[player.id] === undefined).length };
    }
    if (room.players.length === 8 && room.players.every(x => rd.votes[x.id] !== undefined)) {
      rd.voteResults = Rules.tally(room, rd);
      if (rd.votePhaseAudit) rd.votePhaseAudit = { ...rd.votePhaseAudit, status: 'tallied', stage: 'complete',
        updatedAt: Date.now(), submittedPlayers: 8, missingPlayers: 0 };
      room.turnStartTime = Date.now();
    }
    return true;
  };

  Engine.advance = function (room) {
    if (room.status !== 'voting' || !U.curRound(room).voteResults) return false;
    const idx = room.currentRoundIdx, rd = U.curRound(room);
    if (idx >= 2) {
      room.status = 'person_voting';
      const phaseStartedAt = Date.now();
      (room.players || []).forEach(player => {
      });
      room.turnStartTime = phaseStartedAt;
      return true;
    }
    const tail = rd.passOrder[rd.passOrder.length - 1] || room.players[0].id;
    const next = Engine.drawRound(room, idx + 2);
    next.passOrder = [tail];
    room.rounds.push(next);
    room.players.forEach(p => {
      const prevAvail = Engine.availableChips(room, p.id);
      const curBallot = rd.votes[p.id] || {};
      const curSpent = U.sum(Object.values(curBallot).map(v => parseInt(v, 10) || 0));
      p.voteBank = Math.max(0, prevAvail - curSpent) + C.CHIPS_PER_ROUND;
      // 已行動者的延遲偷襲只移入下一輪待啟動佇列；不在整輪開始時提早通知受害者。
      p.isAmbushed = false;
      p.activeAmbushTiming = null;
      p.activeAmbushSourceRound = null;
      if (p.pendingAmbush) {
        p.pendingImmediateAmbush = true;
        p.pendingImmediateAmbushTiming = p.pendingAmbushTiming || 'deferred';
        p.pendingImmediateAmbushSourceRound = p.pendingAmbushSourceRound || idx + 1;
      }
      p.pendingAmbush = false;
      p.pendingAmbushTiming = null;
      p.pendingAmbushSourceRound = null;
    });
    room.currentRoundIdx = idx + 1;
    room.currentTurnPlayerId = tail;
    activateAmbushForTurn(room, U.byId(room, tail));
    room.turnStartTime = Date.now();
    room.status = 'playing';
    return true;
  };

  Engine.personVote = function (room, pid, targetId) {
    if (room.status !== 'person_voting' || pid === targetId) return false;
    const p = U.byId(room, pid);
    if (!p || !U.byId(room, targetId) || room.personVotes[pid]) return false;
    room.personVotes[pid] = targetId;
    if (room.players.length === 8 && room.players.every(x => room.personVotes[x.id])) {
      room.gameOver = Rules.score(room);
      room.status = 'gameover';
      // Public captions are short-lived room data. Retain them through all Bot decisions,
      // then remove them once the game is over; raw audio is never stored.
      (room.rounds || []).forEach(round => { if (round && Array.isArray(round.voiceTranscripts)) round.voiceTranscripts = []; });
      room.turnStartTime = Date.now();
    }
    return true;
  };

  Engine.hasVacantOnlineSeats = room => {
    if (!room || !isOnlineRoom(room) ||
        ['waiting', 'gameover'].includes(String(room.status || ''))) return false;
    const players = Array.isArray(room.players) ? room.players : [];
    // An active online match is always an eight-seat table. A missing player
    // record or a duplicate/missing seat index is a vacancy too; never let the
    // remaining seven players continue silently.
    if (players.length !== 8) return true;
    const indexes = players.map(player => Number(player && player.seatIndex));
    if (indexes.some(index => !Number.isInteger(index) || index < 0 || index > 7) ||
        new Set(indexes).size !== 8) return true;
    return players.some(player => player && player.seatStatus === 'vacant');
  };

  // A released online seat pauses every gameplay mutation. Seat management and
  // read-only helpers remain available; the Worker approval flow is independent.
  const vacancyBlockedMethods = [
    'start', 'assignRoles', 'drawRound', 'inspect', 'skill', 'pass',
    'recordVoiceTranscript', 'speak', 'vote', 'advance', 'personVote'
  ];
  vacancyBlockedMethods.forEach(method => {
    const original = Engine[method];
    if (typeof original !== 'function') return;
    Engine[method] = function (room, ...args) {
      if (Engine.hasVacantOnlineSeats(room)) return false;
      return original.call(this, room, ...args);
    };
  });
  const originalPrepareVote = Engine.prepareVote;
  Engine.prepareVote = function (room, ...args) {
    if (Engine.hasVacantOnlineSeats(room)) {
      return { ok: false, reason: '房間目前有空位，必須等真人接手並經房主同意後才能繼續。' };
    }
    return originalPrepareVote.call(this, room, ...args);
  };

  Engine.remainingToAct = room => room.players.filter(p => !U.curRound(room).passOrder.includes(p.id));
  Engine.humans = room => room.players.filter(p => !p.isBot);

  GD.Engine = Engine;
})(window.GD || (window.GD = {}));
