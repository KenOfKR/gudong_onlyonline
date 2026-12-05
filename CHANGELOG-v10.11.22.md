# v10.11.22 — 獸首投票封存併發衝突修正

## 問題

獸首票單與 Commitment 已經存在，但建立 GudongRoomSecurity/{room}/roundSeals/{gameId_rN} 時，Firestore 回報 failed-precondition。舊實作在同一個交易內讀取即時變動的房間文件、可信 Root、Seal 與所有 Commitment；Firestore 會為這些讀取加入版本前置條件。當其他分頁或玩家同時更新房間進度／座位資訊時，即使投票仍有效，也可能使封存交易因版本碰撞失敗。舊分類又把這類錯誤視為終止錯誤，造成該輪暫時無法自動完成封存。

## 修正

- 封存交易只讀取目標 Seal 文件，避免對整份可變動房間文件、Root 及 Commitment 建立不必要的 updateTime 前置條件。
- 不把安全檢查移到前端：目前房間階段、gameId、可信房主、activePlayerIds／activeBindings，以及每一份有效 Commitment，仍由既有 Firestore Security Rules 在 create 寫入時驗證。
- Seal 是 create-only；若其他分頁先建立同一份封存，會讀回文件，核對 roomId、gameId、sealedBy、schema 與 roundNum，一致時視為成功，絕不覆蓋。
- 對 failed-precondition、already-exists、aborted 的封存競爭進行有限次重新讀取與重試；耗盡後轉入既有退避重試。真正的 permission-denied 不會被當成暫時衝突吞掉。
- 更新前端版本與 Service Worker 快取，避免載入舊的交易邏輯。

## 相容性與資料安全

- 不修改 Firestore Rules；仍須使用已發布的 FIRESTORE-RULES-v10.11.7-COMPLETE.rules。
- 不修改任何投票規則、籌碼、Receipt、Commitment 或開票順序。
- 不刪除票單、不清空 Root、不重置任何房間資料。
- 不需要任何玩家離席來觸發封存。

## 發布

- 前端版本：v10.11.22
- Service Worker cache：gudong-v10.11.31-shell
- 變更範圍：js/room-security.js、前端載入版本、回歸測試與文件。
