# Firestore Rules v10.11.6 安裝說明

本版修正 4372 類型房間在線上私密投票階段的授權判斷。

## 變更內容

- 獸首及人物指認票據讀取與建立改以 Admin SDK 專用 Root 文件的 `activePlayerIds`、`activeBindings` 作為有效身分錨點。
- 仍要求 Root 為 schema 2、玩家在 Root 的有效名單中、UID 與 Player ID 對應正確，且玩家仍存在公開房間的 playerIds。
- Seat／UID 文件及 generation-scoped 路徑仍保留，供 Worker 座位生命週期、本人 Seat/UID 讀取與接管流程使用。
- 不放寬匿名或未綁定使用者權限；不允許客戶端寫入 Root；不改變票據內容、封票流程、投票規則或遊戲計分。

## 發布方式

1. 開啟 Firebase Console 的 `gudong-787878` 專案。
2. 進入 Firestore Database → Rules。
3. 將完整的 `FIRESTORE-RULES-v10.11.6-COMPLETE.rules` 內容取代編輯器現有內容。
4. 按下 **Publish**，確認 Rules 發布成功。

只貼上但未按 Publish 不會更新正式授權規則。

## 部署範圍

- 必須發布這份 Firestore Rules。
- 不需要重新部署 Cloudflare `gudong-room-auth` Worker。
- 不需要更動前端 JS、Service Worker 或遊戲資料。
