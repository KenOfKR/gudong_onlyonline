/* ============================================================================
 * main.js — 啟動、版本檢查與安全更新（不打斷進行中的真人牌局）
 * ========================================================================== */
(function (root) {
  'use strict';
  const GD = root.GD;
  const REJOIN_KEY = 'gudong:update-seat-rejoin:v1';
  const RELOAD_KEY = 'gudong:update-refresh-target:v1';
  let initPromise = null;
  let updateCheckInFlight = false;
  let deferredUpdate = false;
  let updateBanner = null;
  let lastVersionCheckAt = 0;
  let workerRegistration = null;

  function currentRoom() {
    try { return GD.Net && typeof GD.Net.room === 'function'
        ? (GD.Net.room() || (typeof GD.Net.bgRoom === 'function' ? GD.Net.bgRoom() : null)) : null; }
    catch (_) { return null; }
  }

  function isGameInProgress(room) {
    return !!room && String(room.status || '').toLowerCase() === 'playing';
  }

  function showUpdateNotice(message, canUpdate) {
    if (!root.document || !root.document.body) return;
    if (!updateBanner) {
      updateBanner = root.document.createElement('div');
      updateBanner.id = 'clientUpdateNotice';
      updateBanner.setAttribute('role', 'status');
      updateBanner.style.cssText = 'position:fixed;left:12px;right:12px;top:12px;z-index:20000;padding:12px 16px;background:#1f2937;color:#fff;border:2px solid #fbbf24;border-radius:8px;font-weight:800;text-align:center;box-shadow:0 4px 18px #0005';
      root.document.body.appendChild(updateBanner);
    }
    updateBanner.textContent = message;
    updateBanner.style.pointerEvents = canUpdate ? 'auto' : 'none';
    if (canUpdate) {
      const button = root.document.createElement('button');
      button.type = 'button';
      button.textContent = '立即更新';
      button.style.cssText = 'margin-left:12px;padding:6px 12px;border:0;border-radius:6px;font-weight:800;cursor:pointer';
      button.addEventListener('click', () => checkForUpdate(true));
      updateBanner.appendChild(button);
    }
  }

  function rememberWaitingSeat(room, latest) {
    if (!room || room.mode !== 'online' || String(room.status || '') !== 'waiting') return false;
    const me = GD.Net && typeof GD.Net.me === 'function' ? GD.Net.me() : null;
    if (!me || !me.id || !/^\d{4}$/.test(String(room.roomId || ''))) return false;
    const payload = {
      roomCode: String(room.roomId),
      playerId: String(me.id),
      name: String(me.name || GD.store.get(GD.CONFIG.STORAGE.name, '') || '掌眼人').slice(0, 10),
      targetVersion: String(latest || '')
    };
    try { root.sessionStorage.setItem(REJOIN_KEY, JSON.stringify(payload)); return true; }
    catch (_) { return false; }
  }

  async function restoreWaitingSeat() {
    let payload = null;
    try {
      const raw = root.sessionStorage.getItem(REJOIN_KEY);
      if (raw) payload = JSON.parse(raw);
    } catch (_) { payload = null; }
    if (!payload) return;
    // Consume before attempting the join: a transient error must never create
    // an automatic reload/rejoin loop. Firebase Auth SESSION survives this
    // same-tab navigation, so the Worker can reclaim the UID-bound seat.
    try { root.sessionStorage.removeItem(REJOIN_KEY); } catch (_) {}
    if (String(payload.targetVersion) !== String(GD.CONFIG.VERSION) ||
        !/^\d{4}$/.test(String(payload.roomCode || '')) || !payload.playerId) return;
    try {
      await initPromise;
      const joined = await GD.Net.join({
        code: String(payload.roomCode),
        name: String(payload.name || '掌眼人'),
        asMode: 'online',
        fillBots: false,
        requireExistingRoom: true
      });
      const me = GD.Net.me && GD.Net.me();
      if (!me || String(me.id) !== String(payload.playerId)) {
        throw new Error('更新後未能以原 Firebase 身分恢復原座位；為避免誤坐其他位置，已停止自動重試。');
      }
      if (GD.UI && typeof GD.UI.showBoard === 'function') GD.UI.showBoard();
      if (GD.UI && typeof GD.UI.toast === 'function') GD.UI.toast('已更新至 v' + GD.CONFIG.VERSION + '，並恢復原座位。');
      console.info('[app-update] waiting seat restored', {
        roomCode: payload.roomCode, playerId: payload.playerId,
        joinedRoomId: joined && joined.roomId, version: GD.CONFIG.VERSION
      });
    } catch (error) {
      console.error('[app-update] waiting seat restore failed', error);
      if (GD.UI && typeof GD.UI.toast === 'function') {
        GD.UI.toast('程式已更新，但原座位尚未自動恢復：' + String(error && error.message || error), 'warn');
      }
    }
  }

  function reloadForVersion(latest, force) {
    const room = currentRoom();
    if (isGameInProgress(room)) {
      deferredUpdate = true;
      showUpdateNotice('偵測到新版 v' + latest + '。目前牌局進行中，已暫緩更新；牌局結束或離開牌桌後會自動更新。', false);
      return false;
    }
    if (room && String(room.status || '') === 'waiting' && !rememberWaitingSeat(room, latest)) {
      // Never reload a seated waiting-room client unless the exact seat identity
      // has been persisted for this same-tab navigation.
      showUpdateNotice('新版 v' + latest + ' 已發布，但目前無法安全保存原座位資訊；為避免掉座，已暫緩更新。離開房間後會自動更新。', false);
      deferredUpdate = true;
      return false;
    }
    let previous = '';
    try { previous = root.sessionStorage.getItem(RELOAD_KEY) || ''; } catch (_) {}
    if (previous === latest && !force) {
      showUpdateNotice('新版 v' + latest + ' 已發布，但本分頁仍載入 v' + GD.CONFIG.VERSION + '。請按「立即更新」再載入一次。', true);
      return false;
    }
    try { root.sessionStorage.setItem(RELOAD_KEY, latest); } catch (_) {}
    const url = new URL(root.location.href);
    url.searchParams.set('build', latest);
    url.searchParams.set('refresh', String(Date.now()));
    root.location.replace(url.toString());
    return true;
  }

  async function checkForUpdate(force) {
    if (updateCheckInFlight) return;
    if (!force && Date.now() - lastVersionCheckAt < 15000) return;
    lastVersionCheckAt = Date.now();
    updateCheckInFlight = true;
    try {
      const response = await root.fetch('./VERSION.txt?check=' + Date.now(), { cache: 'no-store' });
      if (!response || !response.ok) return;
      const latest = String(await response.text()).trim();
      const loaded = String(GD.CONFIG && GD.CONFIG.VERSION || '');
      if (!latest || !loaded || latest === loaded) {
        deferredUpdate = false;
        try {
          if (root.sessionStorage.getItem(RELOAD_KEY) === latest) root.sessionStorage.removeItem(RELOAD_KEY);
        } catch (_) {}
        return;
      }
      const room = currentRoom();
      if (isGameInProgress(room) && !force) {
        reloadForVersion(latest, force);
        return;
      }
      reloadForVersion(latest, force);
    } catch (error) {
      console.warn('[app-update] version check failed', error);
    } finally {
      updateCheckInFlight = false;
    }
  }

  function activateWaitingWorker(registration) {
    const waiting = registration && registration.waiting;
    if (!waiting) return;
    if (isGameInProgress(currentRoom())) {
      deferredUpdate = true;
      showUpdateNotice('新版已下載；為避免中斷牌局，將在本局結束後套用更新。', false);
      return;
    }
    // The new worker does not call skipWaiting during install. It is activated
    // only after this client confirms a safe lobby / non-playing state.
    waiting.postMessage({ type: 'GUDONG_ACTIVATE_UPDATE' });
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in root.navigator)) return;
    root.navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then(registration => {
      workerRegistration = registration;
      registration.update().catch(error => console.warn('[app-update] worker update check failed', error));
      activateWaitingWorker(registration);
      registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && root.navigator.serviceWorker.controller) {
            activateWaitingWorker(registration);
          }
        });
      });
      root.navigator.serviceWorker.addEventListener('controllerchange', () => {
        // Assets are content-versioned and the current document already loaded
        // its matching build. Never reload here: that could interrupt a live game.
        console.info('[app-update] service worker controller changed without page reload');
      });
      root.navigator.serviceWorker.addEventListener('message', event => {
        if (event && event.data && event.data.type === 'GUDONG_UPDATE_DEFERRED' &&
            event.data.reason === 'other-app-tabs-open') {
          showUpdateNotice('新版已下載；其他分頁仍開啟中。為避免舊分頁的自動重載中斷牌局，將等其他分頁關閉後安全套用。', false);
        }
      });
    }).catch(error => console.warn('[app-update] Service Worker registration failed', error));
  }

  function updateVersionBadge() {
    const version = String(GD.CONFIG && GD.CONFIG.VERSION || '未知');
    const badge = root.document && root.document.getElementById('appVersionBadge');
    if (badge) badge.textContent = 'v' + version;
    const museBadge = root.document && root.document.getElementById('museVersionBadge');
    if (museBadge) museBadge.textContent = 'v' + version;
    if (root.document && !root.document.body.classList.contains('muse-mode')) {
      root.document.title = '古董局中局 v' + version + '｜Gemini 自主玩家系統';
    }
  }

  const boot = () => {
    initPromise = GD.Net.init();
    GD.Art.probe();
    GD.UI.initHome();
    GD.UI.showHome();
    updateVersionBadge();
    // 移除舊版可能殘留的左上角台詞數量徽章；台詞庫本身仍保留供 BOT 策略使用。
    const topHeader = root.document.querySelector('header.top');
    if (topHeader) {
      topHeader.querySelectorAll('#dialogueCountBadge, [data-dialogue-count-badge], .dialogue-count-badge')
        .forEach(node => node.remove());
      topHeader.querySelectorAll('span, small, b, strong, em, div').forEach(node => {
        if (node.children.length === 0 && /(?:台詞庫|1,068\s*條|1068\s*條)/i.test(node.textContent || '')) node.remove();
      });
    }
    const dialogueCount = GD.DialogueBank && typeof GD.DialogueBank.count === 'function'
      ? Number(GD.DialogueBank.count()) || 0 : 0;
    if (dialogueCount < 650) console.error('台詞庫載入不足，請檢查 DialogueBank。');
    console.info('%c古董局中局 v' + GD.CONFIG.VERSION + ' 已啟動', 'color:#f59e0b;background:#1e1610;padding:2px 8px;border:2px solid #f59e0b;font-weight:bold');
    void restoreWaitingSeat();
    root.addEventListener('load', () => {
      registerServiceWorker();
      void checkForUpdate(false);
      root.setInterval(() => {
        void checkForUpdate(false);
        // A waiting worker may have been held back by another open tab. Retry
        // when the user returns and periodically; the SW independently checks
        // that this is now the only app client before calling skipWaiting.
        if (workerRegistration) activateWaitingWorker(workerRegistration);
      }, 60000);
    }, { once: true });
    root.document.addEventListener('visibilitychange', () => {
      if (root.document.visibilityState === 'visible') {
        void checkForUpdate(false);
        if (workerRegistration) activateWaitingWorker(workerRegistration);
      }
    });
    if (GD.bus && typeof GD.bus.on === 'function') {
      GD.bus.on('room', room => {
        if (deferredUpdate && !isGameInProgress(room)) void checkForUpdate(false);
        if (workerRegistration && !isGameInProgress(room)) activateWaitingWorker(workerRegistration);
      });
      GD.bus.on('left', () => {
        if (deferredUpdate) void checkForUpdate(false);
        if (workerRegistration && !isGameInProgress(currentRoom())) activateWaitingWorker(workerRegistration);
      });
    }
  };
  if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', boot);
  else boot();
})(window);
