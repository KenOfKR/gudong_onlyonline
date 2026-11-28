# v10.10.0 測試報告 — Neural TTS 角色表演層

## 結果摘要

| 測試項目 | 結果 |
|---|---:|
| `tests/v10-*.js` 回歸測試 | 53 / 53 PASS |
| Neural TTS Python API 測試 | 1 / 1 PASS |
| JavaScript 語法檢查（`js/` + `tests/`） | 137 / 137 PASS |
| Python 編譯檢查（TTS server + API test） | 2 / 2 PASS |
| 遊戲規則檔 SHA-256 比對 | 與 v10.9.3 完全一致 |

## 新增語音測試範圍

- 41 位玩家的穩定 `botId` 聲線設定槽，聲音不依每局角色身份切換。
- 戰術焦點對應表演情緒與語速 metadata。
- 發送至語音伺服器的請求不包含 role、camp、mind 或私密查驗內容。
- 快取鍵依發言文字、玩家聲線、情緒與表演方式區分。
- 語音服務未由使用者手動測試前，不會探測 localhost。
- Firebase room 更新以 speechId 去重；加入房間不倒播歷史發言。
- 語音播放逐句排隊；靜音時消耗 speechId，不會在重新開啟後補播靜音期間的舊發言。
- 可選同步播報等待指定 speechId 完成，預設關閉。
- Python API：健康檢查、41 位設定槽、CORS／Local Network Access 回應標頭、缺少參考音檔時明確錯誤、路徑穿越防護。
- 使用 mock model 驗證 CosyVoice3 `inference_instruct2(..., prompt_wav=..., stream=False)` 參數契約，避免下載大型模型才能測試 API adapter。

## 規則完整性

`js/core/rules.js` 與 v10.9.3 原始候選包 SHA-256 均為：

`0c1e6b8e8605098a3b848c7958ebbac6c69ad110ece10f84c39efadee1e94b16`

沒有修改角色技能、傳牌順序、查驗、投票、計分或勝負規則。

## 未完成的實機驗收

- 尚未在使用者的 RX 9070 XT 電腦完成 CosyVoice3 模型下載、載入與實際推論。
- 尚未用真實 ElevenLabs API Key 與 Voice ID 執行雲端合成。
- 候選 ZIP 不含模型權重、參考聲音錄音或 Voice ID；需由使用者補入有合法使用權的聲音素材。
- 尚未執行 41 位角色的聲線盲聽比較、不同瀏覽器實際音訊播放或雙裝置線上房間端到端驗收。
- 本版是逐句完整音檔生成後排隊播放，不是逐 chunk 即時播放。真人感與聲線差異尚待裝入素材及實際試聽驗收。

## 舊版診斷工具說明

另有一個舊版 `tests/step1_fix_check.js` 使用自訂 VM 載入清單，未納入本版 `v10-*` 回歸集合。它目前會在測試開始前因其 loader 未載入 `GD.DialogueBank` 而停止；此為舊診斷工具的載入清單問題，不屬於 v10.10.0 Neural TTS 測試，未將其列為通過。
