# TEST-REPORT v10.11.38

**重建說明：** 上一輪對話在做到一半時重置，工作成果沒有保存。這次以你重新上傳的 `gudong_onlyonline-v10_11_37-ui.zip`（17,784,535 bytes）為基準，依上一輪紀錄裡的修改腳本與驗證工具重做。本報告所有數字都是這次重新執行的結果；CSS 掃描、頂欄稽核、測試鏈、`ui-smoke`、元件比對、CSSOM 差異的數字與上一輪紀錄相同。
**環境：** 無頭 Chromium（Playwright 1.63.0、chromium_headless_shell-1243，桌機 CPU）、Node v22.23.5；沙盒擋掉外部網路（驗證腳本只放行 localhost）；沒有 `firebase` 指令。不是手機真機，也不是 Safari／Firefox。
我沒有看到線上 main；v10.11.36／37 是先前依對話紀錄重放出來的，不一定等於線上檔案。

## 範圍
本版：色票別名（補 `--mute`、`--ms`、`--tap`，舊 12 個不動）、刪除 `style.css` 的 11 條無效 `font` 簡寫、桌機頂欄按鈕與 logo 放大到 44px、靜態回歸測試由 10 項增為 17 項。沒有換色、沒有動座位與牌廳版面。

## 1. 測試（實際執行；v10.11.37 在同一環境重跑當基準）
| 項目 | v10.11.37 | v10.11.38 |
|---|---|---|
| `npm test` 扣除模擬器（逐步執行；`check:syntax` 拆成逐檔 `node --check`，共 37 步） | PASS 36／FAIL 0／BLOCKED 1 | PASS 36／FAIL 0／BLOCKED 1 |
| 其中 `ui-layout-regression`（第 36 步） | 10 項通過 | **17 項通過** |
| 其中 `camera-core-regression`／`panel-regression` | 15／13 項通過 | 15／13 項通過 |
| `ui-smoke` | 失敗 5 | 失敗 5（同樣 5 項；輸出逐字相同，扣除版號字樣） |
| `CSS.supports` 逐條掃描 `style.css` | 宣告 1132 條，無效 **11** | 宣告 1124 條，無效 **0** |
| 瀏覽器解析後的規則（CSSOM）頂層規則數 | 329 | 330 |
- BLOCKED：`firebase emulators:exec …`，沙盒沒有 firebase 指令（**未測**）。
- `ui-smoke` 的 5 項為既有基準（假 DOM 限制）：未能打完（status=playing）、終局面板缺少覆盤區、缺少學習區、覆盤數量 0、learning 未寫入。兩版相同，不是這版造成的。
- 新增的 7 項靜態檢查（`tests/ui-layout-regression.js`）：全檔沒有無效 `font` 簡寫；舊色票別名 12 個名稱與數值不動；`--mute` 已定義且與 `.mute` 同色；`--ms` 等於 `speech.js` 延遲送出計時器（兩邊都是 2500ms）；沒有「用了卻沒人定義也沒有備援值」的 `var()`（掃描 17 個）；頂欄 `.btn`／`.logo` 最小 44×44（`--tap`）；v10.11.35 的 ≤820px／觸控 44px 規則沒動。
- **變異檢查**：把 v10.11.37 的 `style.css` 放進 v10.11.38 樹，新測試 17 項中 5 項失敗（12 通過）：無效 `font` 簡寫、`--mute`、`--ms`、未定義的 `var()`、頂欄 44×44。也就是這些檢查會抓得到退步。

## 2. 刪掉 11 條無效宣告：畫面是否真的不變
- `CSS.supports` 掃描 v10.11.37：無效 11 條（第 80、97、124、133、134、138、144、152、155、208、214 行，選擇器與宣告見 CHANGELOG）；v10.11.38：0 條。
- CSSOM 比對（329 → 330 條頂層規則）：差異只有 3 處，**都是預期的**：`:root`（新增 3 個變數）、`.sendbar i::after`（備援值 1800ms → 2500ms）、檔尾新增 `header.top .btn, header.top .logo` 規則。刪掉的 11 條宣告在解析後本來就不存在，所以沒有產生差異。
- 元件層級 computed style 比對（12 個被刪宣告的選擇器各建一個最小 DOM；比字型家族、字級、字重、行高、字型樣式、文字色、背景色、方塊寬高；`.logo` 只比字型）：1280×800 與 375×812 **差異 0**。例：`.mic` 14px／500／21.7px、`.input` 13.33px／400、375px 的 `.seat .role`／`.seat .mark` 11px／900／15.4px，兩版相同。
- 限制：元件比對用的是最小 DOM，不是真正開局後的牌桌；真牌桌的版面我沒有重新量（見「未測」）。

## 3. 頂欄點擊區（首頁；`topbar_audit.py`；37 → 38）
| 寬×高 | 頂欄高 | 列數 | 頂欄控制項 <44px | 橫向溢出 | pageerror |
|---|---|---|---|---|---|
| 1920×1080、1440×900、1280×800、1024×768 | 64.94 → 64.94 | 1 | 5 → **0** | 0 | 0 |
| 900×700、821×700 | 58 → **64** | 1 | 5 → **0** | 0 | 0 |
| 820×700、768×1024 | 64 → 64 | 1 | 0 → 0 | 0 | 0 |
| 414×896、390×844、375×812、360×740、320×640 | 114 → 114 | 2 | 0 → 0 | 0 | 0 |
- 1280×800 頂欄控制項（寬×高）：返回大廳 logo 38×38 → **44×44**；Google 登入 93.05×28.39 → **93.05×44**；設定 38.98×28.39 → **44×44**；語音播報 38.98×28.39 → **44×44**；回大廳 60.02×28.39 → **60.02×44**。
- 頂欄控制項沒有超出視窗（外溢 0），所有寬度都沒有橫向捲動。
- 首頁其餘 <44px 的可點目標（@1280×800，**這版沒動**，共 15 個）：◀▶ 34×34（2）、角色頁籤 22.39px 高（8，寬 42–66）、📜 規則書 81.38×32.39、兩個輸入框 285.83×37、🎲 隨機 37.92×17.05、↻ 28×28。≤820px 與觸控時首頁沒有 <44px 的目標。

## 4. 牌桌畫面外殼的頂欄（`board_header_check.py`；呼叫 `GD.UI.showBoard()`，沒有開局）
| 寬×高 | 頂欄高 37 → 38 | 頂欄控制項 <44px 37 → 38 | 橫向溢出 37 → 38 | 牌桌起點 37 → 38 | pageerror 37／38 |
|---|---|---|---|---|---|
| 1280×800 | 64.94 → 64.94 | 5 → 0 | 0 → 0 | 64.94 → 64.94 | 0／0 |
| 1024×768 | 64.94 → 64.94 | 5 → 0 | 0 → 0 | 64.94 → 64.94 | 0／0 |
| 900×700 | 58 → 64 | 5 → 0 | 0 → 0 | 58 → 64 | 0／0 |
| 821×700 | 58 → 64 | 5 → 0 | 0 → 0 | 58 → 64 | 0／0 |
| 820×700、768×1024 | 64 → 64 | 0 → 0 | 0 → 0 | 64 → 64 | 0／0 |
| 375×812、320×640 | 114 → 114 | 0 → 0 | 0 → 0 | 114 → 114 | 0／0 |
- 這是「牌桌外殼」層級（頂欄在牌桌畫面一樣是 44px、牌桌區塊只因頂欄高度而位移、沒有橫向溢出），不是真的打一局。

## 5. `--mute` 與 `--ms` 的實測值（元件比對腳本；1280×800 與 375×812 結果相同）
- `--mute`：語音字幕時間戳顏色 rgb(30, 22, 16)（繼承 body）→ rgb(107, 83, 64)；對底色 rgb(253, 248, 238) 的對比度 16.85 → 6.76。
- `--ms`：發言送出進度條動畫時間 1.8s → 2.5s（`speech.js` 的計時器是 2500ms）。

## 6. 受保護檔案 SHA-256（v10.11.37 vs 本版，前 16 碼）
共 15 個；不一致：**無**

```
992395fbc0e0c647  js/net.js
40b1a8307277fb7b  js/room-security.js
9ec75ed70d56b84b  js/core/firestore-retry.js
83cc7dc24cec7770  FIRESTORE-RULES-v10.11.16-COMPLETE.rules
713ec24e705a7b52  FIRESTORE-RULES-v10.11.4-COMPLETE.rules
ab7a88e408463440  FIRESTORE-RULES-v10.11.5-COMPLETE.rules
594582619abf1cf5  FIRESTORE-RULES-v10.11.6-COMPLETE.rules
850208d64e75652b  workers/room-auth/README.md
f8560730a7ce0a34  workers/room-auth/package-lock.json
bfad5ff182626dca  workers/room-auth/package.json
60f80d7edd40e311  workers/room-auth/wrangler.toml
4ac6c98b89409256  workers/room-auth/wrangler.toml.backup
8295663690be40c8  workers/room-auth/src/index.js
a1bcf241b8fbc794  workers/room-auth/test/room-auth.test.mjs
59f054bf03287ad7  workers/room-auth/test/room-reinitialization.test.mjs
```

## 7. 本版變更與網路／輪詢／隱藏欄位檢查
- 相對 v10.11.37 的變更（zip 內只有這 9 個既有檔案不同，沒有新增或刪除程式檔）：`css/style.css` +23／-12、`tests/ui-layout-regression.js` +25／-3、`index.html` +10／-10、`sw.js` +7／-7（9 處）、`package.json`、`js/config.js`、`VERSION.txt`、兩個寫死版號的測試各 +1／-1。行尾沒被動到：所有被改的檔案都是 LF（CR 數前後都是 0）；CRLF 檔 `js/ui/speech.js`、`js/ui/board.js` 沒有修改。
- 新增行共 70 行，掃描 firebase、firestore、onSnapshot、fetch(、XMLHttpRequest、setInterval、WebSocket、sendBeacon、EventSource：1 筆，**不是呼叫**：`sw.js` 快取清單裡的 `firestore-retry.js` 檔名。
- 新增行搜尋 isReal、displayedReal、vote、verdict、skill、wish、appraisal、secret：0 筆。
- `PATCH-v10.11.37-to-v10.11.38.diff`（另附，只含上述 9 個檔案）：在乾淨的 v10.11.37 樹上 `git apply --check` 通過、套用後與本版樹逐檔相同；再套一次會失敗（預期）。

## 8. 目視檢查
頂欄修前修後的對照圖我用眼睛看過 1280、900、375 三張：桌機按鈕與 logo 變大、頂欄整體高度（≥1024px）不變、900px 頂欄多 6px、375px 除版號外沒有差別。**牌桌全畫面沒有截圖也沒有看。** 截圖不在 zip 內。

## 9. 未測／未做／風險
- 未測：手機真機（iOS Safari、字體縮放、瀏海）；桌機 Safari／Firefox 上頂欄加大後的外觀（這次只有無頭 Chromium）；真正開局後的牌桌畫面。v10.11.37 用的牌桌量測工具（seatparts、verify35、tap_audit）不在專案 zip 內，這次沒有重跑，所以座位標籤超出廳、鑑寶廳與運鏡版面、牌桌各畫面狀態的點擊區稽核這三項沒有新數字；本版沒有動這些區域的規則，但沒有用量測證明。
- 未測：換版後舊使用者是否拿到 10.11.38（`CACHE_VERSION` 已改為 `gudong-v10.11.38-shell`，沒實測更新流程）；`firebase emulators:exec …`（BLOCKED）；線上 main 的 `css/style.css` 是否與本包的 v10.11.37 相同（見 STATUS.md「合併方式」）。
- 未做：色票數值與命名調整、寫死色碼改成變數（138 處十六進位色碼、65 處 `rgb()`／`rgba()` 仍寫死）；首頁其餘 15 個小點擊目標；`SPEECH_SEND_DELAY_MS`（`js/config.js`，1800，沒有程式讀它）與 `speech.js` 的 2500ms 沒有合併成同一個來源；第 3 階段以後的項目。
- 風險：桌機頂欄按鈕與 logo 變大是肉眼可見的外觀變更；821–1023px 頁面整體下移 6px；語音字幕時間戳變淺（對比 6.76，仍高於 4.5）；發言進度條由 1.8 秒變 2.5 秒。日後若有人改 `speech.js` 的 2500ms 而沒改 `--ms`，進度條會再次與實際計時不一致（靜態測試有守）。
