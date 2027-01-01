'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const html = read('index.html');
const board = read('js/ui/board.js');
const home = read('js/ui/home.js');
const security = read('js/room-security.js');
const workerTests = read('workers/room-auth/test/room-auth.test.mjs');
const terminal = read('js/ui/muse-terminal.js');
const css = read('css/style.css');
const sw = read('sw.js');
assert.ok(html.includes('<title>古董局中局 v10.12.4｜Gemini 自主玩家系統</title>'), 'human page title must remain unchanged outside MUSE mode');
assert.ok(read('js/ui/home.js').includes('document.title = enabled ? `古董局中局 v${GD.CONFIG.VERSION}｜MUSE 終端` : document.documentElement.dataset.humanTitle'), 'switching into MUSE mode must replace Gemini branding with the MUSE terminal title and restore the human title on exit');
const htmlScripts = html.indexOf('js/ui/muse-terminal-contract.js') < html.indexOf('js/ui/muse-terminal.js');
assert.ok(htmlScripts, 'seat projection contract must load before terminal renderer');
assert.ok(sw.includes('muse-terminal-contract.js?v=10.12.4'), 'service worker shell must cache the contract module');
assert.ok(sw.includes('muse-speech.js?v=10.12.4'), 'service worker shell must cache the MUSE-only speech module');
assert.ok(html.indexOf('id="museConsole"') < html.indexOf('id="museTerminalTop"'), 'terminal must be nested at the top of the retained MUSE-only container');
assert.ok(html.indexOf('id="museTerminalTop"') < html.indexOf('class="muse-action-strip"'), 'terminal must precede the retained MUSE detail panels');
assert.ok(html.indexOf('id="museConsole"') < html.indexOf('<div class="mtabs">'), 'retained MUSE panels must be directly below terminal, before tabs');
const museConsoleTagMatch = html.match(/<section(?=[^>]*id="museConsole")[^>]*>/);
assert.ok(museConsoleTagMatch, 'MUSE detail container must exist as a section');
const museConsoleTag = museConsoleTagMatch[0];
assert.match(museConsoleTag, /\shidden(?:\s|>)/, 'MUSE detail container must start hidden as a fail-closed default');
assert.ok(/\bdisplay\s*:\s*none\s*!important\b/i.test(museConsoleTag),
  'MUSE detail container must start with inline display:none!important so missing/overridden CSS cannot expose it');
assert.ok(!/data-act=["']museConsoleToggle["']/.test(html) && !/aria-controls=["']museConsole["']/.test(html),
  'MUSE detail panels must not be controlled by a drawer toggle');
assert.ok(!/aria-expanded/.test(museConsoleTag), 'MUSE detail container must not expose drawer expanded/collapsed state');

const renderedParity = read('tests/v10-12-1-muse-rendered-parity-regression.js');
const packageScripts = JSON.parse(read('package.json')).scripts;
assert.ok(packageScripts.test.includes('node tests/v10-12-1-muse-rendered-parity-regression.js'),
  'full release gate must execute the Chromium rendered MUSE regression');
assert.ok(home.includes('const applyMuseMode = enabled =>') &&
  home.includes('node.hidden = false;') &&
  home.includes("node.style.removeProperty('display');") &&
  home.includes('node.hidden = true;') &&
  home.includes("node.style.setProperty('display', 'none', 'important');"),
  'the official applyMuseMode transition must explicitly reveal MUSE nodes and restore fail-closed hiding in human mode');
assert.ok(renderedParity.includes("await page.locator('#btnMuseMode').click()") &&
  renderedParity.includes('formal applyMuseMode(true) must reveal all MUSE nodes in Chromium') &&
  renderedParity.includes('formal human-mode transition must fail-closed hide MUSE nodes:'),
  'Chromium must exercise the official MUSE mode toggle and assert visible MUSE mode plus fully hidden human mode');
assert.ok(renderedParity.includes('stylesheet failure must keep every MUSE DOM node hidden and out of flow:') &&
  renderedParity.includes('CSS display override must not reveal MUSE DOM:') &&
  renderedParity.includes('MUSE fail-closed CSS fault injection PASS:'),
  'Chromium must retain stylesheet-failure and forced-display-override fail-closed fault injection');
assert.ok(!/data-act=["']museConsoleToggle["']/.test(html) && !/aria-controls=["']museConsole["']/.test(html),
  'MUSE detail panels must not be controlled by a drawer toggle');
assert.ok(!/aria-expanded/.test(museConsoleTag), 'MUSE detail container must not expose drawer expanded/collapsed state');

const renderedParity = read('tests/v10-12-1-muse-rendered-parity-regression.js');
const packageScripts = JSON.parse(read('package.json')).scripts;
assert.ok(packageScripts.test.includes('node tests/v10-12-1-muse-rendered-parity-regression.js'),
  'full release gate must execute the Chromium rendered MUSE regression');
assert.ok(home.includes('const applyMuseMode = enabled =>') &&
  /if \\(enabled\\) \\{[\\s\\S]*?node\\.hidden = false;[\\s\\S]*?node\\.style\\.removeProperty\\('display'\\);[\\s\\S]*?\\} else \\{[\\s\\S]*?node\\.hidden = true;[\\s\\S]*?node\\.style\\.setProperty\\('display', 'none', 'important'\\)/.test(home),
  'the official applyMuseMode transition must explicitly reveal MUSE nodes and restore fail-closed hiding in human mode');
assert.ok(renderedParity.includes("await page.locator('#btnMuseMode').click()") &&
  renderedParity.includes('formal applyMuseMode(true) must reveal all MUSE nodes in Chromium') &&
  renderedParity.includes('formal human-mode transition must fail-closed hide MUSE nodes:'),
  'Chromium must exercise the official MUSE mode toggle and assert visible MUSE mode plus fully hidden human mode');
assert.ok(renderedParity.includes('stylesheet failure must keep every MUSE DOM node hidden and out of flow:') &&
  renderedParity.includes('CSS display override must not reveal MUSE DOM:') &&
  renderedParity.includes('MUSE fail-closed CSS fault injection PASS:'),
  'Chromium must retain stylesheet-failure and forced-display-override fail-closed fault injection');
assert.ok(!/data-act="museConsoleToggle"/.test(html), 'MUSE detail panels must not expose drawer close control');
assert.ok(css.includes('body:not(.muse-mode) #museConsole { display:none; }'), 'MUSE container visibility must be scoped to non-MUSE mode, without changing shared human panel selectors');
assert.match(css,/body\.muse-mode #quick \[data-arg\^="我被偷襲"\]/,'dangerous quick CSS suppression must be MUSE-mode scoped');
const museConsoleCss = css.slice(css.indexOf('body.muse-mode #museConsole:not([hidden])'), css.indexOf('body.muse-mode .muse-console-head'));
assert.ok(museConsoleCss.includes('position:relative') && !museConsoleCss.includes('position:fixed'), 'MUSE panels must flow below terminal, never float');
assert.ok(html.includes('id="museTerminalSeats"') && html.includes('id="museTerminalBeasts"'), 'terminal must expose eight-seat and beast-flow regions');
assert.ok(html.includes('id="museTerminalIdentifications"'), 'terminal must expose public final identification results');
assert.ok(terminal.includes('view.identifications') && terminal.includes('總分 '), 'terminal must render final identifications and total score');
assert.ok(html.indexOf('id="museTerminalSeats"') < html.indexOf('data-muse-marker-pick') && html.indexOf('data-muse-marker-pick') < html.indexOf('id="museTerminalHandoff"'), 'personal markers must sit directly below the eight-seat list, with handoff in a separate control');
assert.ok(css.includes('grid-template-columns:minmax(0,45fr) minmax(0,30fr) minmax(0,25fr)'), 'MUSE terminal desktop layout must retain the 45/30/25 column allocation');
assert.ok(html.indexOf('class="muse-terminal-left"') < html.indexOf('class="muse-terminal-center"') && html.indexOf('class="muse-terminal-center"') < html.indexOf('class="muse-terminal-right"') && html.indexOf('id="museTerminalSeats"') > html.indexOf('class="muse-terminal-center"') && html.indexOf('id="museTerminalSeats"') < html.indexOf('class="muse-terminal-right"'), 'the eight-seat table must occupy the center 30 percent column');
assert.ok(css.includes('min-height:48px'), 'MUSE status row must reserve 48px');
assert.ok(css.includes('max-height:none; overflow:visible'), '1366x650 terminal must fit without an inner scroll area');
assert.ok(css.includes('data-phase="waiting"') && css.includes('height:8px'), 'decorative frame edge may shrink by one row only before game start');
assert.ok(!/(?:^|})\s*#chainMarkerCard\s*\{\s*display:none !important;\s*\}/m.test(css), 'MUSE must preserve the original marker panel layout while adding the always-visible terminal marker control');
assert.ok(/<div id="museTerminalPrivateContent"[^>]*\shidden(?:\s|>)/.test(html), 'private note content must start masked regardless of HTML attribute order');
assert.ok(board.includes('UI.renderMuseTopTerminal(room, me, rd)'), 'board render must refresh terminal from current room state');
assert.ok(!board.includes(String.fromCharCode(92) + 'n    if (UI.renderMuseTopTerminal)'), 'board integration must contain a real line break, not an escaped newline token');
assert.ok(terminal.includes('safePublicClaims') && terminal.includes('privacy=local-private-only'), 'terminal must use an explicit public-claims whitelist');
const net = read('js/net.js');
const rules = read('FIRESTORE-RULES-v10.11.17-COMPLETE.rules');
const emulator = read('tests/firestore-rules-v10.11.7-emulator.js');
assert.ok(!/saveMusePrivateProjection|loadMusePrivateProjection|musePrivate/.test(net), 'shared Net must not read or write MUSE private room data');
assert.ok(!rules.includes('match /musePrivate/'), 'shared room Rules must not expose a MUSE private subcollection');
assert.ok(!emulator.includes('musePrivate'), 'no emulator test should depend on the removed shared-room private path');
assert.ok(terminal.includes("results.first && results.second"), "vote margin must use public projection result names");
assert.ok(!terminal.includes('loadMusePrivateProjection') && terminal.includes('本機私密筆記僅存於此瀏覽器'), 'private notes must stay local in this release');
assert.ok(html.includes("id=\"museTerminalPrivateFacts\""), "private facts must render inside the masked private area");
const speech = read('js/ui/muse-speech.js');
assert.ok(speech.includes('畫面號已過期') && speech.includes('Contract.frameKey'), 'MUSE speech must reject stale frame submissions');
assert.ok(speech.includes('Contract.scanSpeech') && speech.includes('硬性阻擋'), 'MUSE speech must run scanner before Engine.speak');
const sharedSpeech = read('js/ui/speech.js');
function fnv1a(source) {
  let hash = 2166136261;
  for (let index = 0; index < source.length; index++) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
assert.equal(fnv1a(sharedSpeech), '104598e8',
  'shared speech module must remain byte-for-byte identical to main; MUSE-only speech stays in its dedicated module');
assert.ok(terminal.includes("data-muse-terminal-private"), 'private note reveal must be explicit');
assert.match(terminal,/function maskPrivatePanel\(\)[\s\S]*content\.hidden = true[\s\S]*aria-expanded', 'false'/,'MUSE private identity and notes must have a reusable fail-closed mask operation');
assert.match(terminal,/lastPrivateScopeKey && lastPrivateScopeKey !== privateScopeKey\) maskPrivatePanel\(\)/,'changing room, game or viewer identity must re-mask private data before repaint');
assert.match(terminal,/GD\.bus\.on\('left', maskPrivatePanel\)/,'leaving a room must mask private data even if the next join reuses the same identity and room');
assert.match(terminal,/if \(!document\.body\.classList\.contains\('muse-mode'\)\) \{\s*maskPrivatePanel\(\)/,'rendering outside MUSE mode must close the private projection');
assert.match(home,/UI\.maskMuseTerminalPrivate\(\);[\s\S]*document\.body\.classList\.toggle\('muse-mode'/,'every mode switch must mask private data before switching the body mode');
assert.match(home,/if \(document\.body\.classList\.contains\('muse-mode'\) && typeof UI\.maskMuseTerminalPrivate === 'function'\) \{\s*UI\.maskMuseTerminalPrivate\(\);\s*\}\s*const joined = await Net\.join/,'every MUSE join, including a silent same-room rejoin, must start with private identity masked');
assert.match(board,/UI\.requestMuseSeatTakeover = seatId => \{\s*if \(!document\.body\.classList\.contains\('muse-mode'\)\)/,'seat-request bridge must reject calls outside MUSE mode');
assert.match(board,/UI\.reviewMuseSeatTakeover = \(approve, seatId, requestId\) => \{\s*if \(!document\.body\.classList\.contains\('muse-mode'\)\)/,'seat-review bridge must reject calls outside MUSE mode');
const promotionStart = security.indexOf("GD.bus.on('room', target => {");
const promotionEnd = security.indexOf('// Read-only, runs once after /v1/seat/activate is refused', promotionStart);
const promotionBlock = security.slice(promotionStart, promotionEnd);
assert.ok(promotionStart >= 0 && promotionEnd > promotionStart, 'the existing trusted observer promotion listener must remain present');
assert.match(promotionBlock,/String\(player\.authUid \|\| ''\) === uid/,'observer promotion must match the authenticated Firebase UID, not nickname or observer ID');
assert.match(promotionBlock,/Net\.setMyId\(String\(seated\.id\)\)/,'approved spectator must be promoted from obs_* to the Worker-issued player ID');
assert.match(promotionBlock,/Security\.afterJoin\(target\)/,'promoted seat must complete the existing server-backed Seat/UID authorization refresh');
assert.match(promotionBlock,/observerPromotionKey === key/,'observer promotion must be idempotent per room, UID and approved seat');
assert.match(workerTests,/seat approval removes every observer session for the applicant UID/,'Worker regression must cover duplicate spectator-session cleanup after approval');
assert.match(workerTests,/removeSpectatorPresenceForUid/,'Worker cleanup must remove all applicant spectator records, not only the latest tab');
assert.match(board,/if \(document\.body\.classList\.contains\('muse-mode'\) && UI\.renderMuseTopTerminal\)/,'the MUSE top-terminal renderer must not run at all in human mode');
assert.match(css,/body\.muse-mode \.muse-terminal-head/,'MUSE terminal component styling must be scoped under body.muse-mode');
assert.match(home,/else \{\s*UI\.toast\('加入失敗：' \+ raw, 'warn'\);\s*\}/,'human join failures must retain their original notice without MUSE classification');
assert.doesNotMatch(css,/^\.muse-terminal/m,'new terminal component CSS must not leak unscoped selectors into the human interface');
assert.match(home,/document\.addEventListener\('click', event => \{\s*if \(!document\.body\.classList\.contains\('muse-mode'\)\) return;/,'MUSE speech fail-closed guard must be inert in human mode');
assert.ok(css.includes('.muse-terminal.is-my-turn'), 'active turn must have a distinct red alert state');
assert.ok(terminal.includes('setInterval') && terminal.includes('document.title'), 'active turn must flash the browser title');
assert.ok(terminal.includes('root.dataset.frameKey = nextFrameKey'), 'terminal must expose the authoritative frame key for stale-submit checks');
assert.ok(css.includes('.muse-terminal-seat-list'), 'terminal seat rows must have dedicated compact styling');
assert.ok(html.includes('id="museSpeechComposer"') && ['museSpeechStep1','museSpeechStep2','museSpeechStep3','museSpeechStep4'].every(id => html.includes('id="'+id+'"')), 'MUSE terminal must provide four distinct speech-composition steps');
assert.ok(html.includes('id="museSpeechParsePreview"') && html.includes('id="museSpeechPreview"'), 'MUSE speech must expose a parsed preview control and result region');
assert.ok(terminal.includes('GD.MuseSpeech.previewSpeech()') && terminal.includes('GD.MuseSpeech.submitSpeech(sendButton)'), 'MUSE composer must call its dedicated module directly');
assert.ok(!/draft\\.value\\s*=|UI\\.byId\\(['\"]draft['\"]\\)|actualSend\\.click\\(\\)/.test(terminal), 'MUSE fourth field and public text must never pass through the shared human draft or send button');
assert.ok(terminal.includes('sendButton.disabled = !ready') && terminal.includes('if (!speechModuleReady())'), 'missing MUSE speech module must fail closed with submit disabled');
const renderBlock = terminal.slice(terminal.indexOf('function render('), terminal.indexOf('function bind('));
assert.ok(!renderBlock.includes("addEventListener('click'"), 'preview/send listeners must not be rebound during render');
const bindBlock = terminal.slice(terminal.indexOf('function bind('));
assert.ok(bindBlock.includes("previewButton.addEventListener('click'") && bindBlock.includes("sendButton.addEventListener('click'"), 'preview/send listeners must be installed by the one-time bind function');
assert.ok(css.includes('body.muse-mode .muse-speech-composer'), 'four-step composer styling must be MUSE-mode scoped');
assert.ok(speech.includes('Contract.maskPrivateText(String(input.value || \'\'),privateTerms(me))') && speech.includes('input.value=masked'), 'MUSE public subtitle must mask known private words before publication');
assert.ok(speech.includes("document.addEventListener('click',capture,true)") && speech.includes("if (target.id === 'publicSubtitleBtn')") && speech.includes('input.value=masked'), 'MUSE subtitle masking must run in capture phase before the existing submit handler');
assert.ok(speech.includes('function resultMismatch') && speech.includes('resultMismatch:resultMismatch(text,room,me)'), 'MUSE speech must compare public claims against the speaker own displayed inspection and warn on mismatch');
assert.match(board,/phaseNames = \{ waiting:'等待入座', playing:'查驗／暗技', discussion:'陳詞', voting:'投票', person_voting:'鑑人', gameover:'結算' \}/,'MUSE status-bar phase terms must match the terminal vocabulary');
assert.match(css,/body\.muse-mode #bRoom > span\.xs/,'MUSE must suppress duplicate legacy spectator badges and use the terminal list');
assert.match(board,/UI\.reviewMuseSeatTakeover = \(approve, seatId, requestId\) =>/,'MUSE host must review vacant-seat applications through the trusted seat-review handler');
assert.match(terminal,/room\.seatTakeoverRequests/,'MUSE host panel must read vacant-seat applications, not confuse them with host-transfer requests');
assert.match(terminal,/data-muse-seat-approve=/,'MUSE host panel must render an approval action for each pending vacant-seat request');
assert.match(terminal,/data-muse-seat-reject=/,'MUSE host panel must render a rejection action for each pending vacant-seat request');
assert.match(terminal,/UI\.reviewMuseSeatTakeover\(!!seatApprove, seatId, requestId\)/,'MUSE approval/rejection must call the direct trusted review bridge');
assert.match(terminal,/hostTransferRequest/,'MUSE host-authority transfer remains a separate workflow from vacant-seat takeover');
assert.match(board,/UI\.requestMuseSeatTakeover = seatId =>/,'MUSE seat recovery must expose a direct bridge to the trusted seat handler');
assert.match(board,/if \(!document\.body\.classList\.contains\('muse-mode'\)\)/,'the direct seat-recovery bridge must be MUSE-only');
assert.match(board,/return handleSeatRequest\(String\(seatId \|\| ''\)\)/,'MUSE seat recovery must reuse the existing trusted takeover flow');
assert.match(terminal,/UI\.requestMuseSeatTakeover\(seatId\)/,'MUSE terminal must use the direct seat-recovery bridge instead of requiring a legacy DOM button');
assert.match(terminal,/sanitizeDangerousQuickButtons/,'MUSE must sanitize dangerous legacy quick phrases after every terminal render');
assert.match(terminal,/stopImmediatePropagation\(\)/,'MUSE must block dangerous quick phrases in capture phase before shared handlers');
assert.match(terminal,/field\('seen'/,'each event unit must have a local seen field');
assert.match(terminal,/field\('thought'/,'each event unit must have a local thought field');
assert.match(terminal,/field\('action'/,'each event unit must have a local action field');
assert.match(terminal,/data-muse-event-field/,'event fields must be independently keyed in local storage');
assert.match(read('js/ui/home.js'),/本機版本皆為 \$\{C\.VERSION\}/,'version mismatch guidance must use the runtime version rather than a stale literal');
assert.match(css,/@media \(min-width:961px\) \{ body\.muse-mode #museTerminalTop \{ max-height:none; overflow:visible; \} \}/,'desktop MUSE terminal must not clip its controls in an inner scroll drawer');

console.log('v10.12.4 MUSE top terminal structure/privacy/turn-alert regression: PASS');
