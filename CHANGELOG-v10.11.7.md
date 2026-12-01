# v10.11.7 變更紀錄

## 新增：已開始賽局的唯讀觀戰

- 新 Firebase 帳號嘗試加入已開始的線上賽局時，Worker 仍拒絕建立玩家座位（原有 409 不變）。
- 前端只對 `/v1/seat/ensure` 的特定 409 訊息切換為觀戰流程；403、CORS、房間過期、其他 409 均維持拒絕。
- 觀戰者使用獨立 `obs_` 身分，只寫入 `room.spectators`，不會進入 `players`、`playerIds` 或 `lobbyPlayers`。
- 觀戰流程不呼叫 `/v1/seat/activate`、不建立 Seat／UID 綁定、不執行 `RoomSecurity.afterJoin()`。
- 觀戰者不能提交獸首票或人物指認票；兩個 API 都會明確拒絕。
- 觀戰者不會透過心跳、背景接管或 Bot Driver 排程成為房主／代跑電腦玩家。
- 觀戰者不讀取 Root、Seat、UID 或 Seal 授權子集合，避免產生無投票權帳號的權限監聽錯誤。
- 正常離開房間時會清除自己的觀戰名單紀錄，不會觸發真人座位停用。
- 保留既有「開票結果公開後，觀戰者可協助推進下一回合」的遊戲流程。

## 安全邊界

- 新觀戰路徑只接受精確的「賽局已開始，新帳號不能中途加入」409。
- 加入前重新讀取公開房間文件，確認房間未關閉、未逾時、確實已開始。
- 寫入房間時再次檢查狀態；若房間已回到等待大廳或已關閉，拒絕觀戰加入。
- 不修改 Firestore Rules、Worker API 或既有玩家重新取回 Bot 座位流程。

## 版本

- 前端與 Service Worker 快取版本更新為 `10.11.7`。

- `wrangler.toml` 與 Worker CORS 回歸測試同步加入 `http://127.0.0.1:8000`，保留 `localhost:8000` 與 GitHub Pages。
