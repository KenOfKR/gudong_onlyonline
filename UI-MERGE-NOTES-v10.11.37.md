# v10.11.37 UI merge notes (branch feat/ui-hall-v10.11.37-on-main)
Base: origin/main 8684053. Opus's UI zip was built on an older base, so it was NOT copied over.
- js/ui/board.js: 3-way merge (base = 5d4811e, Opus's real base by minimal diff). Main's host-fallback / claim-host / coordinator-gated takeover logic kept; only Opus's presentation hooks added.
- css/style.css, js/ui/home.js, js/ui/gameover.js: Opus versions (main unchanged since Opus's base; CRLF kept for home/gameover).
- New: js/ui/{beast-head,camera,hall-scene,seat-figure}.js, tests/{camera-core,panel,ui-layout}-regression.js.
- index.html/sw.js: merged by hand; Google Fonts + inline <style> removed (rules live in style.css); ?v= aligned, CACHE_VERSION gudong-v10.11.37-shell.
- NOT touched: net.js, room-security.js, firestore-retry.js, workers/, rules, bot/, core/. assets/roles/鄭國渠.* left as on main.
- Tests edited for version only: trusted-seal-retry (cache name), player-reasoning smoke (config VERSION).
- Pre-existing failure on main: tests/online-room-regression.js ("missing source region: async approveBotTakeover") - identical on untouched main.
- ui-smoke: same 5 baseline failures as main. Emulator tests: not run locally.

## v10.11.38 (stage 2) - re-applied by hand from Opus's CHANGELOG (its zip was never provided)
- style.css: deleted 11 invalid `font: … inherit` declarations (visual no-op); added --mute, --ms:2500ms (matches speech.js timer; progress bar 1.8s->2.5s), --tap:44px; desktop header buttons/logo min 44x44.
- Versions 10.11.38 across index/sw/config/package/VERSION; 2 version-pinned tests updated.
- ui-layout-regression extended (28 checks, written by me, not Opus's 17).
- Browser check (headless Chromium, file://): header controls <44px = 0 at 1280/900/375; header height 64.9/64/114.
- Chain: 22 pass, 1 fail (online-room-regression, pre-existing on main), 1 blocked (emulator). Not compared pixel-by-pixel against v10.11.37.
