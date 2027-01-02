'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../js/ui/muse-terminal-contract.js'),'utf8');
const window={GD:{}};
vm.runInNewContext(source,{window,Date,Set,Array,Object,Number,String,RegExp});
const C=window.GD.MuseTerminalContract;
const speechSource=fs.readFileSync(require('node:path').join(__dirname,'../js/ui/muse-speech.js'),'utf8');
const sharedSpeechSource=fs.readFileSync(require('node:path').join(__dirname,'../js/ui/speech.js'),'utf8');
const consoleSource=fs.readFileSync(require('node:path').join(__dirname,'../js/ui/console.js'),'utf8');
const htmlSource=fs.readFileSync(require('node:path').join(__dirname,'../index.html'),'utf8');
for (const id of ['museR3Pan1R1','museR3Pan1R2','museR3Pan2','museR3Pan3','museR3Pan4Budget','museR3Pan4Target']) assert.match(htmlSource,new RegExp('id="' + id + '"'),'R3 form must render every required field');
const r3GatePosition=consoleSource.indexOf('MuseContract.r3Gate(');
const voteSubmitPosition=consoleSource.indexOf('Net.submitVote(ballot)');
assert.ok(r3GatePosition>=0 && r3GatePosition<voteSubmitPosition,'real MUSE R3 vote path must gate before Net.submitVote');
assert.match(consoleSource,/if \(document\.body\.classList\.contains\('muse-mode'\) && Number\(round\.roundNum\) === 3\)/,'R3 gate must only run in MUSE mode');
const gateBlockStart=consoleSource.indexOf("if (document.body.classList.contains('muse-mode') && Number(round.roundNum) === 3)");
const gateBlockEnd=consoleSource.indexOf('\n    S.voteSubmitting = true;',gateBlockStart);
assert.ok(gateBlockStart>=0 && gateBlockEnd>gateBlockStart && consoleSource.slice(gateBlockStart,gateBlockEnd).includes('MuseContract.r3Gate('),'human vote path must remain outside the MUSE-only R3 gate');
assert.match(consoleSource,/gate\.message/,'R3 rejection must display explicit missing-item message');
assert.ok(consoleSource.includes("status.dataset.blocked = '1'"), 'R3 rejection must persist its blocked state through terminal re-renders');
assert.match(consoleSource,/if \(!gate \|\| !gate\.ok\)[\s\S]*?return;/,'failed R3 inventory must stop the actual vote submit');

assert.match(speechSource,/const ids = \['museSpeechStep1','museSpeechStep2','museSpeechStep3','museSpeechStep4'\]/,'MUSE speech module must read all four stages');
assert.match(speechSource,/Contract\.maskPrivateText\(form\.publicText, privateTerms\(me\)\)/,'MUSE private words must be masked before public speech');
assert.match(speechSource,/if \(form\.missing\.length\)/,'MUSE speech must hard-block missing four fields');
assert.match(speechSource,/缺項：' \+ form\.missing\.join/,'MUSE speech must name every missing field');
assert.match(speechSource,/const publicParts = values\.slice\(0,3\)/,'only the first three fields may be selected for public speech');
assert.match(speechSource,/publicParts\.join\('。'\)/,'the three public fields must be joined into natural sentences');
assert.match(speechSource,/window\.confirm/,'important MUSE speech action requires second confirmation');
assert.match(speechSource,/Contract\.frameKey/,'MUSE speech action must reject stale frame keys');
assert.match(speechSource,/Net\.act\(r => Engine\.speak/,'MUSE speech must use server-confirmed existing action path');
assert.match(sharedSpeechSource,/UI\.renderSpeechPanel/,'shared human speech module must remain intact');
assert.doesNotMatch(sharedSpeechSource,/museSpeech|MuseTerminalContract/,'shared human speech module must not import or call the dedicated MUSE speech contract');
assert.match(sharedSpeechSource,/document\.body\.classList\.contains\('muse-mode'\)/,'the pre-existing main-branch MUSE mode guard is allowed because the shared speech file is verified byte-for-byte identical to main');
assert.doesNotMatch(htmlSource,/js\/ui\/muse-speech\.js/,'MUSE speech module must not load in the human shell');
const homeSource=fs.readFileSync(require('node:path').join(__dirname,'../js/ui/home.js'),'utf8');
assert.match(homeSource,/if \(enabled\) loadMuseSpeechModule\(\)/,'MUSE speech module must lazy-load only when MUSE mode is enabled');
assert.match(homeSource,/script\.src = 'js\/ui\/muse-speech\.js/);
assert.match(speechSource,/scanSpeech\(\{/,'actual speech submit must run the MUSE private/instruction scan');

const room={roomId:'4536',gameId:'g1',version:'10.12.5',status:'playing',currentRoundIdx:0,currentTurnPlayerId:'p1',players:[
 {id:'p1',name:'MUSE甲',seatIndex:0,color:'藍',role:'方震',inspectionHistory:[{beastName:'虎',result:'真'}]},
 {id:'p2',name:'小華',seatIndex:1,color:'紅',role:'老朝奉',isAmbushed:true}
],rounds:[{roundNum:1,beasts:[{name:'虎',isReal:false},{name:'馬',isReal:true}],turnLogs:{p1:{step:'a',inspect:[{beastName:'虎',result:'真'}]},p2:{step:'b',inspect:[{beastName:'馬',result:'假'}]}},speeches:[{playerId:'p2',speakerName:'小華',text:'我認為虎是真',p:{speakerClaims:[{beast:'虎',real:true}]}}]}]};
const view=C.seatView(room,'p1');
assert.equal(Object.hasOwn(view.viewer,'role'),false,'public seat projection must not expose private role');
assert.equal(view.seats[1].name,'小華');
assert.equal(Object.hasOwn(view.seats[1],'role'),false);
assert.equal(JSON.stringify(view).includes('isAmbushed'),false);
assert.equal(JSON.stringify(view).includes('"isReal":false'),false);
assert.equal(view.beasts[0].opened,false);
assert.equal(Object.hasOwn(view.beasts[0],'openedTruth'),false,'public MUSE projection must not include sealed beast truth');
assert.equal(view.results,null,'no vote results should exist before public reveal');
assert.deepEqual(Array.from(view.identifications),[],'person-identification results must stay hidden before gameover');
assert.equal(Object.hasOwn(view.viewer,'privateIntel'),false,'private inspection history must not come from the public room projection');
assert.equal(Object.hasOwn(view,'ally'),false,'secret teammate identity must never be projected from the public room');
const revealedRoom={...room,status:'gameover',personVotes:{p1:'p2'},rounds:[{...room.rounds[0],voteResults:{rank1:{name:'虎',votes:5},rank2:{name:'馬',votes:3,isReal:true}}}]};
const revealedView=C.seatView(revealedRoom,'p1');
assert.equal(Object.hasOwn(revealedView.results.second,'isReal'),false,'public result summary must not carry sealed truth field');
assert.deepEqual(Array.from(revealedView.identifications).map(item=>[item.voterName,item.targetName,item.targetRole]),[['MUSE甲','小華','老朝奉']],'public final identification must be projected only after gameover');
assert.equal(JSON.stringify(revealedView).includes('openedTruth'),false,'public projection must never serialize openedTruth');
const f1=C.frameKey(room,'p1');
room.voteProgress={pendingCount:3};
assert.equal(C.frameKey(room,'p1'),f1,'other players vote progress must not stale the current frame');
room.rounds[0].turnLogs.p1.inspect.push({beastName:'馬',result:'假'});
assert.notEqual(C.frameKey(room,'p1'),f1,'own inspection state change must invalidate the frame');
room.rounds[0].turnLogs.p1.inspect.pop();
room.currentTurnPlayerId='p2';
assert.notEqual(C.frameKey(room,'p1'),f1,'turn change must invalidate frame');
const gate=C.createActionGate();
const prepared=gate.prepare('F9','inspect:虎','查驗虎');
assert.equal(prepared.ok,true);
assert.equal(gate.confirm('F8',prepared.token).ok,false,'stale frame must be rejected');
const prepared2=gate.prepare('F9','inspect:虎','查驗虎');
const accepted=gate.confirm('F9',prepared2.token);
assert.equal(accepted.ok,true);
assert.equal(gate.confirm('F9',prepared2.token).ok,false,'same action cannot be confirmed twice');
assert.equal(gate.settle({serverReadback:false}).ok,false,'write acknowledgement without server readback must keep action locked');
assert.equal(gate.state().locked,true);
assert.equal(gate.settle({confirmed:true,serverReadback:true,receiptId:'r1'}).ok,true);
assert.equal(gate.state().locked,false);
const lieScan=C.scanSpeech({ownTurn:true,frameValid:true,text:'虎其實是假',resultMismatch:true});
assert.equal(lieScan.ok,true,'lying is a warning, not a blocker');
assert.ok(lieScan.warnings.includes('陳詞與實際查驗結果不同'),'lie mismatch must warn without blocking');
assert.equal(C.scanSpeech({ownTurn:true,frameValid:true,text:'秘密字句',privateTerms:['秘密字句']}).ok,false);
assert.equal(C.scanSpeech({ownTurn:true,frameValid:false,text:'正常發言'}).ok,false);
assert.deepEqual(Array.from(C.r3Gate({pan1R1:'真',pan1R2:'贗',pan2:'2',pan3:'已檢查兩筆',pan4Budget:'2',pan4Target:'3'},{seatIds:['2','3'],availableChips:3}).missing),[]);
assert.deepEqual(Array.from(C.r3Gate({pan1R1:'真',pan1R2:'',pan2:'',pan3:'',pan4Budget:'99',pan4Target:''},{seatIds:['2'],availableChips:2}).missing),['盤1-R2 真偽','盤2 對象','盤3 查驗記錄','盤4 籌碼預算','盤4 投放目標']);
assert.equal(C.r3Gate({pan1R1:'真',pan1R2:'贗',pan2:'2',pan3:'查驗',pan4Budget:'1',pan4Target:'虎'},{seatIds:['2'],viewerId:'1',beastNames:['虎'],availableChips:2,ballotUsed:2}).ok,false,'R3 budget must cover the actual configured ballot');
assert.ok(C.r3Gate({pan1R1:'真',pan1R2:'贗',pan2:'2',pan3:'查驗',pan4Budget:'2',pan4Target:'不存在'},{seatIds:['2'],viewerId:'1',beastNames:['虎'],availableChips:2}).missing.includes('盤4 投放目標'),'R3 target must match a real beast');
assert.equal(C.classifyFirebaseError({code:'permission-denied'}).kind,'permission');
assert.equal(C.classifyFirebaseError({code:'unavailable'}).kind,'uncertain');
assert.equal(C.entryGate(room,'p1','10.12.3').kind,'version');
assert.equal(C.entryGate(room,'p1','10.12.5').ok,true);
assert.equal(C.maskPrivateText('我知道方震和小明的底牌',['方震','小明']),'我知道〔私密資訊已遮蔽〕和〔私密資訊已遮蔽〕的底牌','private terms must be masked before MUSE public publishing');
assert.equal(C.maskPrivateText('我知道FANG和小明',['fang','小明']),'我知道〔私密資訊已遮蔽〕和〔私密資訊已遮蔽〕','private masking must be case-insensitive');

const riskyAmbush=C.scanSpeech({ownTurn:true,frameValid:true,text:'我被偷襲，'});
assert.equal(riskyAmbush.ok,false,'MUSE must hard-block the dangerous raw 我被偷襲 shortcut phrase');
assert.ok(riskyAmbush.blockers.some(item=>item.includes('我被偷襲')));
const nakedBeastTruth=C.scanSpeech({ownTurn:true,frameValid:true,text:'【虎】真，'});
assert.equal(nakedBeastTruth.ok,false,'MUSE must hard-block a naked beast truth/fake claim without evidence or reasoning');
const nakedUnbracketedBeastTruth=C.scanSpeech({ownTurn:true,frameValid:true,text:'虎假',beastNames:['虎']});
assert.equal(nakedUnbracketedBeastTruth.ok,false,'MUSE must also block an exact unbracketed beast truth/fake claim');
const explainedBeastTruth=C.scanSpeech({ownTurn:true,frameValid:true,text:'【虎】真，因為我看到公開證據與查驗紀錄一致。'});
assert.equal(explainedBeastTruth.ok,true,'MUSE may allow a truth/fake claim when it is accompanied by reasoning');
const spectatorRoom={...room,players:[
  {id:'p1',name:'MUSE甲',seatIndex:0,authUid:'uid-1'},
  {id:'p2',name:'小華',seatIndex:1,authUid:'uid-2'}
],spectators:[
  {id:'p1',uid:'uid-1',name:'MUSE甲重複'},
  {id:'spec-a',uid:'uid-3',name:'大原所長'},
  {id:'spec-b',uid:'uid-3',name:'大原所長（重複）'},
  {id:'spec-c',uid:'uid-4',name:'觀戰乙'},
  {id:'spec-c',uid:'uid-5',name:'觀戰乙（同 ID）'}
],rounds:[
  {roundNum:1,beasts:[{name:'虎'}],passOrder:['p1','p2'],speeches:[{playerId:'p1',speakerName:'MUSE甲',text:'R1公開陳詞'}],voteResults:{rank1:{name:'虎',votes:5},rank2:{name:'馬',votes:3}}},
  {roundNum:2,beasts:[{name:'馬'}],passOrder:['p2'],speeches:[{playerId:'p2',speakerName:'小華',text:'R2公開陳詞'}],voteResults:{rank1:{name:'馬',votes:4},rank2:{name:'虎',votes:4}}},
  {roundNum:3,beasts:[{name:'羊'}],passOrder:['p1'],speeches:[{playerId:'p1',speakerName:'MUSE甲',text:'R3公開陳詞'}],voteResults:{rank1:{name:'羊',votes:6},rank2:{name:'虎',votes:2}}}
]};
const liveView=C.seatView(spectatorRoom,'p1');
assert.deepEqual(Array.from(liveView.spectators).map(item=>item.name),['大原所長','觀戰乙'],'MUSE spectator list must dedupe by UID and ID and exclude a player already seated');
assert.equal(liveView.seats[0].vacant,false);
assert.equal(liveView.timeline.length,3,'MUSE terminal must preserve all three rounds in the timeline');
assert.ok(liveView.timeline.every(group=>group.events.length>=4),'each completed round must include start, action, speech and settlement events');
assert.ok(liveView.timeline[0].events.some(item=>item.seen.includes('R1公開陳詞')));
assert.ok(liveView.timeline[2].events.some(item=>item.seen.includes('羊 6 票')));
assert.equal(JSON.stringify(liveView.timeline).includes('isReal'),false,'MUSE event timeline must not expose sealed beast truth');
assert.match(htmlSource,/id="museTerminalPrivateContent"[^>]*hidden/,'MUSE identity and private notes must be hidden by default');
assert.match(htmlSource,/museTerminalSpectators/,'MUSE terminal must show a separate deduplicated spectator list');
assert.match(htmlSource,/museTerminalEvents/,'MUSE terminal must render the three-round event units');
assert.match(htmlSource,/museTerminalSeatActions/,'MUSE terminal must expose seat recovery and host succession actions');
const styleSource=fs.readFileSync(require('node:path').join(__dirname,'../css/style.css'),'utf8');
assert.match(styleSource,/body\.muse-mode #quick \[data-arg\^="我被偷襲"\]/,'dangerous ambush shortcut must be hidden only in MUSE mode');
assert.match(styleSource,/body\.muse-mode #quick \[data-arg\$="】真，"\]/,'naked beast-truth shortcut must be hidden only in MUSE mode');
assert.match(styleSource,/body\.muse-mode #quick \[data-arg\$="】假，"\]/,'naked beast-fake shortcut must be hidden only in MUSE mode');


console.log('MUSE terminal contract privacy/frame/action/speech/R3/Firebase/entry regression: PASS');
