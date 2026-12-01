# 古董局中局 v10.11.4 patchset

本交付是 **v10.11.3 的增量 patchset**，不是完整網站 ZIP。基底以 GitHub `main` 的 v10.11.3 為準；請先備份目前網站與 Firestore Rules，再把此資料夾的內容合併進 repository 根目錄。

本版本包含兩條互相獨立的改善：

1. **離線語音轉文字**：參考 Handy 的本機 Whisper + VAD 思路，但不把 Handy 桌面程式嵌入網頁；改用 browser-whisper + Silero VAD 在瀏覽器本機推論。
2. **線上投票票據與授權保護**：使用 Admin SDK 預先建立可信房主／玩家 UID 綁定與獨立封票證明；Firestore Rules 不再信任公開房間文件內可由登入玩家修改的 `hostAuthUid`、`playerAuth`、`voteSealRound` 或 `personVoteSealGameId` 作為票據授權根。

`js/core/rules.js` 不由本 patcher 修改；遊戲技能、角色、傳牌、發言、投票籌碼、勝負與計分規則均不在本次修改範圍。

## 重要限制與風險聲明

- GitHub Pages 的靜態網頁不能直接執行 Handy 的 Tauri/Rust 桌面二進位檔。此版使用瀏覽器模型，第一次必須連網下載執行元件與模型；模型預設 Whisper Small，約 586 MB。可切換 Whisper Base，約 206 MB。下載後模型由 browser-whisper 存在瀏覽器 OPFS，runtime 由 Service Worker 快取；瀏覽器若清除網站資料、儲存空間被回收或更換裝置，可能需要重新下載。
- 音訊由瀏覽器本機 VAD/Whisper 處理，本模組不把錄音送到遊戲後端；仍需 HTTPS 與麥克風權限。此為本機推論設計，不代表 Whisper 輸出百分之百正確。遊戲原有 `Voice.prepare()`、角色／獸首校正與玩家確認流程仍保留。
- GitHub Pages 無法替站點設定 COOP/COEP 標頭，threaded WASM 不保證可用；優先 WebGPU，必要時使用較慢的 WASM 相容路徑。實際速度與記憶體占用需在使用者裝置驗證。
- **必須先用 Firebase Admin SDK 建立 `GudongRoomSecurity` 根文件及真人座位／UID 綁定，再發布新 Rules。** 一般瀏覽器客戶端不能自我宣稱房主或建立座位授權。既有房間 4536 可依安裝步驟執行一次 bootstrap；之後每個新房間也需要在所有真人加入後 bootstrap 一次。後續新增真人座位時，再執行 bootstrap 以補入新映射。
- 本 patchset 仍保留目前遊戲以單一房間文件進行客戶端同步的架構，因此 `GudongOnlineGame/{roomDocId}` 的讀寫權限仍是「已登入玩家可讀寫」。這是為了不破壞現行 `Net.act()` 整份 room transaction。它代表惡意參與者仍可能竄改一般房間狀態或造成拒絕服務；本版的安全改進聚焦於 **票據、身份綁定與封票授權**，不能宣稱整個遊戲房間狀態已具備伺服器權威安全性。
- 現有 `_sealed` 是由公開 `roomId + gameId` 派生 XOR key 的混淆，不是真正加密。不要把它視為可抵禦惡意房間參與者的私密資料加密。若要完整保護遊戲角色／私有行動，需要下一階段把房間狀態移到可信 Cloud Functions／後端，由伺服器驗證狀態轉移。
- 本交付未推送 GitHub：目前 GitHub 連線對建立 branch 回傳 403 `Resource not accessible by integration`。請把 patchset 套到本機 clone 後自行 commit/push。沒有修改遠端 `main`。

## 檔案

- `js/offline-voice.js`：瀏覽器本機 Whisper + Silero VAD 語音供應器。
- `js/room-security.js`：可信房間根、座位 UID 綁定快取、封票證明監聽及授權同步。
- `sw.js`：版本化 app/runtime 快取；模型權重仍由 browser-whisper 存放 OPFS。
- `scripts/apply-v10.11.4-edits.cjs`：對 v10.11.3 專案作精確、單一錨點修改；先檢查 `VERSION.txt` 與遊戲規則 SHA，再在記憶體中驗證全部錨點，任何錨點不是剛好一處都會中止，不會盲目替換或局部寫入。
- `scripts/bootstrap-room-security.cjs`：Firebase Admin SDK 一次性安全根／座位綁定工具。
- `FIRESTORE-RULES-v10.11.4-COMPLETE.rules`：完整 Rules，依使用者在對話中提供的 Rules 整合，並新增票據安全授權。
- `.gitignore.v10.11.4.additions`：請把內容附加到專案 `.gitignore`，避免 Admin service-account JSON 被提交。
- `tests/`：本機語音 mock regression、Rules Emulator regression 與 patchset 靜態檢查。

## 套用程式碼

在 repository 根目錄，先把 patchset 的 `js/`、`scripts/`、`tests/` 內容合併複製到專案相同目錄，將 `sw.js` 放在網站根目錄。不要用整個 `js/` 資料夾取代原專案資料夾。

在 repository 根目錄執行：

```bash
node scripts/apply-v10.11.4-edits.cjs
```

此腳本會更新 `index.html`、`VERSION.txt`、`js/config.js`、`js/ui/home.js`、`js/voice.js`、`js/net.js`，並載入新增的兩個模組。它不會編輯 `js/core/rules.js`。

接著附加 `.gitignore.v10.11.4.additions` 的內容到 repository `.gitignore`。

## Firebase 安裝順序

**先不要直接發布新 Rules。請依序操作。**

1. 在 Firebase Console 匯出／複製目前 Rules 作為備份。
2. 確認房間文件 `GudongOnlineGame/v9_room_4536` 的 `hostId`、`hostAuthUid`、`playerAuth`、`playerIds` 正確。不要把 UID 或服務帳戶金鑰貼到聊天室。
3. 在 Google Cloud Console 建立具備該 Firebase 專案 Firestore 管理權限的 service account JSON，下載到 repository 以外的安全路徑。**不要把 JSON 放到 GitHub、不要交給任何人，也不要貼到聊天。**
4. 在本機安裝 Admin SDK 並建立安全根：

```bash
npm install firebase-admin
node scripts/bootstrap-room-security.cjs "C:\secure\serviceAccountKey.json" 4536 <你在 Firebase Console 核對過的房主 UID>
```

若省略最後的 UID 參數，腳本仍會核對房間內 `hostAuthUid` 與 `playerAuth`，但建議提供已核實的房主 UID 做二次防呆。腳本遇到既有身分衝突會停止，不會覆蓋。
5. 等待 bootstrap 成功後，再將 `FIRESTORE-RULES-v10.11.4-COMPLETE.rules` 全文貼入 Firestore Rules，發布。
6. 讓此房間兩位真人都重新載入／重新加入。投票按鈕會等安全根、自己的 seat 文件與 uid 文件都驗證成功後才開放；未完成授權時會 fail-closed，不會退回共用房間票單。
7. 新房間：所有真人先加入房間，房主確認 `playerAuth` 正確後，使用相同 Admin bootstrap 指令把房號改成新房號，再開始對局。若房間之後加入新真人，需再次執行 bootstrap 以新增該真人的 seat/uid 文件；既有對應衝突會拒絕覆蓋。

### 為什麼多了 Admin bootstrap？

若讓任何已登入的瀏覽器根據公開 `playerAuth` 自行建立安全根或座位 UID 對照，惡意玩家就能偽造自己是房主或冒領座位。因此安全根與不可變 seat/UID 文件必須由 Admin SDK 建立，Rules 禁止客戶端 create/update/delete 這些授權文件。

## 測試

目前此交付環境可執行：

```bash
node --check js/offline-voice.js
node --check js/room-security.js
node --check sw.js
node --check scripts/apply-v10.11.4-edits.cjs
node tests/offline-voice-regression.cjs
node tests/patchset-static-regression.cjs
```

Firestore Rules Emulator 測試需在完整專案根目錄安裝依賴並執行：

```bash
npm init -y  # 若此 repo 尚無 package.json，只需做一次
npm install --save-dev firebase @firebase/rules-unit-testing firebase-tools
npx firebase emulators:exec --only firestore --project demo-gudong-v10-11-4 --config firebase.emulator.v10.11.4.json "node tests/firestore-rules-emulator.cjs"
```

本工作階段沒有 Firebase CLI、rules-unit-testing 套件或可連線的正式 Firebase 專案，因此 Rules Emulator 與正式線上多人投票尚未實際執行；不得將靜態檢查視為 Rules 已通過 Emulator。

## 遊戲規則保護

`js/core/rules.js` 不在 patcher 的修改清單，也未包含在 overlay 的替換內容中。套用後請自行比對 `git diff -- js/core/rules.js` 應為空；角色技能、傳牌、發言、獸首真偽／擾亂、票數、勝負與計分規則不得因本版本變更。
