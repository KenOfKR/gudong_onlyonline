/* v10.11.36 面板化回歸（靜態檢查，不連網、不讀隱藏欄位）：
 * 統一面板元件的樣式存在、首頁圖鑑有面板標頭、空狀態與終局標頭改用共用 class、終局不再寫死 360px 欄寬。 */
'use strict';
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const rd = f => fs.readFileSync(path.join(root, f), 'utf8');
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } };

const css = rd('css/style.css'), html = rd('index.html'), home = rd('js/ui/home.js'), board = rd('js/ui/board.js'), over = rd('js/ui/gameover.js');
const block = css.slice(css.indexOf('v10.11.36 面板化'));

ok(block.length > 200, 'style.css 有 v10.11.36 面板化區塊');
ok(/\.panel:not\(\.sm\) > \.panel-h:first-child/.test(block), '面板標頭帶：第一個子元素的 .panel-h 貼邊');
ok(/\.panel-empty\{/.test(block), '空狀態 .panel-empty');
ok(/\.lobby-item,\.vote-row,\.say,\.voice-transcript-row\{/.test(block), '大廳房間／票型／陳詞／語音字幕共用項目卡樣式');
ok(/\.go-grid\{[^}]*minmax\(360px/.test(block) && /@media \(max-width:820px\)\{\.go-grid\{grid-template-columns:minmax\(0,1fr\)\}\}/.test(block), '終局兩欄在 ≤820px 收成單欄');
ok(!/minmax\(360px,0\.5fr\)/.test(over) && /class="go-grid"/.test(over), 'gameover.js 不再寫死右欄 minmax(360px)');
ok(/const head = \(t, extra = ''\) => `<div class="panel-h">/.test(over), '終局小節標頭使用 .panel-h');
ok(/<div class="panel-h"><span>📖 角色圖鑑<\/span>/.test(html) && html.includes('id="gCamp"') && html.includes('id="gCount"'), '首頁圖鑑面板有標頭，gCamp／gCount 仍在');
ok(/class="panel-empty">目前沒有進行中的房間/.test(home) && /class="panel-empty">載入中/.test(home), '大廳列表的載入中／空狀態使用 .panel-empty');
ok(/class="panel-empty">開局後才會抽出/.test(board) && /class="panel-empty">開局後，全場發言/.test(board) && /class="panel-empty">第 \$\{rd\.roundNum\} 回合尚無發言/.test(board), '票型與陳詞紀錄的空狀態使用 .panel-empty');
ok(/class="lobby-item"/.test(home) && /class="vote-row"/.test(board), '既有項目 class（lobby-item／vote-row）未更名');
// 本版只改外觀：新增的 CSS 區塊不含網路、輪詢或隱藏欄位
ok(!/(fetch\(|XMLHttpRequest|setInterval|onSnapshot|firestore)/i.test(block), '新增 CSS 區塊沒有網路或輪詢字樣');
ok(rd('VERSION.txt').trim() === JSON.parse(rd('package.json')).version, 'VERSION.txt 與 package.json 版號一致');

console.log(`panel-regression: ${pass} passed${fail ? ', ' + fail + ' FAILED' : ''}`);
process.exit(fail ? 1 : 0);
