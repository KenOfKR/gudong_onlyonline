/* 獸首票型與陳詞紀錄「顯示哪一回合」的規則（純狀態函式，不碰 DOM）。 */
(function (root) {
  'use strict';
  // state: S（沿用 voteRound / speechRound）。回傳 true 表示重要時點覆蓋了手動選擇。
  function sync(S, room) {
    const cur = room.currentRoundIdx, rd = (room.rounds || [])[cur];
    if (S.viewGame !== room.gameId || S.viewRound !== cur) {
      S.viewGame = room.gameId; S.viewRound = cur;
      S.voteRound = S.speechRound = 0;
      S.voteManual = S.speechManual = false; S.milestone = '';
    }
    if (!S.speechManual && rd && (rd.speeches || []).length) S.speechRound = cur;
    const mark = room.status === 'person_voting' || room.status === 'gameover' ? 'final'
      : cur === 2 && rd && rd.voteResults ? 'r3' : '';
    if (!mark || S.milestone === mark) return false;
    const last = Math.min(2, Math.max(0, (room.rounds || []).length - 1));
    const overrode = (S.voteManual && S.voteRound !== last) || (S.speechManual && S.speechRound !== last);
    S.milestone = mark; S.voteRound = S.speechRound = last;
    S.voteManual = S.speechManual = false;
    return overrode;
  }
  const api = { sync };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root.GD) root.GD.RoundView = api;
})(typeof window !== 'undefined' ? window : globalThis);
