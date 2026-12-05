# v10.11.24 — 修正可信房主同步與 Bot 代操同意

## 問題

真人取回自己的 Bot 座位後，前端公開房主欄位可能與 Admin 寫入的可信 Root 房主不同步。若畫面上的 `room.hostId` 指向返回玩家，但 Root 的 `hostUid/hostPlayerId` 仍指向另一位有效真人，雙方的 `isCoordinator()` 都會失敗，造成「同意代操」按鈕消失或無法通過授權。

此外，舊版 UI 以本機快取的 `isBotTakeoverReady()` 作為顯示按鈕的必要條件，可能在 Root 快照尚未更新時提前隱藏按鈕。

## 修正

- 加入房間後重新讀取可信 Root；若 Root 指向另一位仍在房內、Seat/UID 綁定有效的真人房主，將公開 `room.hostId/hostAuthUid` 對齊 Root，不擅自移轉可信協調權。
- 加入 `[room-security][host-reconcile]` 與 `[room-security][fresh-room] security-ready` 診斷，顯示 public host 與 trusted host 的對齊狀態（不輸出 Firebase UID）。
- 「同意代操」不再被客戶端快取的 ready 狀態提前隱藏。按下後先重新讀取 Root，再由 Worker 驗證目前可信房主、房主 Seat/UID、目標真人 Seat/UID 是否已可信停用及 reclaimable。
- Worker 仍是唯一可以寫入 `botTakeoverApprovals` 的授權方；`permission-denied` 與 Seat/UID 不一致仍會被拒絕，不放寬 Rules 或 Worker 驗證。
- 保留一般 Bot 原有行為，以及真人以原 Firebase 身分取回座位的規則。

## 安全與資料

- 不修改 Firestore Rules。
- 不修改 Worker 授權邏輯。
- 不更動遊戲、投票、籌碼及結算規則。
- 不重置、刪除或清理任何房間資料。

## 發布

- 前端版本：v10.11.24
- Service Worker cache：`gudong-v10.11.33-shell`
- 更新資產：`js/room-security.js?v=10.11.33`、`js/ui/board.js?v=10.11.31`
- 完整 CI 通過後，仍須由真人驗證「返回房間後房主同意 Bot」的端到端流程。
