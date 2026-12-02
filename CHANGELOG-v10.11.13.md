# v10.11.13 — 人工座位管理與零定期在線心跳

## 變更內容

- 移除真人 AFK 自動偵測、10 秒救援倒數、AFK 自動 Bot 接管及每秒 UI 檢查。
- 移除前端房主 `hostBeat` 定期更新及可信 Worker `/v1/authority/heartbeat` 定期呼叫。
- Bot 協調權改由明確的房主身分控制；不再依照逾時自動選出新協調者。
- 新增「手動接任房主」操作；真人必須明確確認，Worker 仍驗證 Firebase UID 與可信座位。
- 進行中遊戲由房主手動踢人時，該座位立即由 Bot 接手，並保留原玩家 ID／UID 綁定的重新接管資格。
- 原玩家回來時，仍須通過原 Firebase UID、Seat、Worker reclaim reservation 驗證；Bot 期間已發生的行動不回滾。
- 保留投票 Receipt、Commitment、Seal、Firestore Rules 與原有遊戲規則。

## 相容性與部署

- 不修改 Firestore Security Rules。
- 不修改 Cloudflare Worker 程式；沿用現有 `/v1/authority/transfer`。舊版 heartbeat API 僅保留相容，不再由 v10.11.13 前端定期呼叫。
- 需要更新 GitHub Pages 前端檔案；不需要重新部署 Worker 或 Firestore Rules。
- 若舊版分頁仍開著，它可能繼續送出舊版心跳；建議所有玩家重新整理至 v10.11.13。

## 安全注意

Worker 的既有 25 秒 stale 門檻只在真人明確按下「手動接任房主」後才會被檢查，不會自行觸發接管。若原房主最近仍送出舊版心跳，接任可能暫時被拒絕；請稍候再按一次。
