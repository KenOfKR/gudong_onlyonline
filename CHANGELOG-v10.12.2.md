# v10.12.2 — MUSE join/render and pre-game dashboard

- Fix the MUSE board module's missing module-scope `C = GD.CONFIG` binding. A successful `Net.join()` could previously throw during board rendering; the identity peek toggle re-triggered the same failure.
- Open the MUSE dashboard by default on first room entry so the dashboard and its panels are visible before the game starts.
- Rename the three requested panels to 「獸首流水」「邊際」「邊界」 and provide pre-game placeholders that are replaced by live round data in the same panels after the game starts.
- Add a MUSE-only lobby guide listing the in-room tools available immediately after joining.
- Bump the Service Worker shell/cache URLs so browsers do not retain v10.12.1 scripts.
- Preserve the four MUSE perimeter text rails and leave human-facing panels untouched. No mobile layout changes.
- Add regression guards for the config binding, join/render path, identity peek path, pre-game placeholders, lobby guide, and perimeter text.
