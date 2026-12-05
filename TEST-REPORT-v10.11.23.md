# v10.11.23 — 投票封存身分與併發回歸測試

## 靜態回歸

- 獸首 Seal 的 `gameId` 必須來源於 `room.gameId`，不可把 `expectedValue/roundNum` 寫入 gameId。
- 獸首 `roundNum` 必須獨立寫入並限制為有效輪次。
- `createSeal()` 交易仍只讀取自己的 Seal 文件；不得讀取／版本鎖定父房間、Root 或 Commitment。
- `publishVoteProgress()` 不得直接對共用房間文件執行 `update({ voteProgress })`。
- `failed-precondition` 必須被分類為可重試交易衝突；`permission-denied` 必須維持不可重試。
- index.html 與 sw.js 的修改資產 URL 必須一致，且 Service Worker cache 必須遞增。

## 完整 CI

由 GitHub Actions 執行專案既有 `npm test` 完整測試門檻，包含語法檢查、Firestore Rules Emulator、trusted seal regression、線上房間與既有遊戲邏輯回歸。

## 真人端到端驗收（CI 不代替）

仍須在非正式測試房完成以下測試：
1. 八位真人全部留在房間，無人離席，完成獸首投票。
2. 確認所有人的 Receipt 與 Commitment 都提交後，Seal 的 gameId 等於該局 gameId，roundNum 等於該輪輪次。
3. 確認封存後自動讀取私人票單並完成結算。
4. 完成人物指認投票及最終結算。
5. 確認 Console 不再出現獸首 Seal gameId 為 `"1"`、`permission-denied` 或由 voteProgress 競爭造成的 failed-precondition。

房間 8888 與 5569 不作重置、刪除或清理測試。
