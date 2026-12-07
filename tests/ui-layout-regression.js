/* v10.11.37 座位標籤超出廳（≤520px）靜態回歸：不連網、不讀隱藏欄位。
 * 瀏覽器端的實際量測見 tools/seatparts.py（強制每個座位輪流當首家／尾家，含最壞內容量）；這支只守住「宣告有效、補償還在」。 */
'use strict';
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const rd = f => fs.readFileSync(path.join(root, f), 'utf8');
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } };

const css = rd('css/style.css'), board = rd('js/ui/board.js');
const at = css.indexOf('v10.11.37 座位標籤超出廳');
const from = at < 0 ? -1 : css.lastIndexOf('/*', at);
const next = from < 0 ? -1 : css.indexOf('/* =====', at);
const raw = from < 0 ? '' : css.slice(from, next < 0 ? css.length : next);
const block = raw.replace(/\/\*[\s\S]*?\*\//g, '');            // 去掉註解，只檢查實際宣告
const INVALID_FONT = /font\s*:\s*[^;}]*[^\s;:}]\s+inherit\b/g;    // font 簡寫裡接在字級／行高後面的 inherit（放在字體位置）：整行無效；單獨的 font:inherit 是有效的

ok(raw.length > 200, 'style.css 有 v10.11.37 座位標籤區塊');
ok(/@media \(max-width:520px\)\{/.test(block), '只在 ≤520px 生效（>520px 不動）');
ok(/#oval\.hall-wrap \.seat \.mark,#oval\.hall-wrap \.seat \.role\{font-size:11px;font-weight:900;line-height:1\.4;padding:0 3px\}/.test(block), '.mark／.role 用有效的 longhand（11px／900／行高 1.4／左右 3px）');
ok(/#oval\.hall-wrap \.seat \.done\{right:-2px;bottom:-4px\}/.test(block), '✓ 徽章往內縮');
ok(/\.seat\.win \.mark\{top:-7px\}/.test(block) && /\.seat\.win \.role\{bottom:-9px\}/.test(block), '贏家光暈（padding:6px）不把標籤推出廳：.seat.win 補回 6px');
ok(block.length > 0 && !INVALID_FONT.test(block), '新區塊沒有無效的 font 簡寫（font 簡寫裡不能放未加引號的 inherit）');
ok(!/(fetch\(|XMLHttpRequest|setInterval|onSnapshot|firestore|https?:\/\/|@import)/i.test(block), '新區塊沒有網路或輪詢字樣');
ok((board.match(/\$\{isWinner \? ' win' : ''\}/g) || []).length === 1, 'board.js：贏家座位多一個 .win class（行內樣式與邏輯不動）');
ok((board.match(/padding:6px;border-radius:16px;/g) || []).length >= 2, 'board.js：贏家光暈仍是 padding:6px（.seat.win 的 6px 補償以此為前提）');
ok(rd('VERSION.txt').trim() === JSON.parse(rd('package.json')).version, 'VERSION.txt 與 package.json 版號一致');
// v10.11.38 第 2 階段（由 Claude 依 Opus CHANGELOG 重做的靜態回歸）
const cssNoCmt = css.replace(/\/\*[\s\S]*?\*\//g, '');
ok(!INVALID_FONT.test(cssNoCmt), 'style.css 全檔沒有無效的 font 簡寫');
const rootBlk = (cssNoCmt.match(/:root\s*\{[^}]*\}/) || [''])[0];
['--paper-hi','--paper','--paper-lo','--edge','--ink','--ink-2','--ink-3','--red','--jade','--gold','--gold-hi','--night'].forEach(v => ok(new RegExp(v + '\\s*:').test(rootBlk), '舊色票別名不動：' + v));
ok(/--mute\s*:\s*var\(--ink-3\)/.test(rootBlk), '--mute 已定義且等於 --ink-3（與 .mute 同色）');
const ms = (rootBlk.match(/--ms\s*:\s*(\d+)ms/) || [])[1];
const speechSrc = rd('js/ui/speech.js');
ok(ms && new RegExp('\\},\\s*' + ms + '\\)').test(speechSrc), '--ms 等於 speech.js 延遲送出計時器（' + ms + 'ms）');
ok(/animation:\s*fill var\(--ms,\s*2500ms\)/.test(cssNoCmt), '.sendbar 進度條備援值與計時器一致');
const used = new Set([...cssNoCmt.matchAll(/var\((--[\w-]+)(,[^)]*)?\)/g)].filter(m => !m[2]).map(m => m[1]));
const defined = new Set([...cssNoCmt.matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1]));
const undef = [...used].filter(v => !defined.has(v));
ok(undef.length === 0, '沒有「使用卻無人定義也沒有備援值」的 var()' + (undef.length ? '：' + undef.join(',') : ''));
ok(/header\.top \.btn,\s*header\.top \.logo\s*\{[^}]*min-width:\s*var\(--tap\)[^}]*min-height:\s*var\(--tap\)/.test(cssNoCmt) && /--tap\s*:\s*44px/.test(rootBlk), '頂欄按鈕與 logo 最小 44×44');
const outside = (css.slice(0, Math.max(from, 0)) + (next < 0 ? '' : css.slice(next))).replace(/\/\*[\s\S]*?\*\//g, '');
console.log('  · （記錄，不計入通過數）新區塊以外仍有 ' + (outside.match(INVALID_FONT) || []).length + ' 處無效的 font 簡寫，留待基礎元件重寫');

console.log(`ui-layout-regression: ${pass} passed${fail ? ', ' + fail + ' FAILED' : ''}`);
if (fail) process.exit(1);
