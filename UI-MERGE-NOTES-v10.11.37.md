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
