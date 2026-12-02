# v10.11.12 變更紀錄

## 降低 Firestore 每日讀取量
- 房主遊戲心跳 12 秒 → 120 秒；房主授權心跳 12 秒 → 120 秒。
- 房主斷線判定 25 秒 → 300 秒（net.js、bot/driver.js 同步）。
- 目的：每次房間文件或授權文件寫入，每位玩家都會多算一次讀取；8 人房間閒置讀取量約降為原本的 1/10。
- 代價：房主關閉分頁但未正常離開時，其他玩家約需 5～7 分鐘才能接手。
- ROOM_STALE_MS 維持 10 分鐘（心跳須小於此值，否則閒置房間會被判定過期）。
- Worker 的 HOST_STALE_MS 維持 25 秒，不需重新部署 Worker。

## 不再對無法靠重送解決的錯誤重試（net.js）
- 新增 `isFinalFirestoreError()`：permission-denied、resource-exhausted（額度）、quota、unauthenticated、invalid-argument、not-found。
- 房間交易 `run()` 遇到上述錯誤立即停止（原本固定重試 3 次），並顯示明確提示。
- 交票寫入（票單、提交標記）不再把 resource-exhausted 當作可重試。
- 投票監聽中斷後的自動重試：遇到上述錯誤直接停止；其他錯誤最多重試 8 次（原本無上限）。
- 暫時性錯誤（aborted、unavailable、deadline-exceeded 等）仍照舊重試。

## 測試
- test_net_race / test_net_failover / test_bg_takeover 的「房主過期」情境調整為超過 300 秒門檻（程式邏輯不變）。
- 已知：tests/v10-10-4-concurrent-voting-regression.js 在 main 即失敗（測試環境未載入 room-security.js），未在此修正。
