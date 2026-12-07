/* ============================================================================
 * ui/camera.js — 發言運鏡、字幕條、特寫小窗、手動視角（純外觀；字串模板；離線；無網路、無輪詢）
 *
 * 觸發來源只有「已公開事件」：currentSpeakerId 變化、本回合公開發言新增。
 * 本檔讀取的欄位：場次與回合編號、階段、目前發言者、公開發言的 id／發言者／文字、
 * 玩家暱稱與顏色、座位順序、是否本人、是否電腦。不讀任何私人資料，不連網，不使用 setInterval。
 * 動畫只用 transform／opacity，由 CSS transition 完成；分頁隱藏時直接回全景並清空佇列。
 *
 * 結構：createCore(host)＝純邏輯（佇列、最短停留、閱讀時間、手動讓位、凍結），可在 Node 用假時鐘測試；
 *       DOM 層＝找座位、算鏡頭、暗角聚光、字幕條、特寫小窗、運鏡開關、手動視角（拖曳傾斜／捏合縮放）。
 * 找不到鑑寶廳（hall-scene）或在假 DOM 環境時，DOM 層整段略過，牌桌照舊運作。
 * ========================================================================== */
(function (GD) {
  'use strict';
  if (!GD) return;

  const KEY = 'gd.hall.cam';
  const T = {
    MIN: 800,          // 每個鏡頭最短停留（ms）
    BASE: 1100, PER: 95, READ_MIN: 1400, READ_MAX: 9000,   // 字幕停留 = BASE + PER × 字數，夾在 READ_MIN..READ_MAX
    QUICK: 1600,       // 佇列裡還有後續鏡頭時，字幕最多再停留到這個時間
    BACKLOG: 2,        // 佇列最多保留幾個後續鏡頭（其餘合併；完整文字仍在「陳詞紀錄」）
    TURN_MAX: 20000,   // 只有「輪到他」、還沒有文字時，鏡頭最久停留（ms）
    MANUAL: 5000,      // 手動操作後，自動運鏡讓位的時間（ms）
    FREEZE_MAX: 10000, // 按住牌桌時暫停換鏡頭的最長時間（ms；避免卡死）
    PUSH: 760, BACK: 480   // 推近／回全景的轉場時間（ms；推近 600–900、回全景 ≤ 500）
  };

  /* ====================================================================
   * 純邏輯核心：host = { now(), later(fn, ms) → handle, cancel(handle), show(shot, same), hide(instant) }
   * shot = { kind: 'turn' | 'say', pid, name, hex, ink, bot, text }
   * ================================================================== */
  function createCore(host) {
    const C = { key: null, seen: new Set(), speaker: null, phase: '', queue: [], cur: null, timer: null, freezeTimer: null,
      frozen: false, quietUntil: 0, snap: null };
    const readTime = text => Math.max(T.READ_MIN, Math.min(T.READ_MAX, T.BASE + T.PER * String(text == null ? '' : text).length));
    const hasMore = () => C.queue.some(q => q.kind !== 'end');

    function stopTimer() { if (C.timer != null) { host.cancel(C.timer); C.timer = null; } }
    function arm(ms) { stopTimer(); C.timer = host.later(() => { C.timer = null; pump(); }, Math.max(0, Math.ceil(ms))); }
    function finish() { C.cur = null; host.hide(false); }
    function mk(s, pid, kind, sp) {
      const w = s.who(pid);
      if (!w) return null;
      return { kind, pid, name: String((sp && sp.name) || w.name || ''), hex: w.hex, ink: w.ink, bot: !!w.bot, text: kind === 'say' ? String(sp.text == null ? '' : sp.text) : null };
    }

    function start(shot) {
      const now = host.now();
      C.cur = { shot, t0: now, minUntil: now + T.MIN, holdUntil: now + (shot.kind === 'say' ? readTime(shot.text) : T.MIN) };
      host.show(shot, false);
    }
    // 目前鏡頭最早可以被換掉的時間：至少 MIN；後面還有鏡頭在排隊時，字幕縮短到 QUICK，避免越拖越落後
    function holdOf(cur) {
      const hold = hasMore() ? Math.min(cur.holdUntil, cur.t0 + T.QUICK) : cur.holdUntil;
      return Math.max(cur.minUntil, hold);
    }
    function schedule() {
      const cur = C.cur;
      if (!cur) return;
      let at = holdOf(cur);
      if (!hasMore() && cur.shot.kind === 'turn') at = Math.max(at, cur.t0 + T.TURN_MAX);
      arm(at - host.now());
    }

    function enqueue(item) {
      const q = C.queue, cur = C.cur;
      if (item.kind === 'say') {
        // 同一人的「輪到他」直接升級成「發言」：鏡頭不動，只補字幕
        if (cur && cur.shot.kind === 'turn' && cur.shot.pid === item.pid && !hasMore()) {
          const now = host.now();
          cur.shot = item; cur.t0 = now; cur.minUntil = now + T.MIN; cur.holdUntil = now + readTime(item.text);
          host.show(cur.shot, true);
          return;
        }
        const last = q[q.length - 1];
        if (last && last.kind === 'turn' && last.pid === item.pid) q.pop();   // 合併：排隊中的「輪到他」被它的發言取代
      }
      q.push(item);
      while (q.length > T.BACKLOG) q.shift();                                   // 佇列合併：只留最新的幾個，不堆疊動畫
    }

    function resume() {
      const s = C.snap;
      if (!s || s.status !== 'discussion' || !s.speakerId || s.speakerId === s.meId) return;
      const shot = mk(s, s.speakerId, 'turn');
      if (shot) enqueue(shot);
    }

    function pump() {
      stopTimer();
      if (C.frozen) return;
      const now = host.now();
      if (C.quietUntil) {
        if (now < C.quietUntil) { C.queue.length = 0; arm(C.quietUntil - now); return; }
        C.quietUntil = 0; resume();
      }
      for (;;) {
        const cur = C.cur;
        if (cur && host.now() < holdOf(cur)) break;                              // 還在最短停留／閱讀時間內
        if (!C.queue.length) {
          if (cur && cur.shot.kind === 'turn' && host.now() < cur.t0 + T.TURN_MAX) break;   // 等這位發言者的文字
          if (cur) finish();
          return;
        }
        const next = C.queue.shift();
        if (next.kind === 'end') { if (!C.queue.length && C.cur) finish(); continue; }
        start(next);
      }
      schedule();
    }

    function ingest(snap) {
      C.snap = snap;
      if (!snap) return;
      if (snap.key !== C.key) {                    // 新的一局或新的回合：重設追蹤，不回放舊發言
        C.key = snap.key; C.seen = new Set(snap.speeches.map(sp => sp.id));
        C.speaker = snap.speakerId || null; C.phase = snap.status;
        C.queue.length = 0; stopTimer();
        if (C.cur) finish();
        if (snap.status === 'discussion' && snap.speakerId && snap.speakerId !== snap.meId) { const shot = mk(snap, snap.speakerId, 'turn'); if (shot) enqueue(shot); }
        pump(); return;
      }
      const quiet = C.quietUntil && host.now() < C.quietUntil;
      snap.speeches.forEach(sp => {
        if (C.seen.has(sp.id)) return;
        C.seen.add(sp.id);
        if (quiet) return;
        const shot = mk(snap, sp.pid, 'say', sp);
        if (shot) enqueue(shot);
      });
      if (snap.status === 'discussion' && snap.speakerId && snap.speakerId !== C.speaker && !quiet) {
        const shot = snap.speakerId === snap.meId ? null : mk(snap, snap.speakerId, 'turn');
        enqueue(shot || { kind: 'end' });          // 輪到本人：不推鏡頭，讓前一個鏡頭自然收尾
      }
      C.speaker = snap.speakerId || null;
      if (snap.status !== 'discussion' && (C.phase === 'discussion' || C.cur)) {
        const last = C.queue[C.queue.length - 1];
        if (!last || last.kind !== 'end') enqueue({ kind: 'end' });
      }
      C.phase = snap.status;
      pump();
    }

    // 手動操作（點座位、拖曳視角、回全景）：立即取消自動運鏡，ms 毫秒內不再自動運鏡
    function quiet(ms) {
      C.quietUntil = host.now() + (ms == null ? T.MANUAL : ms);
      C.queue.length = 0; stopTimer();
      if (C.cur) finish();
      pump();
    }
    // 按住牌桌時暫停換鏡頭，避免座位在指尖下移動
    function freeze(on, extra) {
      if (C.freezeTimer != null) { host.cancel(C.freezeTimer); C.freezeTimer = null; }
      C.frozen = !!on;
      if (on) { stopTimer(); C.freezeTimer = host.later(() => { C.freezeTimer = null; freeze(false); }, T.FREEZE_MAX); return; }
      if (C.cur && extra) C.cur.holdUntil = Math.max(C.cur.holdUntil, host.now() + extra);
      arm(30);                                     // 稍後再繼續，讓 click 先處理完
    }
    function reset() {                             // 分頁隱藏、離開牌桌：直接回全景、清空佇列
      stopTimer();
      if (C.freezeTimer != null) { host.cancel(C.freezeTimer); C.freezeTimer = null; }
      C.frozen = false; C.queue.length = 0; C.quietUntil = 0;
      if (C.cur) { C.cur = null; host.hide(true); }
      C.key = null;
    }
    function refresh() { if (C.cur) host.show(C.cur.shot, false); }

    return { ingest, quiet, freeze, reset, refresh, active: () => !!C.cur, state: C, readTime };
  }

  /* ====================================================================
   * DOM 層
   * ================================================================== */
  const D = { el: null, hall: null, stage: null, bg: null, spot: null, cap: null, name: null, body: null, pip: null,
    bCam: null, bReset: null, enabled: true, away: false, pipKey: '', lastPid: null, view: { yaw: 0, pitch: 0, zoom: 1 },
    dock: null, inDiscussion: false,
    boundEl: null, boundHall: null, docBound: false, resizeBound: false, pressing: false };
  try { D.enabled = !(typeof localStorage !== 'undefined' && localStorage.getItem(KEY) === '0'); } catch (e) { /* 純偏好：失敗即略過 */ }

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const okColor = (h, fb) => (/^#[0-9a-f]{3,8}$/i.test(String(h || '')) ? h : fb);
  const reduced = () => { try { return !!(typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; } };
  const motionOn = () => D.enabled && !reduced();
  const isNeutral = () => D.view.yaw === 0 && D.view.pitch === 0 && D.view.zoom === 1;
  const setMs = ms => { if (D.stage) D.stage.style.transitionDuration = ms + 'ms'; if (D.bg) D.bg.style.transitionDuration = ms + 'ms'; };

  const TOOLS_HTML =
    '<button type="button" class="hall-btn" data-hall="cam" aria-pressed="true" aria-label="發言運鏡（開關）" title="發言運鏡：鏡頭跟著發言者推近。關閉後只保留高亮與字幕">🎥</button>' +
    '<button type="button" class="hall-btn pill" data-hall="reset" hidden>回全景</button>';
  const LAYERS_HTML =
    '<div class="cam-spot" aria-hidden="true"></div>' +
    '<div class="cam-cap" role="status" aria-live="polite"><div class="cam-pip" aria-hidden="true"></div>' +
    '<div class="cam-plaque"><div class="cam-name"></div><div class="cam-body" tabindex="0"></div></div></div>';

  function ensure() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return false;
    const el = document.getElementById('oval');
    if (!el || typeof el.getBoundingClientRect !== 'function' || typeof el.querySelector !== 'function') return false;   // 假 DOM：略過
    const hall = el.querySelector('#hall');
    if (!hall) return false;
    if (D.el === el && D.hall === hall) return true;
    const stage = hall.querySelector('#stage'), bg = hall.querySelector('.hall-bg');
    if (!stage || !bg) return false;
    D.el = el; D.hall = hall; D.stage = stage; D.bg = bg;
    const tools = hall.querySelector('.hall-tools');
    if (tools) tools.insertAdjacentHTML('beforeend', TOOLS_HTML);
    hall.insertAdjacentHTML('beforeend', LAYERS_HTML);
    D.spot = hall.querySelector('.cam-spot'); D.cap = hall.querySelector('.cam-cap'); D.pip = hall.querySelector('.cam-pip');
    D.name = hall.querySelector('.cam-name'); D.body = hall.querySelector('.cam-body');
    D.bCam = hall.querySelector('[data-hall="cam"]'); D.bReset = hall.querySelector('[data-hall="reset"]');
    /* 窄螢幕（≤520px）：字幕不蓋在鑑寶廳上，改放在牌桌正下方的「字幕座」；寬螢幕維持疊在廳內下緣 */
    const oldDock = document.getElementById('camDock'); if (oldDock && oldDock.parentNode) oldDock.parentNode.removeChild(oldDock);
    el.insertAdjacentHTML('afterend', '<div class="cam-dock" id="camDock" hidden></div>');
    D.dock = el.nextElementSibling && el.nextElementSibling.id === 'camDock' ? el.nextElementSibling : null;
    D.away = false; D.pipKey = ''; D.lastPid = null;
    syncCam();
    bind();
    return true;
  }

  const narrowView = () => {
    try { if (typeof window.matchMedia === 'function') return !!window.matchMedia('(max-width:520px)').matches; } catch (e) { /* 退回用寬度判斷 */ }
    return !!(D.hall && D.hall.offsetWidth && D.hall.offsetWidth <= 420);
  };
  // 字幕條放哪裡：窄螢幕放字幕座（牌桌下方），否則放回廳內；字幕座只在討論階段顯示
  function placeCap() {
    if (!D.dock || !D.cap || !D.hall) return;
    const docked = narrowView(), want = docked ? D.dock : D.hall;
    if (D.cap.parentNode !== want) want.appendChild(D.cap);
    D.dock.hidden = !(docked && D.inDiscussion);
  }
  function mark(on, names) {
    const list = [D.el, D.dock];
    for (let i = 0; i < list.length; i++) { const x = list[i]; if (!x || !x.classList) continue; for (let j = 0; j < names.length; j++) x.classList[on ? 'add' : 'remove'](names[j]); }
  }
  function syncCam() { if (D.bCam) D.bCam.setAttribute('aria-pressed', D.enabled ? 'true' : 'false'); }
  function syncReset() { if (D.bReset) D.bReset.hidden = !D.away; }

  /* 座位位置：用版面座標（offsetLeft／offsetTop，不受 transform 影響），回傳佔舞台寬高的比例 */
  function findSeat(pid, W, H) {
    const dyn = D.stage.querySelector('.dyn') || D.stage;
    const list = dyn.querySelectorAll('.seat');
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (s.getAttribute('data-arg') === String(pid)) return { idx: i, fx: s.offsetLeft / W, fy: s.offsetTop / H };
    }
    return null;
  }
  // 讓座位中心移到畫面 (50%, ty)，放大到上限（手機 1.6 倍）；舞台的 transform-origin 是 50% 54%
  function cameraFor(fx, fy, W, H) {
    const narrow = W <= 420, s = narrow ? 1.6 : 1.85, ty = narrow ? .36 : .38;
    const ox = W * .5, oy = H * .54;
    return { s, ty, dx: W * .5 - ox - s * (fx * W - ox), dy: H * ty - oy - s * (fy * H - oy) };
  }

  function show(shot, same) {
    if (!ensure()) return;
    placeCap();
    const el = D.el, W = D.hall.offsetWidth || 0, H = D.hall.offsetHeight || 0;
    const seat = W > 0 ? findSeat(shot.pid, W, H) : null;
    const motion = motionOn() && !!seat;
    D.view = { yaw: 0, pitch: 0, zoom: 1 };      // 自動鏡頭接手時，手動視角歸零

    /* 字幕條：木牌＋卷軸；文字用 textContent 寫入（不經 HTML 解析），長文字可在牌內捲動，不截斷 */
    D.name.textContent = (seat ? '座位' + (seat.idx + 1) + '・' : '') + shot.name;
    D.name.style.background = okColor(shot.hex, '#C98B5A'); D.name.style.color = okColor(shot.ink, '#2B2420');
    D.body.textContent = shot.kind === 'say' ? shot.text : '發言中…';
    D.cap.classList.toggle('wait', shot.kind !== 'say');
    D.body.scrollTop = 0;
    mark(true, ['cam-cap-on', 'cam-hl']);
    D.cap.style.setProperty('--ph', Math.max(88, Math.round(Math.min(200, H * (W <= 420 ? .36 : .42)))) + 'px');   // 特寫窗高度（桌機最高 200px）
    D.cap.classList.toggle('scroll', D.body.scrollHeight > D.body.clientHeight + 1);

    /* 暗角聚光：自動運鏡時聚焦畫面中央；無運鏡時聚焦該座位原位置（只保留高亮與字幕） */
    const cam = seat ? cameraFor(seat.fx, seat.fy, W, H) : null;
    D.spot.style.setProperty('--cam-fx', motion ? '50%' : seat ? (seat.fx * 100).toFixed(1) + '%' : '50%');
    D.spot.style.setProperty('--cam-fy', motion ? (cam.ty * 100).toFixed(1) + '%' : seat ? (seat.fy * 100).toFixed(1) + '%' : '40%');

    /* 鏡頭：對舞台做 translate＋scale；牆面只動一小部分（視差）；同一人的字幕升級時不再移動 */
    if (motion) {
      if (!same || D.lastPid !== shot.pid) {
        const bs = 1 + (cam.s - 1) * .3;
        const bx = clamp(cam.dx * .3, -(bs - 1) * W / 2, (bs - 1) * W / 2), by = clamp(cam.dy * .3, -(bs - 1) * H / 2, (bs - 1) * H / 2);
        setMs(T.PUSH);
        D.stage.style.transform = 'translate(' + cam.dx.toFixed(1) + 'px,' + cam.dy.toFixed(1) + 'px) scale(' + cam.s + ')';
        D.bg.style.transform = 'translate(' + bx.toFixed(1) + 'px,' + by.toFixed(1) + 'px) scale(' + bs.toFixed(3) + ')';
        D.lastPid = shot.pid;
      }
      D.away = true;
    } else {
      setMs(0); D.stage.style.transform = ''; D.bg.style.transform = ''; D.lastPid = null; D.away = false;
    }

    /* 特寫小窗：同一個 SVG 人物元件的「特寫精緻版」（只吃公開資料）；只在運鏡開啟時顯示 */
    if (motion && GD.SeatFigure) {
      const k = shot.pid + '|' + shot.kind;
      if (D.pipKey !== k) {
        try { D.pip.innerHTML = GD.SeatFigure.render({ detail: 'full', seat: seat.idx, color: okColor(shot.hex, '#C98B5A'), name: shot.name, speak: shot.kind === 'say', think: shot.kind !== 'say', bot: !!shot.bot }); } catch (e) { D.pip.innerHTML = ''; }
        D.pipKey = k;
      }
      mark(true, ['cam-pip-on']);
    } else { mark(false, ['cam-pip-on']); D.pipKey = ''; }
    syncReset();
  }

  function hide(instant) {
    if (!D.el || !D.hall) return;
    mark(false, ['cam-hl', 'cam-cap-on', 'cam-pip-on']);
    D.lastPid = null;
    if (isNeutral()) { setMs(instant || reduced() ? 0 : T.BACK); D.stage.style.transform = ''; D.bg.style.transform = ''; D.away = false; }
    syncReset();
  }

  /* ---------- 手動視角：拖曳傾斜 ±15°、捏合或 Ctrl＋滾輪縮放 0.8–1.6 倍；只在舞台空白處啟動 ---------- */
  function setView(p) {
    Object.assign(D.view, p);
    const v = D.view, n = isNeutral();
    setMs(n ? T.BACK : 120);
    D.stage.style.transform = n ? '' : 'perspective(900px) scale(' + v.zoom.toFixed(3) + ') rotateX(' + v.pitch.toFixed(2) + 'deg) rotateY(' + v.yaw.toFixed(2) + 'deg)';
    D.bg.style.transform = n ? '' : 'translate(' + (-v.yaw * .5).toFixed(1) + 'px,' + (v.pitch * .4).toFixed(1) + 'px) scale(' + (1.06 + Math.abs(v.zoom - 1) * .1).toFixed(3) + ')';
    D.away = !n; syncReset();
  }
  function resetView() {
    core.quiet(T.MANUAL);                                         // 先取消自動鏡頭，再把視角歸零
    D.view = { yaw: 0, pitch: 0, zoom: 1 };
    setView({});
  }
  function toggleCam() {
    D.enabled = !D.enabled;
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(KEY, D.enabled ? '1' : '0'); } catch (e) { /* 略過 */ }
    syncCam();
    if (!D.enabled && !isNeutral()) { D.view = { yaw: 0, pitch: 0, zoom: 1 }; setView({}); }
    core.refresh();
  }

  function bind() {
    const el = D.el, hall = D.hall, P = new Map();
    if (D.boundEl === el && D.boundHall === hall) return;
    D.boundEl = el; D.boundHall = hall;
    let drag = null, pinch = null, moved = false;
    const own = e => e.target === D.stage || e.target === hall;
    const dist = () => { const a = [...P.values()]; return Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) || 1; };

    el.addEventListener('click', e => {
      const t = e.target && e.target.closest ? e.target : null;
      const b = t && t.closest('[data-hall]');
      if (b) { const k = b.getAttribute('data-hall'); if (k === 'cam') toggleCam(); else if (k === 'reset') resetView(); return; }
      if (t && t.closest('.seat') && core.active()) core.quiet(T.MANUAL);   // 手動點座位：立即取消自動運鏡
    });
    el.addEventListener('pointerdown', () => { D.pressing = true; core.freeze(true); }, true);
    if (!D.docBound) {
      D.docBound = true;
      const release = () => { if (!D.pressing) return; D.pressing = false; core.freeze(false, 1500); };   // 只處理「在牌桌內按下」的那一次
      document.addEventListener('pointerup', release, true);
      document.addEventListener('pointercancel', release, true);
    }

    hall.addEventListener('pointerdown', e => {
      if (!own(e) || (e.pointerType === 'mouse' && e.button !== 0)) return;
      P.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try { e.target.setPointerCapture(e.pointerId); } catch (err) { /* 略過 */ }
      if (P.size === 1) { drag = { x: e.clientX, y: e.clientY, yaw: D.view.yaw, pitch: D.view.pitch }; moved = false; }
      else if (P.size === 2) { pinch = { d: dist(), zoom: D.view.zoom }; moved = true; core.quiet(T.MANUAL); }
    });
    hall.addEventListener('pointermove', e => {
      if (!P.has(e.pointerId)) return;
      P.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (P.size === 2 && pinch) { setView({ zoom: clamp(pinch.zoom * dist() / pinch.d, .8, 1.6) }); return; }
      if (P.size === 1 && drag) {
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
        if (!moved) { moved = true; core.quiet(T.MANUAL); }
        setView({ yaw: clamp(drag.yaw + dx * .15, -15, 15), pitch: clamp(drag.pitch - dy * .12, -15, 15) });
      }
    });
    const up = e => { P.delete(e.pointerId); if (P.size < 2) pinch = null; if (!P.size) drag = null; };
    hall.addEventListener('pointerup', up); hall.addEventListener('pointercancel', up);
    hall.addEventListener('wheel', e => {
      if (!(e.ctrlKey || e.metaKey)) return;                      // 一般滾輪照舊捲動頁面；Ctrl／觸控板捏合才縮放
      e.preventDefault(); core.quiet(T.MANUAL);
      setView({ zoom: clamp(D.view.zoom * (e.deltaY > 0 ? .94 : 1.06), .8, 1.6) });
    }, { passive: false });

    let rz = null;
    if (!D.resizeBound && typeof window.addEventListener === 'function') {
      D.resizeBound = true;
      window.addEventListener('resize', () => { if (rz) clearTimeout(rz); rz = setTimeout(() => { rz = null; placeCap(); core.refresh(); }, 150); });
    }
  }

  /* ---------- 公開資料快照 ---------- */
  function snapshot(room, me) {
    const U = GD.U || {};
    const rd = room.rounds && room.rounds[room.currentRoundIdx];
    const list = (rd && rd.speeches) || [];
    const players = room.players || [];
    const who = pid => {
      const p = players.find(x => x && x.id === pid);
      if (!p) return null;
      let c = null; try { c = U.colorOf ? U.colorOf(p) : null; } catch (e) { c = null; }
      return { name: String(p.name || ''), hex: okColor(c && c.hex, '#C98B5A'), ink: okColor(c && c.text, '#2B2420'), bot: !!p.isBot };
    };
    return {
      key: String(room.gameId || room.roomId || '') + '|' + String(room.currentRoundIdx),
      status: room.status, speakerId: room.currentSpeakerId || null, meId: (me && me.id) || null,
      speeches: list.map((sp, i) => ({ id: String((sp && sp.id) || 'i' + i), pid: sp && sp.playerId, text: sp && sp.text, name: sp && (sp.actorNameAtTime || sp.speakerName) })),
      who
    };
  }

  const domHost = {
    now: () => Date.now(),
    later: (fn, ms) => { const h = setTimeout(fn, ms); try { if (h && typeof h.unref === 'function') h.unref(); } catch (e) { /* 瀏覽器沒有 unref */ } return h; },
    cancel: h => clearTimeout(h),
    show, hide
  };
  const core = createCore(domHost);

  function update(room, me) {
    if (!room) return;
    try { if (!ensure()) return; D.inDiscussion = room.status === 'discussion'; placeCap(); core.ingest(snapshot(room, me)); } catch (e) { /* 純外觀：失敗即略過，不影響牌桌 */ }
  }

  try {
    if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('visibilitychange', () => { if (document.hidden) core.reset(); });
  } catch (e) { /* 純外觀 */ }

  GD.Camera = { update, createCore, T, reset: () => core.reset(), toggle: toggleCam, isOn: () => D.enabled, core };
})(window.GD);
