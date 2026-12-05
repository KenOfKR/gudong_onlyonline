# v10.11.22 — 獸首投票封存併發回歸測試

## 靜態回歸

- 封存 transaction 必須讀取目標 Seal 文件，以維持 create-only 與既有 Seal 冪等檢查。
- 封存 transaction 不可讀取／版本鎖定父房間、Root 或 Commitment 文件。
- 併發建立同一 Seal 時，必須讀回並核對既有文件；相同內容視為成功，不同內容拒絕覆蓋。
- 併發版本錯誤須有限次重試；耗盡後交由既有退避機制處理。
- 真正的 Firestore 權限錯誤仍不得自動降級或跳過 Rules。
- index.html 與 sw.js 的資產 URL 必須一致，且 Service Worker cache 與 app-shell 版本同步。

## 完整驗收

由 GitHub Actions 執行完整 npm test，包含 Firestore Rules emulator、trusted seal regression、線上房間、座位取回、隱私與既有遊戲規則回歸。

CI 通過後，仍須在非正式測試房完成多分頁／多人同時提交票單的端到端驗收，確認不需任何玩家離席即可完成可信封存及開票。房間 8888 不作重置或資料清理測試。
