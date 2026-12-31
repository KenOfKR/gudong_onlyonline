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
    attrs:{},
    setAttribute(name,value){this.attrs[name]=value;},
    removeAttribute(name){delete this.attrs[name];},
    getAttribute(name){return Object.prototype.hasOwnProperty.call(this.attrs,name)?this.attrs[name]:null;},
    closest(selector){return selector.includes('#quick') && this.attrs['data-act']==='quick' ? this : selector.includes('muse-marker-pick') && this.dataset.museMarkerPick !== undefined ? this : selector.includes('muse-seat') && this.dataset.museSeat !== undefined ? this : selector.includes('data-muse-event-note') && this.attrs['data-muse-event-note'] !== undefined ? this : selector.includes('data-muse-seat-request') && this.attrs['data-muse-seat-request'] !== undefined ? this : selector.includes('data-muse-seat-approve') && this.attrs['data-muse-seat-approve'] !== undefined ? this : selector.includes('data-muse-seat-reject') && this.attrs['data-muse-seat-reject'] !== undefined ? this : null;}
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
const spectatorNode = element('museTerminalSpectators');
const seatActionsNode = element('museTerminalSeatActions');
const privateFactsNode = element('museTerminalPrivateFacts');
const privateContentNode = element('museTerminalPrivateContent'); privateContentNode.hidden=true;
const privateToggleNode = element('museTerminalPrivateToggle'); privateToggleNode.attrs['data-muse-terminal-private']='';
const eventLogNode = element('museTerminalEvents');
const eventNote = element('eventNote');
eventNote.attrs['data-muse-event-note']='r1:speech:p1';
eventNote.attrs['data-muse-event-round']='1';
const markerPick = element('markerPick'); markerPick.dataset.museMarkerPick='⭕';
const seatTarget = element('seatTarget'); seatTarget.dataset.museSeat='p2';
const elements = {museTerminalTop:root,museSpeechPreview:preview,museSpeechSend:send,museSpeechParsePreview:previewText,museTerminalMarkerStatus:markerStatus,museTerminalHandoff:handoff,museR3Checklist:r3Panel,museR3GateStatus:gateStatus,museTerminalIdentifications:identifications,museTerminalScore:scoreNode,museTerminalSpectators:spectatorNode,museTerminalSeatActions:seatActionsNode,museTerminalPrivateFacts:privateFactsNode,museTerminalPrivateContent:privateContentNode,museTerminalEvents:eventLogNode};
const quickRoot=element('quick');
const makeQuick=(arg,label='')=>{const button=element('quick-'+String(arg||label));button.attrs['data-act']='quick';button.attrs['data-arg']=arg;button.textContent=label;return button;};
const quickButtons=[makeQuick('我被偷襲，'),makeQuick('裸報真假'),makeQuick('危險','危險'),makeQuick('【老朝奉】真，'),makeQuick('號召大家投','號召大家投')];
quickRoot.querySelectorAll=selector=>selector==='[data-act="quick"]'?quickButtons.filter(button=>button.getAttribute('data-act')==='quick'):[];
elements.quick=quickRoot;
const room = {roomId:'4536',gameId:'g1',status:'discussion',currentSpeakerId:'p2',players:[{id:'p1',name:'甲',seatIndex:0,role:'方震',authUid:'uid-1'}],spectators:[{id:'spec-2',uid:'uid-2',name:'大原所長'},{id:'spec-3',uid:'uid-2',name:'大原所長重複'}]};
const me = {id:'p1',name:'甲',seatIndex:0,role:'方震'};
const view = {
  seats:[{id:'p1',seat:1,name:'甲',away:false,bot:false,vacant:false},{id:'p2',seat:2,name:'乙',away:false,bot:false,vacant:false}],
  beasts:[],speeches:[],results:null,spectators:[{id:'spec-2',name:'大原所長'}],timeline:[{round:1,events:[{id:'r1:start',actor:'系統',action:'回合開始',seen:'獸首公開：虎'},{id:'r1:speech:p1',actor:'甲',action:'公開陳詞',seen:'R1公開陳詞'}]},{round:2,events:[{id:'r2:start',actor:'系統',action:'回合開始',seen:'獸首公開：馬'}]},{round:3,events:[{id:'r3:start',actor:'系統',action:'回合開始',seen:'獸首公開：羊'}]}]
};
const store = new Map();
const busHandlers={};
root.querySelectorAll = selector => selector === '[data-muse-marker-pick]' ? [markerPick] : [];
const GD = {
  CONFIG:{VERSION:'10.12.4'},
  bus:{on(name,handler){busHandlers[name]=handler;}},
  Net:{myId:'p1',room:()=>room,mode:()=> 'online'},
   RoomSecurity:{isCoordinator:()=>coordinator},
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
let coordinator = false;
let existingSeatRequestClicks=0;
let seatReviewCalls=[];
const existingSeatRequest={getAttribute:name=>name==='data-seat-request-id'?'vacant-3':null,click(){existingSeatRequestClicks++;}};
const document = {body:{classList:{contains:name=>name==='muse-mode' && museMode}},documentElement:{dataset:{humanTitle:'Human Title'}},title:'Human Title',activeElement:null,listeners:{},addEventListener(type,handler,capture){(this.listeners[type] ||= []).push({handler,capture});},querySelector:selector=>selector==='[data-muse-terminal-private]'?privateToggleNode:null,querySelectorAll:selector=>selector==='.gd-seat-request-btn'?[existingSeatRequest]:[]};
const window = {GD};
vm.runInNewContext(terminalSource,{window,document,setInterval:()=>1,clearInterval(){}});
for (let i=0;i<5;i++) window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:1,turnLogs:{}});
assert.equal(document.title,'古董局中局 v10.12.4｜MUSE 終端','MUSE mode must retain its own title when no turn alert is active');
assert.equal((preview.listeners.click || []).length,1,'preview handler must be bound exactly once across repeated renders');
assert.equal((send.listeners.click || []).length,1,'send handler must be bound exactly once across repeated renders');
assert.equal((document.listeners.click || []).length,1,'MUSE dangerous quick capture guard must be bound exactly once');
assert.equal(send.disabled,true,'send must be disabled until the dedicated MUSE speech module is available');
assert.match(spectatorNode.textContent,/觀戰者（去重後 1）：大原所長/,'MUSE terminal must display each spectator once and not duplicate a seated identity');
assert.match(seatActionsNode.innerHTML,/data-muse-host-claim/,'a seated MUSE player must have an explicit host succession action');
assert.match(privateFactsNode.textContent,/你的身分：方震/,'MUSE identity is available inside the private panel for manual reveal');
assert.equal(privateContentNode.hidden,true,'private identity content must start masked in the live terminal');
privateContentNode.hidden=false; privateToggleNode.setAttribute('aria-expanded','true');
window.GD.UI.maskMuseTerminalPrivate();
assert.equal(privateContentNode.hidden,true,'the explicit mask operation must close an already revealed identity panel');
assert.equal(privateToggleNode.getAttribute('aria-expanded'),'false','masking must reset the private toggle accessibility state');
privateContentNode.hidden=false; privateToggleNode.setAttribute('aria-expanded','true');
assert.equal(typeof busHandlers.left,'function','room leave must install a private-panel masking hook');
busHandlers.left();
assert.equal(privateContentNode.hidden,true,'leaving a room must mask identity even when the next join uses the same room and player ID');
window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:1,turnLogs:{}});
assert.equal(privateContentNode.hidden,true,'rejoining the same room must not reopen a previously revealed private panel');
assert.match(eventLogNode.innerHTML,/R1.*公開事件.*R2.*公開事件.*R3.*公開事件/s,'terminal must render all three round event units');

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
eventNote.value='我懷疑這一步需要再核對。';
root.dispatch('input',eventNote);
assert.equal(store.get('gudong:muse-terminal-events:v1:4536:g1:p1:1:r1:speech:p1:thought'),'我懷疑這一步需要再核對。','thought/action notes must be stored only in the local per-viewer store');
me.seatIndex=null;
room.status='voting';
view.seats.push({id:'vacant-3',seat:3,name:'',vacant:true,away:false,bot:false});
window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:1,turnLogs:{}});
assert.match(seatActionsNode.innerHTML,/data-muse-seat-request="vacant-3"/,'a MUSE spectator must see the vacant-seat request control');
const requestButton=element('museSeatRequest');
requestButton.attrs['data-muse-seat-request']='vacant-3';
root.dispatch('click',requestButton);
assert.equal(existingSeatRequestClicks,1,'MUSE seat request must delegate to the existing trusted seat-takeover handler');
room.players.push({id:'vacant-3',name:'原座位',seatIndex:2,seatStatus:'vacant',isBot:false});
room.seatTakeoverRequests={'vacant-3':{playerId:'p_applicant',requestId:'req-123',displayName:'大原所長'}};
me.seatIndex=0;
coordinator=true;
window.GD.UI.reviewMuseSeatTakeover=(approve,seatId,requestId)=>seatReviewCalls.push({approve,seatId,requestId});
window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:1,turnLogs:{}});
assert.match(seatActionsNode.innerHTML,/空位接手申請/,'MUSE coordinator must see vacant-seat applications separately from host authority transfers');
assert.match(seatActionsNode.innerHTML,/data-muse-seat-approve="vacant-3"/,'MUSE coordinator must get an approve action for the requested vacant seat');
assert.match(seatActionsNode.innerHTML,/data-muse-seat-reject="vacant-3"/,'MUSE coordinator must get a reject action for the requested vacant seat');
const approveButton=element('museSeatApprove');
approveButton.attrs['data-muse-seat-approve']='vacant-3';
approveButton.attrs['data-muse-seat-request-id']='req-123';
root.dispatch('click',approveButton);
assert.deepEqual(seatReviewCalls.pop(),{approve:true,seatId:'vacant-3',requestId:'req-123'},'MUSE approval must call the trusted seat review bridge with the exact request');
const rejectButton=element('museSeatReject');
rejectButton.attrs['data-muse-seat-reject']='vacant-3';
rejectButton.attrs['data-muse-seat-request-id']='req-123';
root.dispatch('click',rejectButton);
assert.deepEqual(seatReviewCalls.pop(),{approve:false,seatId:'vacant-3',requestId:'req-123'},'MUSE rejection must call the trusted seat review bridge with the exact request');
room.seatTakeoverRequests={};
room.players=room.players.filter(player=>player.id!=='vacant-3');
me.seatIndex=null;
coordinator=false;

for (const phrase of ['我被偷襲','裸報真假','危險','【老朝奉】真']) {
  const button=quickButtons.find(item=>String(item.getAttribute('data-arg')||'').includes(phrase));
  assert.ok(button,'hard scan fixture must include dangerous phrase '+phrase);
  assert.equal(button.hidden,true,'MUSE render must hide dangerous phrase '+phrase);
  assert.equal(button.disabled,true,'MUSE render must disable dangerous phrase '+phrase);
  assert.equal(button.getAttribute('data-act'),null,'MUSE render must remove the action binding for '+phrase);
}
const safeQuick=quickButtons.find(item=>item.getAttribute('data-arg')==='號召大家投');
assert.equal(safeQuick.hidden,undefined,'safe quick phrases must remain available in MUSE mode');
const lateQuick=makeQuick('我被偷襲');
quickButtons.push(lateQuick);
window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:1,turnLogs:{}});
assert.equal(lateQuick.getAttribute('data-act'),null,'a dangerous quick inserted after initial render must be removed on the next render');
let blockedQuick=false;
const captureGuard=document.listeners.click[0].handler;
const dynamicallyInserted=makeQuick('危險');
captureGuard({target:dynamicallyInserted,preventDefault(){blockedQuick=true;},stopPropagation(){},stopImmediatePropagation(){blockedQuick=true;}});
assert.equal(blockedQuick,true,'MUSE capture guard must stop every dangerous quick path before shared click handlers');
assert.equal(dynamicallyInserted.hidden,true,'dynamically inserted dangerous quick must be hidden by the capture guard');
assert.equal(dynamicallyInserted.getAttribute('data-act'),null,'dynamically inserted dangerous quick must lose its action binding');
museMode=false;
const humanQuick=makeQuick('我被偷襲');
let humanBlocked=false;
captureGuard({target:humanQuick,preventDefault(){humanBlocked=true;},stopPropagation(){humanBlocked=true;},stopImmediatePropagation(){humanBlocked=true;}});
assert.equal(humanBlocked,false,'MUSE quick guard must be inert in human mode');
assert.equal(humanQuick.getAttribute('data-act'),'quick','human quick action must remain untouched');
museMode=true;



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
room.roomId='4537'; privateContentNode.hidden=false; privateToggleNode.setAttribute('aria-expanded','true');
window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:1,turnLogs:{}});
assert.equal(privateContentNode.hidden,true,'changing room scope must re-mask private identity before rendering the new room');
room.roomId='4536';
room.status='gameover';room.gameOver={totalScore:7};
view.identifications=[{voterName:'玩家甲',targetName:'老朝奉',targetRole:'老朝奉'}];
window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:3,turnLogs:{}});
assert.match(identifications.innerHTML,/玩家甲.*老朝奉/,'gameover terminal must show public final identification');
assert.match(scoreNode.textContent,/總分 7 分.*6 分門檻：已達成/,'gameover terminal must show total score and the six-point threshold');
privateContentNode.hidden=false; privateToggleNode.setAttribute('aria-expanded','true');
museMode = false;
window.GD.UI.renderMuseTopTerminal(room,me,{roundNum:3,turnLogs:{}});
assert.equal(privateContentNode.hidden,true,'leaving MUSE mode must mask private identity even when the board is re-rendered');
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
