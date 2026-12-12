# TEST-REPORT v10.11.55（只列真的跑過的）

環境：Linux 容器、Node 22、Playwright Chromium 158。**WebKit、Firefox 未安裝且無法下載 → 未測。**

## 自動測試鏈（`npm test` 去掉 Firebase 模擬器）
- 42 通過、1 失敗、1 被擋住。
- 被擋住：`firebase emulators:exec …`（此環境沒有模擬器 JAR）。請讓 CI 跑。
- 失敗：`tests/trusted-seal-retry-regression.js` 第 155 行要求 `board.js` 含 `settlementControlHtml(room, 'beast')`。這在 origin/main 就是失敗的：該呼叫在 `js/ui/console.js:262`，測試已過期。main 上它更早就因 `index.html`／`sw.js` 版本不一致而停在前面，所以沒被看到。我沒有放寬斷言。
- main 的基準：36 通過、2 失敗（本測試與 `online-room-regression`，後者已因版本對齊而通過）、1 被擋住。

## ui-smoke
- 和 main 一樣，在 `speech.js:101` 因假 DOM 沒有 `window.matchMedia` 例外而停止。基準未變，沒有新增失敗。

## 瀏覽器實測（Chromium）
- 開票（driver 延遲 6500ms 版）：13 票 → 13 次籌碼音效；籌碼 565–2348ms 落下；蓋章 2574ms，晚於最後一枚；動畫結束 4180ms；7.2 秒時已進下一回合，5 秒時畫面仍在。
- 章：封／真／贗 computed style 皆 68×68、40px、背景透明、顏色 #1f4f97／#be231f／#1d1b19、邊框 3px 同色。
- 版面矩陣：8 種視窗（320×640 到 1920×1080）× 4 種字級：
  - 大廳角色圖比例 0.914，所有組合一致。
  - 首頁沒有橫向溢出、標題列沒有超出畫面。
  - 牌桌頁（字級 標準／特大）：**1024×768＋特大 仍有橫向溢出 26px**，其餘 15 種組合無溢出。已知未修。
- 皆為單人（電腦補滿）局。

## 沒測 / 沒驗證
- Safari（macOS／iOS）、Firefox 實機，包括你在 Mac 看到的角色圖忽大忽小：我只在 Chromium 證明「比例固定」，不能保證 WebKit 同樣。
- 全真人房的從容節奏、線上多人同時開票（只在單人局驗證）。
- 日光／夜燈主題：目前專案只有一套配色，沒有切換，所以只驗了一套。
- 聲音只驗證了「有呼叫、次數正確」，沒有實際聽。
- 手機實機、瀏海安全區、系統字體縮放。
- Firestore Rules 模擬器測試（被擋住）。

## 已知問題（main 本來就有，非本次造成）
- 牌桌獸首的遮罩圖網址解析到 `css/assets/zodiac/*.png`（404）；圖本身用 `<img>` 載入正常。
- `trusted-seal-retry-regression` 過期（見上）。
