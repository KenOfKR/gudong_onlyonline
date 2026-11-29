# v10.11.3 測試報告

## 整合測試總覽

執行命令：

```bash
node tests/run-v10-11-3-regressions.js
```

結果：10/10 套件通過，0 失敗（約 17 秒）。

| 測試範圍 | 結果 |
|---|---:|
| 任務上下文／過期任務守門 | PASS |
| Gemini 非同步生成中途切換房間／對局 | PASS |
| AI 資訊來源與私有資訊防火牆 | PASS |
| 藥不然固定隊友安全相容性 | PASS |
| 已付費發言回覆本機重新驗證相容性 | PASS |
| 策略記憶回歸 | PASS |
| 投票解析器回歸 | PASS |
| 歷史大型回歸組 | 19/19 PASS |
| 歷史廣泛相容組 | 62/62 PASS |
| UI／完整三輪假 Gemini 對局 | PASS |

## P0 專項測試

### 任務上下文測試

覆蓋房間 ID、對局 ID、回合、階段、執行 Bot、發言指標、公開發言、獸首清單、傳牌／發言順序、投票資源、票單提交狀態與 Bot 身分等變更。另確認讀取任務上下文不會觸發 `Engine.log()` 副作用；私有角色與自身私有紀錄只存在執行期記憶體，不進入持久化任務快照。

### 非同步房間切換競態測試

用 deferred Gemini mock 讓 AI 發言停在生成中；在相同發言者 ID 仍存在的情況下切換到另一房間／對局，再釋放舊回覆。結果確認：舊回覆被丟棄，沒有新增到舊房間或新房間的 speeches，也沒有寫入新房間的 Bot 任務 audit。

### 資訊來源測試

確認公開發言只標示為 `utterance-verified`；玩家自稱查驗或發動技能仍標為自述；只有當前 Bot 自己的私有查驗／技能紀錄可以作為私有證據；其他玩家私有查驗、技能紀錄及私有 Fang 資訊不會進入可讀證據或 Gemini Prompt。投票 Prompt 仍區分公開號召與實際票單。

## 完整 UI／對局測試

使用不呼叫外部 API 的 schema-valid Gemini mock，保留真實 Driver 排程器、Parser、驗收與 Engine 提交路徑。最後一次從交付 ZIP 解壓後執行的結果：

- UI 渲染 108 次，失敗 0（最後一次從交付 ZIP 解壓後執行的結果）。
- 完整三輪結束，產生 8 份賽後覆盤。
- Gemini mock 覆蓋：行動 42 次、發言 21 次、獸首投票 21 次、人物指認 7 次。
- 發言摘要及 R1/R2/R3 票型頁籤均存在。

## 靜態檢查與規則完整性

- 169 個 JavaScript 檔案通過 `node --check`。
- `index.html` 可由 HTMLParser 完整解析。
- `VERSION.txt`、`js/config.js` 與 UI 版本標示均為 10.11.3。
- `js/core/rules.js` SHA-256：

```text
0c1e6b8e8605098a3b848c7958ebbac6c69ad110ece10f84c39efadee1e94b16
```

- 與 v10.11.2 基準 ZIP 內的 `js/core/rules.js` SHA-256 完全相同。
- Firestore Rules、Cloudflare Worker 與遊戲規則沒有修改。

## 尚未完成的驗證

- 沒有呼叫真實 Gemini API，以免消耗使用者額度；假服務測試不代表真實模型一定產生可接受答案。
- 沒有連接正式 Firebase／Firestore 或 Cloudflare Worker 做多人線上端到端測試。
- UI 測試使用極簡假 DOM，不能取代 Chrome／手機真實瀏覽器的版面、互動、音訊與網路測試。
- 尚未做多種子勝率 A/B 或盲測；本版重點是 P0 完整性與證據來源，不是調整 AI 對話策略。

## 結論

在目前可執行的自動化範圍內，v10.11.3 的 P0 任務隔離、AI 資訊來源及回歸測試架構通過。正式多人環境、真實 Gemini 回覆品質與裝置 UI 仍需要部署後驗證。
