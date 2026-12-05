# v10.11.24 — 可信房主與 Bot 代操回歸測試

## 靜態回歸

- 加入房間時必須讀取 Admin 寫入的 trusted Root。
- Root 指向另一位有效真人房主時，公開 `room.hostId` 必須對齊該 Root；不可讓 public host 與 trusted coordinator 分裂。
- 無法確認 Root 房主 Seat/UID 仍有效時，不得自行授予協調權。
- `approveBotTakeover()` 必須在檢查 `isCoordinator()` 前重新讀取 Root。
- UI 不得以本機快取的 `isBotTakeoverReady()` 隱藏代操請求；最終批准仍由 Worker 驗證所有 Seat/UID、Root 與 Bot reclaim 狀態。
- index.html 與 sw.js 的資產 URL 必須一致，Service Worker cache 必須與 engine app-shell 版本一致。

## 自動化測試

完整 `npm test` 會執行：
- 語法檢查。
- Firestore Rules Emulator。
- `trusted-seal` 回歸。
- `online-room-regression`（包含本版 trusted host reconciliation 與 Bot approval 靜態斷言）。
- 手動座位管理、Bot 取回、隱私與既有遊戲邏輯回歸。

## 真人端到端驗收（自動測試不代替）

在非正式測試房驗證：
1. 真人離席後，同一座位由 reclaimable Bot 接手。
2. 可信 Root 將離席真人標記為 inactive/reclaimable。
3. 房主重新載入／取回原座位後，public host 與 trusted Root host 保持一致。
4. 目前可信房主可看到「同意代操」，點擊後 Worker 寫入對應 Bot 的 approval。
5. Bot 僅在 Worker 確認 approval 後開始動作；真人返回時 Bot 立即停止並恢復真人座位。

測試不得重置、刪除或清理既有房間 8888、5569。
