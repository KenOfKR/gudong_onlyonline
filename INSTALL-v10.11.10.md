# v10.11.10 安裝與更新說明

1. 解壓完整專案到新的資料夾，不要覆蓋或刪除舊版本的個人資料。
2. 在專案根目錄執行：

   ```powershell
   npm install
   npm test
   ```

3. 使用你原本的本機 HTTP Server 啟動新版，例如：

   ```powershell
   npx http-server . -a 127.0.0.1 -p 8000 -c-1
   ```

4. 瀏覽器強制重新整理（`Ctrl + Shift + R`），確認頁面標題顯示 `v10.11.10`，並確認 Network 載入的 `net.js`、`console.js` 查詢參數也為 `v10.11.10`。

## 本版驗收方式

- 進入一個仍在投票中的測試房間。
- 提交一張獸首票後重新整理頁面。
- 確認短暫顯示「正在確認你是否已提交本輪票單」，完成後顯示「伺服器已確認收到你的投票」，且不再出現籌碼配置與「確認投出」按鈕。
- 若提交的是 0 籌碼棄票 `{}`，重新整理後也必須顯示已提交狀態。
- 終局人物指認階段同樣驗證：提交後重新整理，應恢復本人已提交狀態，不應再次顯示指認對象選擇按鈕。

## 部署注意

- 本版只修改前端的本人票單恢復與投票 UI，不修改 Firestore Rules 或 `workers/room-auth/` Worker。
- 不需要重新部署 Firestore Rules，也不需要重新部署 Cloudflare Room Auth Worker。
- 本 ZIP 不會自動推送 GitHub、發布 GitHub Pages 或部署 Worker；若要更新正式網站，仍需將此版本發布到你的 GitHub Pages。
- 不要把 Firebase UID Token、Cloudflare Secret 或任何 API Key 貼到聊天或提交到 Git。
