# v10.11.6 安裝與更新說明

## 更新本機專案

1. 將本壓縮檔解壓縮到新的資料夾，先不要覆蓋原本專案。
2. 在專案根目錄執行 `npm install`（若原環境已有 node_modules，可沿用）。
3. 執行 `npm test`，必須全數通過後才進行部署。
4. 先啟動本機網站測試房間加入，再更新正式網站。

## Cloudflare Worker（必要）

本版修正位於 `workers/room-auth/src/index.js`，**必須部署新版 Worker 才會修復線上 409／版本競爭問題**。在專案根目錄執行：

```powershell
cd workers/room-auth
npm run check
npm test
npx wrangler deploy
```

部署會使用專案內 `workers/room-auth/wrangler.toml`。該檔案保留壓縮檔原有本機修改。Cloudflare 上既有的 `FIREBASE_SERVICE_ACCOUNT` Secret 不需要重新輸入，也不要把金鑰放進專案或聊天。

`wrangler.toml` 的 `ALLOWED_ORIGIN` 以逗號分隔，已同時允許 `http://localhost:8000` 與 `https://kenofkr.github.io`；若實際正式網域不同，請把它加入白名單後再部署。

## 前端

`js/config.js` 的 `ROOM_AUTH_URL` 保留既有設定。正式網站要發布 v10.11.6 的前端檔案（含 `index.html`、`sw.js` 與 `js/`）。部署後用瀏覽器強制重新整理，確認頁面版本標示為 `10.11.6`。

## Firestore Rules

本版沒有修改 Firestore Rules，不需要重新部署 Rules。請保留目前已發布的 `FIRESTORE-RULES-v10.11.5-COMPLETE.rules`。

## 驗證順序

1. 房主在新分頁重新進入既有房間，確認同 UID 找回原 Player ID。
2. 第二位玩家加入，確認不會取得房主的座位。
3. 房主及第二位玩家完成一輪投票，確認票據提交與封存。
4. 再測試離席後 Bot 代位，以及同 UID 取回原座位。

若 Worker 仍回應 403，需看回傳的 `error` 原文；不要刪 Root、Seat 或 UID 文件來繞過授權檢查。
