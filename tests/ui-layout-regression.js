/* v10.11.37 座位標籤超出廳（≤520px）＋ v10.11.38 色票別名／無效宣告清零／--mute／--ms／頂欄點擊區 的靜態回歸：不連網、不讀隱藏欄位。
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
// ---- v10.11.38：色票別名、無效宣告清零、--mute／--ms、頂欄點擊區 ----
const cssNC = css.replace(/\/\*[\s\S]*?\*\//g, '');
ok((cssNC.match(/font\s*:\s*[^;}]*[^\s;:}]\s+inherit\b/g) || []).length === 0, 'v10.11.38：style.css 全檔沒有無效的 font 簡寫（原 11 處已刪除）');
const rootBlock = (cssNC.match(/:root\s*\{([^}]*)\}/) || [, ''])[1];
const rootVar = n => { const m = rootBlock.match(new RegExp('--' + n + '\\s*:\\s*([^;]+);')); return m ? m[1].trim() : null; };
const LEGACY = { 'paper-hi': '#f4ead8', 'paper': '#e6d6b8', 'paper-lo': '#cbb389', 'edge': '#8c6d46', 'ink': '#1e1610', 'ink-2': '#3d2b1f',
  'ink-3': '#6b5340', 'red': '#b91c1c', 'jade': '#15803d', 'gold': '#b58328', 'gold-hi': '#f5d08a', 'night': '#231810' };
ok(Object.keys(LEGACY).every(k => rootVar(k) === LEGACY[k]), 'v10.11.38：舊色票別名 12 個（--paper-hi … --night）名稱與數值都沒動');
ok(rootVar('mute') === 'var(--ink-3)' && /\.mute\s*\{\s*color:\s*var\(--ink-3\)/.test(cssNC), 'v10.11.38：--mute 已定義，且與 .mute 同色（--ink-3）');
const msCss = (rootVar('ms') || '').match(/^(\d+)ms$/);
const msJs = rd('js/ui/speech.js').match(/sendTimer = setTimeout\(\(\) => \{\s*executeSendSpeech\(\);\s*\}, (\d+)\)/);
ok(!!(msCss && msJs) && Number(msCss[1]) === Number(msJs[1]), 'v10.11.38：--ms（' + (msCss ? msCss[1] : '未定義') + 'ms）等於 speech.js 延遲送出計時器（' + (msJs ? msJs[1] : '找不到') + 'ms）');
const definedVars = new Set((cssNC.match(/--[a-z0-9-]+(?=\s*:)/gi) || []).map(x => x.toLowerCase()));
const jsSet = new Set();
for (const f of ['camera', 'board', 'home', 'hall-scene', 'beast-head', 'seat-figure', 'speech', 'gameover', 'console', 'ui', 'art']) {
  const tx = rd('js/ui/' + f + '.js');
  for (const m of tx.matchAll(/setProperty\(\s*['"](--[a-z0-9-]+)['"]/gi)) jsSet.add(m[1].toLowerCase());
  for (const m of tx.matchAll(/style=\\?"[^"]*?(--[a-z0-9-]+)\s*:/gi)) jsSet.add(m[1].toLowerCase());
}
const usedBare = [...new Set((cssNC.match(/var\(\s*--[a-z0-9-]+\s*\)/gi) || []).map(x => x.replace(/var\(\s*|\s*\)/g, '').toLowerCase()))];
const undef = usedBare.filter(n => !definedVars.has(n) && !jsSet.has(n));
ok(undef.length === 0, 'v10.11.38：沒有「用了卻沒人定義、也沒有備援值」的 var()' + (undef.length ? '：' + undef.join('、') : '（掃描 ' + usedBare.length + ' 個）'));
ok(/:root\s*\{[^}]*--tap:\s*44px/.test(cssNC) && cssNC.includes('header.top .btn,header.top .logo{min-width:var(--tap);min-height:var(--tap);box-sizing:border-box}'), 'v10.11.38：頂欄 .btn／.logo 最小 44×44（--tap）');
ok(/@media \(max-width:820px\),\(pointer:coarse\)\s*\{\s*button,\.btn,summary,\[role="tab"\],\[data-act\]:not\(\.seat\)\{min-width:44px;min-height:44px;box-sizing:border-box\}/.test(cssNC), 'v10.11.38：v10.11.35 的 ≤820px／觸控 44px 規則沒動');

console.log(`ui-layout-regression: ${pass} passed${fail ? ', ' + fail + ' FAILED' : ''}`);
if (fail) process.exit(1);
