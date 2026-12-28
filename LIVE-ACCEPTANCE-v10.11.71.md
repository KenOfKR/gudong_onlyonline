# v10.11.71 真人房間上線驗收清單

**狀態：待正式線上真人測試；以下項目目前一律不得標記為「實戰通過」。**

本清單是發版後的正式驗收門檻。自動化測試能證明程式規則與模擬資料流程，不能代替真實玩家登入、實際瀏覽器分頁、正式 Firebase / Cloudflare 部署或 D 關閉視窗的現場證據。

## 本版固定規則

- 線上房間只有 **8 位不同 Firebase UID 的真人**、**8 個不同座位索引**、座位皆為 active、**空席 0、電腦 0**，才能開始。
- 真人少於 8 位，一律不可開始；不得由房主、非房主、舊分頁、直接 Firestore 寫入或偽造畫面狀態繞過。
- Worker 以 GudongRoomSecurity Root 的 Worker 寫入 lastActivityAt（舊版只可退回 Worker 寫入的 heartbeatAt）判斷在席時間。瀏覽器自行更新 updatedAt 或公開房間欄位不算真人活動。
- Worker 每分鐘掃描 Firestore 房間文件，每次最多掃描一頁；單房間超過 10 分鐘沒有可信活動即寫入 Room 與 Root 的 forcedClosed 墓碑、清空 Root 有效座位授權。大廳只顯示最近 10 分鐘有 Worker 活動證據的線上房間，不等待全庫清理完才隱藏舊房間。
- forcedClosed 是永久墓碑。舊分頁、重新整理、重新加入、座位啟用、觀戰流程都不能復活該房間。
- 開局流程由 Worker 核發 30 秒短效許可；Firestore Rules 與開局 Firestore transaction 再驗證相同八人名單、UID 綁定、房主與房間版本。按鈕是否顯示不是安全判斷。

## 下一輪真人驗收（逐項必測）

每一項必須在部署完成後，以正式線上房間與真人帳號操作。測試結束前，請將結果保持為「待測」或「失敗」；只有附上證據才可改為「實戰通過」。

| # | 真人操作與必須觀察到的結果 | 自動化程式證據（不是實戰通過） | 真人結果 | 現場證據 |
|---|---|---|---|---|
| 1 | **8/8 真人、0 電腦**後按開始，成功進入遊戲。另以 0–7 位真人逐一嘗試，全部必須無法開始。 | Worker startEligibility 覆蓋 0–7 人、電腦、暫離、重複座位及重複 UID；Firestore Rules Emulator 驗證 7 人失敗、8 人無許可失敗、非房主失敗、可信房主持有效許可才成功。 | 待測 | 房號、8 位玩家 UID 對應／座位名單、開局後畫面、7 人拒絕紀錄 |
| 2 | 房主踢人後，原座位成為 vacancy；整局所有 gameplay mutation 都暫停，直到空位恢復為 8 位真人。 | Worker release regression 驗證 vacancy + UID revoke；Engine hasVacantOnlineSeats 對遊戲操作加鎖。 | 待測 | 踢人前後名單與座位、暫停操作畫面 |
| 3 | 第一位接手申請被房主拒絕；拒絕狀態與冷卻正確。之後另一個有效申請送出並由房主批准。 | Worker regression 驗證 reject cooldown、另一 UID 可申請、approved takeover 原子更新。 | 待測 | 拒絕畫面／申請 ID、第二次申請及批准畫面 |
| 4 | 批准完成後，申請者的觀戰項目立即從 Firebase 房間文件與畫面清除，不可同時是觀戰者及玩家。 | Worker removeSpectatorPresenceForUid 依 UID、playerId、seatId、observerId 清除；approved takeover test 驗證 spectator row 移除。 | 待測 | 批准前後同一房間的 spectator 名單／文件 |
| 5 | 被踢出的原 UID 已撤銷；原瀏覽器舊分頁不得再使用原座位、提交遊戲操作或重新啟用舊授權。 | Worker release regression 驗證 Root binding 移除、Seat/UID active:false；revoked identity regression 驗證舊 UID 不能重新 activate。 | 待測 | 舊分頁實際操作失敗、Firestore Seat/UID 授權狀態 |
| 6 | 原玩家用原 UID 回來並獲批准後，恢復原本顏色與同一個 seatIndex，不能取得新顏色或被擠到別座。 | Worker regression 驗證原 UID reclaim 回到 index 1、colorId green，並重新啟用該 UID。 | 待測 | 回來前後玩家顏色、座位索引與 UID 對照 |
| 7 | 房主接任申請先被拒絕，之後另一個有效接任申請獲批准；同一時間只能有一個可信房主。 | online-room-regression 驗證拒絕狀態同步；Worker host authority test 驗證非可信 UID 不得直接更換 Root host。 | 待測 | 拒絕／批准畫面、Root hostUid / hostPlayerId 前後值 |
| 8 | 多次加入、重新整理、觀戰及接手後，不得出現重複玩家 ID、同一 UID 多座、同一分頁重複觀戰項目。 | Worker 同時申請衝突測試；Net join idempotency regression；觀戰按 UID/ID 去重結構測試。 | 待測 | 完整 8 人名單、UID/玩家 ID 對照、spectator 名單 |
| 9 | **D 關閉整個瀏覽器視窗**。其他仍在線的真人觀察 D 的 spectator entry 在約 110 秒內消失；其他分頁／其他 spectator session 必須保留。 | 程式使用 20 秒 heartbeat、90 秒失效期限（最壞約 110 秒）及 pagehide 最佳努力清理。模擬事件或靜態測試不能算 D 真的關閉視窗。 | 待測（必須真人見證） | D 視窗關閉的實際錄影／見證紀錄、關閉時間、清除時間、其他 session 前後仍存在的截圖 |
| 10 | 大廳不顯示舊／逾時房間；舊房間由 Worker 強制關閉；任何狀態在超過 10 分鐘沒有 Worker 驗證活動後均關閉。少於 8 真人絕對不能開局；只有完整 8 真人才可以。 | Worker all-status idle tests、Root-only activity tests、分頁 sweep integration test、lobby stale filter regression、0–7 start gate 與 Firestore Rules emulator tests。 | 待測 | 大廳前後、Worker maintenance cleanup 統計、Room/Root 墓碑、7 人拒絕與 8 人成功紀錄 |

## 發版後部署核對

1. GitHub Actions Worker syntax and regression tests 必須成功。
2. GitHub Actions 根目錄 v10.11.13 CI 必須成功（包含 Firestore Emulator）。
3. Cloudflare Worker gudong-room-auth 部署步驟必須成功，且 /health 回報 idleTimeoutMs: 600000、roomCleanupCron: every minute。
4. Firebase Firestore Rules 必須真的部署 FIRESTORE-RULES-v10.11.17-COMPLETE.rules；只更新 GitHub 檔案不算。firestore-rules-deploy 若因缺少 FIREBASE_SERVICE_ACCOUNT 而跳過，必須使用有權限的 Firebase CLI 手動部署並驗證。
5. GitHub Pages 與 Service Worker 必須載入 v10.11.71；確認瀏覽器沒有繼續執行舊快取。
6. Worker /maintenance/room-cleanup 應可查到 lastCompletedAt、lastCompletedScanned、lastCompletedForceClosed 與 idleTimeoutMs，而且後續每分鐘持續更新。

**禁止事項：** 不得把單元測試、模擬 Firestore、CI 成功、Worker 部署成功或靜態程式碼檢查寫成上述 10 項「真人實戰全通過」。第 9 項沒有 D 真正關閉視窗的現場證據，永遠不得標記通過。
