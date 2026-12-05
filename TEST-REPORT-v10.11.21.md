# v10.11.21 — 測試範圍

## 新增測試

1. `tests/human-afk-rescue-regression.js`
   - 原真人離席後產生的可取回 Bot，在房主尚未授權時不得行動。
   - 一般預填 Bot 仍可依舊流程行動。
   - 該座位通過可信房主授權後才可行動。
2. `workers/room-auth/test/room-auth.test.mjs`
   - 可取回 Bot 才是授權候選。
   - 普通 Bot、非本局狀態、原真人已重新出現在玩家名單的座位不可授權。

## 發布前驗證

- 必須由 GitHub Actions 執行完整 `npm test` release-gate。
- Worker CI 通過後，合併至 main 才會觸發 Worker 正式部署流程。
- Pages 發布後，使用 Ctrl+F5 載入 v10.11.21，並以非 8888 測試房完成真人離席、房主按鈕、未授權等待、授權後代操、真人回房收回控制權的端到端測試。
- 不以單元測試取代正式多瀏覽器與 Firebase／Worker 環境驗證。
