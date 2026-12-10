/* Waiting-room chat UI. User chat is stored outside the game-room state document. */
(function (GD) {
  'use strict';
  const { U, Net } = GD;
  const MAX_VISIBLE = 50;
  let unsubscribe = null;
  let activeSession = '';
  let messages = [];
  let systemMessages = [];
  let previousPlayers = null;

  const node = id => document.getElementById(id);
  const timeLabel = stamp => {
    const date = stamp && typeof stamp.toDate === 'function' ? stamp.toDate() : null;
    return date ? new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false }).format(date) : '';
  };

  function pushSystem(text) {
    systemMessages.push({ id: `system-${Date.now()}-${Math.random()}`, text, createdAt: Date.now(), system: true });
    if (systemMessages.length > 20) systemMessages = systemMessages.slice(-20);
  }

  function playerName(room, id) {
    const player = U.byId(room, id);
    return player ? U.esc(player.name || '掌眼人') : '已離座玩家';
  }

  function draw(room) {
    const panel = node('roomChat'), list = node('chatMessages');
    if (!panel || !list) return;
    const visible = !!(room && room.status === 'waiting' && Net.mode() === 'online');
    panel.hidden = !visible;
    if (!visible) return;
    const count = (room.players || []).filter(player => player && !player.isBot).length;
    node('chatPresence').textContent = `${count} 位真人`;
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
    const combined = [...messages, ...systemMessages].sort((a, b) => {
      const ta = a.createdAt && typeof a.createdAt.toMillis === 'function' ? a.createdAt.toMillis() : Number(a.createdAt) || 0;
      const tb = b.createdAt && typeof b.createdAt.toMillis === 'function' ? b.createdAt.toMillis() : Number(b.createdAt) || 0;
      return ta - tb;
    }).slice(-MAX_VISIBLE);
    list.innerHTML = combined.map(message => {
      if (message.system) return `<div class="chat-system">${U.esc(message.text)}</div>`;
      const player = U.byId(room, message.playerId);
      const seal = player ? U.colorOf(player) : { hex: '#766b59', text: '#fff' };
      const name = player ? U.esc(player.name || '掌眼人') : '已離座玩家';
      return `<article class="chat-message"><span class="chat-seal" style="--seal:${seal.hex};--seal-ink:${seal.text}" aria-hidden="true"></span><div class="chat-message-body"><div class="chat-meta"><b>${name}</b><time>${timeLabel(message.createdAt)}</time></div><div class="chat-text">${U.esc(message.text || '')}</div></div></article>`;
    }).join('') || '<div class="chat-empty">房間訊息會顯示在這裡</div>';
    if (nearBottom) list.scrollTop = list.scrollHeight;
  }

  function stopStream() {
    if (unsubscribe) { try { unsubscribe(); } catch (_) {} }
    unsubscribe = null;
    activeSession = '';
  }

  function handleRoom(room) {
    if (!room) { stopStream(); previousPlayers = null; draw(null); return; }
    const session = `${room.roomId}|${room.gameId || ''}`;
    if (session !== activeSession) {
      stopStream();
      messages = [];
      systemMessages = [];
      previousPlayers = null;
      activeSession = session;
    }
    if (room.status !== 'waiting' || Net.mode() !== 'online') {
      stopStream();
      draw(room);
      previousPlayers = null;
      return;
    }

    const roster = new Map((room.players || []).filter(Boolean).map(player => [String(player.id), player]));
    if (previousPlayers) {
      for (const [id, player] of roster) {
        const old = previousPlayers.get(id);
        if (!old) pushSystem(`${player.name || '新玩家'} 加入了房間`);
        else if (Number(old.seatIndex) !== Number(player.seatIndex)) pushSystem(`${player.name || '玩家'} 換了座位`);
      }
      for (const [id, player] of previousPlayers) {
        if (!roster.has(id)) pushSystem(`${player.name || '玩家'} 離開了房間`);
      }
    }
    previousPlayers = roster;

    if (!unsubscribe) {
      unsubscribe = Net.subscribeLobbyChat(rows => {
        messages = Array.isArray(rows) ? rows.slice(-MAX_VISIBLE) : [];
        draw(Net.room());
      }, error => {
        node('chatPresence').textContent = error && error.code === 'permission-denied'
          ? '聊天室規則尚未發布'
          : '聊天室連線中';
      });
    }
    draw(room);
  }

  function bind() {
    const form = node('roomChatForm'), input = node('roomChatInput');
    if (!form || !input) return;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const value = input.value;
      if (!value.trim()) return;
      const result = await Net.sendLobbyChat(value);
      if (result && result.ok) input.value = '';
      else if (result && result.reason) node('chatPresence').textContent = result.reason;
    });
    document.querySelectorAll('[data-chat-quick]').forEach(button => {
      button.addEventListener('click', async () => {
        const result = await Net.sendLobbyChat(button.dataset.chatQuick);
        if (!result.ok && result.reason) node('chatPresence').textContent = result.reason;
      });
    });
    GD.bus.on('room', handleRoom);
    GD.bus.on('closed', () => handleRoom(null));
    handleRoom(Net.room());
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind, { once: true });
  else bind();
})(window.GD);
