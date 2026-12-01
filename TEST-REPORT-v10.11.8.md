# v10.11.8 測試報告

## 修正專項

`tests/v10-10-4-concurrent-voting-regression.js` 現在會記錄 Firestore 交易讀取路徑，並驗證：

- 獸首票單交易讀取 `GudongRoomSecurity/{roomDocId}/roundSeals/{gameId}_r{roundNum}`。
- 不會讀取錯誤的 `GudongOnlineGame/{roomDocId}/roundSeals/...`。
- 八人併發提交獸首票、七人／八人封票屏障、人物指認票、私密票單、盲提交標記、重試、封票及最終計分既有斷言持續通過。

## 完整測試結果

本次完整 `npm test` 最終執行成功，包含：

- JavaScript 與 Worker 語法檢查：PASS。
- Worker 單元測試：9 / 9 PASS。
- 真人座位取回與重新加入回歸：PASS。
- 已開始房間觀戰回歸：PASS。
- 八人兩階段併發投票回歸（含本次封票路徑斷言）：PASS。
- Gemini 必要發言、跨局推理、資訊隱私、主張歸因與角色策略回歸：PASS。

## 執行方式

```powershell
npm install
npm test
```

**驗證範圍限制：** 本測試使用 Mock Firestore 驗證應用程式讀取路徑與投票交易流程；不代表已在使用者的正式 Firebase 專案完成線上投票驗收。修正後仍需在正式房間進行一次真人票單寫入確認。
