/* ============================================================================
 * ui/ui.js — UI 基礎層
 *   - 事件委派：HTML 只寫 data-act="動作名" data-arg="參數"，各模組以 UI.on('動作', fn) 註冊
 *   - $ / html / show：最小 DOM 工具（避免重複渲染時閃爍：內容相同就不寫入）
 *   - toast / modal / 共用標籤產生器
 * ========================================================================== */
(function (GD) {
  'use strict';
  const { U } = GD;

  const UI = {
    state: {                       // 純 UI 狀態（不進房間資料）
      peek: true,                  // 是否顯示自己的身分
      voteRound: 0, speechRound: 0,
      tab: 'table',
      ballot: {},                  // 自己正在分配的籌碼
      voteSubmitting: false,       // 等待伺服器確認投票票據
      personVoteSubmitting: false, // 等待伺服器確認人物指認票
      personVoteTarget: null,
      voteSubmitRound: null,       // 本次提交所屬回合
      draft: ''
    }
  };

  const cache = new WeakMap();
  UI.$ = (sel, root) => (root || document).querySelector(sel);
  UI.$$ = (sel, root) => [...(root || document).querySelectorAll(sel)];
  UI.byId = id => document.getElementById(id);

  /** 內容相同就不重寫 DOM，避免輸入框 / 動畫被打斷 */
  UI.html = (el, markup) => {
    if (typeof el === 'string') el = UI.byId(el);
    if (!el || cache.get(el) === markup) return el;
    cache.set(el, markup);
    el.innerHTML = markup;
    return el;
  };
  UI.text = (id, t) => { const el = UI.byId(id); if (el && el.textContent !== t) el.textContent = t; };
  UI.show = (id, on) => { const el = typeof id === 'string' ? UI.byId(id) : id; if (el) el.hidden = !on; };

  /* ---------------- 事件委派 ---------------- */
  const acts = UI._acts = {};       // 公開給測試用
  UI.on = (name, fn) => { acts[name] = fn; };
  document.addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled) return;
    const fn = acts[el.dataset.act];
    if (!fn) return;
    if (el.tagName === 'A') e.preventDefault();
    try { fn(el.dataset.arg, el, e); } catch (err) { console.error('[ui act]', el.dataset.act, err); UI.toast('操作失敗：' + err.message, 'warn'); }
  });

  /* ---------------- 提示 / 彈窗 ---------------- */
  UI.toast = (msg, kind = '') => {
    const box = UI.byId('toasts'); if (!box) return;
    const el = document.createElement('div');
    el.className = 'toast ' + kind; el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 300); }, 3200);
  };
  GD.bus.on('netwarn', m => UI.toast(m, 'warn'));

  UI.modal = (markup) => {
    const m = UI.byId('modal');
    m.innerHTML = `<div class="panel">${markup}</div>`;
    m.hidden = false;
  };
  let pendingConfirm = null;
  UI.closeModal = () => {
    if (pendingConfirm) {
      const finish = pendingConfirm;
      pendingConfirm = null;
      finish(false);
    }
    UI.byId('modal').hidden = true;
  };
  UI.confirm = message => new Promise(resolve => {
    if (pendingConfirm) {
      const previous = pendingConfirm;
      pendingConfirm = null;
      previous(false);
    }
    let settled = false;
    const modal = UI.byId('modal');
    const onKeyDown = event => {
      if (event.key === 'Escape') { event.preventDefault(); finish(false); }
      else if (event.key === 'Enter') { event.preventDefault(); finish(true); }
    };
    const onBackdrop = event => { if (event.target === modal) finish(false); };
    const finish = value => {
      if (settled) return;
      settled = true;
      if (pendingConfirm === finish) pendingConfirm = null;
      document.removeEventListener('keydown', onKeyDown);
      modal.removeEventListener('click', onBackdrop);
      modal.hidden = true;
      resolve(!!value);
    };
    pendingConfirm = finish;
    UI.modal(`<div class="panel-h"><b>請確認操作</b><button type="button" class="btn" data-confirm-cancel>✕</button></div>
      <div class="col sm"><div class="note">${U.esc(String(message || '確定要繼續嗎？'))}</div>
      <div class="row" style="justify-content:flex-end;gap:8px">
        <button type="button" class="btn" data-confirm-cancel>取消</button>
        <button type="button" class="btn red" data-confirm-accept>確定</button>
      </div></div>`);
    modal.querySelectorAll('[data-confirm-cancel]').forEach(button =>
      button.addEventListener('click', () => finish(false)));
    modal.querySelector('[data-confirm-accept]').addEventListener('click', () => finish(true));
    modal.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKeyDown);
  });
  UI.on('close', UI.closeModal);
  UI.byId('modal').addEventListener('click', e => { if (e.target.id === 'modal') UI.closeModal(); });

  /* ---------------- 共用標籤 ---------------- */
  UI.seal = (p, extra = '') => {
    const c = U.colorOf(p);
    return `<span class="tag" style="background:${c.hex};color:${c.text}" ${extra}>${c.name}・${U.esc(p.name)}</span>`;
  };
  UI.roleTag = role => `<span class="tag ${GD.isGood(role) ? 'good' : 'evil'}">${U.esc(role)}</span>`;
  UI.pager = (act, current, total) => {
    const btns = [];
    for (let i = 0; i < total; i++) btns.push(`<button class="btn ${i === current ? 'on' : ''}" data-act="${act}" data-arg="${i}">R${i + 1}</button>`);
    return `<span class="pager"><button class="btn" data-act="${act}Step" data-arg="-1" ${current <= 0 ? 'disabled' : ''}>◀</button>${btns.join('')}<button class="btn" data-act="${act}Step" data-arg="1" ${current >= total - 1 ? 'disabled' : ''}>▶</button></span>`;
  };

  /* ---------------- 規則書 ---------------- */
  UI.on('rules', () => UI.modal(`
    <div class="panel-h"><span class="lg">📜 古董局中局規則書</span><button class="btn red" data-act="close">✕</button></div>
    <div class="col sm">
      <div class="note"><b class="red">陣營</b>：許願陣營 5 人（許願、方震、姬雲浮、黃煙煙、木戶加奈）對 老朝奉陣營 3 人（老朝奉、藥不然、鄭國渠）。老朝奉與藥不然互認，鄭國渠不知同伴。</div>
      <div class="note"><b class="red">回合</b>：共 3 回合。每回合當場抽 4 尊獸首（2 真 2 假）；8 人依傳遞順序查驗並施放技能，再指定下一位。查驗完畢由<b>尾家左手邊</b>開始順時針發言，尾家壓軸。</div>
      <div class="note"><b class="red">投票</b>：發言後暗投。每回合每人新增 2 票，沒投完的自動保留。得票最高的 2 尊獸首保留：第一名封存，第二名公開真偽。</div>
      <div class="note"><b class="red">技能</b>：許願驗 2 尊；方震驗 1 人陣營；姬雲浮免疫擾亂；黃煙煙、木戶加奈各有 1 個隨機回合無法查驗；老朝奉可擾亂（反轉其後好人的查驗）；藥不然可偷襲致盲（已行動者效果延到下回合；姬雲浮永久失明；偷襲方震會連帶偷襲許願）；鄭國渠可封鎖 1 尊獸首，且鑑人票無效。</div>
      <div class="note"><b class="red">計分（滿 6 分許願陣營勝）</b>：每保留 1 尊真品 +1；好人過半抓到老朝奉 +1；藥不然沒抓到方震 +1；老朝奉沒抓到許願 +2。</div>
      <div class="note"><b class="red">語音</b>：發言時可點擊「語音輸入」把辨識結果放入草稿；「公開語音字幕」會將完成辨識的字幕同步給房內玩家，供 AI 下次決策參考；「語音操作」可辨識鑑定、技能、傳牌、投票及終局指認，執行前必須確認。語音辨識依瀏覽器 SpeechRecognition 支援情況運作，不保證離線，未支援時可繼續使用文字操作。</div>
    </div>`));

  /* ---------------- 角色圖鑑自動輪播 ---------------- */
  const portraitArea = document.getElementById('gPortrait');
  let autoPlayInterval;
  let userPausedAutoPlay = false;

  function syncGalleryPauseButton() {
    const button = document.getElementById('museGalleryToggle');
    if (!button) return;
    button.textContent = userPausedAutoPlay ? '繼續輪播' : '暫停輪播';
    button.setAttribute('aria-pressed', userPausedAutoPlay ? 'true' : 'false');
  }

  function startAutoPlay() {
    if (userPausedAutoPlay) return;
    clearInterval(autoPlayInterval);
    autoPlayInterval = setInterval(() => {
      const nextGalBtn = document.querySelector('button[data-act="gal"][data-arg="1"]');
      if (nextGalBtn && !document.hidden) nextGalBtn.click();
    }, 3500);
  }

  function stopAutoPlay() {
    clearInterval(autoPlayInterval);
    autoPlayInterval = null;
  }

  UI.setGalleryAutoPlayPaused = paused => {
    userPausedAutoPlay = !!paused;
    if (userPausedAutoPlay) stopAutoPlay();
    else startAutoPlay();
    syncGalleryPauseButton();
    return userPausedAutoPlay;
  };
  UI.isGalleryAutoPlayPaused = () => userPausedAutoPlay;

  if (portraitArea) {
    setTimeout(startAutoPlay, 500);
    portraitArea.addEventListener('mouseenter', stopAutoPlay);
    portraitArea.addEventListener('mouseleave', startAutoPlay);
    portraitArea.addEventListener('touchstart', stopAutoPlay, { passive: true });
    portraitArea.addEventListener('touchend', startAutoPlay, { passive: true });
  }

  // 這一行極度重要，絕對不能被刪掉，它是將 UI 綁定給全域的關鍵！
  GD.UI = UI;
})(window.GD);