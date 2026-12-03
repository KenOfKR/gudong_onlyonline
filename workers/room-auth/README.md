# Gudong Room Auth Worker

獨立於 Gemini Proxy 的房間授權服務。此 Worker 使用 Firebase Identity Toolkit 驗證前端 ID Token，並以 Cloudflare Secret 中的 Service Account 私鑰取得 Google OAuth Token，透過 Firestore REST API 管理 `GudongRoomSecurity`。

## Routes

- `GET /health`
- `POST /v1/seat/ensure` — 建立或找回此 Firebase UID 的伺服器簽發座位 ID
- `POST /v1/seat/activate` — 驗證房間文件已實際包含該玩家後，啟用座位
- `POST /v1/seat/deactivate` — 玩家自行離開後停用綁定
- `POST /v1/seat/deactivate-player` — 可信房主停用遭手動移出或自願離席的玩家
- `POST /v1/authority/heartbeat` — 舊版相容端點；v10.11.13 前端不再定期呼叫。呼叫者必須是 Root 房主，且自己的 Seat／UID 為 active 並綁定在 Root
- `POST /v1/authority/transfer` — 目前房主移交；或原房主離開／被移除後，有效座位的真人為自己接任（v10.11.17 起沒有 25 秒時間條件，見下方〈房間成員判定與房主接管〉）
- `POST /v1/authority/sync-game` — 同步可信 Root 的 gameId；呼叫者必須是 Root 房主，且自己的 Seat／UID 為 active 並綁定在 Root

所有 POST 都需要 `Authorization: Bearer <Firebase ID Token>`。

## 房間重新開啟與授權世代

- 每次建立新房間時，Worker 都會建立隨機 `generation`，Seat 與 UID 綁定位於 `GudongRoomSecurity/v9_room_{code}/generations/{generation}/seats` 及 `.../uids`。
- 舊版 schema 2 Root 沒有 `generation` 時，仍使用原本的 `seats`／`uids` 路徑，維持既有進行中房間相容性。
- 當公開房間明確關閉，或有有效 `updatedAt` 且超過 10 分鐘未更新，Worker 會簽發全新世代及 120 秒房主建立預約。舊世代不會被複製、重新啟用或刪除。
- 若房間仍新鮮但缺少可信 Root，Worker 仍拒絕自動認領；缺少或無效的 `updatedAt` 也不會被當成重新開房的證據。

## 房間成員判定與房主接管（v10.11.17）

**成員判定（Worker 與 Rules 使用同一個判斷）**

- 玩家是房間成員，若且唯若：公開房間文件的 `playerIds` 含該玩家 ID，**或** `playerAuth` 內有一筆**恰為** `{id, uid}`、且與當前玩家 ID 及 UID 完全相符的紀錄。
- 只出現在 `lobbyPlayers`／`players` 清單、卻不在 `playerIds` 與 `playerAuth` 的玩家**不算成員**。「是不是真人」仍另外照名單的 `!isBot` 判斷，不受影響。
- Worker 的 `hasRoomPlayerId(room, playerId, authUid)` 與 Rules 的 `roomHasMember(roomDocId, playerId, uid)` 必須同步修改；改動其中一邊前請先看 `test/room-membership-takeover.test.mjs` 的對照案例。
- Seat／UID 的 `authUid`、`roomId`、`schema == 2`、`generation`、`active == true`，以及 Root 的 `activePlayerIds`／`activeBindings` 一律保留，沒有放寬。

**房主接管（沒有時間條件）**

- 已移除 25 秒（`HOST_STALE_MS`）逾時接管。`heartbeatAt` 只是參考資料，不再代表房主離線。
- `heartbeat`、`sync-game`、`transfer` 一律先驗證呼叫者自己的 Seat／UID 為 `active`，且 Root 的 `activePlayerIds` 含該玩家、`activeBindings[玩家] == uid`；不符回 403（`reason: caller-seat-inactive`）。
- 現任房主（Root `hostUid` 等於呼叫者）可以移交給房內另一位 active 的真人座位。
- 非現任房主只能「為自己接任」，且只有在現任房主的 Seat 或 UID 已不是 `active`、或已不在 Root 的 `activePlayerIds` 時才允許；現任房主仍有效時回 403（`reason: host-still-active`）。另外，房主座位若正處於尚未到期的預約（`pendingUntil` 在未來）也視為尚未離開。
- 房主若是閃退而沒有按離開，座位仍是 active，其他人無法接管，需房主自己回來。

錯誤回應 JSON 會多一個 `reason` 欄位（例如 `not-room-member`、`not-human-seat`、`seat-binding-mismatch`、`host-still-active`），訊息文字本身不變。

GitHub Actions 的 `room-auth-worker.yml` 會在 PR 執行 Worker 測試；合併到 `main` 後，只有在 Repository Actions Secrets 同時設定 `CLOUDFLARE_API_TOKEN` 與 `CLOUDFLARE_ACCOUNT_ID` 時才會自動部署。Firebase Service Account 仍只保存在 Cloudflare Worker Secret `FIREBASE_SERVICE_ACCOUNT`，不應新增到 GitHub。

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

## Firestore Security Rules 相容性

新世代 Seat／UID 綁定位於 `generations/{generation}` 子集合，因此必須同步使用 Repository 根目錄的 `FIRESTORE-RULES-v10.11.17-COMPLETE.rules`。此規則保留舊版 Root 的 `/seats`、`/uids` 路徑相容性，並只允許依 Root 目前 `generation` 讀取新路徑。

部署 Worker 不會自動發布 Firestore Security Rules。請在 Firebase Console → Firestore Database → Rules，貼上該檔案內容並按 Publish；完成後再讓玩家加入重新建立的房間。**v10.11.17 的部署順序：先發布 Rules，再部署 Worker**（新 Rules 只是多接受 `playerAuth` 精確配對，是舊規則的超集；反過來先部署 Worker 會讓只靠 `playerAuth` 的舊房間落入 Worker 放行、舊 Rules 拒絕的狀態）。不要放寬 Root、Seat 或 UID 的客戶端寫入權限。
