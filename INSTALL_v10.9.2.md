# v10.9.2 安裝與驗收

1. 解壓完整 ZIP 到新的測試目錄，不要覆蓋目前正式資料夾。
2. 使用既有方式開啟本機伺服器或 GitHub Pages 測試環境。
3. 建議開一局包含鄭國渠 AI 的對局，確認第三輪 speechOrder 第一位若為鄭國渠，不會宣稱自己已確認的真品；如有已確認贗品，應優先將其假報真品。
4. 檢查同輪 mind 記錄 `zhengOpeningConcealment`，診斷只保留數量與掩護獸首，不會寫出被保護的真品名單。
5. 執行：`node tests/v10-9.2-zheng-opening-policy-regression.js` 與 `node tests/run-v10-9.2-regressions.js <batchIndex>`。

本版不修改遊戲規則；仍需實際三輪真人對局與較大樣本模擬驗證策略收益。
