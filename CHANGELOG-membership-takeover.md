# Worker/Rules membership + host takeover (rebased onto main)

Source: Opus "v10.11.17" changed-files bundle, re-applied by hand on top of current main
(the bundle was built on an older base and would have reverted PR #14/#15).

- Membership: Worker `hasRoomPlayerId` and new Rules `roomHasMember` use the same predicate
  (playerIds contains id, OR playerAuth has exactly {id, uid}). lobbyPlayers/players alone do not count.
- Host authority: no 25s time-based takeover. heartbeat / sync-game / transfer require the caller's own
  Seat+UID to be active and Root-bound. Non-host takeover only for self, only after the host's seat is inactive/absent.
- Worker 403s carry a `reason` field (message text unchanged).
- New Rules file: FIRESTORE-RULES-v10.11.17-COMPLETE.rules (v10.11.16 file untouched). NOT deployed.
- Kept from main: fresh-room reservation logic (PR #14/#15) and its tests.
- Tests: Worker 59 pass; full `npm test` exit 0. Rules not run in a real engine; no live test.

Deploy order (from the bundle's analysis): publish the new Rules first, then deploy the Worker.
