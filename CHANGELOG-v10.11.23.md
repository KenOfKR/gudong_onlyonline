# v10.11.23 — 修正獸首封存身分與房間交易衝突

## 從 2026-12-05 的 Console 確認的問題

1. 獸首封存建立請求把 `gameId` 寫成字串 `"1"`，而不是房間實際的 `gameId`（例如 `g_mxa519mo_a47l`）。原因是 `createSeal()` 將獸首輪次參數誤當作遊戲 ID；既有 Rules 正確要求 `data.gameId == room.gameId`，因此 Firestore 回覆 `permission-denied`。
2. 投票進度曾透過獨立的 `update({ voteProgress })` 寫回多人共用的房間主文件。封存流程同時也必須交易更新該文件的 `voteSealRound`／`personVoteSealGameId`，兩個寫入可能互相撞版本，造成 `failed-precondition`。本版將進度寫入排進 `Net.actOnRoom()` 的共用交易佇列。

## 修正

- Seal 的 `gameId` 一律取自 `room.gameId`；獸首 `roundNum` 獨立存入 `roundNum` 欄位，並檢查輪次範圍。
- `voteProgress` 改由 `Net.actOnRoom()` 共用交易佇列寫入，不再直接呼叫獨立 `update()`；同一分頁會依序完成進度同步與封存交易，其他分頁的版本碰撞則走有限次重試。投票 Receipt 與 Commitment 仍照原有私人子集合流程同步。
- 把 Firestore `failed-precondition` 納入有限次交易重試分類，讓房間交易在版本衝突後重新讀取最新快照再執行；真正的 `permission-denied` 不重試、不放行。
- 更新前端資產版本及 Service Worker cache，避免瀏覽器繼續載入舊版封存參數邏輯。

## 安全與相容性

- 不修改 Firestore Security Rules，不降低 trusted Root、active binding、Seal 或 Commitment 的驗證要求。
- 不改票單內容、票向隱私、籌碼計算、棄票規則或開票順序。
- 不修改 Worker。
- 不刪除、不清理、不重置任何房間資料；不要求玩家離席。

## 發布狀態

- 前端版本：v10.11.23
- Service Worker cache：`gudong-v10.11.32-shell`
- 更新資產：`js/room-security.js?v=10.11.32`、`js/net.js?v=10.11.30`、`js/core/firestore-retry.js?v=10.11.15`
- 本版仍需完成非正式測試房的八位真人端到端驗收；CI 通過不等於已實際驗證多人對局。
