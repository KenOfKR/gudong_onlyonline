/* Public subtitle regression: captions are typed text, not microphone transcription. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const elements = new Map();
const allowedIds = new Set([
  'mic', 'turnHint', 'btnSpeakType', 'btnSpeakPass',
  'publicSubtitleInput', 'publicSubtitleBtn', 'voiceCommandBtn',
  'voiceTranscriptLog', 'quick'
]);

function element(id) {
  if (!allowedIds.has(id)) return null;
  if (!elements.has(id)) {
    elements.set(id, {
      id, value: '', textContent: '', innerHTML: '', className: '',
      disabled: false, hidden: false, style: {},
      listeners: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener(name, callback) { this.listeners[name] = callback; },
      focus() {}
    });
  }
  return elements.get(id);
}

const human = { id: 'human-1', name: '測試玩家', isBot: false, colorId: 'red' };
const round = { voiceTranscripts: [] };
const room = {
  roomId: '4242', status: 'discussion', currentSpeakerId: human.id,
  players: [human], rounds: [round], currentRoundIdx: 0
};
const published = [];
const notices = [];
let voiceStarts = 0;

const UI = {
  byId: element,
  on() {},
  html(target, html) {
    const node = typeof target === 'string' ? element(target) : target;
    if (node) node.innerHTML = String(html);
  },
  text(target, value) {
    const node = typeof target === 'string' ? element(target) : target;
    if (node) node.textContent = String(value);
  },
  show() {},
  toast(message, level) { notices.push({ message, level }); },
  me() { return human; }
};

const GD = {
  U: {
    byId(r, id) { return (r.players || []).find(player => player.id === id) || null; },
    curRound() { return round; },
    esc(value) { return String(value == null ? '' : value); },
    colorOf() { return { hex: '#dc2626' }; }
  },
  UI,
  Net: {
    myId: human.id,
    room() { return room; },
    async publishVoiceTranscript(text) { published.push(text); return true; },
    async act() { return true; }
  },
  Engine: {},
  Voice: {
    supported: false,
    isListening() { return false; },
    start() { voiceStarts += 1; return true; },
    stop() {},
    abort() {},
    correct(text) { return text; },
    prepare(text) { return { text, summary: null }; }
  },
  bus: { on() {}, emit() {} }
};

const window = {
  GD,
  matchMedia() { return { matches: false }; }
};
const source = fs.readFileSync(path.join(__dirname, '../js/ui/speech.js'), 'utf8');
vm.runInNewContext(source, { window, setTimeout, clearTimeout, console });

(async () => {
  const input = element('publicSubtitleInput');
  const button = element('publicSubtitleBtn');
  const voiceCommandButton = element('voiceCommandBtn');

  UI.renderSpeechPanel(room, human, round);
  const quick = element('quick');
  for (const phrase of ['我被偷襲', '我驗不到', '號召大家投', '老朝奉投…', '許願投…', '方震投…']) {
    assert(quick.innerHTML.includes(phrase), 'fixed non-beast quick phrase must render without round beast data: ' + phrase);
  }
  assert(!/真<\/button>|假<\/button>/.test(quick.innerHTML),
    'no beast true/false shortcuts may appear when the round has no beast data');
  assert(quick.innerHTML.includes('data-arg="許願投【"'),
    '許願 shortcut must insert 許願投 without 大家一起投');
  assert(quick.innerHTML.includes('data-arg="方震投【"'),
    '方震 shortcut must insert 方震投 without 大家一起投');
  assert(!quick.innerHTML.includes('許願大家一起投') && !quick.innerHTML.includes('方震大家一起投'),
    'role-specific shortcuts must not append 大家一起投');
  assert.strictEqual(button.disabled, false, 'manual public subtitle must work even when speech recognition is unsupported');
  assert.strictEqual(input.disabled, false, 'manual subtitle input must not depend on microphone support');
  assert.strictEqual(voiceCommandButton.disabled, true, 'the separate voice-command button still respects speech support');

  input.value = '  這輪的查驗結果需要公開說明。  ';
  await button.listeners.click();
  assert.deepStrictEqual(published, ['這輪的查驗結果需要公開說明。'], 'the typed text should be published as the caption');
  assert.strictEqual(input.value, '', 'successful publishing clears the input');
  assert.strictEqual(voiceStarts, 0, 'publishing a caption must never start microphone recognition');

  room.status = 'waiting';
  UI.renderSpeechPanel(room, human, round);
  assert(!/真<\/button>|假<\/button>/.test(quick.innerHTML),
    'waiting lobby must hide all beast true/false shortcuts even if stale round data exists');
  room.status = 'discussion';
  round.beasts = [{ name: '狗' }, { name: '狗' }, { name: ' 狗 ' }, { name: '牛' }, { name: '牛' }];
  UI.renderSpeechPanel(room, human, round);
  assert(quick.innerHTML.includes('狗真') && quick.innerHTML.includes('狗假'),
    'round-specific beast shortcuts should render after the game starts');
  assert.strictEqual((quick.innerHTML.match(/>狗真</g) || []).length, 1,
    'duplicate or whitespace-padded beast names must render only one true shortcut');
  assert.strictEqual((quick.innerHTML.match(/>狗假</g) || []).length, 1,
    'duplicate or whitespace-padded beast names must render only one false shortcut');
  assert.strictEqual((quick.innerHTML.match(/>牛真</g) || []).length, 1,
    'the ox true shortcut must appear once because 牛 is present in this round');
  assert(!quick.innerHTML.includes('老朝奉是誰'), 'the obsolete 老朝奉是誰 shortcut must be removed');
  assert(!quick.innerHTML.includes('許願是誰') && !quick.innerHTML.includes('方震是誰'),
    'obsolete identity-question shortcuts must be removed');
  assert.strictEqual((quick.innerHTML.match(/>牛假</g) || []).length, 1,
    'the ox false shortcut must appear once because 牛 is present in this round');
  assert(quick.innerHTML.indexOf('>狗真<') < quick.innerHTML.indexOf('>牛真<'),
    'beast shortcut order must follow the actual round array order, not a fixed zodiac order');
  assert(quick.innerHTML.includes('我被偷襲') && quick.innerHTML.includes('方震投…'),
    'fixed shortcuts must remain when round-specific beast shortcuts are added');
  assert(notices.some(item => item.level === 'ok' && item.message.includes('公開字幕已同步')), 'successful publishing should be acknowledged');

  input.value = ' ';
  await button.listeners.click();
  assert.strictEqual(published.length, 1, 'empty captions must not be published');
  assert(notices.some(item => item.message.includes('至少 2 個字')), 'empty captions should show a clear validation message');

  room.status = 'waiting';
  UI.renderSpeechPanel(room, human, round);
  assert.strictEqual(button.disabled, true, 'caption publishing is disabled outside an active game');
  assert.strictEqual(input.disabled, true, 'caption input is disabled outside an active game');

  console.log('PASS public subtitle text regression: typed captions, no microphone activation, validation, and active-game gating');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
