'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..');
const shared=fs.readFileSync(path.join(root,'js/ui/speech.js'),'utf8');
const muse=fs.readFileSync(path.join(root,'js/ui/muse-speech.js'),'utf8');
const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
const consoleSource=fs.readFileSync(path.join(root,'js/ui/console.js'),'utf8');
const net=fs.readFileSync(path.join(root,'js/net.js'),'utf8');
const terminal=fs.readFileSync(path.join(root,'js/ui/muse-terminal.js'),'utf8');
const contract=fs.readFileSync(path.join(root,'js/ui/muse-terminal-contract.js'),'utf8');
function fnv1a(source){
  let hash=2166136261;
  for(let index=0;index<source.length;index++){
    hash^=source.charCodeAt(index);
    hash=Math.imul(hash,16777619);
  }
  return (hash>>>0).toString(16).padStart(8,'0');
}
assert.equal(fnv1a(shared),'104598e8',
  'shared speech.js must remain byte-for-byte identical to main; MUSE speech stays in its lazy module');
assert.doesNotMatch(html,/js\/ui\/muse-speech\.js/,'MUSE speech must not be loaded on the human page shell');
const home=fs.readFileSync(path.join(root,'js/ui/home.js'),'utf8');
assert.match(home,/if \(enabled\) loadMuseSpeechModule\(\)/);
assert.match(home,/script\.src = 'js\/ui\/muse-speech\.js/);
assert.match(home,/bindMuseSpeechFailClosedGuard\(\)/,'a static MUSE-only guard must exist even if the lazy module fails to load');
assert.match(home,/event\.stopImmediatePropagation\(\)/,'missing MUSE module must block the legacy human speech handler');
assert.match(home,/MUSE 陳詞模組尚未載入，已拒絕送出/,'fail-closed rejection must be explicit and must not fall back to human draft');
assert.match(home,/setMuseLegacySpeechControlsBlocked\(true\)/,'legacy speech controls must be disabled while MUSE module is unavailable');
assert.ok(home.includes("'publicSubtitleBtn'"), 'public subtitle must also remain blocked when MUSE privacy masking is unavailable');

assert.match(muse,/if \(!isMuse\(\)\) return/);
assert.match(muse,/form\.missing\.length/);
assert.match(muse,/const publicParts = values\.slice\(0,3\)/);
assert.match(muse,/publicParts\.join\('。'\)/);
assert.match(muse,/Contract\.maskPrivateText\(form\.publicText, privateTerms\(me\)\)/);
assert.match(muse,/function resultMismatch/);
assert.match(muse,/resultMismatch:resultMismatch\(text,room,me\)/);
assert.match(contract,/陳詞與實際查驗結果不同/);
assert.match(muse,/Contract\.frameKey/);
assert.match(muse,/window\.confirm/);
assert.match(muse,/Net\.act\(r => Engine\.speak/);
assert.doesNotMatch(net,/saveMusePrivateProjection|loadMusePrivateProjection|musePrivate/);
assert.doesNotMatch(terminal,/loadMusePrivateProjection|musePrivate/);
const worker=fs.readFileSync(path.join(root,'workers/room-auth/src/index.js'),'utf8');
assert.doesNotMatch(worker,/roomDocPath\(code\) \+ '\/musePrivate\//,'Worker must not read shared-room MUSE private data');
assert.match(consoleSource,/document\.body\.classList\.contains\('muse-mode'\) && Number\(round\.roundNum\) === 3/);
console.log('MUSE speech isolation / local-private-only / R3 mode guard PASS');
