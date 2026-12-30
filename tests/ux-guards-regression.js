'use strict';
// v10.11.57 — owner request 2026-12-13: guards for 偷襲老朝奉, partner exclusion in 鑑人,
// 1s speech send delay, 10 distinct reminder sounds, reveal hold, layout and report text.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const strip = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

// ---- 1. console.js helpers (extracted, run in a sandbox) -------------------------------------------
const consoleSrc = read('js/ui/console.js');
const a = consoleSrc.indexOf('const partnerRoleOf'), b = consoleSrc.indexOf('function chooseSkillTarget');
assert(a > 0 && b > a, 'console helper block must exist');
const UI = {};
new Function('UI', 'Rules', consoleSrc.slice(a, b))(UI, { isBlind: p => !!p.blind });
const lao = { id: 'L', role: '老朝奉', blind: true }, yao = { id: 'Y', role: '藥不然' }, fang = { id: 'F', role: '方震' };
const room = { players: [lao, yao, fang], rounds: [{ turnLogs: { Y: { ambushTargetId: 'L' } } }] };
assert.strictEqual(UI.isPersonVoteBlocked(room, lao, 'Y'), true, '老朝奉 must not see 藥不然 as a 鑑人 option');
assert.strictEqual(UI.isPersonVoteBlocked(room, yao, 'L'), true, '藥不然 must not see 老朝奉 as a 鑑人 option');
assert.strictEqual(UI.isPersonVoteBlocked(room, lao, 'F'), false);
assert.strictEqual(UI.isPersonVoteBlocked(room, fang, 'L'), false, 'other roles keep every option');
assert.strictEqual(UI.isLaoTarget(room, 'L'), true);
assert.strictEqual(UI.isLaoTarget(room, 'F'), false);
assert.strictEqual(UI.ambushNotice(room, lao), '💔 藥不然狠心偷襲了你，他可能受到逼迫。');
assert.strictEqual(UI.ambushNotice({ players: [lao, yao, fang], rounds: [{ turnLogs: { F: {} } }] }, lao), '', 'no special text when 藥不然 did not hit 老朝奉');
assert.strictEqual(UI.ambushNotice(room, { ...fang, blind: true }), '', 'other roles keep the normal text');
assert.strictEqual(UI.ambushNotice(room, { ...lao, blind: false }), '', 'only when actually blinded');
assert(/pending\.kind === 'yao' && isLaoTarget\(room, pending\.target\) && !pending\.laoAsked/.test(consoleSrc), 'confirm must stop once for 老朝奉');
assert(/你忍心嗎/.test(consoleSrc) && /data-act="cancelSkill"/.test(consoleSrc), 'second confirm card with a way back');
assert(/!UI\.isPersonVoteBlocked\(room, me, p\.id\)/.test(consoleSrc), '鑑人 buttons must exclude the partner');
assert(/if \(UI\.isPersonVoteBlocked\(room, me, targetId\)\)/.test(consoleSrc), 'pvote handler must refuse the partner');
const speech = read('js/ui/speech.js');
assert(/isPersonVoteBlocked/.test(speech) && /你忍心嗎/.test(speech), 'voice commands need the same guards');

// ---- 2. speech send delay: 1s everywhere -----------------------------------------------------------
assert(/setTimeout\([\s\S]{0,400}?,\s*1000\s*\)/.test(strip(speech)) && !/,\s*2500\s*\)/.test(strip(speech)), 'speech send delay must be 1000ms');
assert(/\.sendbar i::after[^}]*var\(--ms, 1000ms\)/.test(read('css/style.css')), 'progress bar must run 1s');
assert(/SPEECH_SEND_DELAY_MS:\s*1000/.test(read('js/config.js')));

// ---- 3. ten distinct reminder sounds (run each through a fake WebAudio) ----------------------------
const types = ['chime', 'bell', 'alert', 'wood', 'gong', 'pluck', 'drop', 'beep', 'coin', 'knock'];
const store = {};
const events = [];
class FakeAudio {
  constructor() { this.state = 'running'; this.currentTime = 0; this.sampleRate = 8000; this.destination = {}; }
  resume() { return Promise.resolve(); }
  createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
  createOscillator() {
    const o = { type: '', frequency: { setValueAtTime(f) { o.f = f; }, exponentialRampToValueAtTime(f) { o.f2 = f; } }, connect() {}, start(t) { events.push(`osc:${o.type}:${Math.round(o.f)}>${Math.round(o.f2 || 0)}@${t.toFixed(2)}`); }, stop() {} };
    return o;
  }
  createBuffer(c, n) { return { getChannelData: () => new Float32Array(n) }; }
  createBufferSource() { const s = { connect() {}, start(t) { events.push(`noise@${t.toFixed(2)}`); }, stop() {} }; return s; }
  createBiquadFilter() { const f = { frequency: {}, Q: {}, connect() {} }; Object.defineProperty(f, 'type', { set(v) { events.push(`filter:${v}`); } }); return f; }
}
const win = { AudioContext: FakeAudio, GD: { CONFIG: { STORAGE: { turnNotify: 'tn' } }, store: { get: (k, d) => store[k] === undefined ? d : store[k], set: (k, v) => { store[k] = v; } }, bus: { on() {} }, Net: {} } };
win.window = win;
const sandbox = { window: win, document: { title: '', addEventListener() {}, hidden: false }, setTimeout, clearTimeout, setInterval, clearInterval, console };
vm.createContext(sandbox);
vm.runInContext(read('js/turn-notify.js'), sandbox);
const TN = win.GD.TurnNotify;
assert(TN && typeof TN.preview === 'function', 'GD.TurnNotify.preview must exist');
const sig = {};
for (const t of types) {
  events.length = 0;
  TN.saveSettings({ soundType: t });
  assert.strictEqual(TN.settings().soundType, t, `${t} must be accepted as a setting`);
  assert.strictEqual(TN.preview(), true, `${t} must play`);
  sig[t] = events.join('|');
  assert(sig[t].length > 0, `${t} must emit sound`);
}
assert.strictEqual(new Set(Object.values(sig)).size, 10, 'all 10 sounds must be different');
const family = t => `${/osc:square/.test(sig[t]) ? 'sq' : ''}${/osc:sawtooth/.test(sig[t]) ? 'saw' : ''}${/osc:triangle/.test(sig[t]) ? 'tri' : ''}${/noise/.test(sig[t]) ? 'noise' : ''}${(sig[t].match(/osc:sine/g) || []).length ? 'sine' : ''}`;
assert(new Set(types.map(family)).size >= 5, 'sounds must span at least 5 different timbre families, not 10 sine glides');
const bellFreqs = [...sig.bell.matchAll(/osc:sine:(\d+)/g)].map(m => +m[1]);
assert(bellFreqs.length >= 4, 'bell must be built from several inharmonic partials');
const home = read('js/ui/home.js');
types.forEach(t => assert(home.includes(`<option value="${t}"`), `settings dropdown must offer ${t}`));
assert.strictEqual((home.match(/<option value="(chime|bell|alert|wood|gong|pluck|drop|beep|coin|knock)"/g) || []).length, 10);

// ---- 4. reveal hold ---------------------------------------------------------------------------------
const motion = read('js/ui/material-motion.js'), board = read('js/ui/board.js');
assert(/HOLD_AFTER_MS\s*=\s*1000/.test(motion), 'next round must wait 1s after the stamp animation');
assert(/GD\.VoteRevealHold\s*=/.test(motion) && /VoteRevealHold\.blocks\(ovalRevealKey\)\) return;/.test(board), 'oval must keep the old beasts while the reveal runs');

// ---- 5. layout + report text ------------------------------------------------------------------------
const css = read('css/style.css');
assert(/\.g4 \{ grid-template-columns: repeat\(4, minmax\(0, 1fr\)\); \}/.test(css) && /\.g4 > \* \{ min-width: 0; \}/.test(css), '4-column grids must not be stretched by their content');
assert(/\.grid\.ballot-grid \{ grid-template-columns: repeat\(auto-fit, minmax\(116px, 1fr\)\); \}/.test(css));
assert(/class="grid g4 wrapsm ballot-grid"/.test(consoleSrc) && /class="grid g4 beast-pick"/.test(consoleSrc), 'vote and 封獸首 grids must use the wrapping classes');
const over = read('js/ui/gameover.js');
assert(!/全真人對局完整戰報/.test(over), 'report label must be gone');
assert(/>🙈 遭偷襲致盲</.test(over) && !/🔍 🙈/.test(over), 'blinded players show only 🙈 遭偷襲致盲');

// ---- 6. cache-busting: index.html and sw.js must agree on every ?v= --------------------------------
const idx = read('index.html'), sw = read('sw.js');
const vOf = (src, re) => Object.fromEntries([...src.matchAll(re)].map(m => [m[1], m[2]]));
const iv = vOf(idx, /(?:src|href)="((?:js|css)\/[^"?]+)\?v=([\d.]+)"/g);
const sv = vOf(sw, /'\.\/((?:js|css)\/[^'?]+)\?v=([\d.]+)'/g);
// zodiac-art.js is loaded by index.html but was never in the sw.js precache list on main; only compare files that sw.js lists.
for (const [f, v] of Object.entries(iv)) if (sv[f] !== undefined) assert.strictEqual(sv[f], v, `${f}: index.html ?v=${v} vs sw.js ?v=${sv[f]}`);
const version = read('VERSION.txt').trim();
const homeMuse = read('js/ui/home.js');
['js/bot/driver.js', 'js/config.js', 'js/ui/console.js', 'js/ui/board.js', 'js/ui/gameover.js', 'js/ui/speech.js', 'js/ui/home.js', 'js/ui/material-motion.js', 'js/turn-notify.js', 'css/style.css']
  .forEach(f => assert.strictEqual(iv[f], version, `${f} must carry ?v=${version} or browsers keep the old copy`));
assert(new RegExp(`CACHE_VERSION = 'gudong-v${version.replace(/\./g, '\\.')}-shell'`).test(sw), 'service worker cache name must follow the version');
assert(/delay:\s*6500/.test(read('js/bot/driver.js')), 'driver must leave time for the reveal');

// ---- 7. quick phrases: actual round beasts only, in table order, no pre-game beast buttons ----
assert(!/quickPhraseCard|quickPhraseSlot/.test(idx), 'quick phrases must not move into the hidden left-column phone card');
assert(/<div class="xs b">打字／快捷詞<\/div>/.test(idx), 'speech panel keeps the plain label');
assert(/gameHasStarted = \['playing', 'discussion', 'voting', 'person_voting', 'gameover'\]\.includes\(room\.status\)/.test(speech), 'beast shortcuts must be hidden before the game starts');
assert(/gameHasStarted && curRd && Array\.isArray\(curRd\.beasts\)/.test(speech), 'beast shortcuts must require an active game and actual round beasts');
assert(/\.map\(beast => String\(beast && beast\.name \|\| ''\)\.trim\(\)\)/.test(speech), 'beast shortcut order must follow the round beasts array');
assert(/const beastQuickPhrases = uniqueBeastNames\.flatMap/.test(speech), 'each actual beast must render 真/假 buttons');
assert(!/name === '牛'|【牛】真|【牛】假/.test(speech), 'do not hardcode 牛 as a beast shortcut');
assert(/data-arg="許願投【"/.test(speech) && /data-arg="方震投【"/.test(speech),
  '許願 and 方震 shortcuts must insert role-specific 投 phrases');
assert(!/許願大家一起投|方震大家一起投/.test(speech),
  'role-specific shortcuts must not use the group-vote phrase');
assert(!/btn jade" data-act="quick"/.test(speech), 'no green quick buttons left');
assert(/\.btn\.ink\s*\{ background: linear-gradient\(#3a3632, #1d1b19\); color: #fdf6e9; \}/.test(css), 'black button style must exist');

assert.strictEqual(version, '10.11.101', 'VERSION.txt must match the integrated MUSE release');
assert(/VERSION:\s*'10\.11\.101'/.test(read('js/config.js')), 'configured version must match the release');
assert(/body\.muse-mode #speechLogPanel > #museConsole\s*\{\s*display:flex !important;[\s\S]*?position:absolute !important;/.test(css), 'MUSE terminal must overlay the existing room speech-log panel without adding a layout row');
assert(/#museNotebook \{ display:none !important; \}/.test(css), 'MUSE vote notebook must be hidden in human mode');
assert(/if \(!document\.body\.classList\.contains\('muse-mode'\)\) return/.test(homeMuse), 'MUSE notes must not write when human mode is active');
assert(/gudong:muse-note:/.test(homeMuse) && /gudong:muse-speech-note:v1:/.test(homeMuse), 'MUSE-only notes and speech annotations must persist locally');
assert(/body\.muse-mode/.test(css) && !/body:not\(\.muse-mode\)\s+#board/.test(css), 'MUSE layout rules must not restyle the human board');
assert(/我是 MUSE/.test(idx) && /我是人類/.test(homeMuse), 'MUSE mode must have both entry and human return controls');
assert(/museConsole/.test(idx) && /renderMuseTerminal\(room, me, rd\)/.test(board), 'MUSE fixed terminal must render from current room state');
assert(/muse-private-open/.test(homeMuse) && /#intel/.test(css), 'private intel must remain independently hidden in MUSE mode');
assert(/gudong:muse-note:/.test(homeMuse), 'MUSE suspicion and boundary notes must persist locally');
assert(/museTurnPulse/.test(css) && /data-my-turn/.test(css) && /MUSE!@#\$MUSE%\^&\*/.test(css), 'MUSE frame and actual active-turn pulse must exist');
assert(/markerData = GD\.store\.get\(chainMarkKey\(room, markerOwner\)/.test(board), 'MUSE marker ledger must read the current user local marker data');

assert(/id="museTurnWho"/.test(idx) && /id="museTurnPhase"/.test(idx) && /id="museTodoGate"/.test(idx), 'MUSE operator strip must expose current actor, phase and pending gate');
assert(/muse-action-strip/.test(css) && /position:relative !important/.test(css) && /#79f5df/.test(css), 'MUSE operator strip must stay in normal flow and remain high-contrast');
assert(/已知贗品：零票；沒把握：一票；R3：留意跳邊/.test(idx), 'MUSE strategy boundary reminders must remain visible');
assert(/museTurnWho/.test(board) && /museTodoGate/.test(board) && /currentSpeakerId/.test(board), 'MUSE operator strip must resolve live turn owner and action gate');

assert(/class="muse-frame"/.test(idx) && /muse-frame-top/.test(idx) && /muse-frame-right/.test(idx) && /muse-frame-bottom/.test(idx) && /muse-frame-left/.test(idx), 'MUSE frame must repeat the identity text along all four edges');
assert(css.includes('body.muse-mode:has(#board[data-my-turn="1"]) .muse-frame') && css.includes('color:#ff3434') && css.includes('museTurnRedAlert'), 'MUSE active turn must flash red text around the full frame');

assert(/roundSpeeches = rd && Array\.isArray\(rd\.speeches\)/.test(board) && /muse-speech-note:v1/.test(board) && /actorIsBot/.test(board) && /const controls = !actorIsBot \?/.test(board) && /data-muse-speech-stance/.test(board), 'MUSE must render annotations for human speech entries and exclude bots');
assert(/data-muse-speech-tag/.test(board) && /data-muse-speech-note/.test(board) && /宣稱/.test(board) && /嫌疑/.test(board) && /待核/.test(board), 'human speech annotations must support stance, claim, suspicion, pending-check tags and notes');
assert(/saveSpeechAnnotation/.test(home) && /gudong:muse-speech-note:v1:/.test(home) && /updatedAt: Date\.now\(\)/.test(home), 'speech annotations must persist locally by stable speech key');
assert(/muse-speech-annotation/.test(css) && /muse-claim-entry/.test(css), 'MUSE speech annotation controls must be styled and legible');


assert(css.includes('v10.11.93 MUSE complete high-contrast skin'), 'MUSE theme must include the complete high-contrast pass');
assert(/#home :is\(\.mute,\.xs,\.sm,\.sub,\.hint,\.help,\.desc,\[class\*="hint"\],\[class\*="help"\]\)/.test(css), 'MUSE home hints and helper text must stay readable');
assert(css.includes('body.muse-mode:has(#board[data-my-turn="1"]) .muse-frame-edge'), 'MUSE perimeter lettering must flash red during the active turn');
assert(/focus-visible/.test(css) && /outline:3px solid #fff1a8/.test(css), 'MUSE controls must retain visible high-contrast keyboard focus');



const boardStart = idx.indexOf('<section id="board"');
const frameStart = idx.indexOf('class="muse-frame"');
assert(frameStart >= 0 && boardStart > frameStart, 'MUSE perimeter frame must be a body-level overlay, not a child of the scrolling board');
assert(css.includes('.muse-frame { display:none; }') && css.includes('body.muse-mode .muse-frame {') && css.includes('position:fixed !important;'), 'MUSE frame must be hidden outside MUSE mode and anchored to the viewport when active');
assert(css.includes('pointer-events:none !important;'), 'MUSE frame and its edge labels must never intercept clicks');
assert(!css.includes('body.muse-mode #board .muse-frame {'), 'MUSE frame must not be fixed inside the board stacking/scroll context');
assert(idx.includes('class="muse-frame-edge muse-frame-top"') && idx.includes('class="muse-frame-edge muse-frame-right"') && idx.includes('class="muse-frame-edge muse-frame-bottom"') && idx.includes('class="muse-frame-edge muse-frame-left"'), 'all four perimeter labels must use the positioned edge class');
assert(css.includes('body.muse-mode .muse-action-strip {') && css.includes('position:relative !important;'), 'MUSE operator strip must stay in normal flow and not jump as a sticky layer');
assert(css.includes('body.muse-mode #speechLogPanel > #museConsole {') &&
  css.includes('position:absolute !important;') && css.includes('inset:0 !important;'),
  'MUSE terminal must overlay the existing human speech-log panel without changing board flow');
assert(!css.includes('body.muse-mode #board:not([hidden])'),
  'MUSE must not impose a fixed viewport-height board or custom grid rows');
assert(!css.includes('grid-template-columns:repeat(4,minmax(0,1fr))'),
  'MUSE dashboard must not impose a fixed four-column ratio');
assert(!/body\\.muse-mode #museClaims \\{[^}]*max-height/.test(css) &&
  !/body\\.muse-mode #museEvents \\{[^}]*max-height/.test(css),
  'MUSE information panels must not be clipped to custom viewport heights');
assert(css.includes('grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr))'),
  'MUSE dashboard content must wrap fluidly instead of forcing a fixed panel ratio');
assert(css.includes('body.muse-mode:not(.muse-private-open) #intel { visibility:hidden !important; }'),
  'MUSE private intel must preserve its human panel box while hidden');
assert(idx.includes('id="speechLogPanel"') && idx.indexOf('id="museConsole"') > idx.indexOf('id="speechLogPanel"'),
  'MUSE terminal must remain inside the existing human speech-log panel');

const boardSource = require('fs').readFileSync(require('path').join(__dirname, '..', 'js/ui/board.js'), 'utf8');
assert(boardSource.includes("? ''\n      : vacancyPaused"), 'MUSE waiting-room header must not render a player-count row');
assert(!boardSource.includes('lobbyHumans}/8'), 'player count row must be removed from the board header');
assert(!boardSource.includes('待房主修復'), 'deputy/host repair notice must be removed without leaving a placeholder');
assert(!boardSource.includes('hostNameText'), 'host identity notice must not occupy the board header');
assert(!boardSource.includes('接任申請已送出，等待房主確認') && !boardSource.includes('已有接任申請等待房主處理'), 'deputy-host pending notices must not render in the board header');
assert(css.includes('body.muse-mode .muse-console {') && css.includes('position:relative !important;') && css.includes('overflow:visible;'), 'MUSE console must remain in stable normal flow instead of floating while scrolling');
assert(css.includes('overflow-anchor:none;'), 'MUSE panels must disable browser scroll anchoring to prevent jump/shift');
assert(css.includes('scrollbar-gutter:stable both-edges;'), 'MUSE inner scroll panels must reserve stable scrollbar space');
assert(css.includes('overscroll-behavior-y:contain;'), 'MUSE inner panels must contain scroll gestures');

console.log('ux-guards-regression: all checks passed');
