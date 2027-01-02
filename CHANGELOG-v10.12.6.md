# v10.12.6 — Canonical public seat roster

- Rebuild `playerIds`, `playerAuth`, and `lobbyPlayers` from the internal player seats in physical `seatIndex` order in both the browser serializer and Worker serializer.
- Keep public roster arrays out of the sealed private payload so stale denormalized copies cannot be carried forward.
- Preserve submitted public array order in Worker start comparison; do not sort or reconstruct one public array from another before comparing.
- Keep trusted Root `activePlayerIds` in physical seat order on Worker-owned seat lifecycle writes and when issuing the start permit, without changing membership or UID bindings.
- Normalize numeric seat-index comparison in `Engine.shiftSeat` to avoid treating legacy numeric strings as a different seat.
- Add regressions for stale public projections, drop/rejoin/seat-shift/full-roster start, raw projection mismatch, and Root active ID ordering.
- No Firestore Rules changes, no CSS/layout changes, and no MUSE UI changes.
