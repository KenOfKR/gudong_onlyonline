# v10.11.13 安裝與更新

1. 更新 GitHub Pages 的前端檔案至 v10.11.13。
2. 所有玩家重新整理頁面，確認版本標示為 v10.11.13。
3. 不需要更改 Firebase Security Rules。
4. 不需要重新部署 `gudong-room-auth` Worker；本版使用既有 `/v1/authority/transfer` API。
5. 進行中遊戲由房主按玩家座位上的 ✕，確認後由 Bot 接手。
6. 原玩家回來時，使用原本 Firebase 帳號登入，Worker 驗證後可重新接管自己的 Bot 座位。
7. 若原房主突然離線，其他真人可按房號旁的「手動接任房主」。若 Worker 表示原房主心跳尚未逾時，稍候再按一次。

## 驗收

- 無 AFK 倒數／在線提示／自動接管。
- 前端不再每 120 秒寫入 `hostBeat` 或呼叫 Worker heartbeat。
- 手動踢人後 Bot 立即接手。
- 原 UID 可重新接管自己的 Bot；其他 UID 不可冒領。
- 手動接任房主後，只有取得 Worker 可信授權的瀏覽器協調 Bot 與封票。
