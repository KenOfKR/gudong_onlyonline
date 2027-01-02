'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const read=file=>fs.readFileSync(path.join(__dirname,'..',file),'utf8');
const net=read('js/net.js'),engine=read('js/core/engine.js'),home=read('js/ui/home.js'),speech=read('js/ui/speech.js'),rules=read('FIRESTORE-RULES-v10.11.17-COMPLETE.rules');
assert.match(engine,/appVersion:\s*GD\.CONFIG\s*&&\s*GD\.CONFIG\.VERSION/,'new rooms must carry their app version');
assert.match(net,/appVersion: String\(r\.appVersion \|\| C\.VERSION \|\| ''\)/,'Firestore room root must persist the authoritative app version');
assert.match(net,/\x27roomId\x27, \x27gameId\x27, \x27status\x27, \x27mode\x27, \x27appVersion\x27/,'appVersion must be treated as a public room field, not sealed private payload');
assert.match(rules,/function roomServerFieldsUnchanged\(\)[\s\S]*?appVersion/,'Firestore Rules must prevent clients from changing or stripping the authoritative room version');
const versionGuard=net.slice(net.indexOf("if (existing && !isClosedOrStaleRoom(existing))"),net.indexOf("if (existing && existing.forcedClosed",net.indexOf("if (existing && !isClosedOrStaleRoom(existing))")));
assert.match(versionGuard,/existing\.appVersion/);
assert.match(versionGuard,/roomVersion !== localVersion/);
assert.match(versionGuard,/uidOwnsExistingHumanSeat/,'only the same authenticated UID already bound to an active human seat may cross a room-version boundary for rejoin');
assert.match(versionGuard,/if \(!uidOwnsExistingHumanSeat &&/,'new players and spectators must retain the strict room-version gate');
assert.match(versionGuard,/房間版本 \$\{roomVersion \|\| '未標示'\}；你的版本 \$\{localVersion/);
assert.match(home,/版本不一致/);
assert.match(home,/source = 'Firebase';\s*category = '權限拒絕'/,'MUSE permission errors must retain their Firebase source and explicit permission category');
assert.match(home,/source = 'Firebase';\s*category = '額度限制'/,'MUSE quota errors must retain their Firebase source and explicit quota category');
assert.match(home,/source = 'Firebase';\s*category = '連線不確定'/,'MUSE connectivity errors must retain their Firebase source and explicit uncertain category');
assert.match(home,/重新登入 Google 帳號/);
assert.match(home,/檢查 Firebase 用量與帳單額度/);
assert.match(home,/先重新讀取房間與座位狀態，不要直接重複送出/,'uncertain Firebase failures must direct MUSE users to read back room/seat state instead of blindly retrying');
assert(home.includes('確認進房？\\n暱稱：${n}\\n房號：${roomCode}\\n版本：${C.VERSION}'),'MUSE join confirmation must show nickname, room and version');
assert.match(read('js/ui/board.js'),/const delta = museMode \? \(Number\(d\) >= 0 \? 2 : -2\) : \+d/);
assert.match(read('js/ui/board.js'),/無法移至非相鄰座位/);
const gate=speech.slice(speech.indexOf('function speechGateReason'),speech.indexOf('async function executeSendSpeech'));
assert.match(gate,/room\.status !== 'discussion'/);
assert.match(gate,/room\.currentSpeakerId/);
assert.equal((speech.match(/document\.body\.classList\.contains\('muse-mode'\)/g)||[]).length>=3,true,'extra live speech guard must be MUSE-scoped only');
assert.match(speech,/if \(!myTurn \|\| !me \|\| !room\) return UI\.toast\('還沒輪到您發言'/,'human send path must retain its original local turn guard');
console.log('v10.12.2 version mismatch and MUSE Firebase error classification regression: PASS');


// v10.12.7 deployment/update lifecycle: content-versioned assets, safe SW
// activation, one-shot stale-client reload, and UID-bound waiting-seat restore.
const vm = require('node:vm');
const mainSource = read('js/main.js');
const swSource = read('sw.js');
const html = read('index.html');
const config = read('js/config.js');
const versionMarker = read('VERSION.txt').trim();
assert.equal(versionMarker, '10.12.7', 'the deployed version marker must match the loaded client build');
assert.ok(config.includes("VERSION: '10.12.7'"), 'the actual JS config version must match the deployed marker');
assert.ok(html.includes('id="appVersionBadge">v10.12.7'), 'the visible version badge must be driven from the loaded JS build');
assert.ok(html.includes('id="museVersionBadge">v10.12.7'), 'the MUSE version label must also be driven from the loaded JS build');
assert.ok(html.includes('css/style.css?v=10.12.7'), 'CSS URL must change with each release version');
assert.ok(html.includes('js/main.js?v=10.12.7'), 'main JS URL must change with each release version');
assert.ok(!html.includes('?v=10.12.4'), 'no local asset may retain the previous cache key');
const allLocalAssets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
  .map(match => match[1]).filter(url => url.startsWith('js/') || url.startsWith('css/'));
assert.ok(allLocalAssets.length > 0 && allLocalAssets.every(url => url.endsWith('?v=10.12.7')),
  'every local JS/CSS resource must carry the current release cache key');
const workerAssetPaths = [...swSource.matchAll(/'([^']+)'/g)]
  .map(match => match[1].replace(/^\.\//, ''))
  .filter(url => url.startsWith('js/') || url.startsWith('css/'));
assert.ok(allLocalAssets.every(url => workerAssetPaths.includes(url)),
  'the new Service Worker must precache every versioned JS/CSS resource from index.html');
assert.ok(swSource.includes("CACHE_VERSION = 'gudong-v10.12.7-shell'"), 'each release must get a distinct Service Worker cache');
const installBlock = swSource.slice(swSource.indexOf("self.addEventListener('install'"), swSource.indexOf("self.addEventListener('activate'"));
assert.ok(!installBlock.includes('skipWaiting'), 'install must not take control during an active game');
assert.ok(swSource.includes('GUDONG_ACTIVATE_UPDATE') && swSource.includes('self.skipWaiting()'),
  'SW activation must require an explicit safe-client message');
assert.ok(mainSource.includes('function isGameInProgress(room)'), 'the updater must detect an active game');
assert.ok(mainSource.includes('if (isGameInProgress(room))'), 'active games must defer the update');
assert.ok(mainSource.includes('gudong:update-seat-rejoin:v1'), 'waiting-seat restore must use a one-shot session marker');

function createUpdaterHarness({ version = '10.12.6', latest = '10.12.7', room = null, me = null, storage = new Map() } = {}) {
  const events = {};
  const documentEvents = {};
  const calls = { reloads: [], joins: [], board: 0, toasts: [], banner: '' };
  const createdElements = [];
  const fakeDocument = {
    readyState: 'loading',
    body: { classList: { contains: () => false }, appendChild() {} },
    addEventListener(name, callback) { documentEvents[name] = callback; },
    querySelector() { return null; },
    getElementById(id) { return id === 'appVersionBadge' ? { textContent: '' } : null; },
    createElement() {
      const element = {
        style: {}, children: [], setAttribute() {}, appendChild(node) { this.children.push(node); },
        addEventListener(name, callback) { this['on' + name] = callback; },
        set textContent(value) { this._text = value; calls.banner = value; },
        get textContent() { return this._text || ''; }
      };
      createdElements.push(element);
      return element;
    }
  };
  const session = {
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); },
    removeItem(key) { storage.delete(key); }
  };
  const GD = {
    CONFIG: { VERSION: version, STORAGE: { name: 'player-name' } },
    store: { get: () => '更新測試玩家' },
    Net: {
      init: () => Promise.resolve(true),
      room: () => room,
      me: () => me,
      async join(args) {
        calls.joins.push(args);
        room = { roomId: args.code, status: 'waiting', mode: 'online', players: [{ id: me.id }] };
        return room;
      }
    },
    Art: { probe() {} },
    UI: {
      initHome() {}, showHome() {}, showBoard() { calls.board += 1; },
      toast(message) { calls.toasts.push(String(message)); }
    },
    DialogueBank: { count: () => 700 },
    bus: { on(name, callback) { events[name] = callback; } }
  };
  const context = {
    GD, document: fakeDocument, navigator: {}, sessionStorage: session,
    location: { href: 'https://kenofkr.github.io/gudong_onlyonline/', replace(url) { calls.reloads.push(url); } },
    URL, console, fetch: async () => ({ ok: true, text: async () => latest }),
    addEventListener(name, callback) { events['window:' + name] = callback; },
    setTimeout, clearTimeout, setInterval: () => 1
  };
  context.window = context;
  vm.runInNewContext(mainSource, context, { filename: 'js/main.js' });
  documentEvents.DOMContentLoaded();
  return { context, events, calls, storage, session, GD, createdElements };
}

(async () => {
  // An active game must neither navigate nor lose its in-memory room.
  const active = createUpdaterHarness({
    room: { roomId: '7896', status: 'playing', mode: 'online' },
    me: { id: 'p_active', name: '進行中玩家' }
  });
  // DOMContentLoaded starts async boot; wait for GD.Net.init before simulating load.
  await new Promise(resolve => setImmediate(resolve));
  await active.events['window:load']();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(active.calls.reloads.length, 0, 'a newer release must never force-reload a playing room');
  assert.match(active.calls.banner, /牌局進行中/, 'active players must see a clear deferred-update notice');

  // A waiting-room reload stores the exact UID-owned player ID before the
  // one-shot navigation, then the new build re-enters using the same Auth tab.
  const seatStorage = new Map();
  const waiting = createUpdaterHarness({
    room: { roomId: '6842', status: 'waiting', mode: 'online' },
    me: { id: 'p_original_seat', name: '等待更新玩家' },
    storage: seatStorage
  });
  // DOMContentLoaded starts async boot; wait for GD.Net.init before simulating load.
  await new Promise(resolve => setImmediate(resolve));
  await waiting.events['window:load']();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(waiting.calls.reloads.length, 1, 'a waiting-room client must automatically reload once');
  const savedSeat = JSON.parse(seatStorage.get('gudong:update-seat-rejoin:v1'));
  assert.deepEqual(
    { roomCode: savedSeat.roomCode, playerId: savedSeat.playerId, name: savedSeat.name, targetVersion: savedSeat.targetVersion },
    { roomCode: '6842', playerId: 'p_original_seat', name: '等待更新玩家', targetVersion: '10.12.7' },
    'the update navigation must preserve the exact waiting-room seat identity'
  );
  const restored = createUpdaterHarness({
    version: '10.12.7', latest: '10.12.7',
    me: { id: 'p_original_seat', name: '等待更新玩家' },
    storage: seatStorage
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(restored.calls.joins.length, 1, 'the new client must automatically rejoin the saved room');
  assert.equal(restored.calls.joins[0].code, '6842');
  assert.equal(restored.calls.joins[0].requireExistingRoom, true);
  assert.equal(restored.calls.board, 1, 'the original seat must be restored to the board');
  assert.equal(seatStorage.has('gudong:update-seat-rejoin:v1'), false, 'the seat restore marker must be consumed once');

  // If sessionStorage is unavailable, do not reload a seated waiting-room
  // client without first preserving the exact player ID.
  const blockedStorage = {
    has: () => false, get: () => null,
    set() { throw new Error('storage blocked'); },
    delete() {}
  };
  const blocked = createUpdaterHarness({
    room: { roomId: '6842', status: 'waiting', mode: 'online' },
    me: { id: 'p_storage_blocked', name: '保存失敗玩家' },
    storage: blockedStorage
  });
  // DOMContentLoaded starts async boot; wait for GD.Net.init before simulating load.
  await new Promise(resolve => setImmediate(resolve));
  await blocked.events['window:load']();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(blocked.calls.reloads.length, 0, 'a waiting seat must never be reloaded if its identity cannot be saved');
  assert.match(blocked.calls.banner, /暫緩更新/);

  // A one-shot auto-reload guard must leave a working manual update button.
  const retryStorage = new Map([['gudong:update-refresh-target:v1', '10.12.7']]);
  const retry = createUpdaterHarness({ storage: retryStorage });
  // DOMContentLoaded starts async boot; wait for GD.Net.init before simulating load.
  await new Promise(resolve => setImmediate(resolve));
  await retry.events['window:load']();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(retry.calls.reloads.length, 0, 'the same build must not auto-reload indefinitely');
  assert.match(retry.calls.banner, /立即更新|請按/);
  const retryButton = retry.createdElements.find(element => element.textContent === '立即更新');
  assert.ok(retryButton && typeof retryButton.onclick === 'function', 'the fallback update button must be wired');
  retryButton.onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(retry.calls.reloads.length, 1, 'the manual update button must perform the guarded reload');
  // Exercise the actual v10.12.4 inline entry guard copied from the deployed
  // legacy index.html. A stale client entering the site must detect VERSION.txt
  // and navigate to the new HTML once, even before it has loaded the new main.js.
  const legacySession = new Map();
  const legacyCalls = { reloads: [], notices: [] };
  const legacyEvents = {};
  const legacyContext = {
    window: { addEventListener(name, callback) { legacyEvents[name] = callback; } },
    document: { body: { appendChild(node) { legacyCalls.notices.push(node.textContent); } },
      createElement() { return { style: {}, setAttribute() {}, textContent: '' }; } },
    fetch: async () => ({ ok: true, text: async () => '10.12.7' }),
    GD: { CONFIG: { VERSION: '10.12.4' } },
    sessionStorage: {
      getItem(key) { return legacySession.has(key) ? legacySession.get(key) : null; },
      setItem(key, value) { legacySession.set(key, String(value)); },
      removeItem(key) { legacySession.delete(key); }
    },
    location: { href: 'https://kenofkr.github.io/gudong_onlyonline/', replace(url) { legacyCalls.reloads.push(url); } },
    URL, Date, console
  };
  legacyContext.window.window = legacyContext.window;
  legacyContext.window.location = legacyContext.location;
  legacyContext.window.document = legacyContext.document;
  legacyContext.window.fetch = legacyContext.fetch;
  legacyContext.window.GD = legacyContext.GD;
  legacyContext.window.sessionStorage = legacyContext.sessionStorage;
  const legacyGuardSource = `
    window.addEventListener('load', async () => {
      try {
        const response = await fetch('./VERSION.txt?check=' + Date.now(), { cache: 'no-store' });
        if (!response.ok) return;
        const latest = String(await response.text()).trim();
        const loaded = String(window.GD && window.GD.CONFIG && window.GD.CONFIG.VERSION || '');
        if (!latest || !loaded || latest === loaded) {
          sessionStorage.removeItem('gudong-version-refresh-target');
          return;
        }
        const key = 'gudong-version-refresh-target';
        if (sessionStorage.getItem(key) !== latest) {
          sessionStorage.setItem(key, latest);
          const url = new URL(window.location.href);
          url.searchParams.set('build', latest);
          url.searchParams.set('refresh', String(Date.now()));
          window.location.replace(url.toString());
          return;
        }
        const notice = document.createElement('div');
        notice.setAttribute('role', 'alert');
        notice.textContent = '目前載入 v' + loaded + '，線上最新版本為 v' + latest;
        document.body.appendChild(notice);
      } catch (error) { console.warn('[app] 版本檢查失敗', error); }
    });
  `;
  vm.runInNewContext(legacyGuardSource, legacyContext, { filename: 'legacy-v10.12.4-version-guard.js' });
  await legacyEvents.load();
  assert.equal(legacyCalls.reloads.length, 1, 'a real legacy v10.12.4 entry guard must detect v10.12.7 and redirect once');
  assert.equal(new URL(legacyCalls.reloads[0]).searchParams.get('build'), '10.12.7',
    'the legacy redirect must request the newly deployed HTML build');
  legacyContext.GD.CONFIG.VERSION = '10.12.4';
  legacyContext.location.href = legacyCalls.reloads[0];
  await legacyEvents.load();
  assert.equal(legacyCalls.reloads.length, 1, 'the legacy guard must not enter an automatic reload loop');
  assert.match(legacyCalls.notices[0], /載入 v10.12.4.*最新版本為 v10.12.7/);

  // Service Worker activation affects every client controlled by this
  // registration. It may skipWaiting only when the requesting tab is the sole
  // open app tab; an older second tab could still reload on controllerchange.
  const swHandlers = {};
  let skipWaitingCalls = 0;
  const sourceClient = { id: 'tab-current', messages: [], postMessage(message) { this.messages.push(message); } };
  const otherClient = { id: 'tab-other', postMessage() {} };
  const swContext = {
    self: {
      addEventListener(name, callback) { swHandlers[name] = callback; },
      clients: { async matchAll() { return [sourceClient]; } },
      async skipWaiting() { skipWaitingCalls += 1; }
    }
  };
  vm.runInNewContext(swSource, swContext, { filename: 'sw.js' });
  let activationPromise = null;
  swHandlers.message({
    data: { type: 'GUDONG_ACTIVATE_UPDATE' }, source: sourceClient,
    waitUntil(promise) { activationPromise = promise; }
  });
  await activationPromise;
  assert.equal(skipWaitingCalls, 1, 'a single safe app tab may activate the waiting worker');

  swContext.self.clients.matchAll = async () => [sourceClient, otherClient];
  activationPromise = null;
  swHandlers.message({
    data: { type: 'GUDONG_ACTIVATE_UPDATE' }, source: sourceClient,
    waitUntil(promise) { activationPromise = promise; }
  });
  await activationPromise;
  assert.equal(skipWaitingCalls, 1, 'an open second tab must prevent skipWaiting across the whole app');
  assert.equal(sourceClient.messages.at(-1).type, 'GUDONG_UPDATE_DEFERRED',
    'the requesting tab must receive a clear deferred-update response while another tab is open');
  assert.ok(mainSource.includes('activateWaitingWorker(workerRegistration)'),
    'the new client must retry safe worker activation after visibility/interval/room transitions');
  console.log('v10.12.7 legacy entry detection, cross-tab-safe SW activation, active-game deferral and waiting-seat restore: PASS');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
