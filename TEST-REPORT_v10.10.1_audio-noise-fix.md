# v10.10.1 安靜播報修正測試報告

## 測試摘要

| 項目 | 結果 |
|---|---:|
| 既有策略／玩法回歸 | 68/68 通過，14 批 |
| Neural TTS 前端與遊戲結束停播 | 通過 |
| 安靜播報／技能線索去重 | 通過 |
| Neural TTS Python 閘道測試 | 通過 |
| JavaScript 語法檢查 | 138/138 通過 |
| Python 編譯檢查 | 2/2 通過 |
| 遊戲規則檔 SHA-256 | 與 v10.10.0 完全一致 |

## 關鍵測試涵蓋

- 舊版儲存的 `fallback:true` 會強制遷移為 `false`；即使舊設定再寫入，也不會啟用瀏覽器系統語音。
- `js/voice.js` 不存在 `speechSynthesis.speak()` 或 `new SpeechSynthesisUtterance` 的 AI 播報路徑。
- 神經語音服務失敗時靜音略過，不呼叫 Google／Windows 語音。
- 使用實際 `Net.commit(gameover)` 觸發停播；測試 mock 音訊已進入播放後，驗證 `Audio.pause()` 確實被呼叫，並驗證 queue 清空。
- Game Over 後的新 speech 不會再進入佇列；首次 room snapshot 不倒播歷史；靜音期間的台詞不會在重新開啟時補播。
- 同一段台詞同一獸首真偽不重複；同局技能偽裝避免重複使用；真正藥不然／鄭國渠不會自曝真實技能。
- 短句壓縮保留必要票向、許願訊號、角色討論、假扮黃煙煙／木戶加奈的「驗不到」能力輪及真實角色核准訊號。

## 未完成的人工驗收

自動測試不等於已在使用者的 Chrome 瀏覽器中完成實際音訊／硬體端到端驗收。尚未在 RX 9070 XT 上完成 CosyVoice 模型推論，也未使用真實 ElevenLabs API 金鑰測試雲端合成。舊版 v10.10.0 分頁必須關閉並重新載入 v10.10.1，才會載入本版停止邏輯。

## 規則檔未修改

`js/core/rules.js` 的 SHA-256：

`0c1e6b8e8605098a3b848c7958ebbac6c69ad110ece10f84c39efadee1e94b16`
