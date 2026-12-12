/* Pure state machine for which round the vote table and speech log show.
 * No DOM, no network. Rules (owner spec, 2026-12-12):
 *  1. A new round starts with both views back on R1 and manual choices cleared.
 *  2. Speech log jumps to round k only when round k gets a new speech record.
 *  3. Vote table jumps to round k only when round k's vote results appear.
 *  4. Round 3: when its votes open, and when the person-identification phase
 *     (or game over) starts, both views go to R3 (even over a manual choice).
 *  5. After the player picks a round by hand, automatic jumps stop until the
 *     next round starts, except the R3 moments in rule 4.
 * First sight of a game (page load/reconnect) shows the latest round that has
 * data, so a refresh never hides what already happened. */
(function (root) {
  'use strict';
  const LATE = new Set(['person_voting', 'gameover']);
  const last = (arr, test) => { for (let i = arr.length - 1; i >= 0; i--) if (test(arr[i])) return i; return 0; };
  function create() { return { game: null, cur: -1, status: '', speechCounts: [], results: [], vote: { view: 0, manual: false }, speech: { view: 0, manual: false } }; }
  /* facts: { gameId, currentIdx, status, rounds:[{speeches:number, results:boolean}] } */
  function update(st, facts) {
    const rounds = facts.rounds || [], n = rounds.length;
    const lastIdx = Math.max(0, n - 1);
    const clamp = v => Math.max(0, Math.min(lastIdx, v));
    const sc = rounds.map(r => r.speeches | 0), rs = rounds.map(r => !!r.results);
    if (st.game !== facts.gameId) {
      st.game = facts.gameId; st.cur = facts.currentIdx; st.status = facts.status;
      st.vote = { view: LATE.has(facts.status) ? lastIdx : clamp(last(rs, Boolean)), manual: false };
      st.speech = { view: LATE.has(facts.status) ? lastIdx : clamp(last(sc, c => c > 0)), manual: false };
      st.speechCounts = sc; st.results = rs;
      return st;
    }
    if (facts.currentIdx !== st.cur) { st.cur = facts.currentIdx; st.vote = { view: 0, manual: false }; st.speech = { view: 0, manual: false }; }
    let forceLate = false;
    if (LATE.has(facts.status) && !LATE.has(st.status)) forceLate = true;
    sc.forEach((c, k) => { if (c > (st.speechCounts[k] || 0) && !st.speech.manual) st.speech.view = k; });
    rs.forEach((has, k) => {
      if (has && !st.results[k]) {
        if (!st.vote.manual) st.vote.view = k;
        if (k === 2) forceLate = true;
      }
    });
    if (forceLate) { st.vote = { view: clamp(2), manual: false }; st.speech = { view: clamp(2), manual: false }; }
    st.vote.view = clamp(st.vote.view); st.speech.view = clamp(st.speech.view);
    st.speechCounts = sc; st.results = rs; st.status = facts.status;
    return st;
  }
  function pick(st, which, view) { st[which].view = view; st[which].manual = true; return st; }
  function factsOf(room) {
    return { gameId: room.gameId || room.roomId || '', currentIdx: room.currentRoundIdx | 0, status: room.status || '',
      rounds: (room.rounds || []).map(r => ({ speeches: (r.speeches || []).length, results: !!r.voteResults })) };
  }
  const api = { create, update, pick, factsOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.GD = root.GD || {}; root.GD.RoundPager = api;
})(typeof window !== 'undefined' ? window : globalThis);
