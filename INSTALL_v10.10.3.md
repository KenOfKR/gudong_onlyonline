# v10.10.3 安裝與驗收

## 安裝

1. 備份目前使用中的完整專案與 Firebase 房間資料。
2. 解壓縮本版完整 ZIP，保留原目錄結構。
3. 使用本版 `index.html` 與 `js/` 完整替換舊版程式；不要只覆蓋 `driver.js`。
4. 確認 `VERSION.txt` 為 `10.10.3`。
5. 使用一般瀏覽器重新載入頁面，必要時清除該站點的舊快取。
6. 進入獨立測試房間，以 solo 模式先測試完整一局。

## Gemini 必須回覆／否則等待

- Bot 公開發言只接受 Gemini 生成且通過驗收的內容。
- Gemini 未啟用、API 錯誤、逾時、429、空回覆或內容驗收失敗時，維持同一位 `currentSpeakerId` 和 `speechIndex`。
- UI 會顯示等待原因與預計重試時間；依退避策略自動重試。
- 不會改用 `Speech.localSpeech()`、`Speech.safeFallbackSpeech()`，也不會在失敗數達到門檻時自動跳過發言者。
- Gemini 恢復後，只有通過內容、策略目標與資訊揭露檢查的台詞才會正式寫入發言紀錄。
- 關閉 Gemini 等同暫停 AI 討論；重新啟用後會繼續重試。

## 故障時的預期行為

Gemini 服務若長時間不可用，討論階段可能長時間停住。這是本版依照「寧可等待，也不接受罐頭備援」的要求所採取的行為。請檢查瀏覽器 Console、Proxy Worker、API Key、模型可用性及 429 配額狀態；不要在等待期間手動改寫房間的 `currentSpeakerId` 或 `speechIndex`。

## 驗收項目

1. Gemini 正常：Bot 回覆自然且有內容，來源記錄為 `gemini`。
2. Gemini timeout：原 Bot 保持發言順位，UI 顯示等待，不新增 speech。
3. Gemini 429：依 API 冷卻時間等待，不用本地台詞頂替。
4. Gemini 回覆但不符合指定追問／查驗資訊白名單：不提交，修正後重試。
5. Gemini 恢復：同一名 Bot 成功發言後才輪到下一位。
6. 討論中的真人發言仍照常由真人送出，不受 Gemini-only 限制。

本次自動測試包含 mock Gemini 排程測試；沒有聲稱已實際連線外部 Gemini API 做端到端驗收。上線前應在自己的 Proxy／Firebase 環境執行上述項目。
