# v10.11.9 測試報告

## 新增驗收
- 獸首票：真人 marker 數與 Bot room ballot 數合併顯示。
- 人物指認：真人 marker 數與 Bot personVotes 數合併顯示。
- 7/8 時明確顯示尚有 1 人未提交；8/8 時顯示全員已提交。
- 公開彙總不包含 playerId、ballot、targetId、chips。
- 觀戰者可讀取彙總數字但沒有投票控制。
- 彙總進度不影響原本封票及私密票單查詢時機。

完整測試請在交付目錄執行 `npm test`；本報告以該命令的實際輸出為準。
