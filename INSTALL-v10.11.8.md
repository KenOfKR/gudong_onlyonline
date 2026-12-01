# v10.11.8 安裝與更新

1. 解壓縮完整專案。
2. 在專案根目錄執行 `npm install`、`npm test`。
3. 使用本機靜態伺服器啟動專案，確認頁面版本顯示 `v10.11.8`。
4. 以 `Ctrl+Shift+R` 強制重新整理；若仍顯示舊版，檢查 Service Worker 是否已更新。
5. 再進入測試房提交獸首票。

## Firestore Rules

本版修正的是前端交易讀取封票文件的路徑，不需要重新部署 Firestore Rules。保留已部署的 `FIRESTORE-RULES-v10.11.5-COMPLETE.rules`。

封票證明文件位置為：

`GudongRoomSecurity/{roomDocId}/roundSeals/{gameId}_r{roundNum}`

私人獸首票單仍位於 `GudongOnlineGame/{roomDocId}/roundVoteReceipts/...`。兩者是不同集合，不可互換。

本版不要求重部署 `gudong-room-auth` Worker，因為修改不在 Worker。也不會自動部署 GitHub Pages。
