# v10.10.2 測試報告

測試基底：使用者提供的完整 `v10.10.1_audio-noise-fix_candidate.zip`；測試在解壓後的專案目錄執行。此報告只列出本次實際執行且回傳成功的項目。

## 本版針對性回歸

| 測試 | 結果 | 覆蓋範圍 |
|---|---:|---|
| `node tests/run-v10-10-2-regressions.js` | **4/4 PASS** | 許願資訊揭露、真人座位回歸、立即重連競態、發言解析歸因 |
| `node tests/run-v10-9.1-all-regressions.js` | **68/68 PASS** | v10.9.1 全套歷史核心回歸，14 批 |

## 相容性／語音測試

| 測試 | 結果 |
|---|---:|
| `node tests/v10-10-0-neural-tts-regression.js` | PASS |
| `node tests/v10-10-1-no-noise-regression.js` | PASS |
| `python tests/v10-10-0-neural-tts-server-regression.py` | PASS |
| `node tests/v10-8-strategic-info-smoke.js` | PASS；修改期間另連續 15 次通過 |
| `node tests/tactics-smoke.js` | PASS；修改期間另連續 3 次通過 |

## 靜態檢查

- `node --check`：`js/` 與 `tests/` 共 **143 個 JavaScript 檔案**通過。
- `python -m py_compile`：TTS 伺服器及對應 Python 測試 **2 個檔案**通過。
- `js/core/rules.js` SHA-256：`0c1e6b8e8605098a3b848c7958ebbac6c69ad110ece10f84c39efadee1e94b16`；與 v10.10.1 基底檔相同。

## 尚未完成的實機驗收

自動化測試沒有取代真實多裝置 Firestore 連線測試。本次沒有宣稱已完成正式部署、Firebase 安全規則驗證、兩台裝置同時搶回座位、實際 Chrome／手機瀏覽器跨裝置測試，也沒有宣稱已完成真人完整對局的勝率校準。正式更新前請先以獨立房間進行真人離席、AFK 接管、原裝置重連與房主回歸驗收。
