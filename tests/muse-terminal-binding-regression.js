'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function element(id) {
  return {
    id, dataset:{}, disabled:false, value:'', textContent:'', innerHTML:'',
    listeners:{}, classList:{toggle(){}},
    addEventListener(type, handler) {
      (this.listeners[type] ||= []).push(handler);
    },
    dispatch(type,target=this) {
      for (const handler of this.listeners[type] || []) handler({target, preventDefault(){}, stopPropagation(){}});
    },
    setAttribute(name,value){this[name]=value;},
    closest(selector){return selector.includes('muse-marker-pick') && this.dataset.museMarkerPick !== undefined ? this : selector.includes('muse-seat') && this.dataset.museSeat !== undefined ? this : null;}
  };
}

// Runtime regression: repeated renders must not multiply preview/send handlers.
// If the MUSE module is absent, the send control remains disabled and cannot fall
// back to the shared human draft/send path.
const terminalSource = read('js/ui/muse-terminal.js');
const root = element('museTerminalTop');
const preview = element('museSpeechPreview');
const send = element('museSpeechSend');
const previewText = element('museSpeechParsePreview');
const markerStatus = element('museTerminalMarkerStatus');
const handoff = element('museTerminalHandoff');
const r3Panel = element('museR3Checklist');
const gateStatus = element('museR3GateStatus');
const identifications = element('museTerminalIdentifications');
const scoreNode = element('museTerminalScore');
const markerPick = element('markerPick'); markerPick.dataset.museMarkerPick='⭕';
const seatTarget = element('seatTarget'); seatTarget.dataset.museSeat='p2';
const elements = {museTerminalTop:root,museSpeechPreview:preview,museSpeechSend:send,museSpeechParsePreview:previewText,museTerminalMarkerStatus:markerStatus,museTerminalHandoff:handoff,museR3Checklist:r3Panel,museR3GateStatus:gateStatus,museTerminalIdentifications:identifications,museTerminalScore:scoreNode};
const room = {roomId:'4536',gameId:'g1',status:'discussion',currentSpeakerId:'p2',players:[]};
const me = {id:'p1',name:'甲',seatIndex:0};
const view = {
  seats:[{id:'p1',seat:1,name:'甲',away:false,bot:false},{id:'p2',seat:2,name:'乙',away:false,bot:false}],
  beasts:[],speeches:[],results:null
};
const store = new Map();
root.querySelectorAll = selector => selector === '[data-muse-marker-pick]' ? [markerPick] : [];
const GD = {
  CONFIG:{VERSION:'10.12.4'},
  Net:{myId:'p1',room:()=>room,mode:()=> 'online'},
  UI:{
    byId:id=>elements[id] || null,
    html:(id,value)=>{if(elements[id])elements[id].innerHTML=value;},text:(id,value)=>{if(elements[id])elements[id].textContent=value;},me:()=>me
  },
  U:{esc:value=>String(value),colorOf:()=>({short:'藍',name:'藍色'})},
  Engine:{remainingToAct:()=>[{id:'p2',seatIndex:1,name:'乙'}]},
  MuseTerminalContract:{seatView:()=>view,frameKey:()=> 'frame-1'},
  store:{get:(key,fallback)=>store.has(key)?store.get(key):fallback,set:(key,value)=>store.set(key,value)}
};
let museMode = true;
const document = {body:{classList:{contains:name=>name==='muse-mode' && museMode}},documentElement:{dataset:{humanTitle:'Human Title'}},title:'Human Title',activeElement:null};
const window = {GD};
vm.runInNewContext(terminalSource,{window,document,setInterval:()=>1,clearInterval(){}});
for (let i=0;i<5;i++) window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:1,turnLogs:{}});
assert.equal(document.title,'古董局中局 v10.12.4｜MUSE 終端','MUSE mode must retain its own title when no turn alert is active');
assert.equal((preview.listeners.click || []).length,1,'preview handler must be bound exactly once across repeated renders');
assert.equal((send.listeners.click || []).length,1,'send handler must be bound exactly once across repeated renders');
assert.equal(send.disabled,true,'send must be disabled until the dedicated MUSE speech module is available');
let submits=0, previews=0;
send.dispatch('click');
assert.equal(submits,0,'missing MUSE module must not send or fall back to human speech');
assert.equal(send.disabled,true,'missing MUSE module must remain fail-closed');
window.GD.MuseSpeech={
  previewSpeech(){previews++;return {ok:true,publicText:'立場。證據。推論。',blockers:[],warnings:[]};},
  submitSpeech(button){assert.equal(button,send);submits++;}
};
window.GD.MuseTerminalSpeechReady();
assert.equal(send.disabled,false,'MUSE module readiness should enable the dedicated send control');
preview.dispatch('click');
send.dispatch('click');
assert.equal(previews,1,'one preview click must produce exactly one parse');
assert.equal(submits,1,'one send click must invoke exactly one dedicated MUSE submit');
root.dispatch('click',markerPick);
assert.equal(markerStatus.textContent,'已選標記：⭕；請點選上方八座','personal marker must be selected before choosing a seat');
root.dispatch('click',seatTarget);
const markerKey='gudong:muse-terminal-markers:v1:4536:g1:p1';
assert.equal(store.get(markerKey).p2,'⭕','clicking a seat after selecting a marker must store a local per-viewer mark');
room.status='playing'; room.currentTurnPlayerId='p1';
window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:1,turnLogs:{p1:{step:'c'}}});
assert.match(handoff.innerHTML,/data-act="pass"/,'handoff must be a separate action button, not part of marker selection');
room.status='voting';
window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:3,turnLogs:{}});
gateStatus.textContent='缺項：盤1-R1 真偽、盤1-R2 真偽';
gateStatus.dataset.blocked='1';
window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:3,turnLogs:{}});
assert.equal(gateStatus.textContent,'缺項：盤1-R1 真偽、盤1-R2 真偽','R3 missing-field rejection must persist across subsequent terminal renders');
assert.equal(r3Panel.hidden,false,'R3 checklist must remain visible throughout round-three voting');
room.status='gameover';room.gameOver={totalScore:7};
view.identifications=[{voterName:'玩家甲',targetName:'老朝奉',targetRole:'老朝奉'}];
window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:3,turnLogs:{}});
assert.match(identifications.innerHTML,/玩家甲.*老朝奉/,'gameover terminal must show public final identification');
assert.match(scoreNode.textContent,/總分 7 分.*6 分門檻：已達成/,'gameover terminal must show total score and the six-point threshold');
museMode = false;
window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:3,turnLogs:{}});
assert.equal(document.title,'Human Title','leaving MUSE mode must restore the original human page title');


assert.match(previewText.textContent,/阻擋：無/,'empty blocker list must render 無, not an empty concatenation');
assert.match(previewText.textContent,/提醒：無/,'empty warning list must render 無, not an empty concatenation');
window.GD.MuseSpeech.previewSpeech=()=>({ok:false,publicText:'',blockers:['缺項：立場、證據、推論、保留'],warnings:[],missing:['立場','證據','推論','保留']});
preview.dispatch('click');
assert.match(previewText.textContent,/缺項：立場、證據、推論、保留/,'no-word preview must preserve all missing-field blockers');


// Execute the actual MUSE speech module with four fields. XYZ is the fourth,
// internal-only field: it must not enter the public output or shared human draft.
const speechSource = read('js/ui/muse-speech.js');
const fields = {
  museSpeechStep1:{value:'立場'},museSpeechStep2:{value:'證據'},
  museSpeechStep3:{value:'推論'},museSpeechStep4:{value:'XYZ'},
  draft:{value:'human draft'}
};
const publicRoom = {roomId:'4536',gameId:'g1',status:'discussion',currentSpeakerId:'p1'};
const publicMe = {id:'p1',name:'甲',role:'角色A'};
let sentPayload = null;
const speechGD = {
  MuseTerminalContract:{
    maskPrivateText:text=>text,
    scanSpeech:()=>({ok:true,blockers:[],warnings:[]}),
    frameKey:()=> 'frame-2'
  },
  UI:{me:()=>publicMe,toast(){},on(){}},
  Net:{
    myId:'p1',room:()=>publicRoom,
    async act(callback){callback(publicRoom);return true;}
  },
  Engine:{speak(_room,_id,payload){sentPayload=payload;return true;}}
};
const speechDocument = {
  body:{classList:{contains:name=>name==='muse-mode'}},
  getElementById:id=>fields[id] || null,
  addEventListener(){},
  activeElement:null
};
const speechWindow = {GD:speechGD,confirm:()=>true};
vm.runInNewContext(speechSource,{window:speechWindow,document:speechDocument});
const previewResult = speechWindow.GD.MuseSpeech.previewSpeech();
assert.equal(previewResult.publicText,'立場。證據。推論。','public preview must merge only the first three fields');
assert.equal(previewResult.publicText.includes('XYZ'),false,'fourth field must never enter public preview');
fields.museSpeechStep1.value='   ';
fields.museSpeechStep2.value='';
fields.museSpeechStep3.value='   ';
const emptyPreview=speechWindow.GD.MuseSpeech.previewSpeech();
assert.equal(emptyPreview.publicText,'','whitespace-only input must not create punctuation-only public speech');
assert.deepEqual(Array.from(emptyPreview.missing),['立場','證據','推論'],'empty input must report each missing public field');
fields.museSpeechStep1.value='A'.repeat(100);
fields.museSpeechStep2.value='B'.repeat(100);
fields.museSpeechStep3.value='C'.repeat(100);
fields.museSpeechStep4.value='XYZ';
const boundaryPreview=speechWindow.GD.MuseSpeech.previewSpeech();
assert.equal(boundaryPreview.publicText.length,303,'three maximum-length public fields must preserve separators and remain bounded');
assert.equal(boundaryPreview.publicText.includes('XYZ'),false,'fourth field must remain private at maximum public-field boundaries');
fields.museSpeechStep1.value='立場';
fields.museSpeechStep2.value='證據';
fields.museSpeechStep3.value='推論';
fields.museSpeechStep4.value='XYZ';
(async()=>{
  await speechWindow.GD.MuseSpeech.submitSpeech(element('send'));
  assert.ok(sentPayload && sentPayload.text === '立場。證據。推論。','actual MUSE submit must send only the first three fields');
  assert.equal(JSON.stringify(sentPayload).includes('XYZ'),false,'fourth field must never enter public payload');
  assert.equal(fields.draft.value,'human draft','MUSE private field must never overwrite the human draft');
  console.log('MUSE speech binding / fail-closed / fourth-field privacy regression: PASS');
})().catch(error=>{console.error(error);process.exitCode=1;});
