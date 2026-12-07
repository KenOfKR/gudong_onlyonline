# CHANGELOG v10.11.38 — 色票別名、基礎元件整理、桌機頂欄 44px（第 2 階段）

只改樣式與樣式變數；不碰規則、網路、Firestore、Worker。座位與牌廳的版面這版沒動。

## 範圍（照你的指示）
保留舊變數別名、補上 `--mute`、確認 `--ms`；順手清掉 `style.css` 裡同類的無效 `font` 簡寫；桌機頂欄小按鈕放大到 44px。
**沒有換色、沒有改色票名稱、沒有把寫死的色碼改成變數**（`style.css` 仍有 138 處十六進位色碼、65 處 `rgb()`／`rgba()`、120 處 `var(--…)` 引用）。「重寫」在這版的意思是補齊缺的變數、清掉無效宣告，不是重做色票。

## 修改
- **色票別名**：`:root` 原有的 12 個變數（`--paper-hi`、`--paper`、`--paper-lo`、`--edge`、`--ink`、`--ink-2`、`--ink-3`、`--red`、`--jade`、`--gold`、`--gold-hi`、`--night`）名稱與數值逐一不動。新增 3 個：`--mute: var(--ink-3)`、`--ms: 2500ms`、`--tap: 44px`。
- **`--mute`**：`.voice-transcript-meta time { color: var(--mute) }` 用了一個沒人定義的變數，語音字幕時間戳一直吃到繼承色（rgb(30, 22, 16)）。現在 `--mute` 等於 `--ink-3`（與 `.mute` 同色，rgb(107, 83, 64)）。
- **`--ms`**：`.sendbar i::after` 寫 `animation: fill var(--ms, 1800ms)`，但全專案沒有任何地方設定 `--ms`，進度條一律跑 1.8 秒；`js/ui/speech.js` 的 `startDelayedSend` 實際是 `setTimeout(…, 2500)`（程式註解也寫「2.5 秒 CSS 動畫」）。現在 `:root` 定義 `--ms: 2500ms`，備援值也改成 `2500ms`。
- **刪除 11 條無效的 `font` 簡寫**（行號為 v10.11.37 的 `css/style.css`）。這些宣告都是 `font: 粗細 大小[/行高] inherit`，`inherit` 放在字型家族的位置，整條宣告會被瀏覽器丟掉，所以一直沒有生效。直接刪除，不改寫成有效寫法，所以畫面不變。右欄是元件實際一直在用的值（桌機 1280×800 實測）。

  | 行 | 選擇器 | 刪掉的宣告 | 實際一直是 |
  |---|---|---|---|
  | 80 | `.input` | `font: 800 15px inherit` | 13.33px／400（輸入框的瀏覽器預設） |
  | 97 | `.logo` | `font: 900 20px inherit` | 14px／500 |
  | 124 | `.beast i` | `font: 700 9px/1.2 inherit` | 10px／500 |
  | 133 | `.seat .role` | `font: 900 9px/1.5 inherit` | 14px／500（≤520px 由 v10.11.37 的區塊蓋成 11px／900） |
  | 134 | `.seat .mark` | `font: 900 9px/1.5 inherit` | 同上 |
  | 138 | `.colors button` | `font: 900 11px inherit` | 14px／500 |
  | 144 | `.chain .node em` | `font: 900 9px/1.4 inherit` | 14px／500 |
  | 152 | `.say.gem::after` | `font: 800 9px/1.6 inherit` | 14px／500 |
  | 155 | `.mic` | `font: 900 18px inherit` | 14px／500 |
  | 208 | `.chain-marker-tool, .chain-marker-cancel` | `font:900 14px/1.2 inherit` | 14px／500（`-cancel` 另有 `font-size:10px`；≤520px 的 `-tool` 另有 15px） |
  | 214 | `.chain-personal-mark` | `font:900 12px/1.2 inherit` | 14px／500 |

  你原先說「約 10 處」，用 Chromium 的 `CSS.supports` 逐條掃出來是 11 處。其餘 3 條 `font` 簡寫（`body`、`button`、`.lobby-item .code`）都有效，沒動。
- **桌機頂欄 44px**：檔尾新增 `header.top .btn, header.top .logo { min-width: var(--tap); min-height: var(--tap); box-sizing: border-box }`，所有寬度生效。≥821px 原本有 5 個頂欄控制項低於 44px（按鈕高 28.39px、logo 38×38），現在 0 個（Google 登入 93.05×44、設定 44×44、語音播報 44×44、回大廳 60.02×44、logo 44×44）。≤820px 與觸控早在 v10.11.35 就是 44px，沒變。
- **頂欄總高**：≥1024px 不變（64.94px）；821–1023px 由 58px 變 64px（與 ≤820px 一致，820↔821 的高度跳動消失）。
- **測試**：`tests/ui-layout-regression.js` 由 10 項增為 17 項（新增 7 項）：全檔沒有無效 `font` 簡寫、舊色票別名 12 個不動、`--mute` 已定義且與 `.mute` 同色、`--ms` 等於 `speech.js` 的計時器、沒有「用了卻沒人定義也沒有備援值」的 `var()`、頂欄最小 44×44、v10.11.35 的 ≤820px／觸控 44px 規則沒動。原本「記錄、不計入」的那一行（新區塊以外還有幾處無效宣告）已移除，因為現在是 0。
- **版號** 10.11.37 → 10.11.38（`VERSION.txt`、`js/config.js`、`index.html` 10 行、`sw.js` 7 行 9 處含 `CACHE_VERSION = 'gudong-v10.11.38-shell'`、`package.json`、兩個寫死版號的測試各 1 行）。

## 實測（這次重新執行，細節見 TEST-REPORT）
- `CSS.supports` 逐條掃描 `style.css`：v10.11.37 宣告 1132 條、無效 11 條；v10.11.38 宣告 1124 條、無效 0 條。
- 瀏覽器解析後的規則（CSSOM）：329 → 330 條頂層規則，差異只有 3 處（`:root`、`.sendbar i::after`、新增的頂欄規則）。刪掉的 11 條宣告在解析後本來就不存在，所以沒有造成任何差異。
- 12 個選擇器 × 2 個視窗（1280×800、375×812）的 computed style（字型、顏色、背景、方塊寬高）前後比對：差異 0。
- `npm test` 扣除模擬器（逐步執行）：PASS 36／FAIL 0／BLOCKED 1，與 v10.11.37 同；`ui-smoke` 仍是同樣的 5 項失敗，輸出與 v10.11.37 完全相同（扣除版號）。
- 變異檢查：把 v10.11.37 的 `style.css` 放進 v10.11.38 樹，新測試 17 項中 5 項會失敗（12 通過）。

## 行為變更（請注意）
- **桌機（>820px、非觸控）：頂欄按鈕與 logo 變大**。按鈕高 28.4px → 44px，logo 38px → 44px。821–1023px 的頂欄高度 58px → 64px，頁面內容整體下移 6px；≥1024px 頂欄總高不變。
- **語音字幕時間戳變淺**：由繼承色 rgb(30, 22, 16) 改為 rgb(107, 83, 64)；對底色 rgb(253, 248, 238) 的對比度 16.85 → 6.76（仍高於一般文字要求的 4.5）。
- **發言「延遲送出」進度條變慢**：1.8 秒 → 2.5 秒，與實際送出計時器一致（原本進度條滿了之後還要等 0.7 秒才送出）。
- 刪掉的 11 條宣告：沒有視覺變更。

## 刻意不做／未處理
- 色票的數值、命名、寫死色碼改成變數：這版不做。
- 首頁其餘小點擊目標（@1280×800 共 15 個：◀▶ 34×34、角色頁籤 22.39px 高、📜 規則書 32.39px 高、兩個輸入框 37px 高、🎲 隨機 17.05px 高、↻ 28×28）：這版只動頂欄。
- 那 11 條宣告原本想要的字級（例如 9px 的小標籤、18px 的按住說話）沒有補回；若想要，要用有效的寫法重新設計，不是把 `inherit` 搬位置。
- `js/config.js` 的 `SPEECH_SEND_DELAY_MS: 1800`：全專案沒有任何程式讀它（只有定義）。實際延遲是 `js/ui/speech.js` 寫死的 2500ms。這版沒動這個常數，也沒有把 CSS 與 JS 接到同一個來源；只用靜態測試守住「`--ms` ＝ `speech.js` 的計時器」。
- 320px 窄機、真牌桌截圖、SELECTORS／DEPLOY／VERIFY-LIVE、方案 B（Three.js）：仍照 STATUS 的順序，沒做。

## 影響檔案
`css/style.css`（+23／-12）、`tests/ui-layout-regression.js`（+25／-3）、`index.html`（+10／-10）、`sw.js`（+7／-7）、`package.json`、`js/config.js`、`VERSION.txt`、`tests/player-reasoning-regression-smoke.js`、`tests/trusted-seal-retry-regression.js`（以上五個各 +1／-1，皆為版號行）。共 9 個檔案、新增 70 行。

## 不碰
`js/net.js`、`js/room-security.js`、`js/core/firestore-retry.js`、`workers/`、`FIRESTORE-RULES-*.rules` 逐位元組相同（15 個，見 TEST-REPORT）。`js/ui/board.js`、`js/ui/speech.js`（CRLF 檔）也沒動。
