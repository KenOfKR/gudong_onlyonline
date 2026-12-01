# v10.11.11 變更紀錄

## 降低可信房間授權流程的重複 Firestore 讀取

- Security.refresh() 優先使用由 Root snapshot listener 維護的授權快取，不再因每次房間 UI／投票進度事件重複讀取 Root。
- 本人 Seat／UID 綁定檢查加入 in-flight 去重與失敗重試冷卻；既有 watcher 與可信身份驗證不變。
- 獸首、人物指認與終局封票檢查加入併發去重、短冷卻及尾端補查，避免房間事件風暴反覆查詢整批提交標記。
- 成功建立封票證明後使用本機封票快取，避免重複執行封票交易。
- 不修改 Firestore Rules、角色能力、投票內容、封票條件、票單隱私或計分規則。

## 驗證限制

- 本次修正以 v10.11.10 的 room-security.js、net.js、index.html 與既有規則檔為基礎。
- 仍需在本機執行 npm test，並以 Firebase 測試房確認多人投票、封票與重新整理流程；GitHub 提交不等於正式 Firebase 端到端驗收。