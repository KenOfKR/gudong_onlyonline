# Gudong Room Auth Worker

獨立於 Gemini Proxy 的房間授權服務。此 Worker 使用 Firebase Identity Toolkit 驗證前端 ID Token，並以 Cloudflare Secret 中的 Service Account 私鑰取得 Google OAuth Token，透過 Firestore REST API 管理 `GudongRoomSecurity`。

## Routes

- `GET /health`
- `POST /v1/seat/ensure` — 建立或找回此 Firebase UID 的伺服器簽發座位 ID
- `POST /v1/seat/activate` — 驗證房間文件已實際包含該玩家後，啟用座位
- `POST /v1/seat/deactivate` — 玩家自行離開後停用綁定
- `POST /v1/seat/deactivate-player` — 可信房主停用遭手動移出或自願離席的玩家
- `POST /v1/authority/heartbeat` — 舊版相容端點；v10.11.13 前端不再定期呼叫
- `POST /v1/authority/transfer` — 目前房主移交，或真人明確點選接任後的身分驗證移交（仍受 Worker 25 秒安全門檻約束）
- `POST /v1/authority/sync-game` — 同步可信 Root 的 gameId

所有 POST 都需要 `Authorization: Bearer <Firebase ID Token>`。

## Cloudflare 部署

1. 在 Cloudflare 建立 Worker，名稱使用 `gudong-room-auth`，或用 Wrangler 從此資料夾部署。
2. 設定變數：`FIREBASE_PROJECT_ID`、`FIREBASE_API_KEY`、`ALLOWED_ORIGIN`。
3. 將 Firebase Service Account JSON 完整內容存成 Worker Secret，名稱必須是 `FIREBASE_SERVICE_ACCOUNT`。不要將 JSON 私鑰提交到 GitHub，也不要貼在聊天訊息。
4. Service Account 僅授予目標 Firebase 專案必要的 Firestore 讀寫 IAM 權限（例如 Cloud Datastore User / Firestore User）；不需要將金鑰放到瀏覽器。
5. 部署後測試 `GET https://<worker-url>/health`，應回傳 `{"ok":true,"service":"gudong-room-auth","schema":2}`。
6. 將部署完成後 Cloudflare 提供的完整 Worker URL 設定到前端 `GD.CONFIG.ROOM_AUTH_URL`，再部署 GitHub Pages。

Wrangler 指令範例：

```sh
cd workers/room-auth
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT
npx wrangler deploy
```

設定 Secret 時，貼上完整 JSON 檔案內容。金鑰只應存在 Cloudflare Secret。

## 安全限制

- 舊版 `GudongRoomSecurity` schema 1 與沒有 Root 的既有房間不會被自動認領；請使用新房號建立新房間。舊版 bootstrap 腳本依賴可被客戶端修改的公開房間欄位，不應再執行。
- Worker 建立的新授權 Root 使用 schema 2。瀏覽器不可建立或更新 Root、座位或 UID 綁定。
- 座位先以短效預約建立，房間文件成功寫入且座位確實存在後才會啟用。
- 投票 commitment、receipt、seal 與 game-over seal 仍由 Firestore Rules 驗證；封票完整性檢查讀取 Root 的可信 `activePlayerIds`／`activeBindings`，不再以可被客戶端改寫的公開 `playerAuth` 清單計算。此 Worker 不讀取或改寫任何票面資料。
- 本 Worker 不會呼叫或修改既有 Gemini Proxy。
