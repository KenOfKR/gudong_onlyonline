# v10.10.3 測試報告

## 結論

v10.10.3 Gemini-only 發言／等待重試修正已通過本機自動回歸。Bot 發言只會在 Gemini 回傳內容並通過內容、策略目標、資訊揭露三層驗收後提交；服務不可用或驗收失敗時，保留目前發言者及發言序號，顯示等待原因並自動重試。

## 測試結果

| 測試 | 結果 | 說明 |
|---|---:|---|
| v10.9.1 核心歷史回歸 | 68/68 PASS | 14 批，無失敗、無重試通過 |
| v10.10.2 既有修正 + v10.10.3 Gemini-only | 5/5 PASS | 許願資訊保護、真人座位回歸、Net 重連競態、發言歸因、Gemini-only 等待重試 |
| Gemini 多模型切換／429／冷卻 | PASS | 確認仍可在 Gemini 模型間切換，不代表切回本地生成 |
| v10.10.1 靜音／語音回歸 | PASS | 瀏覽器語音關閉、TTS 行為與台詞去重 |
| UI 冒煙測試 | PASS | 63 次渲染、0 失敗、完成 solo 對局、8 份覆盤 |
| JavaScript 語法檢查 | 144/144 PASS | `js/` 與 `tests/` 全部 JavaScript 檔案 |
| Python 編譯檢查 | PASS | `tts_server/` |

## Gemini-only 行為測試重點

1. 連續五次 Gemini 回覆失敗，仍保持同一個 `currentSpeakerId`，`speechIndex` 不增加。
2. 失敗時不呼叫 `Speech.localSpeech()` 或 `Speech.safeFallbackSpeech()`，也不以中性句子自動略過。
3. UI 收到 waiting 狀態，顯示目前原因與預計重試時間。
4. Gemini 關閉時不呼叫 API、不產生本地發言，維持原發言者等待。
5. Gemini 恢復並提供通過驗收的台詞後，才以 `source: 'gemini'` 寫入發言紀錄。
6. timeout circuit 設定為連續 3 次完整請求週期失敗才開啟，開啟 30 秒；429 依服務端冷卻時間重試。

## 規則完整性

`js/core/rules.js` 與 v10.10.2 基底檔案 SHA-256 相同：

`0c1e6b8e8605098a3b848c7958ebbac6c69ad110ece10f84c39efadee1e94b16`

未修改角色能力、傳牌／發言順序、查驗、技能時序、投票規則、棄票、計分或勝負條件。

## 未完成的實機驗收

- 沒有在此環境連接使用者實際 Cloudflare Worker、Firebase 與 Gemini API 做真實雲端端到端測試。
- UI 冒煙測試採用 mock Gemini，驗證排程、等待狀態及提交流程，不應解讀為真實模型可用性或語言品質已經實測。
- 尚未完成多裝置同房間的真實網路壓力測試。

因此，本報告只宣告上述本機自動測試通過，不宣告真實 Gemini API／Firestore 已完成端到端驗收。
