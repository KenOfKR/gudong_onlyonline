# v10.11.8 變更紀錄

## 修正：獸首票單交易讀取錯誤的封票路徑

- `writeRoundBallotReceipt()` 原先錯把封票文件讀取為 `GudongOnlineGame/{room}/roundSeals/{key}`。
- 完整 Firestore Rules 將可信封票文件定義於 `GudongRoomSecurity/{room}/roundSeals/{key}`。
- 新增 `roundSealRef()`，讓獸首票單交易從正確的可信授權路徑讀取封票狀態。
- 更新 permission-denied 提示，不再要求部署過時的 `FIRESTORE-RULES-v10.10.6-VOTE-RECEIPTS.patch.txt`；現在指向 `FIRESTORE-RULES-v10.11.5-COMPLETE.rules`，並要求檢查實際被拒絕的文件路徑。
- 擴充多人投票回歸測試，斷言交易必須讀取 `GudongRoomSecurity` 下的 round seal，且不得讀取 `GudongOnlineGame` 下不存在的 round seal 路徑。

## 安全與規則

- 不修改 Firestore Rules。
- 不放寬票單、封票、UID 綁定或房主授權條件。
- 不修改角色、遊戲流程、投票計分與勝負規則。
- 保留 v10.11.7 觀戰功能。
