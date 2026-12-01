# v10.11.4 安裝速查

詳細安全說明、遷移條件及限制請見 `README-v10.11.4.md`。

1. 從 `KenOfKR/gudong_onlyonline` 的 v10.11.3 `main` clone 最新版本並備份。
2. 把本 patchset 的 `js/`、`scripts/`、`tests/` 合併到同名目錄；把 `sw.js`、Rules、emulator config、`VERSION.txt` 和文件放到 repository 根目錄。不要用 overlay 的 `js/` 覆蓋整個專案 `js/` 資料夾。
3. 將 `.gitignore.v10.11.4.additions` 附加到 `.gitignore`。
4. 從 repository 根目錄執行：

   ```bash
   node scripts/apply-v10.11.4-edits.cjs
   ```

   若基底不是 v10.11.3 或 `js/core/rules.js` SHA 不符，腳本會停止，不會套用。
5. 先備份現有 Firestore Rules。使用 Admin SDK 建立房間 `GudongRoomSecurity` 根與真人座位綁定：

   ```bash
   npm install firebase-admin
   node scripts/bootstrap-room-security.cjs "C:\\secure\\serviceAccountKey.json" 4536 <verified-host-uid>
   ```

   Service Account JSON 必須放在 repository 以外，不要上傳或提交。
6. 確認 bootstrap 成功，再把 `FIRESTORE-RULES-v10.11.4-COMPLETE.rules` 全文發布到 Firebase Console。不要把它當成 patch 片段；它是本專案目前規則的整合版本。
7. 真人玩家重新載入／加入房間。安全 seat/UID 文件不存在或不匹配時，投票保持鎖定，不會退回舊的共用房間投票。
8. 新房間需在所有真人加入且 `playerAuth` 綁定正確後執行 bootstrap；之後有新真人加入時重新執行，腳本只新增缺漏映射，不覆寫衝突。

## 語音模型

在發言面板點「下載／準備模型」。預設 Whisper Small 約 586 MB；可選 Whisper Base 約 206 MB。第一次需要網路。完成後模型在此瀏覽器的 OPFS，runtime 由 Service Worker 快取；重新載入一次，確認 Service Worker 已啟用，再測試離線。清除網站資料可能移除模型。
