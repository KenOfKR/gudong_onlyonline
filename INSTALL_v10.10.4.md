# v10.10.4 安裝／更新

1. 備份目前網站與 Firebase 房間資料。
2. 將 ZIP 內容完整更新到網站部署目錄；不要只替換單一 JS 檔案。
3. 八位玩家都重新載入 v10.10.4；尤其房主必須重新進入房間，完成 Firebase Auth UID 與投票協調者同步。
4. 在 Firebase Console → Firestore Database → Rules，把 `FIRESTORE-RULES-v10.10.4-VOTE-RECEIPTS.patch.txt` 的四組巢狀 match 合併至既有 `GudongOnlineGame` 規則：獸首票的 `roundVoteReceipts`、`roundVoteCommitments`，以及人物指認票的 `personVoteReceipts`、`personVoteCommitments`。這是規則片段，不是完整規則檔，不能直接覆蓋目前全部規則。
5. 確認既有房間文件更新規則允許經驗證的目前房主更新公開 `voteSealRound`、`personVoteSealGameId` 欄位。封票旗標只能由現有房主授權邏輯控制，不要開放所有玩家任意更新。
6. 確認房間文件公開 metadata 可帶 `playerAuth`、`hostAuthUid`、`playerIds`；這些欄位只用於 Firestore Rules 驗證身份、主持權及合法指認目標，不含票向。
7. 部署前檢查是否存在 `match /{document=**}` 等廣泛讀寫允許。Firestore 規則的 `allow` 條件採 OR；若 catch-all 仍允許任何登入者讀取，子集合較嚴格的規則不會覆蓋它，暗票隱私就無法成立。
8. 用測試房間分別完成八人同時獸首投票及八人人物指認：前七人完成時，房主只能看到無票向提交標記，不能查詢票向；第八人完成後才封票、讀取 receipt 並開票。確認每位玩家都看到伺服器已確認，包含零籌碼棄票。

## 流程行為

- 每位真人先提交自己的私人票單，再寫入不含票向／目標的提交標記。正籌碼票不可覆蓋；零籌碼棄票則保留原行為，可在公開封票前補交正式票。
- 相同票單重送是冪等操作；不同票向不能覆蓋已提交票單。
- 獸首票需收齊所有真人標記及 Bot 原有票後，房主才發布 `voteSealRound`；人物指認需收齊所有真人標記及 Bot 原有指認後，房主才發布 `personVoteSealGameId`。
- 房主只有在封票後才能讀取私人票單並透過既有 `Engine.vote()`／`Engine.personVote()` 執行權威結算。
- 房主的 AFK 判斷會使用已到達的無票向標記跳過已提交玩家；這不會公開票向。

## 重要限制

本次程式、Mock Firestore 併發與兩階段保密流程已測試；未使用你的 Firebase 專案憑證部署 Security Rules，也未完成真實多裝置 Firestore 端到端測試。規則部署與權限驗證完成前，不應宣稱正式線上環境已驗收。
