# v10.11.5 部署說明：房間自動身分授權

本版新增獨立 Worker `gudong-room-auth`。它與既有 Gemini Proxy 完全分離；不要更動 `gudong-proxy`。

## 1. 部署前準備

需要：
- 可管理 Cloudflare Workers 的帳號。
- 可管理 Firebase 專案 `gudong-787878` 的帳號。
- Firebase 專案已啟用 Authentication 的 Anonymous provider。
- Firestore Database 已建立。

本版的 Firebase Web API Key 是公開前端設定值，已放在 `wrangler.toml` 的變數中。**Firebase Service Account 私鑰不是公開資料，絕對不要提交到 GitHub，也不要貼在聊天中。**

## 2. 建立 Firebase Service Account

在 Google Cloud Console 選擇專案 `gudong-787878`，建立專用 Service Account，例如 `gudong-room-auth-worker`。

授予它只足以管理 Firestore 文件的 IAM 權限（例如 Cloud Datastore User / Firestore User）。建立 JSON 金鑰並安全保存。不要使用 Firebase Web API Key 代替 Service Account。

## 3. 部署 Cloudflare Worker

在本目錄執行：

```bash
cd workers/room-auth
npm run check
npm test
npx wrangler login
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT
npx wrangler deploy
```

`FIREBASE_SERVICE_ACCOUNT` 的 Secret 值是完整 Service Account JSON 檔案內容。只貼進 Cloudflare 的 Secret 提示，不要放入任何 .js、.toml、README 或 GitHub Secret-free 變數。

`wrangler.toml` 已包含：
- `FIREBASE_PROJECT_ID=gudong-787878`
- Firebase Web API Key
- `ALLOWED_ORIGIN=https://kenofkr.github.io`

部署完成後，Cloudflare 會提供類似：

`https://gudong-room-auth.<你的帳號>.workers.dev`

實際 URL 以 Cloudflare 顯示值為準。

## 4. 設定前端 Worker URL

在 `js/config.js` 設定：

```js
ROOM_AUTH_URL: 'https://gudong-room-auth.<你的帳號>.workers.dev',
```

填入你部署後的實際 URL，不要保留尖括號範例。提交至本分支並部署 GitHub Pages。

測試 Worker：

```text
GET https://<實際 Worker URL>/health
```

預期回傳服務名稱 `gudong-room-auth` 與 schema `2`。

## 5. 部署 Firestore Rules

將 `FIRESTORE-RULES-v10.11.5-COMPLETE.rules` 的完整內容部署到 Firebase 專案 `gudong-787878` 的 Firestore Rules。

新版 Rules 的重點：
- Root 只允許 Worker/Admin SDK 建立與更新；瀏覽器無法修改 Root。
- 座位及 UID 綁定文件只允許 Worker/Admin SDK 寫入。
- 投票提交者必須有 active 的 seat/UID 綁定、Root `activePlayerIds`／`activeBindings` 對照，且 playerId 仍出現在房間文件的 `playerIds`。
- 封票完整性檢查以 Root 的可信真人名單計算應有 commitment，不採信公開 `playerAuth`。
- 原有 commitment、receipt、seal 的驗證架構保留；不允許公開票單 fallback。

**不要在新版 Rules 部署前先讓新版前端上線，也不要把舊版 bootstrap 腳本重新啟用。**

## 6. 首輪驗證

先使用新房號，不要拿 schema 1 舊房間測試。

建議測試順序：
1. 1 位真人開新房，確認 Root、seat、UID 文件由 Worker 自動建立並啟用。
2. 第 2 位真人加入，確認各自 UID 對應不同 server-issued playerId。
3. 相同暱稱的另一個 Firebase 帳號加入，確認不會冒領第一人的座位。
4. 逐步測試 1–8 位真人；Bot 不產生 UID 綁定，且真人可以取代 Bot。
5. 中斷並重新連線，確認同一 Firebase UID 找回同一座位。
6. 測試真人離席後 Bot 代位、原 UID 取回，以及房主移交／逾時接管。
7. 檢查獸首票與人物指認的 commitment、receipt、seal，確保 rules 不允許未綁定帳號提交。
8. 在瀏覽器開發者工具中確認 Worker 不可用時，線上加入會明確失敗，不會悄悄切成 solo。

## 7. 舊房間與回復

- schema 1 舊房間不會自動升級。請開新房間。
- `scripts/bootstrap-room-security.cjs` 已改成拒絕執行，因為它過去依賴可變更的公開欄位，不能作為可信身分證明。
- 若要回復舊版前端，必須同時審慎處理 Rules 版本；不可只回退前端後就保留不相容的新 Rules。
- 不要刪除或公開 Service Account Secret。
