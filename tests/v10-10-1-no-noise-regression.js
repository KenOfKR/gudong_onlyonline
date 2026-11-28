'use strict';
const assert = require('assert');
const GD = require('./harness')();
const { TTS, Speech, Strategy } = GD;

// 1. Old per-browser fallback preference cannot silently keep Google/system speech enabled.
GD.store.set('gudong_v10_tts_settings', { fallback: true, syncPlayback: false });
assert.strictEqual(TTS.settings().fallback, false);
assert.strictEqual(TTS.settings().fallbackOptIn, false);

// 2. One speech may mention each Yao/Zheng skill at most once and each beast verdict only once.
const repetitive = '我能確認，白色【Darien】本輪受到藥不然攻擊；【猴】的回報要連同時序核對。' +
  '我再說一次，白色【Darien】受到藥不然攻擊，不能當一般查驗。' +
  '我目前主張【猴】是真品。就目前線索，我站【猴】是真品。' +
  '我投【猴】，這是我的主票。';
const simplified = Speech.simplifyDialogue(repetitive);
assert.strictEqual((simplified.match(/藥不然攻擊/g) || []).length, 1, 'the same ability report must not repeat within one utterance');
assert.strictEqual((simplified.match(/【猴】是真品/g) || []).length, 1, 'the same beast verdict must not repeat within one utterance');
assert(simplified.includes('我投【猴】'), 'the primary vote must survive semantic de-duplication');

// 3. Long generated dialogue is condensed to four focused sentences while preserving the vote.
const longText = '先回你剛才的判斷。第一筆是【牛】真品。第二筆是【猴】贗品。' +
  '我還要提到【豬】真品。這是第四個不必要的歷史細節。' +
  '最後我投【牛】，請核對這一票。';
const compacted = Speech.compactForPublicSpeech(longText, { beast: '牛', claims: [{ beast: '牛', real: true }] }, null, { players: [], rounds: [], currentRoundIdx: 0 });
const sentenceCount = (compacted.match(/[。！？!?]/g) || []).length;
assert(sentenceCount <= 4, 'compact public speech must not exceed four sentences');
assert(compacted.length <= 132, 'compact public speech must be capped at 132 characters');
assert(compacted.includes('投【牛】'), 'main vote should be retained by the compacting pass');


// 3b. If a Yao/Zheng skill has already been made public earlier in the match, compacting must not re-announce it.
const priorSkillRoom = {
  players: [{ id: 'speaker', botId: 'speaker', name: 'Speaker', isBot: true }],
  currentRoundIdx: 1,
  rounds: [
    { speeches: [{ playerId: 'other', text: '', p: { abilityReports: [{ role: '藥不然', kind: 'ambush', stance: 'assertion' }] } }] },
    { speeches: [] }
  ]
};
const repeatSkillLine = '白色【Darien】本輪受到藥不然攻擊，這筆回報要連同時序核對。';
const noReannouncement = Speech.compactForPublicSpeech(repeatSkillLine, {}, priorSkillRoom.players[0], priorSkillRoom);
assert(!/藥不然攻擊/.test(noReannouncement), 'skill story already aired in this game must not be re-announced as new information');
const priorSkillTextRoom = { ...priorSkillRoom, rounds: [{ speeches: [{ playerId: 'other', text: '我判斷 Darien 本輪受到藥不然攻擊，回報需要核對。' }] }, { speeches: [] }] };
const noTextReannouncement = Speech.compactForPublicSpeech(repeatSkillLine, {}, priorSkillRoom.players[0], priorSkillTextRoom);
assert(!/藥不然攻擊/.test(noTextReannouncement), 'raw public text fallback must also detect a prior skill report even when parser metadata is absent');

// 4. Evil Yao must never publicly present its own role ability as a true verified action.
const yao = { id: 'yao-bot', botId: 'yao-bot', name: 'YaoBot', role: '藥不然', isBot: true,
  genes: { deception: 1, camouflage: 1 } };
const partner = { id: 'partner', botId: 'partner', role: '老朝奉', isBot: true };
const zheng = { id: 'zheng', botId: 'zheng', role: '鄭國渠', isBot: true };
const rd = { beasts: ['鼠', '牛', '虎', '兔'].map(name => ({ name })), speeches: [],
  turnLogs: { 'yao-bot': { ambushTargetId: 'partner', ambushIds: ['partner'] } } };
const room = { roomId: 'cover-test', gameId: 'cover-test', players: [yao, partner, zheng], currentRoundIdx: 0, rounds: [rd] };
let cover = null;
for (let i = 0; i < 1000 && !cover; i++) {
  room.gameId = `cover-test-${i}`;
  cover = Strategy._test.chooseAbilityCoverStory(yao, room, { beast: '鼠' }, {});
}
assert(cover, 'high-deception Yao should have a deterministic opportunity to use a fake Zheng cover');
assert.strictEqual(cover.role, '鄭國渠', 'Yao must mask with the other role, never disclose itself');
assert.notStrictEqual(cover.truthMode, 'verified-own-action');
assert(!cover.line.includes('我能確認') && !cover.line.includes('藥不然攻擊'));
const selfLeak = Speech.compactForPublicSpeech('我能確認白色【Darien】受到藥不然攻擊，這是我的查驗。', {}, yao, room);
assert(!/藥不然攻擊/.test(selfLeak), 'real Yao must never reveal its own true skill in public speech');

// 5. A skill-role story can be used only once by a speaker and only once globally per role in a game.
rd.speeches.push({ playerId: 'someone-else', text: '', p: { abilityReports: [{ role: '鄭國渠', kind: 'seal', stance: 'assertion' }] } });
assert.strictEqual(Strategy._test.chooseAbilityCoverStory(yao, room, { beast: '鼠' }, {}), null,
  'once Zheng seal has been publicly reported, Yao cannot keep repeating or reusing that cover');
rd.speeches = [{ playerId: yao.id, text: '', p: { abilityReports: [{ role: '藥不然', kind: 'ambush', stance: 'assertion' }] } }];
assert.strictEqual(Strategy._test.chooseAbilityCoverStory(yao, room, { beast: '鼠' }, {}), null,
  'a speaker who has already made one skill report cannot make another one later in the same game');

// 6. Good players must never receive an evil skill-cover assignment.
const good = { id: 'good-bot', botId: 'good-bot', name: 'GoodBot', role: '姬雲浮', isBot: true,
  genes: { deception: 1, camouflage: 1 } };
assert.strictEqual(Strategy._test.chooseAbilityCoverStory(good, room, { beast: '鼠' }, {}), null);

console.log('PASS v10.10.1 no-noise regression: permanent browser voice shutdown, game-long skill-cover de-duplication, same-utterance claim de-duplication, concise public dialogue, and no own-role skill reveal.');
process.exit(0);
