## v10.11.9 投票進度顯示

獸首投票與終局人物指認會顯示全員提交進度及尚未投票人數。畫面只同步總數，不會公開誰已投票、票向、籌碼或指認目標；封票仍由原有私密 marker 與可信 seal 流程決定。觀戰者也能讀取彙總進度。

請參閱 [v10.11.9 安裝說明](INSTALL-v10.11.9.md)、[變更紀錄](CHANGELOG-v10.11.9.md) 與 [測試報告](TEST-REPORT-v10.11.9.md)。

# 古董局中局 v10.11.9

Gemini-only 自主玩家系統。本版修復線上房間重新加入／可信座位授權競爭，並加入跨三局的公開資訊與票型推理，以及許願資訊揭露策略。**不修改遊戲角色、傳牌順序、發言順序、查驗、分票、投票、封票或勝負計分規則。**

## v10.11.9 變更重點

### 獸首投票權限錯誤修正（本版核心）

- 修正 `writeRoundBallotReceipt()` 將可信封票證明錯讀到 `GudongOnlineGame/{room}/roundSeals` 的路徑錯誤。
- 現在依完整 Firestore Rules，從 `GudongRoomSecurity/{room}/roundSeals` 讀取封票證明。
- 新增多人併發投票回歸斷言，避免未來再次把可信封票文件放到錯誤集合。
- 不需要重新部署 Firestore Rules 或 `gudong-room-auth` Worker；必須更新前端檔案並載入 v10.11.9。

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

請先看 [v10.11.9 安裝與更新說明](INSTALL-v10.11.9.md)。在專案根目錄執行：

```powershell
npm install
npm test
```

本版測試涵蓋修改模組語法、Worker 9 項單元測試、既有座位與重新加入回歸，以及新增的多局推理／許願揭露策略回歸。測試不取代正式 Firebase 與 Cloudflare 環境的多人端到端驗證。

## 部署注意

- `workers/room-auth/` 是獨立 Cloudflare Worker；v10.11.9 的投票路徑修正不需要重新部署 Worker。若此前尚未部署 v10.11.7 的座位授權修正，仍需依該版部署說明處理。
- `workers/room-auth/wrangler.toml` 保留本機來源設定，並同時允許 GitHub Pages 網域。
- 既有 Cloudflare `FIREBASE_SERVICE_ACCOUNT` Secret 不應放進專案、壓縮檔或聊天；若遠端 Secret 已存在，不需重新輸入。
- 本版沒有修改 Firestore Rules，無須重新部署 Rules；保留已發布的 `FIRESTORE-RULES-v10.11.5-COMPLETE.rules`。
- 不會自動部署 Worker、發布 GitHub Pages 或合併 PR。

## 目錄

- `js/`：遊戲核心、網路同步、Bot 推理與發言策略。
- `workers/room-auth/`：伺服器端房間身分授權 Worker。
- `FIRESTORE-RULES-v10.11.5-COMPLETE.rules`：目前使用的可信座位與投票安全規則。
- `tests/`：單元與回歸測試。
- `CHANGELOG-v10.11.9.md`：本版變更紀錄。
- `TEST-REPORT-v10.11.9.md`：測試範圍與結果。


## v10.11.9：已開始房間的觀戰

新帳號可在賽局開始後以獨立觀戰身分進入；不建立玩家座位、不取得投票權，也不會成為房主。請參閱 `CHANGELOG-v10.11.9.md` 與 `INSTALL-v10.11.9.md`。
