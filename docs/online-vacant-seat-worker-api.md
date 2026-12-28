# 線上空位接手：Worker API 契約（由房主端部署）

此文件是前端與 Worker 的整合契約。**本分支不修改、不部署 Worker，也不修改 Firestore Rules。**
所有操作必須由 Worker 驗證 Firebase ID Token；前端的 hostId、暱稱、playerId、房間公開欄位都不能當成授權證明。

## 共通要求

- 所有端點均為 POST，沿用現有 `Authorization: Bearer <Firebase ID token>` 與 JSON 回應格式 `{ ok: true, data: {...} }`。
- 房間識別同時驗證 roomCode、gameId、Root schema=2、generation、可信 hostUid/hostPlayerId。
- 使用現有 Worker 的 Firestore REST API 單次 commit/transaction，在同一筆 transaction 內檢查並更新 Root 與公開房間文件；不得依賴前端先後寫入來模擬原子性。
- 以 Firebase UID 作申請者與冷卻鍵，不可用暱稱、IP 或前端 playerId 代替。
- 不能將角色、查驗、票型、籌碼、技能、回合紀錄清空或重新發牌。接手是同一個實體座位的身分轉移。
- 不新增輪詢；透過既有房間 snapshot 與 Root authority watcher 推送狀態。

## 1. 房主釋出座位

`POST /v1/seat/release`

請求：
```json
{ "roomCode": "6039", "gameId": "game-id", "playerId": "old-player-id" }
```

Worker 必須：
1. 驗證呼叫者是 Root 指定的可信房主。
2. 確認房間狀態為 `playing`、`discussion`、`voting` 或 `person_voting`。
3. 確認目標是本局真人座位，且不是呼叫者本人。
4. 確認目標目前為 `active`、`away` 或尚未設定 `seatStatus`（舊版玩家等同 active）；不得重複釋出已空位。
5. 在 transaction 中將該玩家標記 `seatStatus: "vacant"`，保留其原 player object 與所有遊戲資料，記錄 `vacatedPlayerId`、`vacatedPlayerName`、`vacatedAt`；清空公開 player object 的 `authUid`，並從 `playerAuth` 移除該 playerId 的 UID row。
6. 從 Root 的 activePlayerIds/activeBindings 與 generation Seat/UID 綁定撤銷舊 UID；Root 保留 vacancy 對應關係供接手。
7. 對外公開空位狀態，不公開舊 UID。
8. 回傳 `{ playerId, seatIndex, status: "vacant" }`。

## 2. 申請接手空位

`POST /v1/seat/request-takeover`

請求：
```json
{ "roomCode": "6039", "gameId": "game-id", "seatId": "vacated-player-id", "playerId": "new-player-id", "displayName": "新玩家" }
```

Worker 必須：
- 只接受 `playing`、`discussion`、`voting` 或 `person_voting` 狀態的房間。
- 驗證登入 UID；拒絕仍是該房間有效座位持有人的重複申請。
- 只接受 `seatStatus === "vacant"` 的座位；`away` 不得申請。
- 檢查 UID 冷卻，遭拒後 30 秒內回傳 HTTP 429 與 `retryAfterMs`。
- 對每個空位使用 Root transaction 原子鎖；第一位成功者取得 pending request。其他 UID 回傳 HTTP 409，錯誤碼 `SEAT_REQUEST_PENDING`，不可覆蓋第一位申請。
- 將 `requestId`、申請者 playerId、displayName、createdAt 寫入 Root 與公開房間的申請狀態（公開欄位至少包含 `requestId`、`playerId`、`displayName`、`createdAt`）；公開資料不得包含 UID。
- 回傳 `{ requestId, playerId, seatIndex, status: "pending" }`。

## 3. 房主同意接手

`POST /v1/seat/approve-takeover`

請求：
```json
{ "roomCode": "6039", "gameId": "game-id", "playerId": "vacated-player-id", "requestId": "request-id" }
```

Worker 必須：
1. 驗證可信房主及 requestId，確認申請仍是該空位唯一 pending request。
2. 驗證申請者 UID 與 request 中 UID 一致，且空位仍存在。
3. 在 Firestore REST API 單次原子 commit/transaction 中完成 Root 綁定轉移及公開房間資料更新；不得先只更新 Root 或只更新房間。
4. 保留原座位完整 player object（role、查驗、cards/chips、技能狀態等），將新 playerId/name/authUid 綁到同一物件，設為 `seatStatus: "active"` 並清除 `vacatedPlayerId`、`vacatedPlayerName`、`vacatedAt`、`legacyBotVacancy`，再以等價於前端 `migratePlayerIdInRoom` 的方式遷移所有玩家 ID 參照：回合順序、turnLogs、votes、voteAudit、mind、personVotes、speech/pass order、籌碼投票紀錄等。
5. 更新 playerAuth、playerIds、humanPlayerIds、Root activePlayerIds/activeBindings，以及 generation Seat/UID 文件；從 spectators 移除新玩家的觀戰紀錄；移除 vacancy/pending request。
6. 設定 `seatTakenAt`（Unix milliseconds 的伺服器時間）供前端顯示「已接手」2 秒。
7. 清除 Root `vacantSeats` 中對應空位與 pending request；只有在 Root 和公開房間都沒有其他空位時，才恢復遊戲操作。
7. 回傳 `{ playerId, seatIndex, status: "active", seatTakenAt }`。

## 舊線上房間 Bot 遷移

前端會在玩家加入時將舊線上房間的 Bot 正規化：
- waiting 房間：移除舊 Bot，釋出其實體 seatIndex 供真人加入。
- 進行中房間：把 Bot seat 標記為 `seatStatus: "vacant"` 與 `legacyBotVacancy: true`，保留角色、查驗、票型、籌碼、技能及所有回合資料；若 Bot 有 `replacedHumanId`，沿用該 ID 作為待接手 seat ID，否則使用穩定 vacancy ID。
- 遷移所有 room 內 playerId 參照，清除 Bot 欄位與舊 UID 欄位。

對於這種舊房間，`request-takeover` 可在同一個 Root transaction 中補建 `vacantSeats` 紀錄，但必須同時驗證：
1. 公開房間的該座位確實有 `legacyBotVacancy: true` 且 `seatStatus: "vacant"`。
2. Root activePlayerIds/activeBindings 與 generation Seat/UID 中都沒有該 seat ID 的有效 UID。
3. room/gameId、seatIndex 與原本的 Bot seat 資料一致。
4. 若任一檢查不符，拒絕申請，不可只相信客戶端標記。

## 5. 房主拒絕接手

`POST /v1/seat/reject-takeover`

請求：
```json
{ "roomCode": "6039", "gameId": "game-id", "playerId": "vacated-player-id", "requestId": "request-id" }
```

Worker 必須驗證可信房主與 requestId，在 transaction 中清除 pending request，保留 `seatStatus: "vacant"`，並對申請 UID 設定 `retryAfter = serverNow + 30000`。該 UID 30 秒內不可重新申請；其他 UID 可申請。另在公開房間寫入 `seatTakeoverCooldowns[request.playerId] = retryAfter`（Unix milliseconds，不包含 UID），讓該瀏覽器顯示「冷卻中」並隱藏「坐下」按鈕；真正的冷卻判斷仍以 Root 中 UID 為準。

## 6. 錯誤碼

| HTTP | code | 前端行為 |
|---|---|---|
| 409 | `SEAT_NOT_VACANT` | 重新讀取房間狀態 |
| 409 | `SEAT_REQUEST_PENDING` | 顯示「已有其他玩家申請，等待房主處理」 |
| 409 | `REQUEST_EXPIRED` | 重新整理申請狀態 |
| 429 | `TAKEOVER_COOLDOWN` | 顯示剩餘秒數，不顯示可立即重試 |
| 403 | `HOST_AUTHORITY_REQUIRED` | 拒絕房主管理操作 |
| 409 | `ROOM_GAME_MISMATCH` | 拒絕過期賽局操作 |

## Firestore 讀取成本估算

前端不新增輪詢、不新增 Snapshot listener；沿用既有 Room snapshot 與 Root authority watcher。一般遊戲回合不會因這套 UI 額外讀取 Firestore。

Worker 端每次使用者操作的預估讀取量（實際依 generation 文件檢查及 transaction retry 略有差異）：
- 釋出空位：Room + Root + 目標 Seat + 目標 UID，約 4 reads。
- 申請接手：Room + Root，約 2 reads；UID 冷卻資訊直接存在 Root transaction 內。
- 房主同意：Room + Root + 新申請者 Seat + 新申請者 UID，約 4 reads；若需清除舊 binding，可能再讀舊 Seat/UID。
- 房主拒絕：Room + Root，約 2 reads；冷卻資料寫入 Root。
- 前端沒有額外的每秒輪詢或每位玩家監聽器。

上述是每次操作的預估，不是固定帳單保證；Firestore transaction 衝突重試會增加實際讀取量。

## 7. 必須通過的併發測試

- 兩個不同 UID 同時申請同一空位：只能一個成功，另一個必須收到 409。
- 房主同時處理兩個過期/重複 requestId：只能完成一次。
- 房主拒絕後同一 UID 30 秒內重試：429；另一 UID 可申請。
- `away` 座位申請接手：409；原 UID 回來可直接恢復。
- 已被釋出的座位舊 UID 不可再操作該座位。
- 接手後角色、查驗、票型、籌碼、技能、回合紀錄逐欄位保留。
- Root 與房間文件 transaction 任一條件失敗時，兩邊都不得部分更新。
