# v10.11.7 測試報告

## 本版新增回歸測試

`tests/v10-11-7-observer-join-regression.js` 使用隔離的記憶體 Firestore 與模擬 Worker 回應，實際載入 Net 與 RoomSecurity 模組，驗證：

- 特定 `/v1/seat/ensure` HTTP 409 能轉為觀戰。
- 觀戰者使用 `obs_` 身分，僅進入 `spectators`。
- 觀戰者不會進入 `players`、`playerIds`、`lobbyPlayers`。
- 觀戰者不會讀取 `GudongRoomSecurity` Root、Seat、UID 或 Seal 文件。
- 即使原真人房主已離開、房間只剩 Bot，觀戰者也不會被提升為 host 或 Bot Driver。
- 觀戰流程不呼叫 `/v1/seat/activate` 或其他 Worker 權限端點。
- 獸首投票與人物指認票都明確拒絕觀戰身分。
- 離開時會移除觀戰名單，不呼叫 `/v1/seat/deactivate`。
- 403、其他 409、其他路徑不會觸發觀戰 fallback。

## 驗證限制

本測試使用記憶體 Firestore，並非對正式 Firebase 房間的線上寫入測試。正式環境仍應以兩個獨立 Firebase 帳號驗證一名玩家與一名觀戰者同時在線。

## 完整測試

- `npm test`：PASS。
- Worker 單元測試：9/9 PASS（含 `localhost:8000`、`127.0.0.1:8000`、GitHub Pages CORS）。
- 舊座位取回／重新加入、八人兩階段投票與既有 AI 推理／資訊隱私回歸：PASS。
