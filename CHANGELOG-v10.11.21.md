# v10.11.21 — 房主授權式真人座位代操

## 設計原則

真人離開進行中的線上賽局時，原座位仍可由 Bot 暫時佔位以維持回合結構，但**Bot 不會因為取代真人就自動取得行動權**。

## 變更內容

- 牌桌只在「原真人離席、可由本人取回」的 Bot 座位顯示代操狀態。
- 只有目前可信房主會在該座位看到「同意代操」；其他玩家只會看到「等待房主同意」。
- 房主不按下同意時，該 Bot 不會發言、查驗或投票；遊戲在需要該座位行動時保持等待，不設倒數或自動同意。
- 授權由 Cloudflare Room Auth Worker 驗證目前房主 Firebase UID、可信 Root、Seat／UID 綁定、本局 gameId 及目標 Bot 座位，再寫入 Admin-only Root。
- AI Driver 在排入工作與真正開始工作前雙重檢查授權；獸首投票與終局指認也不會略過未授權座位。
- 原真人以原本身分回來取回座位時，仍沿用既有精確身分取回流程；Worker 同時清除該真人座位的代操授權。已正式提交的動作保留，尚未提交的 Bot 工作因座位身分變更而失效。
- 新一局同步時清除上一局的授權；一般預先配置的 Bot 不受影響。
- 不變更角色能力、傳牌、發言順序、查驗、投票內容、計分或勝負規則；不新增 AFK 倒數。

## 部署

- GitHub Pages 前端資產版本：v10.11.21（Service Worker cache v10.11.30）。
- 必須部署更新後的 `gudong-room-auth` Cloudflare Worker，因新增 `POST /v1/seat/approve-bot-takeover`。
- 不需要修改 Firestore Security Rules；授權寫入由既有 Admin SDK Worker 完成，前端僅讀取可信 Root。
- 不需要重置房間或刪除任何對局資料。

## 回歸測試

- 新增 Driver 測試：未授權的人類替代 Bot 不可行動、一般 Bot 不受影響、授權後才可行動。
- 新增 Worker 測試：只接受進行中賽局的可取回 Bot，真人已返回或非代操 Bot 不可授權。
- 完整 release-gate 仍以 PR CI 的實際執行結果為準。
