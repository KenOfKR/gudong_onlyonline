# v10.10.4 測試報告 — 八人併發投票可靠性

## 測試摘要

- v10.10.4 針對性回歸：6/6 通過。
- 歷史核心回歸：68/68 通過（14 批）。
- JavaScript 語法檢查：148/148 檔案通過。
- 舊版 AFK、UI、投票政策、棄票政策、網路競爭／接管相關 smoke tests：通過。
- Python TTS 伺服器模組 `compileall`：通過。
- 八人獸首投票與八人人物指認投票：兩階段提交、封票、權威結算通過。

## 根因判定

v10.10.3 的線上真人獸首票與最終人物指認票都透過 `Net.act()` 對同一份 Firestore 房間文件執行交易。八位真人同時提交時，八筆交易集中競爭同一文件，形成 transaction contention 與單文件寫入熱點。舊版 10 秒 `Promise.race` 不會取消 Firebase 底層交易，外層重試可能與尚未完成的交易重疊。舊 UI 亦沒有可靠等待伺服器收件確認。

這些是由 v10.10.3 程式碼確認的架構缺陷；沒有故障當局的 Firestore 錯誤事件或網路紀錄，因此無法反推特定玩家當時實際收到的錯誤碼。

## 修正架構

獸首票使用 `roundVoteReceipts` 與 `roundVoteCommitments`；最終人物指認票使用 `personVoteReceipts` 與 `personVoteCommitments`。每位真人先寫自己的私人票單，再寫不含票向／目標的提交標記；正籌碼票不可覆蓋，零籌碼棄票可在封票前補交。房主收齊八位真人標記並確認 Bot 原有投票完成後，才分別更新 `voteSealRound` 或 `personVoteSealGameId`；封票後才查詢票單並呼叫既有 `Engine.vote()`／`Engine.personVote()` 完成一次權威結算。

AFK 判斷亦使用房主已收到的無票向標記跳過已完成投票者，避免暗票未開封期間把已提交玩家誤判為未行動。標記集合僅留在房主端非序列化記憶體，不進入房間主文件。

## 八人併發與暗票保護測試

`tests/v10-10-4-concurrent-voting-regression.js` 以可注入衝突、暫時性寫入失敗及延遲提交的 Mock Firestore 模擬八個不同 Firebase Auth 身分：

1. 八位真人各自寫入獨立的獸首票 receipt 與 marker，不再同時改寫房間主文件。
2. 對其中一張票的第一次寫入注入 `unavailable`，確認安全重試後只保存一份票據。
3. 暫停第八位提交 marker；前七份 marker 到齊時，房主不查詢票向，封票欄位不改變。
4. 第八份 marker 寫入後才封票；封票同步後才訂閱 receipt，八張票（包括零籌碼棄票）恰好結算一次。
5. 同樣測試最終人物指認票：前七份 marker 不會暴露指認目標，第八份到達才封票並結算八張指認。
6. 相同內容重送是冪等成功；正籌碼票不能覆蓋；空白棄票可在封票前補交，封票後不能修改。
7. AFK 測試確認前七位已提交玩家不會被誤判為未投票；第八位仍可被正常識別為待提交者。新房主必須等到 marker 初始快照回來才啟動投票階段 AFK 判斷，避免載入中的空集合造成誤接管。
8. 提交 UI 只有收到伺服器確認才清除玩家選擇；失敗保留原票並顯示原因。

## 測試執行

- `node tests/run-v10-10-4-regressions.js`：6/6 targeted。
- `node tests/run-v10-9.1-all-regressions.js`：68/68 歷史回歸。
- `node tests/v10-10-4-concurrent-voting-regression.js`：八人獸首票與人物指認票兩階段併發回歸。
- `node --check`：全專案 JavaScript 語法掃描。
- 另外執行既有 AFK、UI、投票政策、棄票政策、Firestore 競爭及主機接管測試。

## 規則核心未變確認

`js/core/rules.js` SHA-256 與 v10.10.3 基底完全相同：`0c1e6b8e8605098a3b848c7958ebbac6c69ad110ece10f84c39efadee1e94b16`。本次只改線上收票、提交確認、封票與同步流程。

## 未完成的線上驗證（重要）

- 專案 ZIP 未包含 Firebase Console 目前實際部署的 Security Rules；未替使用者部署規則。
- 必須合併 `FIRESTORE-RULES-v10.10.4-VOTE-RECEIPTS.patch.txt` 的四組子集合規則，並確認沒有寬鬆 catch-all 規則授權所有登入者讀取票據子集合。
- 既有房間文件更新規則必須允許目前房主更新公開 `voteSealRound` 及 `personVoteSealGameId`。
- 未使用正式 Firebase 專案做真實八裝置端到端測試；併發、封票與權限隔離測試使用 Mock Firestore。
- 所有玩家與房主必須使用 v10.10.4，並重新進入房間建立 Firebase Auth UID 綁定。

規則部署完成前，正式線上票據寫入若遭拒絕會顯示錯誤並保留玩家選擇；系統不會回退到舊的共用房間文件投票路徑。
