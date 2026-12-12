'use strict';
// Static guards for the v10.11.55 vote reveal: hollow stamps, chip stack, chip flight module.
const assert = require('assert'), fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'css/style.css'), 'utf8');
const revealRaw = fs.readFileSync(path.join(root, 'js/ui/chip-reveal.js'), 'utf8');
// Scan code only: strip block and line comments (the header comment mentions Firestore on purpose).
const reveal = revealRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const motion = fs.readFileSync(path.join(root, 'js/ui/material-motion.js'), 'utf8');
const board = fs.readFileSync(path.join(root, 'js/ui/board.js'), 'utf8');
const notify = fs.readFileSync(path.join(root, 'js/turn-notify.js'), 'utf8');
const scale = fs.readFileSync(path.join(root, 'js/ui/font-scale.js'), 'utf8');

// Hollow stamps: the LAST rule block that styles the three stamps must be transparent, 68x68, 40px, with the right colors.
const block = css.slice(css.lastIndexOf('v10.11.55 鏤空章'));
assert(/width:68px; height:68px/.test(block) && /font-size:40px/.test(block), 'all three stamps must share the 68px / 40px size');
assert(/background:transparent/.test(block) && !/background(-color)?:\s*rgba?\(/.test(block.split('.beast.seal-archive.seal-active::before { color')[0].replace(/drop-shadow\([^)]*\)/g, '')), 'stamps must have no fill');
assert(/seal-archive\.seal-active::before \{ color:#1f4f97/.test(block), '封 must be blue');
assert(/seal-true::before \{ color:#be231f/.test(block), '真 must be red');
assert(/seal-fake::before \{ color:#1d1b19/.test(block), '贗 must be black');
assert(/border:3px solid currentColor/.test(block), 'frame must use the stamp colour');

// Chip stack is drawn from the public tally only.
assert(board.includes('voteResults.chips') && !/private\//.test(board.slice(board.indexOf('function chipStackHtml'), board.indexOf('function chipStackHtml') + 900)), 'chips come from public voteResults.chips');
assert(/chips-hold \.tok:not\(\[data-landed\]\)/.test(css), 'unlanded chips stay hidden while flying');

// Flight module: no network, no storage of game data, honours reduced motion, skippable, has a hard timeout.
assert(!/fetch\(|XMLHttpRequest|WebSocket|sendBeacon|firebase|firestore|https?:\/\//i.test(reveal), 'chip-reveal must not touch the network');
assert(reveal.includes('prefers-reduced-motion') && reveal.includes("'Escape'") && reveal.includes("'pointerdown'"), 'reduced motion + skip are required');
assert(/finish\('timeout'\)/.test(reveal), 'a hard timeout must always release the stamp');
const driver = fs.readFileSync(path.join(root, 'js/bot/driver.js'), 'utf8');
const adv = driver.match(/type: 'advance', key: key\('adv'\), delay: (\d+)/);
assert(adv && Number(adv[1]) >= 5500, 'bot auto-advance must wait long enough for chips (~2.7s) + stamp (1.4s) to finish');

// The stamp waits for the chips; the stamp sound still exists; the chip sound respects the sound switch.
assert(motion.indexOf('chips.play(key, initialGroup)') > -1 && motion.indexOf('chips.play(key, initialGroup)') < motion.indexOf("activateSeal(group, 'archive')"), 'stamps must start after the chips');
assert(/function playChip[\s\S]*soundEnabled/.test(notify) && notify.includes('playStamp, playChip'), 'playChip must honour the sound setting and be exported');

// Font scale: user-selectable, persisted, default = the old +1.5px.
assert(/label: '小'[\s\S]*label: '標準', delta: 1\.5[\s\S]*label: '大'[\s\S]*label: '特大'/.test(scale), 'four font levels with 標準 = +1.5px');
assert(scale.includes('localStorage') && scale.includes('try'), 'font level is stored defensively');
console.log('vote-reveal-visual-regression: all checks passed');
