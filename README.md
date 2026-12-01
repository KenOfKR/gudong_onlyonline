# 古董局中局 v10.11.5

Gemini-only 自主玩家系統。本版重點是線上房間身分授權重構；不修改《古董局中局》的角色技能、傳牌與發言順序、查驗、分票、投票規則或勝負計分。

## v10.11.5 重點

- 新增獨立 Cloudflare Worker：`workers/room-auth/`。使用 Firebase ID Token 驗證玩家身分，並透過伺服器端 Service Account 管理可信 Root、UID 與座位綁定。
- 線上人類玩家座位 ID 由 Worker 以安全亂數簽發；Bot 不建立 Firebase UID，也不佔用人類 UID 綁定。
- 支援 1–8 位真人玩家，並保留 Bot 代位、原 UID 重連及可取回座位流程。
- 線上加入不再以暱稱認領座位；授權或雲端讀取失敗時直接停止，不會降級成單機假裝成功。
- Firestore Rules 要求有效座位綁定為 active，且玩家 ID 同時存在於可信 Root `activePlayerIds`／`activeBindings` 與房間名單；封票完整性檢查不再依賴公開 `playerAuth`。瀏覽器不得更新可信 Root。
- 舊版 `scripts/bootstrap-room-security.cjs` 已停用，因為舊腳本會從可由用戶端修改的公開房間欄位推導可信身分。
- Gemini Proxy Worker 與遊戲規則模組未修改。

## 重要部署前提

**此分支的線上授權尚未啟用部署。** `js/config.js` 的 `ROOM_AUTH_URL` 目前刻意留空。請先依照 [INSTALL_v10.11.5.md](INSTALL_v10.11.5.md) 部署 `gudong-room-auth`，再把 Cloudflare Worker 的實際 URL 填入該設定，並部署新版 Firestore Rules。未完成部署前，線上加入會 fail-closed，不會退回舊授權路徑。

既有 schema 1 房間不會從 `hostAuthUid` 或 `playerAuth` 自動轉成新版 Root。請使用新房號開新房間；必須保留的舊房間需另做可信來源人工遷移。

## 主要目錄

- `js/`：遊戲核心、雲端同步、Bot 推理與安全授權前端。
- `workers/room-auth/`：獨立房間身分授權 Worker。
- `FIRESTORE-RULES-v10.11.5-COMPLETE.rules`：新版 Firestore 安全規則。
- `tests/`：既有回歸測試與模擬工具。

## 測試

在專案根目錄執行：

```bash
npm test
node tests/run-v10-11-3-regressions.js
```

Worker 單元測試位於 `workers/room-auth/test/`。GitHub Actions 會執行前端語法檢查、Worker 語法檢查與 Worker 單元測試。這些測試不取代正式 Firebase／Cloudflare 環境測試。
