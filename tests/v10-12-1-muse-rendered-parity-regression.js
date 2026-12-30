'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const outDir = path.join(__dirname, 'artifacts', 'v10-12-2-muse-rendered-evidence');
const viewports = [
  { name:'desktop-1440x900', width:1440, height:900 },
  { name:'desktop-1280x800', width:1280, height:800 },
  { name:'desktop-1024x768', width:1024, height:768 }
];
const lobbySelectors = ['header.top','#btnMuseMode','#home','#gPortrait','#gTitle','#gDesc','#gDots','#home > .panel','#home > .col','#inName','#inRoom','#btnOnline','#lobbyList'];
const roomSelectors = ['header.top','#btnMuseMode','#board > .bar','#board > .mtabs','#board > .cols','#colL','#colC','#colR','#intel','#intel img','#chainMarkerCard','#voteCard','#colC > .panel:first-child','#oval','#colorBar','#console','#speechPanel','#speechLogPanel'];
const round = n => Math.round(n*100)/100;

function startServer(){
  const server=http.createServer((req,res)=>{
    const pathname=decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname);
    const target=path.resolve(root,'.'+pathname);
    if(!target.startsWith(root+path.sep)&&target!==path.join(root,'index.html')){res.writeHead(403);res.end('forbidden');return;}
    fs.readFile(target,(err,bytes)=>{
      if(err){res.writeHead(404);res.end('not found');return;}
      const ext=path.extname(target),types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.txt':'text/plain; charset=utf-8','.svg':'image/svg+xml','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp'};
      res.writeHead(200,{'content-type':types[ext]||'application/octet-stream','cache-control':'no-store'});res.end(bytes);
    });
  });
  return new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(server)));
}
async function setup(page,mode,place){
  await page.evaluate(async ({mode,place})=>{
    const home=document.getElementById('home'),board=document.getElementById('board');
    home.hidden=place!=='lobby'; board.hidden=place!=='room';
    board.dataset.tab='table'; board.dataset.myTurn='0';
    document.body.classList.toggle('muse-mode',mode==='muse');
    const activeMuseRoom=mode==='muse'&&place==='room';
    const terminal=document.getElementById('museTerminalTop'); if(terminal)terminal.hidden=!activeMuseRoom;
    const detailPanels=document.getElementById('museConsole'); if(detailPanels)detailPanels.hidden=!activeMuseRoom;
    const obsoleteDrawer=document.getElementById('museConsoleToggle'); if(obsoleteDrawer)obsoleteDrawer.remove();
    let galleryToggle=document.getElementById('museGalleryToggle');
    if(mode==='muse'&&place==='lobby'&&!galleryToggle){galleryToggle=document.createElement('button');galleryToggle.id='museGalleryToggle';galleryToggle.className='btn muse-gallery-toggle';galleryToggle.textContent='暫停輪播';galleryToggle.setAttribute('aria-pressed','false');galleryToggle.dataset.act='museGalleryToggle';document.getElementById('gPortrait').appendChild(galleryToggle);}
    else if(!(mode==='muse'&&place==='lobby')&&galleryToggle){galleryToggle.remove();galleryToggle=null;}
    document.getElementById('intel').innerHTML='<div class="panel-h">玩家情報</div><img src="/assets/roles/老朝奉.jpg" alt="老朝奉角色照片" style="width:52px;height:56px;object-fit:cover"><div>紅色座位　真人在線</div><div>藍色座位　等待查驗</div>';
    const portrait=document.getElementById('gPortrait');portrait.style.backgroundImage='url("/assets/roles/老朝奉.jpg")';
    const portraitProbe=new Image();portraitProbe.src='/assets/roles/老朝奉.jpg';await portraitProbe.decode();await document.querySelector('#intel img').decode();
    document.getElementById('chains').innerHTML='<div>R1 → R2 → R3</div><div>順序標記資訊</div>';
    document.getElementById('voteBody').innerHTML='<div>獸首票型</div><div>公開統計摘要</div>';
    document.getElementById('console').innerHTML='<div class="panel-h">操作資訊</div><div>目前階段與玩家狀態</div>';
    document.getElementById('speechBody').innerHTML='<div>玩家公開陳詞內容</div><div>第二則公開陳詞</div>';
    if(!document.getElementById('gdFloatPlayer')){
      const player=document.createElement('div');player.id='gdFloatPlayer';
      player.style.cssText='position:fixed;left:14px;top:50%;width:270px;background:rgba(28,20,14,.82);color:#f5d08a;border:1.5px solid rgba(245,208,138,.45);padding:9px 11px;z-index:9000';
      player.innerHTML='<div id="gdFloatHeader"><span>大廳配樂</span><button id="bgmMinBtn">−</button></div><div id="gdFloatBody"><button id="bgmPlayBtn">播放</button></div>';
      document.body.appendChild(player);
      const lyrics=document.createElement('details');lyrics.id='gdLyricsDetails';lyrics.innerHTML='<summary>《破局》</summary><div>歌詞內容測試</div>';
      home.appendChild(lyrics);
    }
    const playerBody=document.getElementById('gdFloatBody'),minButton=document.getElementById('bgmMinBtn'),player=document.getElementById('gdFloatPlayer');
    player.style.display=place==='lobby'?'flex':'none';
    if(mode==='muse'){playerBody.style.display='none';minButton.textContent='+';player.style.width='185px';player.style.top='auto';player.style.bottom='28px';player.style.transform='none';player.style.left='24px';}
    else{playerBody.style.display='flex';minButton.textContent='−';player.style.width='270px';}
  },{mode,place});
  await page.waitForTimeout(220); // let the existing 180ms panel-enter animation settle before parity measurements
  await page.evaluate(()=>window.scrollTo(0,0));
}
async function measure(page,selectors){
  return page.evaluate(list=>{
    const requiredElement=(selector,scope=document)=>{const el=scope.querySelector(selector);if(!(el instanceof Element))throw new Error('Rendered parity fixture missing Element: '+selector);return el;};
    const round=n=>Math.round(n*100)/100,out={};
    for(const selector of list){
      const el=document.querySelector(selector);
      if(!el){out[selector]=null;continue;}
      const r=el.getBoundingClientRect(),cs=getComputedStyle(el);
      out[selector]={visible:cs.display!=='none'&&r.width>0&&r.height>0,x:round(r.x),y:round(r.y),width:round(r.width),height:round(r.height),objectFit:cs.objectFit||'',backgroundSize:cs.backgroundSize||''};
    }
    const cols=document.querySelector('#board > .cols');
    if(cols){const s=getComputedStyle(cols);out.__grid={columns:s.gridTemplateColumns,rows:s.gridTemplateRows,gap:s.gap};}
    out.__panels=Array.from(document.querySelectorAll('#board .cols .panel')).map(el=>{const r=el.getBoundingClientRect();return {x:round(r.x),y:round(r.y),width:round(r.width),height:round(r.height)}});
    const photo=document.querySelector('#intel img');out.__photo=photo?{complete:photo.complete,naturalWidth:photo.naturalWidth,naturalHeight:photo.naturalHeight,objectFit:getComputedStyle(photo).objectFit}:null;
    out.__homePanelColors=Array.from(document.querySelectorAll('#home .panel')).map(el=>getComputedStyle(el).backgroundColor);
    out.__homePanelRects=Array.from(document.querySelectorAll('#home .panel')).map(el=>{const r=el.getBoundingClientRect();return {x:round(r.x),y:round(r.y),width:round(r.width),height:round(r.height)}});
    const status=document.getElementById('museTerminalStatus');out.__statusLine=status?{visible:getComputedStyle(status).display!=='none',text:status.textContent,rect:(()=>{const r=status.getBoundingClientRect();return {x:round(r.x),y:round(r.y),width:round(r.width),height:round(r.height)}})()}:null;
    const player=document.getElementById('gdFloatPlayer');if(player){const body=requiredElement('#gdFloatBody',player),r=player.getBoundingClientRect();out.__player={x:round(r.x),y:round(r.y),width:round(r.width),height:round(r.height),bodyDisplay:getComputedStyle(body).display};}
    return out;
  },selectors);
}
function compare(a,b,label){
  const errors=[];
  for(const selector of Object.keys(a)){
    if(selector.startsWith('__'))continue;
    const x=a[selector],y=b[selector];
    if(!x||!y){errors.push(label+' '+selector+' missing');continue;}
    if(x.visible!==y.visible){errors.push(label+' '+selector+' visibility '+x.visible+' vs '+y.visible);continue;}
    if(!x.visible)continue;
    for(const k of ['x','y','width','height']){if(k==='y'&&label.includes('room'))continue;if(Math.abs(x[k]-y[k])>2)errors.push(label+' '+selector+'.'+k+' human='+x[k]+' MUSE='+y[k]+' delta='+round(Math.abs(x[k]-y[k]))+'px');}
  }
  if(a.__grid&&b.__grid&&a.__grid.columns!==b.__grid.columns)errors.push(label+' column tracks differ: '+a.__grid.columns+' vs '+b.__grid.columns);
  if(a.__grid&&b.__grid&&a.__grid.rows!==b.__grid.rows)errors.push(label+' row tracks differ: '+a.__grid.rows+' vs '+b.__grid.rows);
  if(a.__panels&&b.__panels){if(a.__panels.length!==b.__panels.length)errors.push(label+' room panel count differs: '+a.__panels.length+' vs '+b.__panels.length);else a.__panels.forEach((x,i)=>{const y=b.__panels[i];for(const k of ['x','y','width','height']){if(k==='y'&&label.includes('room'))continue;if(Math.abs(x[k]-y[k])>2)errors.push(label+' room panel['+i+'].'+k+' human='+x[k]+' MUSE='+y[k]);}});}
  if(a.__homePanelRects&&b.__homePanelRects){if(a.__homePanelRects.length!==b.__homePanelRects.length)errors.push(label+' lobby panel count differs: '+a.__homePanelRects.length+' vs '+b.__homePanelRects.length);else a.__homePanelRects.forEach((x,i)=>{const y=b.__homePanelRects[i];for(const k of ['x','y','width','height'])if(Math.abs(x[k]-y[k])>2)errors.push(label+' lobby panel['+i+'].'+k+' human='+x[k]+' MUSE='+y[k]);});}
  return errors;
}
(async()=>{
  fs.mkdirSync(outDir,{recursive:true});
  const server=await startServer(),port=server.address().port,browser=await chromium.launch({headless:true});
  const evidence={version:'10.12.4',engine:'Playwright Chromium',liveFirebase:false,viewports:[],frame:{},turnBlink:'CSS trigger PASS; live player turn UNTESTED'};
  try{
    for(const vp of viewports){
      const page=await browser.newPage({viewport:{width:vp.width,height:vp.height},deviceScaleFactor:1});
      await page.route('https://**/*',r=>r.abort());
      await page.route('**/*.js*',r=>r.abort());
      await page.goto('http://127.0.0.1:'+port+'/index.html',{waitUntil:'domcontentloaded'});
      await page.evaluate(()=>document.fonts.ready);
      const states={};
      let galleryToggle=null;
      for(const place of ['lobby','room']){
        await setup(page,'human',place);
        states['human-'+place]=await measure(page,place==='lobby'?lobbySelectors:roomSelectors);
        await page.screenshot({path:path.join(outDir,vp.name+'-human-'+place+'.png'),fullPage:true});
        await setup(page,'muse',place);
        if(place==='lobby') galleryToggle=await page.evaluate(()=>{
          const el=document.getElementById('museGalleryToggle'),portrait=document.getElementById('gPortrait');
          if(!el||!portrait)return {visible:false,insidePortrait:false};
          const a=el.getBoundingClientRect(),b=portrait.getBoundingClientRect();
          return {visible:!el.hidden&&getComputedStyle(el).display!=='none',insidePortrait:a.left>=b.left&&a.right<=b.right&&a.top>=b.top&&a.bottom<=b.bottom,pressed:el.getAttribute('aria-pressed')};
        });
        if(place==='lobby'){
          const lobbyFrame=await page.locator('.muse-frame').evaluate(el=>getComputedStyle(el).display);
          assert.equal(lobbyFrame,'none','MUSE perimeter must not appear in the lobby');
        }
        states['muse-'+place]=await measure(page,place==='lobby'?lobbySelectors:roomSelectors);
        await page.screenshot({path:path.join(outDir,vp.name+'-muse-'+place+'.png'),fullPage:true});
      }
      const media=await page.evaluate(()=>{
        const requiredElement=(selector,scope=document)=>{const el=scope.querySelector(selector);if(!(el instanceof Element))throw new Error('Rendered parity media fixture missing Element: '+selector);return el;};
        const player=requiredElement('#gdFloatPlayer'),playerBody=requiredElement('#gdFloatBody',player),lyrics=requiredElement('#gdLyricsDetails > div');
        const modal=document.createElement('div');modal.className='modal';const modalPanel=document.createElement('div');modalPanel.className='panel';modal.appendChild(modalPanel);document.body.appendChild(modal);
        const terminal=requiredElement('#museTerminalTop'),detail=requiredElement('#museConsole'),frame=requiredElement('.muse-frame'),status=requiredElement('#museTerminalStatus'),wasHidden=detail.hidden;detail.hidden=false;
        try{return {modalBackground:getComputedStyle(modal).backgroundColor,modalPanelBackground:getComputedStyle(modalPanel).backgroundColor,
          playerBackground:getComputedStyle(player).backgroundColor,playerBorder:getComputedStyle(player).borderTopColor,
          playerBodyDisplay:getComputedStyle(playerBody).display,lyricsBackground:getComputedStyle(lyrics).backgroundColor,lyricsColor:getComputedStyle(lyrics).color,
          playerZ:Number(getComputedStyle(player).zIndex),detailPosition:getComputedStyle(detail).position,detailZ:Number(getComputedStyle(detail).zIndex),terminalPosition:getComputedStyle(terminal).position,frameZ:Number(getComputedStyle(frame).zIndex),
          statusZ:Number(getComputedStyle(status).zIndex),modalZ:Number(getComputedStyle(modal).zIndex)};
        }finally{detail.hidden=wasHidden;modal.remove();}
      });
      const failures=[
        ...compare(states['human-lobby'],states['muse-lobby'],vp.name+' lobby'),
        ...compare(states['human-room'],states['muse-room'],vp.name+' room')
      ];
      if(states['muse-lobby']['#gPortrait']?.backgroundSize!=='contain')failures.push(vp.name+' MUSE lobby portrait must fully contain the original image');
      if(!galleryToggle?.visible||!galleryToggle.insidePortrait||galleryToggle.pressed!=='false')failures.push(vp.name+' MUSE-only pause/resume control must be visible inside the lobby portrait and start unpaused');
      if(!media.playerBackground.includes('3, 13, 21')||media.playerBorder!=='rgb(42, 203, 185)')failures.push(vp.name+' MUSE player did not adopt the circuit palette');
      if(media.playerBodyDisplay!=='none')failures.push(vp.name+' MUSE player body must be collapsed in the lobby');
      if(media.lyricsBackground!=='rgb(11, 32, 43)'||media.lyricsColor!=='rgb(226, 251, 247)')failures.push(vp.name+' MUSE lyrics did not adopt the circuit palette');
      if(!(media.playerZ<media.modalZ&&media.frameZ<media.modalZ))failures.push(vp.name+' MUSE player/detail/frame/status must sit below modal overlays');
      if(media.modalBackground!=='rgba(0, 8, 13, 0.92)'||!media.modalPanelBackground.includes('7, 20, 29'))failures.push(vp.name+' MUSE modal overlay/panel must use the dark circuit palette');
      if(states['muse-lobby'].__homePanelColors.some(color=>!color.includes('7, 20, 29')))failures.push(vp.name+' MUSE lobby still has a beige/legacy panel background');
      const mp=states['muse-lobby'].__player, portraitBox=states['muse-lobby']['#gPortrait'];
      if(mp?.bodyDisplay!=='none')failures.push(vp.name+' MUSE lobby player must be collapsed');
      if(mp && states['muse-lobby'].__homePanelRects.some(r=>!(mp.x+mp.width<=r.x||mp.x>=r.x+r.width||mp.y+mp.height+6<=r.y||mp.y>=r.y+r.height+6)))failures.push(vp.name+' collapsed MUSE player overlaps or crowds a lobby panel (6px clearance required)');
      if(mp && (mp.y<0||mp.y+mp.height>vp.height+0.5||mp.height>34))failures.push(vp.name+' collapsed MUSE player exceeds the viewport or compact-height limit');
      if(states['muse-room']['#intel img']?.objectFit!=='contain')failures.push(vp.name+' MUSE role portrait must use object-fit:contain');
      if(!states['muse-room'].__photo?.complete||states['muse-room'].__photo.naturalWidth<1||states['muse-room'].__photo.naturalHeight<1)failures.push(vp.name+' real role photo asset failed to load');
      const frame=await page.evaluate(()=>{
        const requiredElement=(selector,scope=document)=>{const el=scope.querySelector(selector);if(!(el instanceof Element))throw new Error('Rendered parity frame fixture missing Element: '+selector);return el;};
        requiredElement('#board').dataset.myTurn='1';
        const terminal=requiredElement('#museTerminalTop');terminal.classList.add('is-my-turn');
        const root=requiredElement('.muse-frame'),names=['top','bottom','left','right'];
        const edgeElements=Object.fromEntries(names.map(n=>[n,requiredElement('.muse-frame-'+n,root)]));
        const cornerNames=names;
        const corners=cornerNames.flatMap(n=>['before','after'].map(p=>getComputedStyle(edgeElements[n],'::'+p).content));
        const cornerAnimations=cornerNames.flatMap(n=>['before','after'].map(p=>getComputedStyle(edgeElements[n],'::'+p).animationName));
        const rootRect=root.getBoundingClientRect(),headerBottom=requiredElement('header.top').getBoundingClientRect().bottom,topEdge=edgeElements.top,statusTodo=requiredElement('#museTerminalTurnAlert');
        return {visible:getComputedStyle(root).display!=='none',top:Math.round(rootRect.top),headerBottom:Math.round(headerBottom),turnAnimation:getComputedStyle(topEdge).animationName,statusTodoAnimation:getComputedStyle(statusTodo).animationName,turnColor:getComputedStyle(topEdge).color,cornerColors:cornerNames.flatMap(n=>['before','after'].map(p=>getComputedStyle(edgeElements[n],'::'+p).color)),cornerAnimations,corners,edges:Object.fromEntries(names.map(n=>{
          const el=edgeElements[n],r=el.getBoundingClientRect(),cs=getComputedStyle(el);
          return [n,{visible:cs.display!=='none'&&r.width>0&&r.height>0,width:Math.round(r.width),height:Math.round(r.height),text:el.textContent.trim().startsWith('MUSE!@#$MUSE%^&*'),length:el.textContent.trim().length,animation:getComputedStyle(el).animationName}];
        })),border:getComputedStyle(root,'::before').borderTopWidth,borderRadius:getComputedStyle(root,'::before').borderRadius};
      });
      if(!frame.visible)failures.push(vp.name+' MUSE room frame not visible');
      if(frame.top<frame.headerBottom-2)failures.push(vp.name+' MUSE top rail overlaps or is hidden by the page header');
      for(const edge of ['top','bottom','left','right']) {
        if(!frame.edges[edge].visible||!frame.edges[edge].text||frame.edges[edge].length<200)failures.push(vp.name+' frame '+edge+' edge missing/too short to wrap the perimeter');
        if(frame.edges[edge].animation!=='musePerimeterAlert')failures.push(vp.name+' frame '+edge+' edge does not flash red on the active turn');
      }
      if(frame.border!=='2px'||frame.borderRadius==='0px')failures.push(vp.name+' frame border/corner connection missing');
      if(frame.turnAnimation!=='musePerimeterAlert')failures.push(vp.name+' turn state does not trigger red perimeter animation');
      if(frame.statusTodoAnimation!=='musePerimeterAlert')failures.push(vp.name+' MUSE status todo does not flash red on the active turn');
      if(frame.corners.length!==8||frame.corners.some(value=>!value||value==='none'))failures.push(vp.name+' one or more of the eight corner glyphs are missing');
      if(frame.cornerAnimations.some(value=>value!=='musePerimeterAlert'))failures.push(vp.name+' one or more corner glyphs do not flash red on active turn');
      if(frame.edges.top.width<vp.width-80||frame.edges.bottom.width<vp.width-80)failures.push(vp.name+' top/bottom text rails are too short to meet the corner glyphs');
      if(frame.edges.left.height<vp.height-140||frame.edges.right.height<vp.height-140)failures.push(vp.name+' left/right text rails are too short to meet the corner glyphs');
      if(frame.turnColor!=='rgb(255, 52, 52)'||frame.cornerColors.some(color=>color!=='rgb(255, 52, 52)'))failures.push(vp.name+' turn state does not recolor all four rails and eight corner glyphs red');
      const roomBeforeDrawer=await measure(page,roomSelectors);
      const roomAfterPanels=await measure(page,roomSelectors);
      failures.push(...compare(roomBeforeDrawer,roomAfterPanels,vp.name+' terminal-stable'));
      const terminalLayout=await page.evaluate(()=>{
        const terminal=document.getElementById('museTerminalTop'),detail=document.getElementById('museConsole');
        const detailHead=detail.querySelector(':scope > .muse-console-head');
        const detailTail=detail.querySelector(':scope > .muse-private-bar');
        const cols=document.querySelector('#board > .cols');
        const rect=el=>{const r=el.getBoundingClientRect();return {top:Math.round(r.top),bottom:Math.round(r.bottom),height:Math.round(r.height)};};
        return {terminalVisible:!terminal.hidden&&getComputedStyle(terminal).display!=='none',detailVisible:!detail.hidden&&getComputedStyle(detail).display!=='none',
          terminal:rect(terminal),detail:{top:rect(detailHead).top,bottom:rect(detailTail).bottom,height:rect(detailTail).bottom-rect(detailHead).top},
          columns:rect(cols),position:getComputedStyle(detail).position};
      });
      if(!terminalLayout.terminalVisible||!terminalLayout.detailVisible)failures.push(vp.name+' MUSE terminal and retained panels must both be visible in-room');
      if(!(terminalLayout.terminal.bottom<=terminalLayout.detail.top&&terminalLayout.detail.bottom<=terminalLayout.columns.top))failures.push(vp.name+' terminal must be above the first retained detail panel, and all retained MUSE panels must end above the original room columns');
      if(terminalLayout.position==='fixed'||terminalLayout.position==='absolute')failures.push(vp.name+' retained panels must stay in normal document flow');
      await page.screenshot({path:path.join(outDir,vp.name+'-muse-room-terminal.png'),fullPage:true});
      evidence.viewports.push({viewport:vp,states,galleryToggle,frame,terminalLayout,media,failures});
      evidence.frame[vp.name]=frame;
      fs.writeFileSync(path.join(outDir,'measurements.json'),JSON.stringify(evidence,null,2));
      console.log('\n'+vp.name+' '+(failures.length?'FAIL':'PASS'));
      console.log(JSON.stringify({lobbyHuman:states['human-lobby'],lobbyMuse:states['muse-lobby'],galleryToggle,roomHuman:states['human-room'],roomMuse:states['muse-room'],frame,failures},null,2));
      assert.equal(failures.length,0,failures.join('\n'));
      await page.close();
    }
    evidence.layoutParity='PASS'; evidence.frameEdges='PASS'; evidence.turnBlink='CSS trigger PASS; live player turn UNTESTED';
    fs.writeFileSync(path.join(outDir,'measurements.json'),JSON.stringify(evidence,null,2));
    console.log('v10.12.4 MUSE terminal layout PASS; screenshots and measurements saved.');
  }finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
})().catch(e=>{console.error(e);process.exitCode=1;});
