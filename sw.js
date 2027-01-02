/* Gudong v10.12.5 MUSE one-screen workspace and private vote notebook.
 * Whisper weights are stored by browser-whisper in OPFS; they are not copied
 * into Cache API. This service worker caches the app and runtime JS/WASM only.
 */
const CACHE_VERSION = 'gudong-v10.12.5-shell';
const APP_FILES = [
  './', './index.html',
  './css/style.css?v=10.12.5',
  './js/config.js?v=10.12.5',
  './js/utils.js?v=10.12.5',
  './js/roster.js?v=10.12.5',
  './js/core/rules.js?v=10.12.5',
  './js/core/claims.js?v=10.12.5',
  './js/core/conversation.js?v=10.12.5',
  './js/core/engine.js?v=10.12.5',
  './js/bot/genes.js?v=10.12.5',
  './js/bot/mind.js?v=10.12.5',
  './js/bot/dialogueBank.js?v=10.12.5',
  './js/bot/tactics.js?v=10.12.5',
  './js/bot/strategy.js?v=10.12.5',
  './js/bot/speech.js?v=10.12.5',
  './js/bot/gemini.js?v=10.12.5',
  './js/bot/driver.js?v=10.12.5',
  './js/bot/learning.js?v=10.12.5',
  './js/bot/memory.js?v=10.12.5',
  './js/bot/review.js?v=10.12.5',
  './js/core/firestore-retry.js?v=10.12.5',
  './js/net.js?v=10.12.5',
  './js/room-security.js?v=10.12.5',
  './js/voice.js?v=10.12.5',
  './js/offline-voice.js?v=10.12.5',
  './js/tts.js?v=10.12.5',
  './js/ui/art.js?v=10.12.5',
  './js/ui/ui.js?v=10.12.5',
  './js/ui/home.js?v=10.12.5',
  './js/ui/round-pager-state.js?v=10.12.5',
  './js/ui/board.js?v=10.12.5',
  './js/ui/muse-terminal-contract.js?v=10.12.5',
  './js/ui/muse-terminal.js?v=10.12.5',
  './js/ui/zodiac-art.js?v=10.12.5',
  './js/ui/chip-reveal.js?v=10.12.5',
  './js/ui/material-motion.js?v=10.12.5',
  './js/turn-notify.js?v=10.12.5',
  './js/ui/font-scale.js?v=10.12.5',
  './js/ui/console.js?v=10.12.5',
  './js/ui/gameover.js?v=10.12.5',
  './js/ui/speech.js?v=10.12.5',
  './js/ui/muse-speech.js?v=10.12.5',
  './js/main.js?v=10.12.5'
];
const RUNTIME_HOSTS = new Set(['esm.sh', 'cdn.jsdelivr.net']);

self.addEventListener('message', event => {
  if (!event.data || event.data.type !== 'GUDONG_ACTIVATE_UPDATE') return;
  event.waitUntil((async () => {
    const source = event.source;
    if (!source || !source.id) return;
    // skipWaiting changes the controller of every open tab in this scope.
    // Older clients still reload unconditionally on controllerchange, so only
    // activate when this is the sole open app tab. Other tabs may be mid-game.
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const otherClients = windows.filter(client => client.id !== source.id);
    if (otherClients.length) {
      source.postMessage({
        type: 'GUDONG_UPDATE_DEFERRED',
        reason: 'other-app-tabs-open',
        openClientCount: windows.length
      });
      return;
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_VERSION);
    await Promise.all(APP_FILES.map(url => cache.add(new Request(new URL(url, self.registration.scope).href, { cache: 'reload' })).catch(() => {})));
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith('gudong-') && key !== CACHE_VERSION).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const scopeUrl = new URL(self.registration.scope);
  if (request.mode === 'navigate' && url.origin === self.location.origin && url.pathname.startsWith(scopeUrl.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_VERSION);
      try {
        const freshRequest = new Request(request, { cache: 'no-cache' });
        const response = await fetch(freshRequest);
        if (response && response.ok) {
          try { await cache.put(request, response.clone()); } catch (_) { /* cache quota */ }
        }
        return response;
      } catch (_) {
        const cached = await cache.match(request, { ignoreSearch: false }) ||
          await cache.match(new URL('./index.html', scopeUrl).href);
        return cached || new Response('Offline page unavailable', {
          status: 503,
          statusText: 'Service Unavailable',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      }
    })());
    return;
  }
  const sameOriginApp = url.origin === self.location.origin && url.pathname.startsWith(scopeUrl.pathname) &&
    ['document', 'script', 'style', 'image', 'font', 'worker'].includes(request.destination);
  const speechRuntime = RUNTIME_HOSTS.has(url.hostname) &&
    (url.pathname.includes('browser-whisper') || url.pathname.includes('onnxruntime-web') ||
     url.pathname.includes('vad-web'));
  if (!sameOriginApp && !speechRuntime) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_VERSION);
    const cached = await cache.match(request, { ignoreSearch: false });
    if (cached) return cached;
    const response = await fetch(request);
    if (response && response.ok && (response.type === 'basic' || response.type === 'cors')) {
      try { await cache.put(request, response.clone()); } catch (_) { /* quota / opaque CDN edge */ }
    }
    return response;
  })());
});

