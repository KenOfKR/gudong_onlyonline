'use strict';
/* v10.11.34 發言運鏡：純邏輯核心（佇列、最短停留、閱讀時間、手動讓位、凍結）與靜態防線。
 * 用假時鐘，不需要瀏覽器。只新增、不改動任何既有測試。 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

global.window = global;
global.GD = {};
const SRC_PATH = path.join(__dirname, '..', 'js', 'ui', 'camera.js');
require(SRC_PATH);
const { createCore, T } = GD.Camera;
assert.ok(createCore && T, 'GD.Camera 必須匯出 createCore 與 T');

function harness() {
  let now = 1000, seq = 0;
  const timers = [], log = [];
  const host = {
    now: () => now,
    later: (fn, ms) => { const h = ++seq; timers.push({ h, at: now + ms, fn }); return h; },
    cancel: h => { const i = timers.findIndex(t => t.h === h); if (i >= 0) timers.splice(i, 1); },
    show: (shot, same) => log.push({ ev: 'show', kind: shot.kind, pid: shot.pid, text: shot.text, same: !!same, t: now }),
    hide: instant => log.push({ ev: 'hide', instant: !!instant, t: now })
  };
  const core = createCore(host);
  const advance = ms => {
    const end = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers[0];
      if (!t || t.at > end) break;
      timers.shift(); now = Math.max(now, t.at); t.fn();
    }
    now = end;
  };
  const shows = () => log.filter(e => e.ev === 'show');
  return { core, log, advance, shows, now: () => now, timers };
}

const PEOPLE = {};
['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'me'].forEach((id, i) => { PEOPLE[id] = { name: '玩家' + id, hex: '#C98B5A', ink: '#2B2420', bot: i % 2 === 1 }; });
const sp = (id, pid, text) => ({ id, pid, text, name: PEOPLE[pid].name });
const snap = over => Object.assign({ key: 'g1|0', status: 'discussion', speakerId: 'a', meId: 'me', speeches: [], who: pid => PEOPLE[pid] || null }, over);
let n = 0;
const test = (name, fn) => { fn(); n++; console.log('  ✓ ' + name); };

console.log('camera-core-regression');

test('新一輪討論：輪到別人發言時推「輪到他」鏡頭；輪到本人不推鏡頭', () => {
  const h = harness();
  h.core.ingest(snap({ speakerId: 'a' }));
  assert.deepStrictEqual(h.shows().map(e => [e.kind, e.pid]), [['turn', 'a']]);
  assert.strictEqual(h.core.active(), true);
  const h2 = harness();
  h2.core.ingest(snap({ speakerId: 'me' }));
  assert.strictEqual(h2.shows().length, 0, '輪到本人不得運鏡');
  assert.strictEqual(h2.core.active(), false);
});

test('同一人的「輪到他」直接升級為「發言」：只補字幕，鏡頭不再移動（same=true）', () => {
  const h = harness();
  h.core.ingest(snap({ speakerId: 'a' }));
  h.advance(300);
  h.core.ingest(snap({ speakerId: 'a', speeches: [sp('s1', 'a', '我先說：我看這件不對勁')] }));
  const s = h.shows();
  assert.strictEqual(s.length, 2);
  assert.deepStrictEqual([s[1].kind, s[1].pid, s[1].same], ['say', 'a', true]);
  assert.strictEqual(s[1].text, '我先說：我看這件不對勁');
});

test('最短停留 800ms：下一位不得早於 MIN 換鏡頭', () => {
  const h = harness();
  h.core.ingest(snap({ speakerId: 'a' }));
  h.core.ingest(snap({ speakerId: 'a', speeches: [sp('s1', 'a', '短')] }));
  h.core.ingest(snap({ speakerId: 'b', speeches: [sp('s1', 'a', '短')] }));
  const before = h.shows().length;
  h.advance(T.MIN - 50);
  assert.strictEqual(h.shows().length, before, 'MIN 之內不得換鏡頭');
  h.advance(T.READ_MIN + 200);
  const last = h.shows().slice(-1)[0];
  assert.deepStrictEqual([last.kind, last.pid], ['turn', 'b'], '停留結束後換到下一位');
});

test('字幕停留時間依字數計算，並夾在 READ_MIN..READ_MAX', () => {
  const core = createCore({ now: () => 0, later: () => 1, cancel() {}, show() {}, hide() {} });
  assert.strictEqual(core.readTime(''), T.READ_MIN);
  assert.strictEqual(core.readTime('x'.repeat(5000)), T.READ_MAX);
  assert.ok(core.readTime('x'.repeat(40)) > T.READ_MIN && core.readTime('x'.repeat(40)) < T.READ_MAX);
});

test('Bot 秒回：大量發言一次湧入，佇列只保留最新幾個，不堆疊動畫', () => {
  const h = harness();
  h.core.ingest(snap({ speakerId: 'a' }));
  const many = ['a', 'b', 'c', 'd', 'e', 'f'].map((p, i) => sp('m' + i, p, '第' + i + '句'));
  h.core.ingest(snap({ speakerId: 'g', speeches: many }));
  assert.ok(h.core.state.queue.length <= T.BACKLOG, '佇列長度 ≤ BACKLOG，實際 ' + h.core.state.queue.length);
  h.advance(T.READ_MAX + 2000);
  const texts = h.shows().filter(e => e.kind === 'say').map(e => e.text);
  assert.ok(texts.length <= T.BACKLOG + 1, '實際播放的字幕數受限：' + texts.length);
  assert.strictEqual(texts.includes('第5句'), true, '最新的一句必須播到');
  assert.strictEqual(h.core.active(), true, '最後停在輪到 g 的鏡頭，等待他的文字');
  assert.strictEqual(h.shows().slice(-1)[0].pid, 'g');
  h.advance(T.TURN_MAX + 1000);
  assert.strictEqual(h.core.active(), false, '等不到文字時，TURN_MAX 之後自動回全景');
});

test('手動操作（點座位、拖曳、回全景）：立即取消鏡頭，MANUAL 之內不再自動運鏡，之後恢復', () => {
  const h = harness();
  h.core.ingest(snap({ speakerId: 'a' }));
  h.core.quiet(T.MANUAL);
  assert.strictEqual(h.core.active(), false);
  assert.strictEqual(h.log.slice(-1)[0].ev, 'hide');
  const shown = h.shows().length;
  h.advance(2000);
  h.core.ingest(snap({ speakerId: 'a', speeches: [sp('q1', 'a', '手動期間的發言')] }));
  h.advance(1000);
  assert.strictEqual(h.shows().length, shown, '讓位期間不得自動運鏡');
  h.advance(T.MANUAL);
  const s = h.shows();
  assert.ok(s.length > shown && s.slice(-1)[0].pid === 'a', '讓位結束後回到目前發言者');
});

test('離開討論階段：鏡頭收尾回全景（不被卡住）', () => {
  const h = harness();
  h.core.ingest(snap({ speakerId: 'a' }));
  h.core.ingest(snap({ speakerId: 'a', speeches: [sp('s1', 'a', '結語')] }));
  h.core.ingest(snap({ status: 'voting', speakerId: null, speeches: [sp('s1', 'a', '結語')] }));
  h.advance(T.READ_MAX + 500);
  assert.strictEqual(h.core.active(), false);
  assert.strictEqual(h.log.slice(-1)[0].ev, 'hide');
});

test('reset()：分頁隱藏或離開牌桌時直接回全景並清空佇列（instant）', () => {
  const h = harness();
  h.core.ingest(snap({ speakerId: 'a' }));
  h.core.reset();
  const e = h.log.slice(-1)[0];
  assert.deepStrictEqual([e.ev, e.instant], ['hide', true]);
  assert.strictEqual(h.core.state.queue.length, 0);
});

test('新的一局或新的回合：不回放舊發言', () => {
  const h = harness();
  h.core.ingest(snap({ key: 'g1|1', speakerId: 'me', speeches: [sp('o1', 'a', '舊的'), sp('o2', 'b', '更舊的')] }));
  assert.strictEqual(h.shows().length, 0, '剛載入時既有發言不得被播放');
});

test('按住牌桌（freeze）暫停換鏡頭，放開後繼續；FREEZE_MAX 保險會自動解除', () => {
  const h = harness();
  h.core.ingest(snap({ speakerId: 'a' }));
  h.core.ingest(snap({ speakerId: 'a', speeches: [sp('s1', 'a', '短')] }));
  h.core.ingest(snap({ speakerId: 'b', speeches: [sp('s1', 'a', '短')] }));
  h.core.freeze(true);
  h.advance(T.READ_MAX);
  assert.strictEqual(h.shows().slice(-1)[0].pid, 'a', '凍結期間鏡頭不得換');
  h.advance(T.FREEZE_MAX);
  assert.strictEqual(h.shows().slice(-1)[0].pid, 'b', '超過 FREEZE_MAX 會自動解除');
});

test('完整文字原樣傳給字幕層，不截斷、不限制長度', () => {
  const h = harness();
  const long = '長'.repeat(500);
  h.core.ingest(snap({ speakerId: 'a' }));
  h.core.ingest(snap({ speakerId: 'a', speeches: [sp('L1', 'a', long)] }));
  assert.strictEqual(h.shows().slice(-1)[0].text.length, 500);
});

test('找不到發言者資料（已離席）時略過該鏡頭，不丟例外', () => {
  const h = harness();
  h.core.ingest(snap({ speakerId: 'zzz' }));
  assert.strictEqual(h.shows().length, 0);
});

/* ---------- 靜態防線（與 TEST-REPORT 的 grep 對應） ---------- */
const raw = fs.readFileSync(SRC_PATH, 'utf8');
// 只檢查「程式碼」：先去掉區塊註解與行尾註解（註解裡會寫「不使用 setInterval」這類說明）
const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[\s;,{}])\/\/.*$/gm, '$1');
test('camera.js 不讀隱藏欄位（isReal／displayedReal／role／票內容）', () => {
  assert.ok(!/isReal|displayedReal|\.role\b|voteBank|\.ballot|\.votes\b|turnLogs|skillLog/.test(src));
});
test('camera.js 沒有網路、輪詢或 Firebase 呼叫', () => {
  assert.ok(!/setInterval|fetch\s*\(|XMLHttpRequest|WebSocket|onSnapshot|firebase|firestore|EventSource|sendBeacon/i.test(src));
});
test('camera.js 的動畫只寫 transform／opacity（不碰 left／top／width／height／filter）', () => {
  const styleWrites = src.match(/\.style\.(\w+)\s*=/g) || [];
  const bad = styleWrites.filter(w => !/\.style\.(transform|transitionDuration|background|color)\s*=/.test(w));
  assert.deepStrictEqual(bad, []);
});

console.log('camera-core-regression: ' + n + ' passed');
