/* 開票籌碼動畫（純視覺）。
 * 每一票是一枚籌碼：從投票人的座位飛到對應獸首前，疊成一落；疊完才由 material-motion.js 蓋章。
 * 資料來源只有開票後本來就公開的 DOM（.chip-stack .tok[data-voter]），不讀 Firestore、不連網、不寫任何遊戲狀態。
 * 動畫不會延後實際資料：資料早已在畫面上，這裡只是控制籌碼何時「現身」。
 * 可略過（點一下畫面或按 Esc）；偏好減少動態時不飛行，直接顯示堆疊。 */
(function (root) {
  'use strict';
  const GD = root.GD = root.GD || {};
  const doc = root.document;
  // 有電腦玩家的房間，房主端的電腦玩家排程會在開票後約 2 秒自動進下一回合（js/bot/driver.js），
  // 所以籌碼動畫要壓縮在不到 1 秒內，才來得及在換回合前蓋章；全真人房沒有這個限制，用從容的節奏。
  const TIMING = {
    relaxed: { flight: 520, minStagger: 45, maxStagger: 150, span: 2200, slack: 1200 },
    compact: { flight: 300, minStagger: 18, maxStagger: 60, span: 480, slack: 400 }
  };
  function timing() {
    const room = GD.Net && typeof GD.Net.room === 'function' ? GD.Net.room() : null;
    const hasBots = !!(room && Array.isArray(room.players) && room.players.some(p => p && p.isBot));
    return hasBots ? TIMING.compact : TIMING.relaxed;
  }
  const SEEN_KEY = 'gudong_chip_seen';
  const landed = new Map();   // revealKey -> Set('beast#index')
  const running = new Map();  // revealKey -> { skip() }

  const reduced = () => !!(root.matchMedia && root.matchMedia('(prefers-reduced-motion: reduce)').matches);
  function seenSet() {
    try { return new Set(JSON.parse(root.sessionStorage.getItem(SEEN_KEY) || '[]')); } catch (_) { return new Set(); }
  }
  function markSeen(key) {
    try { const s = seenSet(); s.add(key); root.sessionStorage.setItem(SEEN_KEY, JSON.stringify([...s].slice(-40))); } catch (_) { /* storage may be blocked */ }
  }
  const tokId = (tok, index) => `${tok.closest('.beast')?.dataset.arg || ''}#${index}`;
  function tokens(group) {
    const out = [];
    group.querySelectorAll('.beast').forEach(beast => {
      beast.querySelectorAll('.chip-stack .tok').forEach((tok, i) => out.push({ tok, beast, id: `${beast.dataset.arg || ''}#${i}`, index: out.length }));
    });
    return out;
  }
  function showAll(group) { group.classList.remove('chips-hold'); group.querySelectorAll('.tok').forEach(t => { t.dataset.landed = '1'; }); }
  /* 重新渲染後（board.js 會整塊重畫）把還沒落下的籌碼再藏起來。 */
  function reapply(key, group) {
    if (!group || !running.has(key)) return;
    const done = landed.get(key) || new Set();
    group.classList.add('chips-hold');
    tokens(group).forEach(({ tok, id }) => { if (done.has(id)) tok.dataset.landed = '1'; else delete tok.dataset.landed; });
  }
  function center(rect) { return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }; }
  function seatCenter(voterId, fallbackRect) {
    const seat = [...doc.querySelectorAll('.seat[data-arg]')].find(n => n.dataset.arg === voterId);
    const rect = seat && seat.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0) return center(rect);
    return { x: fallbackRect.left + fallbackRect.width / 2, y: fallbackRect.top - 24 };
  }
  function notify(i) { const n = GD.TurnNotify; if (n && n.playChip) { try { n.playChip(i); } catch (_) { /* audio is optional */ } } }

  /* 回傳 Promise；resolve 時所有籌碼都已落下（或被略過）。 */
  function play(key, group) {
    const list = tokens(group);
    if (!list.length) return Promise.resolve('empty');
    const already = seenSet().has(key);
    markSeen(key);
    const groupRect = group.getBoundingClientRect();
    if (already || !groupRect.width || !groupRect.height || doc.hidden || typeof doc.body.animate !== 'function') {
      showAll(group); landed.set(key, new Set(list.map(x => x.id))); return Promise.resolve('static');
    }
    if (reduced()) {
      showAll(group); landed.set(key, new Set(list.map(x => x.id)));
      return new Promise(res => root.setTimeout(() => res('reduced'), 350));
    }
    return new Promise(resolve => {
      const done = new Set(); landed.set(key, done);
      const ghosts = [], timers = [];
      let finished = false;
      const T = timing(), FLIGHT_MS = T.flight;
      const stagger = Math.max(T.minStagger, Math.min(T.maxStagger, T.span / list.length));
      group.classList.add('chips-hold');
      running.set(key, true);
      reapply(key, group);

      const finish = why => {
        if (finished) return; finished = true;
        timers.forEach(t => root.clearTimeout(t));
        ghosts.forEach(g => { try { g.cancel(); } catch (_) { /* already gone */ } });
        doc.querySelectorAll('.chip-ghost').forEach(n => n.remove());
        doc.removeEventListener('pointerdown', skip, true); doc.removeEventListener('keydown', onKey, true);
        const live = revealGroup(key) || group;
        list.forEach(x => done.add(x.id));
        running.delete(key);
        showAll(live);
        resolve(why);
      };
      const skip = () => finish('skipped');
      const onKey = e => { if (e.key === 'Escape') finish('skipped'); };
      doc.addEventListener('pointerdown', skip, true); doc.addEventListener('keydown', onKey, true);

      let remaining = list.length;
      list.forEach((item, n) => {
        timers.push(root.setTimeout(() => {
          if (finished) return;
          const live = revealGroup(key) || group;
          const target = [...live.querySelectorAll('.beast')].find(b => (b.dataset.arg || '') === (item.beast.dataset.arg || ''));
          const tok = target && target.querySelectorAll('.chip-stack .tok')[Number(item.id.split('#')[1])];
          if (!tok) { done.add(item.id); if (--remaining === 0) finish('done'); return; }
          const to = center(tok.getBoundingClientRect());
          const from = seatCenter(tok.dataset.voter, live.getBoundingClientRect());
          const ghost = doc.createElement('i');
          ghost.className = 'chip-ghost'; ghost.setAttribute('aria-hidden', 'true');
          ghost.style.setProperty('--c', tok.dataset.c || '#888');
          doc.body.appendChild(ghost);
          const half = 13, lift = Math.min(70, Math.abs(from.y - to.y) * 0.35 + 26);
          const mid = { x: (from.x + to.x) / 2, y: Math.min(from.y, to.y) - lift };
          const t = p => `translate(${p.x - half}px, ${p.y - half}px)`;
          const anim = ghost.animate([
            { transform: `${t(from)} scale(.7)`, opacity: .0 },
            { transform: `${t(from)} scale(.95)`, opacity: 1, offset: .08 },
            { transform: `${t(mid)} scale(1.1) rotate(180deg)`, opacity: 1, offset: .55 },
            { transform: `${t(to)} scale(1.15, .35)`, opacity: 1 }
          ], { duration: FLIGHT_MS, easing: 'cubic-bezier(.3,.7,.3,1)', fill: 'forwards' });
          ghosts.push(anim);
          const land = () => {
            if (finished) return;
            ghost.remove(); done.add(item.id);
            const liveNow = revealGroup(key) || live;
            const realBeast = [...liveNow.querySelectorAll('.beast')].find(b => (b.dataset.arg || '') === (item.beast.dataset.arg || ''));
            const realTok = realBeast && realBeast.querySelectorAll('.chip-stack .tok')[Number(item.id.split('#')[1])];
            if (realTok) { realTok.dataset.landed = '1'; realTok.classList.add('tok-drop'); }
            notify(n);
            if (--remaining === 0) timers.push(root.setTimeout(() => finish('done'), 220));
          };
          anim.onfinish = land;
          anim.oncancel = () => { if (!finished) land(); };
        }, n * stagger));
      });
      // 保險：不論動畫引擎有沒有回報完成，最晚這個時間一定收尾，避免卡住後面的蓋章。
      timers.push(root.setTimeout(() => finish('timeout'), (list.length - 1) * stagger + FLIGHT_MS + T.slack));
    });
  }
  function revealGroup(key) {
    return [...doc.querySelectorAll('.beasts[data-reveal-key]')].find(g => g.dataset.revealKey === key) || null;
  }
  GD.ChipReveal = { play, reapply, isRunning: key => running.has(key) };
})(typeof window !== 'undefined' ? window : globalThis);
