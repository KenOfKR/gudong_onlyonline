# Online room regression checklist — v10.11.16 candidate

This candidate is intentionally on a feature branch. It does not change Firestore Rules or the Cloudflare Worker.

## Static checks completed
- `js/net.js` parses successfully with the JavaScript Function parser.
- `js/room-security.js` parses successfully with the JavaScript Function parser.
- `net.js`, `room-security.js`, and `core/engine.js` cache-busting query strings are versioned in `index.html`; the Service Worker cache namespace and asset URLs are also bumped.

## Manual regression cases

### A. Seat listener activation order
1. Create a fresh online room as Host.
2. Join as Guest using a fresh anonymous Auth identity.
3. Confirm Worker `/v1/seat/activate` completes before the Guest's own Seat/UID listeners are created.
4. Confirm there is no `玩家座位授權讀取失敗` warning.
5. Confirm Room `playerIds`, Root `activePlayerIds`, and Root `activeBindings` contain the Guest.
6. Confirm Seat and UID snapshots both succeed.

### B. Terminal listener error cleanup
1. In a Firebase Emulator/test project only, force the Seat listener to return `permission-denied`.
2. Confirm the listener's error handler unsubscribes both Seat and UID listeners, removes the matching `bindingWatchers` entry, and deletes the local bound key.
3. Restore valid test data and trigger a later Room refresh.
4. Confirm a fresh Seat/UID listener is created and the vote authorization can recover.
5. Do not force this failure on a production room.

### C. Closed cloud room must not reappear as Solo
1. Create an online room and confirm its local cache exists.
2. Close the cloud room through the normal test-room flow.
3. Leave a stale local cache with `closed:false` and `mode:'solo'` to simulate a room that was previously misclassified.
4. Refresh the lobby.
5. Confirm the room is absent from the lobby and is never labelled `Solo`.
6. Confirm a genuine `mode:'solo'` local room with no cloud document still appears.

### D. Remote close cleanup
1. In a test room, receive a server snapshot with `closed:true`.
2. Confirm the local room cache is removed, foreground/background runtime references are cleared, and listeners are unsubscribed.
3. Confirm the UI returns to Home without trying to mutate the already-closed cloud room.

### E. Host departure / handoff — separate pending investigation
1. Use two participants and the Room/Root audit listener.
2. Host leaves once: Guest must remain in Room `playerIds`, Root `activePlayerIds`, and Root `activeBindings`.
3. Guest must become the new `hostId` and Root `hostPlayerId`.
4. Host rejoins: Guest must remain present.
5. Host leaves again: Guest must still remain present.
6. Capture the exact first Room/Root change if any Guest field is removed. This path is not changed by this candidate because the current 6142 end-state alone does not identify which writer removed the Guest.

## Safety constraints
- No Firestore Rules changes.
- No Cloudflare Worker changes.
- Do not reuse room 6142 for destructive tests.
- Test on disposable room IDs first.

### F. Expected Seat listener revocation on leave
1. Join a fresh online waiting room as Guest.
2. Leave through the normal Home/Leave action.
3. Confirm Seat/UID listeners stop before the Room transaction removes the Guest.
4. Confirm no `玩家座位授權讀取失敗` warning is emitted during expected deactivation.
5. Confirm the Worker deactivates only the departing Guest's own Seat/UID binding.

### G. Restore a returning Guest's previous waiting-room seat
1. Join a fresh online waiting room as Guest.
2. Move to a different physical seat using the seat-shift controls.
3. Leave while the room remains open with another human player.
4. Rejoin using the same Firebase anonymous Auth identity.
5. Confirm the same Player ID is returned and the previous seat is restored if still vacant.
6. Confirm another player already occupying that seat is never displaced; the returning Guest uses another free seat.
