/* ============================================================================
* bot/utterance.js — Bot 2.0 Phase 1：話語事件解析＋懷疑矩陣＋表演意圖
*
* 純規則／關鍵詞，零 LLM 成本。不讀取任何私有查驗、真實角色或第一名真偽。
* 只處理「公開說過的話」：輪流陳詞、公開字幕、局內討論留言。
*
* 匯出（GD.Utterance）：
* parse(text, opts) 單則公開發言 → UtteranceEvent | null
* parseMany(items) 多則發言 → { events, retractions, echoPairs}
* voteAlignment(rounds) 各輪票單 → 玩家兩兩同票次數
* buildSuspicionMatrix(input) 懷疑矩陣 { matrix, why, consensus}
* chooseIntent(input) 表演意圖 { intent, targetId, reason}
* intentDelay(intent, baseMs, map) 依意圖浮動的發言延遲
* suspicionBrief(suspicion, room) 懷疑矩陣的短版文字摘要（供台詞提示詞使用）
*
* 檔案結構（雙環境相容：Browser + Node.js），與 js/bot/mind.js、strategy.js 相同寫法。
* 注意：本檔不使用全形方括號字面值，獸首括號以 \u3010 / \u3011 跳脫字元比對。
* ========================================================================== */
(function (root) {
'use strict';
var GD = root.GD || (root.GD = {});

var ZODIAC = (GD.ZODIAC && GD.ZODIAC.slice()) || ['鼠', '牛', '虎', '兔', '龍', '蛇', '馬', '羊', '猴', '雞', '狗', '豬'];
var INTENTS = ['坦白', '裝傻', '栽贓', '帶風向', '自保', '掩護'];
var HEDGE_WORDS = ['可能', '或許', '大概', '不確定', '不太確定', '我再想想', '不知道', '應該', '好像', '感覺', '也許', '說不定', '有點', '暫時'];
var RETRACT_WORDS = ['改口', '我說錯了', '說錯了', '更正', '啊不是', '收回', '我收回', '之前說錯', '講錯了', '我講錯', '撤回'];
var ACCUSE_WORDS = ['是壞人', '是老朝奉', '就是他', '就是你', '抓他', '投他', '內鬼', '一定是壞', '肯定是壞'];
var DEFEND_WORDS = ['不是他', '不是壞人', '他是好人', '別投他', '不要投他', '我相信他', '幫他說話', '他沒問題', '他是真的好人', '別懷疑他'];
var CALL_WORDS = ['號召', '集火', '大家投', '一起投', '跟我投', '把票投', '投向'];
var ECHO_WORDS = ['我也覺得', '同意', '＋1', '+1', '說得對', '跟票', '我跟', '沒錯', '就是這樣'];
var LB = '\u3010'; var RB = '\u3011';

function clamp(n, lo, hi) {
var v = Number(n);
if (!Number.isFinite(v)) return lo;
return Math.max(lo, Math.min(hi, v));
}

function findBeast(text) {
if (!text) return null;
var i, name;
for (i = 0; i < ZODIAC.length; i += 1) {
name = ZODIAC[i];
if (text.indexOf(LB + name + RB) >= 0) return name;
}
for (i = 0; i < ZODIAC.length; i += 1) {
name = ZODIAC[i];
if (text.indexOf(name) >= 0) return name;
}
return null;
}

// 真偽主張：只認「獸首＋真／假」同時出現的明確說法；含「不是真」「不是假」時反轉。
function findBeastReal(text, beast) {
if (!text ||!beast) return null;
var i = text.indexOf(beast);
if (i < 0) return null;
var window = text.slice(Math.max(0, i - 4), i + 8);
if (/(不是真|不是真品|不真|假的|贗品|是假|判假|假貨)/.test(window)) return false;
if (/(是真|真品|真的|真貨|判真)/.test(window)) return true;
if (/(贗品|假品|是假|假的)/.test(text.slice(i, i + 8))) return false;
if (/(真品|是真|真的)/.test(text.slice(i, i + 8))) return true;
return null;
}

function findTargetId(text, players) {
if (!text ||!Array.isArray(players)) return null;
var i, p;
for (i = 0; i < players.length; i += 1) {
p = players[i];
if (p && p.name && String(text).indexOf(String(p.name)) >= 0) return String(p.id);
}
// 顏色稱呼（例如「藍色」）：以座位顏色對照玩家。
var colors = (GD.SEAL_COLORS || []).map(function (c) { return { short: c.short, id: c.id};});
for (i = 0; i < colors.length; i += 1) {
if (String(text).indexOf(colors[i].short + '色') >= 0) {
for (var j = 0; j < players.length; j += 1) {
p = players[j];
if (p && String(p.colorId) === String(colors[i].id)) return String(p.id);
}
}
}
return null;
}

function hedgeScore(text) {
if (!text) return 0;
var count = 0;
for (var i = 0; i < HEDGE_WORDS.length; i += 1) {
if (String(text).indexOf(HEDGE_WORDS[i]) >= 0) count += 1;
}
var score = clamp(count * 0.2, 0, 0.8);
if (/[？?]/.test(String(text))) score = clamp(score + 0.15, 0, 1);
return Math.round(score * 100) / 100;
}

function hasAny(text, words) {
for (var i = 0; i < words.length; i += 1) {
if (String(text).indexOf(words[i]) >= 0) return true;
}
return false;
}

/* 單則公開發言 → 話語事件；沒有任何可辨識訊號時回 null（雜訊不進大腦）。 */
function parse(text, opts) {
var raw = String(text || '').trim();
if (!raw || raw.length < 2) return null;
var o = opts || {};
var players = Array.isArray(o.players)? o.players: [];
var beast = findBeast(raw);
var real = findBeastReal(raw, beast);
var hedge = hedgeScore(raw);
var targetId = findTargetId(raw, players);
var kind = null;
if (hasAny(raw, RETRACT_WORDS)) kind = 'retract';
else if (hasAny(raw, ACCUSE_WORDS) && targetId && !hasAny(raw, DEFEND_WORDS)) kind = 'accuse';
else if (hasAny(raw, DEFEND_WORDS) && targetId) kind = 'defend';
else if (hasAny(raw, CALL_WORDS)) kind = 'call';
else if (/[？?]/.test(raw) && /(為什麼|是不是|你解釋|真的嗎|假的嗎|誰|哪個|哪位)/.test(raw)) kind = 'question';
else if (hasAny(raw, ECHO_WORDS)) kind = 'echo';
else if (beast && real!== null) kind = 'claim';
else if (hedge >= 0.4) kind = 'hedge';
else if (/[？?]/.test(raw)) kind = 'question';
if (!kind) return null;
return {
speakerId: o.speakerId!= null? String(o.speakerId): null,
round: Number.isInteger(o.round)? o.round: null,
at: Number(o.at) || Date.now(),
kind: kind, targetId: targetId, beast: beast, real: real, hedge: hedge,
text: raw.slice(0, 120)
};
}

/* 多則發言：除逐則解析外，另偵測「同一玩家對同一獸首正反主張都出現過」的改口，
* 以及「附和」配對（A 在 B 發言後說同意／跟票，且提到 B）。 */
function parseMany(items) {
var list = Array.isArray(items)? items: [];
var events = [];
var lastClaim = new Map(); // speakerId|beast → real
var retractions = [];
var echoPairs = [];
var prevEvent = null;
for (var k = 0; k < list.length; k += 1) {
var item = list[k];
var ev = parse(item && item.text, {
speakerId: item && item.playerId!= null? item.playerId: (item && item.speakerId),
round: item && item.round,
at: item && (item.createdAt || item.at),
players: item && item.players
});
if (!ev) continue;
if (ev.beast && ev.real!== null && ev.speakerId) {
var key = ev.speakerId + '|' + ev.beast;
if (lastClaim.has(key) && lastClaim.get(key)!== ev.real) {
retractions.push({ speakerId: ev.speakerId, beast: ev.beast, fromReal: lastClaim.get(key), toReal: ev.real, round: ev.round, at: ev.at});
ev = Object.assign({}, ev, { kind: 'retract'});
lastClaim.set(key, ev.real);
events.push(ev);
prevEvent = ev;
continue;
}
lastClaim.set(key, ev.real);
}
if (ev.kind === 'echo' && prevEvent && prevEvent.speakerId && ev.speakerId && prevEvent.speakerId!== ev.speakerId) {
echoPairs.push({ fromId: ev.speakerId, toId: prevEvent.speakerId, round: ev.round});
}
events.push(ev);
prevEvent = ev;
}
return { events: events, retractions: retractions, echoPairs: echoPairs};
}

/* 各輪票單 → 兩兩同票統計：同一輪把最多籌碼投在同一尊的玩家視為同票。
* rounds: [{ votes: { playerId: { beast: chips}}}]；形狀不符時回空結果，絕不丟例外。 */
function voteAlignment(rounds) {
var pairs = {};
try {
(Array.isArray(rounds)? rounds: []).forEach(function (rd) {
var votes = (rd && rd.votes) || {};
var top = {};
Object.entries(votes).forEach(function (entry) {
var pid = entry[0];
var ballot = entry[1] || {};
var best = null, bestN = 0;
Object.entries(ballot).forEach(function (b) {
if (Number(b[1]) > bestN) { best = String(b[0]); bestN = Number(b[1]);}
});
if (best) top[String(pid)] = best;
});
var ids = Object.keys(top);
for (var i = 0; i < ids.length; i += 1) {
for (var j = i + 1; j < ids.length; j += 1) {
var key = [ids[i], ids[j]].sort().join('|');
if (!pairs[key]) pairs[key] = { a: ids[i], b: ids[j], together: 0, total: 0};
pairs[key].total += 1;
if (top[ids[i]] === top[ids[j]]) pairs[key].together += 1;
}
}
});
} catch (e) { /* 票單形狀異常時回空結果，不影響主流程 */}
var frequent = Object.values(pairs)
.filter(function (p) { return p.together >= 2 && p.total > 0 && p.together / p.total >= 0.6;})
.sort(function (a, b) { return b.together - a.together;});
return { pairs: pairs, frequent: frequent};
}

/* 懷疑矩陣：matrix[懷疑者][被懷疑者] 0..100；why["A>B"] 只留最新一條理由；
* consensus：被最多人懷疑的前兩名。證據來源只限公開發言、公開票單與已開出的第 2 名。
* 更新規則（設計文件 §2）：主張衝突 +8、言行不一 +12、被兩人以上獨立指控 +10、
* 改口 -5（只降分、不歸零：有分時最低保留 1 分）、每輪衰減 15%。 */
function buildSuspicionMatrix(input) {
var inp = input || {};
var players = (Array.isArray(inp.players)? inp.players: []).filter(function (p) { return p && p.id;}).map(function (p) { return String(p.id);});
var round = Number.isInteger(inp.round)? inp.round: 0; // 0-based 當輪
var matrix = {};
var why = {};
players.forEach(function (a) {
matrix[a] = {};
players.forEach(function (b) { if (a!== b) matrix[a][b] = 0;});
});
function add(from, to, delta, reason, evidenceRound) {
if (!matrix[from] || matrix[from][to] === undefined || from === to) return;
var age = Math.max(0, round - (Number.isInteger(evidenceRound)? evidenceRound: round));
var weighted = delta * Math.pow(0.85, age);
matrix[from][to] = clamp(matrix[from][to] + weighted, 0, 100);
if (reason) why[from + '>' + to] = reason;
}
function retractFrom(from, to, evidenceRound) {
if (!matrix[from] || matrix[from][to] === undefined || from === to) return;
var age = Math.max(0, round - (Number.isInteger(evidenceRound)? evidenceRound: round));
var weighted = 5 * Math.pow(0.85, age);
var cur = matrix[from][to];
if (cur > 0) matrix[from][to] = Math.max(1, cur - weighted);
}

// 1) 主張衝突：同一獸首正反主張的雙方互相 +8（longitudinal.oneOfConflicts）。
var conflicts = 0;
var longitudinal = inp.longitudinal || null;
if (longitudinal && Array.isArray(longitudinal.oneOfConflicts)) {
longitudinal.oneOfConflicts.forEach(function (g) {
var ids = (g.candidateIds || []).map(String);
conflicts += ids.length;
for (var i = 0; i < ids.length; i += 1) {
for (var j = 0; j < ids.length; j += 1) {
if (i!== j) add(ids[i], ids[j], 8, '第' + (Number(g.round) || '?') + '輪對' + g.beast + '主張相反', (Number(g.round) || 1) - 1);
}
}
});
}

// 2) 言行不一：longitudinal.byPlayer 的 speechVoteMismatches，每次 +12（全桌對其人）。
if (longitudinal && longitudinal.byPlayer) {
Object.entries(longitudinal.byPlayer).forEach(function (entry) {
var pid = String(entry[0]);
var hist = entry[1] || {};
var list = hist.speechVoteMismatches || [];
list.forEach(function (m) {
players.forEach(function (other) {
if (other!== pid) add(other, pid, 12, '第' + (Number(m.round) || '?') + '輪喊票與實際票單不一致', (Number(m.round) || 1) - 1);
});
});
});
}

// 3) 獨立指控：同一目標被 2 名以上不同玩家指控，每位指控者 +10。
var accusersByTarget = {};
(Array.isArray(inp.accusations)? inp.accusations: []).forEach(function (acc) {
var target = acc && acc.targetId!= null? String(acc.targetId): null;
var from = acc && acc.speakerId!= null? String(acc.speakerId): null;
if (!target ||!from || from === target) return;
if (!accusersByTarget[target]) accusersByTarget[target] = new Map();
accusersByTarget[target].set(from, acc);
});
Object.entries(accusersByTarget).forEach(function (entry) {
var target = entry[0];
var byAccuser = entry[1];
if (byAccuser.size < 2) return;
byAccuser.forEach(function (acc) {
add(String(acc.speakerId), target, 10, '第' + (Number(acc.round) || '?') + '輪被多人獨立指控', Number.isInteger(acc.round)? acc.round: round);
});
});

// 4) 改口：說話者被全桌 -5（有分才降，最低保留 1 分，不歸零）。
(Array.isArray(inp.retractions)? inp.retractions: []).forEach(function (r) {
players.forEach(function (other) {
if (other!== String(r.speakerId)) retractFrom(other, String(r.speakerId), Number.isInteger(r.round)? r.round: round);
});
});

// 共識：被最多人懷疑的前兩名（以全桌懷疑分總和排序）。
var totals = players.map(function (id) {
var total = 0;
players.forEach(function (other) { if (other!== id) total += matrix[other][id] || 0;});
return { id: id, total: total};
}).sort(function (a, b) { return b.total - a.total;});
var consensus = totals.filter(function (t) { return t.total > 0;}).slice(0, 2).map(function (t) { return t.id;});
return { matrix: matrix, why: why, consensus: consensus, totals: totals, conflicts: conflicts};
}

/* 表演意圖選擇（規則式，不用 LLM）。意圖與真實信念分離：懷疑矩陣是 Bot 真的怎麼想，
* 意圖是 Bot 決定讓別人以為它怎麼想。選擇順序即優先順序。 */
function chooseIntent(input) {
var inp = input || {};
var isGood = inp.isGood === true;
var partnerId = inp.partnerId!= null? String(inp.partnerId): null;
var consensus = Array.isArray(inp.consensus)? inp.consensus.map(String): [];
var accusedMe = inp.accusedMe === true || (Array.isArray(inp.accusedBy) && inp.accusedBy.length > 0);
var topEvilScore = Number(inp.topEvilScore) || 0;
var hasExistingSuspicion = inp.hasExistingSuspicion === true || consensus.length > 0;
if (accusedMe) return { intent: '自保', targetId: null, reason: '本輪被點名：先解釋自己的票型／改口，不反咬'};
if (!isGood && partnerId && consensus.indexOf(partnerId) >= 0) {
return { intent: '掩護', targetId: partnerId, reason: '隊友在全桌懷疑共識前二：輕輕帶開話題'};
}
if (isGood && topEvilScore >= 60) {
return { intent: '坦白', targetId: inp.topSuspectId!= null? String(inp.topSuspectId): null, reason: '好人且證據強：講出查驗，號召跟票'};
}
if (!isGood && hasExistingSuspicion) {
return { intent: '帶風向', targetId: consensus[0] || null, reason: '桌上已有現成懷疑：附和並推成共識'};
}
if (!isGood && inp.needsNewTarget === true) {
return { intent: '栽贓', targetId: inp.frameTargetId!= null? String(inp.frameTargetId): null, reason: '壞人且需要新目標：把嫌疑引向指定好人'};
}
return { intent: '裝傻', targetId: null, reason: '資訊不足或想躲：只講觀察，不點名'};
}

/* 依意圖浮動的發言延遲（毫秒）。map 來自 GD.CONFIG.BOT_INTENT_DELAY_MS；缺省回 baseMs。 */
function intentDelay(intent, baseMs, map) {
var base = Number(baseMs) || 0;
var table = map && typeof map === 'object'? map: {};
var v = Number(table[intent]);
return Number.isFinite(v) && v >= 0? v: base;
}

/* 懷疑矩陣短版摘要：供台詞提示詞使用，只列共識前兩名與最高分的兩條理由。 */
function suspicionBrief(suspicion, room) {
if (!suspicion ||!Array.isArray(suspicion.consensus) ||!suspicion.consensus.length) return '';
var players = (room && Array.isArray(room.players))? room.players: [];
function nameOf(id) {
for (var i = 0; i < players.length; i += 1) {
if (String(players[i].id) === String(id)) return players[i].name || String(id);
}
return String(id);
}
var lines = suspicion.consensus.map(function (id) {
var total = null;
(suspicion.totals || []).forEach(function (t) { if (String(t.id) === String(id)) total = t;});
return '全桌目前最懷疑 ' + nameOf(id) + '（懷疑分合計 ' + (total? Math.round(total.total): '?') + '）';
});
var whys = Object.entries(suspicion.why || {}).slice(-2).map(function (e) { return e[0] + '：' + e[1];});
return lines.concat(whys).join('；');
}

var Utterance = {
INTENTS: INTENTS, parse: parse, parseMany: parseMany, voteAlignment: voteAlignment,
buildSuspicionMatrix: buildSuspicionMatrix, chooseIntent: chooseIntent,
intentDelay: intentDelay, suspicionBrief: suspicionBrief
};

GD.Utterance = Utterance;
if (typeof module!== 'undefined' && module.exports) module.exports = Utterance;
})(typeof window!== 'undefined'? window: global);
