# v10.11.61

- Worker 啟用座位後，從 Firestore server 重新確認可信 Root，再完成加入。
- Seat / UID 驗證改為 server 讀取。
- 新增授權刷新回歸測試。
- 升版並更新快取版本，讓瀏覽器取得新的 room-security.js。
- 不包含：房間 1225「回到牌桌變觀戰」問題（尚待確認 seat/ensure 的 409 原因）。
