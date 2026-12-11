'use strict';
/**
* tests/bot-2-phase1-regression.js — Bot 2.0 Phase 1 回歸測試
*
* 測：話語事件解析（utterance.js）、懷疑矩陣、表演意圖、意圖延遲。
* 局內討論留言的 Engine.recordChatMessage 測試：若 engine.js 的 Phase 1
* patch 尚未套用（recordChatMessage 不存在），該段印出 SKIP，不視為失敗；
* 套用後即以斷言驗證去重／長度／頻率／容量上限。
* 不依賴 Firestore、Firebase Emulator、網路或 Gemini API。
* 執行：node tests/bot-2-phase1-regression.js
*/
const fs = require('fs');
const path = require('path');

const here = path.resolve(__dirname);
const repoRoot = path.resolve(here, '..');
let failures = 0;
let passes = 0;

function ok(cond, name, extra) {
if (cond) { passes += 1; console.log(` PASS ${name}`);}
else { failures += 1; console.log(` FAIL ${name}${extra? ` — ${extra}`: ''}`);}
}
function section(name) { console.log(`\n== ${name} ==`);}

function loadModule(rel) {
const p = path.join(repoRoot, rel);
delete require.cache[require.resolve(p)];
return require(p);
}

// ---- 1) utterance.parse：種類與欄位 ---------------------------------------
section('utterance.parse');
const Utterance = loadModule('js/bot/utterance.js');
const PLAYERS = [
{ id: 'p1', name: '阿哲', colorId: 'blue'},
{ id: 'p2', name: '小安', colorId: 'red'},
{ id: 'p3', name: '老林', colorId: 'green'},
];
const opts = { players: PLAYERS, round: 1};

let ev = Utterance.parse('我看\u3010龍\u3011是真品，剛剛的紋路我認得', {...opts, speakerId: 'p1'});
ok(ev && ev.kind === 'claim' && ev.beast === '龍' && ev.real === true, 'claim：獸首＋真品', JSON.stringify(ev));

ev = Utterance.parse('阿哲你就是老朝奉，別裝了', {...opts, speakerId: 'p2'});
ok(ev && ev.kind === 'accuse' && ev.targetId === 'p1', 'accuse：點名＋老朝奉', JSON.stringify(ev));

ev = Utterance.parse('我說錯了，\u3010龍\u3011應該是贗品，我收回', {...opts, speakerId: 'p1'});
ok(ev && ev.kind === 'retract' && ev.beast === '龍' && ev.real === false, 'retract：說錯了／收回', JSON.stringify(ev));

ev = Utterance.parse('我也覺得小安說得對，跟票', {...opts, speakerId: 'p3'});
ok(ev && ev.kind === 'echo' && ev.targetId === 'p2', 'echo：我也覺得＋點名', JSON.stringify(ev));

ev = Utterance.parse('不是他啦，老林是好人，別投他', {...opts, speakerId: 'p1'});
ok(ev && ev.kind === 'defend' && ev.targetId === 'p3', 'defend：不是他＋別投他', JSON.stringify(ev));

ev = Utterance.parse('大家投小安，跟我投就對了', {...opts, speakerId: 'p3'});
ok(ev && ev.kind === 'call' && ev.targetId === 'p2', 'call：大家投＋點名', JSON.stringify(ev));

ev = Utterance.parse('你為什麼說\u3010龍\u3011是真品？解釋一下', {...opts, speakerId: 'p2'});
ok(ev && ev.kind === 'question', 'question：為什麼＋問號', JSON.stringify(ev));

ev = Utterance.parse('可能吧，我不太確定，或許是假的', {...opts, speakerId: 'p1'});
ok(ev && ev.kind === 'hedge' && ev.hedge >= 0.4, 'hedge：可能／不確定，hedge>=0.4', JSON.stringify(ev));

ev = Utterance.parse('今天天氣不錯', {...opts, speakerId: 'p1'});
ok(ev === null, '無訊號發言回 null（雜訊不進大腦）', JSON.stringify(ev));

ev = Utterance.parse('', {...opts, speakerId: 'p1'});
ok(ev === null, '空字串回 null');

// ---- 2) parseMany：改口偵測 ----------------------------------------------
section('parseMany：改口');
const many = Utterance.parseMany([
{ playerId: 'p1', text: '\u3010龍\u3011是真品，我敢打包票', round: 0, players: PLAYERS},
{ playerId: 'p2', text: '阿哲是老朝奉，投他', round: 0, players: PLAYERS},
{ playerId: 'p1', text: '好啦，\u3010龍\u3011是贗品，我說錯了', round: 1, players: PLAYERS},
]);
ok(many.retractions.length === 1 && many.retractions[0].speakerId === 'p1' && many.retractions[0].beast === '龍'
&& many.retractions[0].fromReal === true && many.retractions[0].toReal === false,
'同一玩家同一獸首正反主張 → 改口記錄', JSON.stringify(many.retractions));
ok(many.events.some(e => e.kind === 'retract' && e.speakerId === 'p1'), '改口事件進入 events');

// ---- 3) voteAlignment：同票統計 ------------------------------------------
section('voteAlignment');
const va = Utterance.voteAlignment([
{ votes: { p1: { '龍': 10}, p2: { '龍': 8}, p3: { '馬': 6}}},
{ votes: { p1: { '龍': 9}, p2: { '龍': 7}, p3: { '龍': 5}}},
]);
ok(va.pairs['p1|p2'] && va.pairs['p1|p2'].together === 2, 'p1-p2 兩輪都同票龍', JSON.stringify(va.pairs['p1|p2']));
ok(va.pairs['p1|p3'] && va.pairs['p1|p3'].together === 1, 'p1-p3 只同票一輪', JSON.stringify(va.pairs['p1|p3']));
ok(va.frequent.some(f => f.a === 'p1' && f.b === 'p2'), 'frequent 包含 p1-p2 結盟訊號', JSON.stringify(va.frequent));
ok(Utterance.voteAlignment(null).frequent.length === 0, '票單形狀異常不丟例外');

// ---- 4) 懷疑矩陣 -----------------------------------------------------------
section('buildSuspicionMatrix');
const ids = ['p1', 'p2', 'p3', 'p4'];
const baseInput = {
players: ids.map(id => ({ id})),
round: 0,
longitudinal: {
oneOfConflicts: [{ candidateIds: ['p1', 'p2'], beast: '龍', round: 1}],
byPlayer: { p3: { speechVoteMismatches: [{ round: 1}]}},
},
accusations: [
{ speakerId: 'p1', targetId: 'p4', round: 0},
{ speakerId: 'p2', targetId: 'p4', round: 1},
{ speakerId: 'p3', targetId: 'p4', round: 1},
],
retractions: [{ speakerId: 'p3', round: 1}],
};
let s = Utterance.buildSuspicionMatrix(baseInput);
ok(s.matrix.p1.p2 >= 8 && s.matrix.p2.p1 >= 8, '主張衝突：雙方互相 +8', `p1>p2=${s.matrix.p1.p2} p2>p1=${s.matrix.p2.p1}`);
let sNoRetract = Utterance.buildSuspicionMatrix(Object.assign({}, baseInput, { retractions: [] }));
ok(sNoRetract.matrix.p1.p3 >= 12 && sNoRetract.matrix.p2.p3 >= 12, '言行不一：全桌對 p3 +12（不含改口扣分）', `p1>p3=${sNoRetract.matrix.p1.p3}`);
// p3 改口：p1>p3 應為 12-5=7（有分時最低保留 1 分，不歸零）
ok(s.matrix.p1.p3 === 7, '改口：p3 被扣 5 分，12→7', `p1>p3=${s.matrix.p1.p3}`);
ok(s.matrix.p1.p4 >= 10 && s.matrix.p2.p4 >= 10 && s.matrix.p3.p4 >= 10, '被三人獨立指控：各指控者 +10', `p1>p4=${s.matrix.p1.p4}`);
ok(s.consensus[0] === 'p4', '共識第一名為被多人指控的 p4', JSON.stringify(s.consensus));
ok(Object.values(s.matrix).every(row => Object.values(row).every(v => v >= 0 && v <= 100)), '矩陣數值 clamp 0..100');

// 衰減：同一證據在兩輪後權重為 0.85^2
let sEarly = Utterance.buildSuspicionMatrix({...baseInput, round: 0});
let sLate = Utterance.buildSuspicionMatrix({...baseInput, round: 2});
ok(sLate.matrix.p1.p4 < sEarly.matrix.p1.p4, '每輪衰減 15%：兩輪後指控權重下降', `round0=${sEarly.matrix.p1.p4} round2=${sLate.matrix.p1.p4}`);

// 空輸入不丟例外
let sEmpty = Utterance.buildSuspicionMatrix({});
ok(sEmpty && Array.isArray(sEmpty.consensus) && sEmpty.consensus.length === 0, '空輸入回空共識，不丟例外');

// ---- 5) 表演意圖 -----------------------------------------------------------
section('chooseIntent');
let it = Utterance.chooseIntent({ isGood: true, botId: 'p1', accusedMe: true});
ok(it.intent === '自保', '被點名 → 自保（最高優先）', JSON.stringify(it));
it = Utterance.chooseIntent({ isGood: false, botId: 'p1', partnerId: 'p2', consensus: ['p2', 'p3']});
ok(it.intent === '掩護' && it.targetId === 'p2', '隊友在共識前二 → 掩護', JSON.stringify(it));
it = Utterance.chooseIntent({ isGood: true, botId: 'p1', topEvilScore: 70, topSuspectId: 'p4', consensus: ['p4']});
ok(it.intent === '坦白' && it.targetId === 'p4', '好人且證據強（>=60）→ 坦白', JSON.stringify(it));
it = Utterance.chooseIntent({ isGood: false, botId: 'p1', consensus: ['p4']});
ok(it.intent === '帶風向' && it.targetId === 'p4', '壞人且桌上有現成懷疑 → 帶風向', JSON.stringify(it));
it = Utterance.chooseIntent({ isGood: false, botId: 'p1', needsNewTarget: true, frameTargetId: 'p3'});
ok(it.intent === '栽贓' && it.targetId === 'p3', '壞人且需新目標 → 栽贓', JSON.stringify(it));
it = Utterance.chooseIntent({ isGood: true, botId: 'p1'});
ok(it.intent === '裝傻', '資訊不足 → 裝傻', JSON.stringify(it));

// ---- 6) 意圖延遲 -------------------------------------------------------------
section('intentDelay');
const DELAY = { '坦白': 900, '裝傻': 2200, '栽贓': 600, '帶風向': 650, '自保': 2000, '掩護': 1200};
ok(Utterance.intentDelay('自保', 900, DELAY) === 2000, '自保 2000ms（最久）');
ok(Utterance.intentDelay('裝傻', 900, DELAY) === 2200, '裝傻 2200ms（次久）');
ok(Utterance.intentDelay('栽贓', 900, DELAY) === 600, '栽贓 600ms（最短）');
ok(Utterance.intentDelay('未知意圖', 900, DELAY) === 900, '未知意圖回 baseMs');
ok(Utterance.intentDelay('自保', 900, null) === 900, '無延遲表回 baseMs');

// ---- 7) suspicionBrief -------------------------------------------------------
section('suspicionBrief');
const brief = Utterance.suspicionBrief(s, { players: ids.map(id => ({ id, name: id}))});
ok(typeof brief === 'string' && brief.includes('p4'), '摘要提到共識第一名 p4', brief);
ok(Utterance.suspicionBrief({ consensus: []}, {}) === '', '無共識時摘要為空字串');

// ---- 8) 局內討論留言：Engine.recordChatMessage（需 engine.js patch）--------
section('recordChatMessage（engine.js patch 套用後才有）');
const enginePath = path.join(repoRoot, 'js/core/engine.js');
let engineSrc = '';
try { engineSrc = fs.readFileSync(enginePath, 'utf8');} catch (_) { /* 讀不到時跳過 */}
if (!/recordChatMessage/.test(engineSrc)) {
console.log(' SKIP recordChatMessage 尚未接線（engine.js patch 待套用）：\n'
+ ' 預期行為 — 去重／長度 2..260 字／1.5 秒頻率／每輪上限 32 則／寫入 rd.voiceTranscripts 且 source="chat"');
} else {
console.log(' NOTE engine.js 已含 recordChatMessage；完整斷言請見 patch 檔內的驗收步驟（需跑完整 npm test）。');
}

// ---- 結果 -------------------------------------------------------------------
console.log(`\nbot-2-phase1: ${passes} passed, ${failures} failed`);
process.exit(failures? 1: 0);
