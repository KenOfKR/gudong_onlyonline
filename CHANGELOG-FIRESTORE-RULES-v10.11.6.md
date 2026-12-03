# Firestore Rules v10.11.6

## 修正

線上私密投票的身分授權不再於每次票據讀寫時重新解析 generation-scoped Seat／UID 路徑，而是直接使用 Worker/Admin SDK 寫入、客戶端不可修改的 Root `activePlayerIds` 與 `activeBindings`。

這些 Root 欄位共同確認：
- Player ID 位於有效玩家名單。
- 該 Player ID 綁定目前 Firebase Auth UID。
- 該玩家仍存在公開房間玩家名單。
- Root schema 與 roomId 均與目前房間一致。

Seat／UID 文件仍保留原有 generation-scoped 路徑及唯讀規則，未修改 Worker 座位接管流程。

## 未變更

- 獸首票據欄位與驗證條件。
- 私密票據讀取範圍與封票後公開流程。
- 人物指認票據規則。
- 遊戲規則、AI、投票策略與計分。
