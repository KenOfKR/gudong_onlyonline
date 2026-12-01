# v10.11.11 安裝與驗收

1. 更新 GitHub Pages 的主分支後，等待 Pages 完成發布。
2. 在瀏覽器強制重新整理（Ctrl + Shift + R），確認標題為 `v10.11.11`。
3. 開啟 DevTools → Network，確認 `js/room-security.js?v=10.11.11` 與 `sw.js` 已更新。
4. 執行完整本機回歸測試：

   ```powershell
   npm install
   npm test
   ```

5. 使用測試房驗收：多人獸首投票、8/8 後封票、人物指認封票、投票中重新整理恢復本人票單。
6. 觀察 Firestore Network 請求：房間 UI／投票進度更新不應再造成每次都重新讀取 Root、Seat、UID 與整批提交標記。

## Firebase Rules

本版沒有修改 Firestore Rules，也不要求部署新的 Rules。若你曾在 Firebase Console 手動套用本機優化版，請以專案內 `FIRESTORE-RULES-v10.11.5-COMPLETE.rules` 還原；部署前請先在 Rules Playground／測試專案驗證。這份規則檔是 GitHub 目前保存的基準，不代表我能讀取或直接改寫你的 Firebase Console 現行 Rules。

## 限制

GitHub 程式碼更新不等於 Firebase／Cloudflare 部署成功；正式多人端到端測試仍需在你的測試房完成。