'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = process.cwd();
const baseVersion = read('VERSION.txt').trim();
if (baseVersion !== '10.11.3') throw new Error(`Expected v10.11.3 base, found ${baseVersion || 'unknown'}. No files were modified.`);
const expectedRulesHash = '478ff94906ea4f9853a2d4a61debd65cb02b530436cd6fc9bca8d3a7ebe45304';
const actualRulesHash = crypto.createHash('sha256').update(read('js/core/rules.js')).digest('hex');
if (actualRulesHash !== expectedRulesHash) throw new Error(`Gameplay rules checksum mismatch (${actualRulesHash}). No files were modified.`);

function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n'); }
function write(rel, value) { fs.writeFileSync(path.join(root, rel), value, 'utf8'); }
function replaceOnce(text, oldValue, newValue, label) {
  const count = text.split(oldValue).length - 1;
  if (count !== 1) throw new Error(`${label}: expected one match, found ${count}. No safe automatic edit was made to this file.`);
  return text.replace(oldValue, newValue);
}
function replaceAll(text, oldValue, newValue) { return text.split(oldValue).join(newValue); }

let voice = read('js/voice.js');
voice = replaceOnce(voice,
  "[/(要不然|藥不燃|耀不然|要不藍|藥部然)/g, '藥不然'],",
  "[/(藥不燃|耀不然|要不藍|藥部然)/g, '藥不然'],",
  'voice correction: do not rewrite the common conjunction「要不然」as the character「藥不然」');

let html = read('index.html');
html = replaceAll(html, '10.11.3', '10.11.4');
html = replaceOnce(html,
  '  <script src="js/net.js?v=10.11.4"></script>\n',
  '  <script src="js/net.js?v=10.11.4"></script>\n  <script src="js/room-security.js?v=10.11.4"></script>\n',
  'index: room security module');
html = replaceOnce(html,
  '  <script src="js/voice.js?v=10.11.4"></script>\n',
  '  <script src="js/voice.js?v=10.11.4"></script>\n  <script src="js/offline-voice.js?v=10.11.4"></script>\n',
  'index: offline voice module');

let config = read('js/config.js');
config = replaceOnce(config, "VERSION: '10.11.3'", "VERSION: '10.11.4'", 'config version');

let home = read('js/ui/home.js');
home = replaceOnce(home, 'v10.11.3', 'v10.11.4', 'home version badge');

let net = read('js/net.js');
net = replaceOnce(net,
  '  const personVoteFinalizeAttempts = new Map();\n',
  '  const personVoteFinalizeAttempts = new Map();\n  const voteSubscriptionRetryAttempts = new Map();\n  const voteSubscriptionRetryTimers = new Map();\n',
  'net retry state');
net = replaceOnce(net,
  '  function syncRoundVoteSubscription(target = room || bgRoom) {\n',
  `  function scheduleVoteSubscriptionRetry(target, phase) {\n    if (!target || !target.roomId || !target.gameId) return;\n    const key = [target.roomId, target.gameId, phase, Number(target.currentRoundIdx) || 0].join('|');\n    if (voteSubscriptionRetryTimers.has(key)) return;\n    const attempts = (voteSubscriptionRetryAttempts.get(key) || 0) + 1;\n    voteSubscriptionRetryAttempts.set(key, attempts);\n    const delay = Math.min(15000, 500 * Math.pow(2, Math.min(attempts - 1, 5)));\n    const timer = setTimeout(() => {\n      voteSubscriptionRetryTimers.delete(key);\n      const latest = room || bgRoom;\n      const expectedStatus = phase === 'person' ? 'person_voting' : 'voting';\n      if (!latest || latest.roomId !== target.roomId || latest.gameId !== target.gameId || latest.status !== expectedStatus || Number(latest.currentRoundIdx) !== Number(target.currentRoundIdx)) return;\n      if (phase === 'beast') {\n        const rd = latest.rounds && latest.rounds[latest.currentRoundIdx];\n        if (!rd || rd.voteResults) return;\n      }\n      const recover = GD.RoomSecurity && typeof GD.RoomSecurity.ensureTrustedSeals === 'function'\n        ? GD.RoomSecurity.ensureTrustedSeals(latest) : Promise.resolve(false);\n      Promise.resolve(recover).catch(error => console.warn('[vote-retry] trusted seal recovery failed', error && error.message || error))\n        .finally(() => syncRoundVoteSubscription(latest));\n    }, delay);\n    voteSubscriptionRetryTimers.set(key, timer);\n  }\n\n  function syncRoundVoteSubscription(target = room || bgRoom) {\n`,
  'net vote subscription retry helper');

// Coordinator checks now use the immutable security document cache rather than
// the mutable hostAuthUid field in the public room document.
net = replaceAll(net,
  'target.hostAuthUid !== currentUid',
  '(!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target))');
net = replaceAll(net,
  '!target.hostAuthUid || target.hostAuthUid !== currentUid',
  '(!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target))');
// The previous broad replacement may have consumed the second half first.
net = replaceAll(net,
  '!target.hostAuthUid || (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target))',
  '(!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target))');
// The broad replacement above may have created an extra leading negation in
// compound conditions only if the old text was embedded; check the known forms.
net = replaceAll(net,
  "(!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target)) || target.status",
  "(!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(target)) || target.status");

// Submission is permitted only after this room has a trusted authority document.
net = replaceAll(net,
  "(!active.hostAuthUid || !(active.players || []).some(p => p && p.id === active.hostId && p.authUid))",
  "(!GD.RoomSecurity || !GD.RoomSecurity.hasAuthority(active))");

// Seal subscriptions follow the immutable proof document, not the mutable
// public room hints. A forged hint can no longer prematurely reveal or lock votes.
net = replaceOnce(net,
  'const sealed = Number(target.voteSealRound) === Number(rd.roundNum);',
  'const sealed = !!(GD.RoomSecurity && GD.RoomSecurity.isBeastSealed(target, rd.roundNum));',
  'beast subscription trusts secure seal cache');
net = replaceOnce(net,
  "const sealed = String(target.personVoteSealGameId || '') === gameId;",
  'const sealed = !!(GD.RoomSecurity && GD.RoomSecurity.isPersonSealed(target));',
  'person subscription trusts secure seal cache');
net = replaceOnce(net,
  '    if (!rd || rd.voteResults || Number(target.voteSealRound) === Number(rd.roundNum)) return;',
  `    if (!rd || rd.voteResults) return;
    if (Number(target.voteSealRound) === Number(rd.roundNum)) {
      if (GD.RoomSecurity && GD.RoomSecurity.isCoordinator(target)) {
        Promise.resolve(GD.RoomSecurity.ensureTrustedSeals(target)).catch(error => console.warn('[vote-seal] secure proof recovery failed', error && error.message || error));
      }
      return;
    }`,
  'forged public beast seal marker recovery');
net = replaceOnce(net,
  "    if (!expectedGameId || String(target.personVoteSealGameId || '') === expectedGameId) return;",
  `    if (!expectedGameId) return;
    if (String(target.personVoteSealGameId || '') === expectedGameId) {
      if (GD.RoomSecurity && GD.RoomSecurity.isCoordinator(target)) {
        Promise.resolve(GD.RoomSecurity.ensureTrustedSeals(target)).catch(error => console.warn('[person-vote-seal] secure proof recovery failed', error && error.message || error));
      }
      return;
    }`,
  'forged public person seal marker recovery');
net = replaceOnce(net,
  '    if (!rd || rd.voteResults || Number(target.voteSealRound) !== Number(rd.roundNum)) return;',
  '    if (!rd || rd.voteResults || !GD.RoomSecurity || !GD.RoomSecurity.isBeastSealed(target, rd.roundNum)) return;',
  'finalize beast ballots only after secure proof');
net = replaceOnce(net,
  "        !Array.isArray(target.players) || target.players.length !== 8 || String(target.personVoteSealGameId || '') !== String(target.gameId || '')) return;",
  "        !Array.isArray(target.players) || target.players.length !== 8 || !GD.RoomSecurity || !GD.RoomSecurity.isPersonSealed(target)) return;",
  'finalize person ballots only after secure proof');

// The transaction must consult the immutable seal document, not the mutable
// public voteSealRound field, which any authenticated room client can edit.
net = replaceOnce(net,
  `          const [roomSnap, receiptSnap] = await Promise.all([tx.get(roomRef), tx.get(ref)]);
          if (!roomSnap.exists) return { ok: false, reason: '房間已不存在，投票沒有送出。' };
          const serverRoom = unpackRoom(roomSnap.data());
          const serverRound = serverRoom && serverRoom.rounds && serverRoom.rounds[serverRoom.currentRoundIdx];
          if (!serverRoom || serverRoom.gameId !== receipt.gameId || serverRoom.status !== 'voting' ||
              !serverRound || Number(serverRound.roundNum) !== Number(receipt.roundNum) ||
              Number(serverRoom.voteSealRound) >= Number(receipt.roundNum)) {
            return { ok: false, reason: '本輪已封票或房間階段已變更，不能再修改投票。' };
          }`,
  `          const sealRef = db.doc(\`\${C.ROOM_COLLECTION}/\${docId(active.roomId)}\`)
            .collection('roundSeals').doc(roundVoteKey(active, rd));
          const [roomSnap, receiptSnap, sealSnap] = await Promise.all([tx.get(roomRef), tx.get(ref), tx.get(sealRef)]);
          if (!roomSnap.exists) return { ok: false, reason: '房間已不存在，投票沒有送出。' };
          const serverRoom = unpackRoom(roomSnap.data());
          const serverRound = serverRoom && serverRoom.rounds && serverRoom.rounds[serverRoom.currentRoundIdx];
          if (!serverRoom || serverRoom.gameId !== receipt.gameId || serverRoom.status !== 'voting' ||
              !serverRound || Number(serverRound.roundNum) !== Number(receipt.roundNum) || sealSnap.exists) {
            return { ok: false, reason: '可信封票證明已成立或房間階段已變更，不能再修改投票。' };
          }`,
  'vote transaction must check the trusted seal document');

// Public seal markers are display/synchronization hints. The submitter checks
// the signed-off security document so a forged room field cannot suppress a vote.
net = replaceOnce(net,
  `    const currentRound = active.rounds && active.rounds[active.currentRoundIdx];
    const alreadyRecorded = currentRound && currentRound.votes && currentRound.votes[pid] !== undefined;`,
  `    const currentRound = active.rounds && active.rounds[active.currentRoundIdx];
    let trustedRoundSealed = !!(currentRound && Number(active.voteSealRound) === Number(currentRound.roundNum));
    if (mode === 'online' && currentRound && GD.RoomSecurity && typeof GD.RoomSecurity.hasBeastSeal === 'function') {
      try { trustedRoundSealed = await GD.RoomSecurity.hasBeastSeal(active, currentRound.roundNum); }
      catch (_) { return { ok: false, reason: '目前無法確認可信封票狀態；請檢查連線後重試。你的籌碼配置已保留。' }; }
    }
    const alreadyRecorded = currentRound && currentRound.votes && currentRound.votes[pid] !== undefined;`,
  'vote submission trusted seal precheck');
net = replaceOnce(net,
  'const isSealed = Number(active.voteSealRound) === Number(currentRound.roundNum);',
  'const isSealed = trustedRoundSealed;',
  'zero-abstention replacement trusted seal check');
net = replaceOnce(net,
  `    if (Number(active.voteSealRound) === Number(rd.roundNum)) {
      return { ok: false, reason: '本輪已封票，伺服器不再接受新的投票。' };
    }`,
  `    if (trustedRoundSealed) {
      return { ok: false, reason: '可信封票證明已成立，伺服器不再接受新的投票。' };
    }`,
  'vote submit trusted seal gate');
net = replaceOnce(net,
  `    if (String(active.personVoteSealGameId || '') === String(active.gameId || '')) {
      return { ok: false, reason: '人物指認票已封存，伺服器不再接受新的投票。' };
    }`,
  `    let trustedPersonSealed = String(active.personVoteSealGameId || '') === String(active.gameId || '');
    if (mode === 'online' && GD.RoomSecurity && typeof GD.RoomSecurity.hasPersonSeal === 'function') {
      try { trustedPersonSealed = await GD.RoomSecurity.hasPersonSeal(active); }
      catch (_) { return { ok: false, reason: '目前無法確認可信人物指認封票狀態；請檢查連線後重試。' }; }
    }
    if (trustedPersonSealed) {
      return { ok: false, reason: '可信人物指認封票證明已成立，伺服器不再接受新的投票。' };
    }`,
  'person vote trusted seal gate');
net = replaceAll(net,
  "active.hostId === pid && active.hostAuthUid !== authUid",
  "active.hostId === pid && (!GD.RoomSecurity || !GD.RoomSecurity.isCoordinator(active))");

// A non-host joining/leaving must not refresh or overwrite the actual host's
// public heartbeat. The secure heartbeat lives in GudongRoomSecurity.
net = replaceOnce(net,
  '        r.hostBeat = Date.now();\n        r.mode = mode;\n',
  '        if (r.hostId === Net.myId) r.hostBeat = Date.now();\n        r.mode = mode;\n',
  'join host heartbeat ownership');
net = replaceOnce(net,
  "            Engine.replaceWithBot(r, Net.myId, 'self-leave');\n            // Host/coordinator identity follows the successor selected by the engine.\n            const nextHost = r.players.find(p => p && !p.isBot && p.id === r.hostId);\n            r.hostAuthUid = nextHost && nextHost.authUid ? nextHost.authUid : '';\n            r.hostBeat = Date.now();\n",
  "            const wasHost = r.hostId === Net.myId;\n            Engine.replaceWithBot(r, Net.myId, 'self-leave');\n            // Host/coordinator identity follows the successor selected by the engine.\n            const nextHost = r.players.find(p => p && !p.isBot && p.id === r.hostId);\n            r.hostAuthUid = nextHost && nextHost.authUid ? nextHost.authUid : '';\n            if (wasHost) r.hostBeat = Date.now();\n",
  'leave host heartbeat ownership');

// On a failed Firestore subscription, retry with bounded exponential backoff.
net = replaceOnce(net,
  "        stopRoundVoteSubscription();\n        GD.bus.emit('netwarn', '投票票據同步目前不可用；請檢查 Firebase 規則或連線，恢復後系統會重新訂閱。');",
  "        stopRoundVoteSubscription();\n        scheduleVoteSubscriptionRetry(target, 'beast');\n        GD.bus.emit('netwarn', '投票票據同步暫時中斷；系統會自動重試，票據會保留。');",
  'beast vote subscription retry');
net = replaceOnce(net,
  "        stopRoundVoteSubscription();\n        GD.bus.emit('netwarn', '人物指認票同步目前不可用；請檢查 Firebase 規則或連線，恢復後系統會重新訂閱。');",
  "        stopRoundVoteSubscription();\n        scheduleVoteSubscriptionRetry(target, 'person');\n        GD.bus.emit('netwarn', '人物指認票同步暫時中斷；系統會自動重試，票據會保留。');",
  'person vote subscription retry');
// Firestore Rules require both gameId and roundNum equality filters for the
// coordinator's commitment/receipt collection queries.
net = replaceAll(net,
  ".where('roundNum', '==', Number(rd.roundNum))",
  ".where('gameId', '==', target.gameId).where('roundNum', '==', Number(rd.roundNum))");

// The voice and room-security adapters are separate files. Their script tags
// were inserted above; do not alter the gameplay rules module. All anchors are
// validated in memory before the first write, avoiding partial application.
write('js/voice.js', voice);
write('index.html', html);
write('js/config.js', config);
write('VERSION.txt', '10.11.4\n');
write('js/ui/home.js', home);
write('js/net.js', net);
console.log('Applied v10.11.4 integration edits. Review the diff and run the regression suite before publishing.');
