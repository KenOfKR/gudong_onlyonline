# 古董局中局 v10.11.22

本版修正獸首投票封存交易的併發衝突：封存交易只對自己的不可變 Seal 文件建立 create-only 寫入，不再將整份即時變動的房間文件、可信 Root 與八份 Commitment 同時鎖定版本。最新房間階段、房主授權與所有目前有效玩家的 Commitment 仍由 Firestore Security Rules 在寫入當下驗證；同一份 Seal 若由另一個分頁先建立，會讀回核對後視為成功，真正的權限拒絕仍維持 fail-closed。

- failed-precondition／create-only 併發衝突會先讀回 Seal 並有限次重試，不再因一次短暫版本碰撞永久鎖住該輪。
- 不放寬 Firestore Rules，不變更私人 Receipt／Commitment／Seal 的隱私邊界。
- 不需要玩家離席來觸發重試；不需要重置房間或刪除任何對局資料。
- 仍沿用 FIRESTORE-RULES-v10.11.7-COMPLETE.rules；若先前尚未發布，仍須手動發布至 Firebase gudong-787878（GitHub Pages 不會自動發布 Rules）。

請參閱 CHANGELOG-v10.11.22.md 與 TEST-REPORT-v10.11.22.md。

## v10.11.21 — 房主授權式座位代操

本版採用**房主授權式座位代操**：真人離開進行中賽局後，Bot 可先佔據原座位並維持遊戲狀態，但必須由可信房主在該座位按下「同意代操」後才能執行發言、查驗或投票；未授權時持續等待，原真人以原 Firebase UID 取回座位時立即恢復真人控制，已完成的動作不回溯。普通 Bot 不受此授權閘門影響。保留人工座位管理，不加入 AFK 自動倒數或自動接管。房主協調權可由真人明確手動接任，Worker 仍保留可信座位驗證。

- 不再定期寫入 `hostBeat` 或呼叫 Worker heartbeat。
- 保留既有私密投票 Receipt／Commitment／Seal 與遊戲規則；以 Admin-only Root 的 activePlayerIds／activeBindings 作為投票授權身分錨點；Seat／UID 仍保留 generation-scoped 供座位接管與本人座位讀取。
- 投票封存仍沿用 `FIRESTORE-RULES-v10.11.7-COMPLETE.rules`；若先前尚未發布，仍須手動發布至 Firebase `gudong-787878`（GitHub Pages 不會自動發布 Rules）。v10.11.21 的代操授權不修改 Firestore Rules，但需要更新 `gudong-room-auth` Worker。
- 詳見 [v10.11.21 變更紀錄](CHANGELOG-v10.11.21.md) 與 [測試範圍](TEST-REPORT-v10.11.21.md)。

---

## v10.11.11 Firestore 授權讀取放大修正

- `Security.refresh()` 使用可信 Root 快取，避免每次房間事件重複讀取 Root。
- Seat／UID 綁定檢查與封票檢查加入併發去重及冷卻，保留既有授權與封票規則。
- 沿用 `FIRESTORE-RULES-v10.11.7-COMPLETE.rules`；本次投票授權修正需要發布新版 Rules。
- 更新後請強制重新整理，確認頁面顯示 v10.11.11；並執行 `npm test`、用測試房驗證兩階段投票及重新整理恢復。

請參閱 [v10.11.11 變更紀錄](CHANGELOG-v10.11.11.md)。

## v10.11.10 重新整理後恢復本人投票狀態

重新進入投票階段時，前端只讀取目前 Firebase 帳號自己的私密票單，恢復本機投票狀態。查詢完成前先鎖定投票操作；若已提交（包含 0 籌碼棄票），重新整理後仍顯示「已收到」，不再顯示第二次提交表單。讀取失敗時採 fail-closed，提供重新確認按鈕。

進度仍只顯示已提交／待投票人數；不讀取其他玩家私密票單、不公開票向或人物目標。既有「0 籌碼棄票在封票前可由既有提交流程替換」的規則保留，但重新整理後一般 UI 會先恢復已提交狀態，不會因為本機快取消失而重新開放投票表單。

請參閱 [v10.11.10 安裝說明](INSTALL-v10.11.10.md)、[變更紀錄](CHANGELOG-v10.11.10.md) 與 [測試報告](TEST-REPORT-v10.11.10.md)。

# 古董局中局 v10.11.11

Gemini-only 自主玩家系統。本版修復線上房間重新加入／可信座位授權競爭，並加入跨三局的公開資訊與票型推理，以及許願資訊揭露策略。**不修改遊戲角色、傳牌順序、發言順序、查驗、分票、投票、封票或勝負計分規則。**

## v10.11.10 變更重點

### 獸首投票權限錯誤修正（本版核心）

- 修正 `writeRoundBallotReceipt()` 將可信封票證明錯讀到 `GudongOnlineGame/{room}/roundSeals` 的路徑錯誤。
- 現在依完整 Firestore Rules，從 `GudongRoomSecurity/{room}/roundSeals` 讀取封票證明。
- 新增多人併發投票回歸斷言，避免未來再次把可信封票文件放到錯誤集合。
- 不需要重新部署 Firestore Rules 或 `gudong-room-auth` Worker；必須更新前端檔案並載入 v10.11.10。

### 線上房間與授權

- Firestore `stored version ... does not match the required base version` 衝突即使以 HTTP 400 回傳，也會被辨識為可重試版本競爭。
- `ensure`、`activate`、`deactivate` 與房主停用玩家操作會在衝突後重新讀取 Root／Seat／UID，再重算寫入，不重送舊版文件版本。
- 同 UID 原座位仍在房間真人名單時，可恢復該原座位；不允許跨 UID 認領，也不放寬房主權限。
- 重新加入前等待前次離席接管，授權失敗時不再觸發第二次遠端離席。
- Worker CORS 支援 `http://localhost:8000` 與 `https://kenofkr.github.io`。

### AI 多局推理

- 分開記錄每輪傳牌順位與公開發言順位。
- 相同獸首的真假相反宣稱建立「二擇一矛盾候選」，不直接定罪任何一方。
- 統整三局公開發言、實際票單、公開的第二名真假結果，以及言語與投票不一致。
- 第二名結果僅在投票後公開，推理紀錄會標記為事後回顧；不假設玩家投票時已知道結果。
- 不讀取其他玩家的私有查驗，也不讀取隱藏第一名真偽。
- 許願依照分數壓力、傳牌／發言位置與競爭許願訊號，選擇隱藏、暗示、單項揭露；雙項揭露與跳方震屬高風險選項，受嚴格條件限制。

## 安裝與測試

請先看 [v10.11.10 安裝與更新說明](INSTALL-v10.11.10.md)。在專案根目錄執行：

```powershell
npm install
npm test
```

本版測試涵蓋修改模組語法、Worker 9 項單元測試、既有座位與重新加入回歸，以及新增的多局推理／許願揭露策略回歸。測試不取代正式 Firebase 與 Cloudflare 環境的多人端到端驗證。

## 部署注意

- `workers/room-auth/` 是獨立 Cloudflare Worker；v10.11.10 的投票路徑修正不需要重新部署 Worker。若此前尚未部署 v10.11.7 的座位授權修正，仍需依該版部署說明處理。
- `workers/room-auth/wrangler.toml` 保留本機來源設定，並同時允許 GitHub Pages 網域。
- 既有 Cloudflare `FIREBASE_SERVICE_ACCOUNT` Secret 不應放進專案、壓縮檔或聊天；若遠端 Secret 已存在，不需重新輸入。
- 本次投票授權修正需要將 `FIRESTORE-RULES-v10.11.7-COMPLETE.rules` 完整發布至 Firebase Console；不需重新部署 Worker。
- 不會自動部署 Worker、發布 GitHub Pages 或合併 PR。

## 目錄

- `js/`：遊戲核心、網路同步、Bot 推理與發言策略。
- `workers/room-auth/`：伺服器端房間身分授權 Worker。
- `FIRESTORE-RULES-v10.11.7-COMPLETE.rules`：目前使用的可信座位與投票安全規則。
- `tests/`：單元與回歸測試。
- `CHANGELOG-v10.11.10.md`：本版變更紀錄。
- `TEST-REPORT-v10.11.10.md`：測試範圍與結果。


## v10.11.10：已開始房間的觀戰

新帳號可在賽局開始後以獨立觀戰身分進入；不建立玩家座位、不取得投票權，也不會成為房主。請參閱 `CHANGELOG-v10.11.10.md` 與 `INSTALL-v10.11.10.md`。
