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
    board.dataset.tab=(place==='room'&&window.innerWidth<=1023)?'speech':'table'; board.dataset.myTurn='0';
    document.body.classList.toggle('muse-mode',mode==='muse');
    const drawer=document.getElementById('museConsole'); if(drawer)drawer.hidden=true;
    let drawerButton=document.getElementById('museConsoleToggle');
    if(mode==='muse'&&place==='room'&&!drawerButton){drawerButton=document.createElement('button');drawerButton.id='museConsoleToggle';drawerButton.className='btn muse-console-toggle';drawerButton.dataset.act='museConsoleToggle';board.querySelector('.bar').appendChild(drawerButton);}
    else if(!(mode==='muse'&&place==='room')&&drawerButton){drawerButton.remove();drawerButton=null;}
    if(drawerButton){drawerButton.innerHTML='MUSE｜v10.12.2｜紅色【測試玩家】第1座・我・真人｜獸首查驗／暗技｜輪到：測試玩家｜<span class="muse-status-todo">待辦：完成查驗</span>';drawerButton.setAttribute('aria-pressed','false');}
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
    document.getElementById('voiceTranscriptLog').innerHTML=Array.from({length:40},(_,i)=>'<div>測試語音逐字稿第'+(i+1)+'行，確保人類語音面板達到原有最大高度。</div>').join('');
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
    const status=document.getElementById('museConsoleToggle');out.__statusLine=status?{visible:!status.hidden,text:status.textContent,todoColor:status.querySelector('.muse-status-todo')?getComputedStyle(status.querySelector('.muse-status-todo')).color:null,rect:(()=>{const r=status.getBoundingClientRect();return {x:round(r.x),y:round(r.y),width:round(r.width),height:round(r.height)}})()}:null;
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
    for(const k of ['x','y','width','height'])if(Math.abs(x[k]-y[k])>2)errors.push(label+' '+selector+'.'+k+' human='+x[k]+' MUSE='+y[k]+' delta='+round(Math.abs(x[k]-y[k]))+'px');
  }
  if(a.__grid&&b.__grid&&a.__grid.columns!==b.__grid.columns)errors.push(label+' column tracks differ: '+a.__grid.columns+' vs '+b.__grid.columns);
  if(a.__grid&&b.__grid&&a.__grid.rows!==b.__grid.rows)errors.push(label+' row tracks differ: '+a.__grid.rows+' vs '+b.__grid.rows);
  if(a.__panels&&b.__panels){if(a.__panels.length!==b.__panels.length)errors.push(label+' room panel count differs: '+a.__panels.length+' vs '+b.__panels.length);else a.__panels.forEach((x,i)=>{const y=b.__panels[i];for(const k of ['x','y','width','height'])if(Math.abs(x[k]-y[k])>2)errors.push(label+' room panel['+i+'].'+k+' human='+x[k]+' MUSE='+y[k]);});}
  if(a.__homePanelRects&&b.__homePanelRects){if(a.__homePanelRects.length!==b.__homePanelRects.length)errors.push(label+' lobby panel count differs: '+a.__homePanelRects.length+' vs '+b.__homePanelRects.length);else a.__homePanelRects.forEach((x,i)=>{const y=b.__homePanelRects[i];for(const k of ['x','y','width','height'])if(Math.abs(x[k]-y[k])>2)errors.push(label+' lobby panel['+i+'].'+k+' human='+x[k]+' MUSE='+y[k]);});}
  return errors;
}
(async()=>{
  fs.mkdirSync(outDir,{recursive:true});
  const server=await startServer(),port=server.address().port,browser=await chromium.launch({headless:true});
  const evidence={version:'10.12.2',engine:'Playwright Chromium',liveFirebase:false,viewports:[],frame:{},turnBlink:'CSS trigger PASS; live player turn UNTESTED'};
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
        const drawer=requiredElement('#museConsole'),frame=requiredElement('.muse-frame'),status=requiredElement('#museConsoleToggle'),wasHidden=drawer.hidden;drawer.hidden=false;
        try{return {modalBackground:getComputedStyle(modal).backgroundColor,modalPanelBackground:getComputedStyle(modalPanel).backgroundColor,
          playerBackground:getComputedStyle(player).backgroundColor,playerBorder:getComputedStyle(player).borderTopColor,
          playerBodyDisplay:getComputedStyle(playerBody).display,lyricsBackground:getComputedStyle(lyrics).backgroundColor,lyricsColor:getComputedStyle(lyrics).color,
          playerZ:Number(getComputedStyle(player).zIndex),drawerZ:Number(getComputedStyle(drawer).zIndex),frameZ:Number(getComputedStyle(frame).zIndex),
          statusZ:Number(getComputedStyle(status).zIndex),modalZ:Number(getComputedStyle(modal).zIndex)};
        }finally{drawer.hidden=wasHidden;modal.remove();}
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
      if(!(media.playerZ<media.modalZ&&media.drawerZ<media.modalZ&&media.frameZ<media.modalZ&&media.statusZ<media.modalZ))failures.push(vp.name+' MUSE player/drawer/frame/status must sit below modal overlays');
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
        const root=requiredElement('.muse-frame'),names=['top','bottom','left','right'];
        const edgeElements=Object.fromEntries(names.map(n=>[n,requiredElement('.muse-frame-'+n,root)]));
        const cornerNames=names;
        const corners=cornerNames.flatMap(n=>['before','after'].map(p=>getComputedStyle(edgeElements[n],'::'+p).content));
        const cornerAnimations=cornerNames.flatMap(n=>['before','after'].map(p=>getComputedStyle(edgeElements[n],'::'+p).animationName));
        const rootRect=root.getBoundingClientRect(),headerBottom=requiredElement('header.top').getBoundingClientRect().bottom,topEdge=edgeElements.top,statusTodo=requiredElement('#museConsoleToggle .muse-status-todo');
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
      const drawer=await page.evaluate(()=>{
        const requiredElement=(selector,scope=document)=>{const el=scope.querySelector(selector);if(!(el instanceof Element))throw new Error('Rendered parity drawer fixture missing Element: '+selector);return el;};
        const root=requiredElement('#museConsole');
        root.hidden=false;document.body.classList.add('muse-console-open');
        requiredElement('#museSeats',root).innerHTML=Array.from({length:8},(_,i)=>'<div class="muse-seat-card '+(i===0?'is-me':'')+'"><span class="muse-seat-color">紅</span><span class="muse-seat-name"><b>'+(i+1)+'號玩家'+(i===0?'<em class="muse-me-badge">我</em>':'')+'</b><small>真人</small></span><button class="muse-suspect-toggle">＋ 嫌疑</button></div>').join('');
        requiredElement('#museBeasts',root).innerHTML=Array.from({length:4},(_,i)=>'<article class="muse-beast-card"><header><b>第'+(i+1)+'尊獸首</b><span>公開宣稱</span></header><div>目前沒有自動代打或嫌疑排名</div></article>').join('');
        requiredElement('#museClaims',root).innerHTML='<article class="muse-claim-entry">公開陳詞與私人註解</article>';
        requiredElement('#museVote',root).innerHTML='<div class="muse-vote-summary">已結算公開票型摘要</div>';
        requiredElement('#museEffects',root).textContent='封鎖／偷襲／擾亂狀態';
        requiredElement('#museMarkers',root).textContent='個人標記';
        const r=root.getBoundingClientRect(),cs=getComputedStyle(root),panel=requiredElement('#speechLogPanel');
        const pr=panel.getBoundingClientRect(),ps=getComputedStyle(panel);
        const borders={left:parseFloat(ps.borderLeftWidth),right:parseFloat(ps.borderRightWidth),top:parseFloat(ps.borderTopWidth),bottom:parseFloat(ps.borderBottomWidth)};
        return {position:cs.position,x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height),maxHeight:cs.maxHeight,scrollable:root.scrollHeight>=root.clientHeight,
          panel:{x:Math.round(pr.x),y:Math.round(pr.y),width:Math.round(pr.width),height:Math.round(pr.height)},
          expected:{x:Math.round(pr.x+borders.left),y:Math.round(pr.y+borders.top),width:Math.round(pr.width-borders.left-borders.right),height:Math.round(pr.height-borders.top-borders.bottom)}};
      });
      const roomAfterDrawer=await measure(page,roomSelectors);
      failures.push(...compare(roomBeforeDrawer,roomAfterDrawer,vp.name+' drawer-open'));
      if(drawer.position!=='absolute')failures.push(vp.name+' MUSE terminal must be an absolute overlay inside the human speech-log panel');
      for(const key of ['x','y','width','height'])if(Math.abs(drawer[key]-drawer.expected[key])>2)failures.push(vp.name+' MUSE terminal '+key+' must match the human speech-log panel content box: '+drawer[key]+' vs '+drawer.expected[key]);
      const seatCount=await page.locator('#museSeats .muse-seat-card').count();
      const beastCount=await page.locator('#museBeasts .muse-beast-card').count();
      if(seatCount!==8)failures.push(vp.name+' MUSE drawer does not show eight seat cards');
      if(beastCount!==4)failures.push(vp.name+' MUSE drawer does not show four beast cards');
      await page.screenshot({path:path.join(outDir,vp.name+'-muse-room-drawer.png'),fullPage:true});
      evidence.viewports.push({viewport:vp,states,galleryToggle,frame,drawer,seatCount,beastCount,media,failures});
      evidence.frame[vp.name]=frame;
      fs.writeFileSync(path.join(outDir,'measurements.json'),JSON.stringify(evidence,null,2));
      console.log('\n'+vp.name+' '+(failures.length?'FAIL':'PASS'));
      console.log(JSON.stringify({lobbyHuman:states['human-lobby'],lobbyMuse:states['muse-lobby'],galleryToggle,roomHuman:states['human-room'],roomMuse:states['muse-room'],frame,failures},null,2));
      assert.equal(failures.length,0,failures.join('\n'));
      await page.close();
    }
    const roomBreakpoints = [
      {name:'room-1023x768',width:1023,height:768},
      {name:'room-961x768',width:961,height:768},
      {name:'room-960x800',width:960,height:800},
      {name:'room-900x800',width:900,height:800},
      {name:'room-768x1024',width:768,height:1024},
      {name:'room-700x900',width:700,height:900},
      {name:'room-521x844',width:521,height:844},
      {name:'room-520x844',width:520,height:844},
      {name:'room-390x844',width:390,height:844},
      {name:'room-320x720',width:320,height:720}
    ];
    evidence.roomBreakpoints=[];
    for(const vp of roomBreakpoints){
      const page=await browser.newPage({viewport:{width:vp.width,height:vp.height},deviceScaleFactor:1});
      await page.route('https://**/*',r=>r.abort());
      await page.route('**/*.js*',r=>r.abort());
      await page.goto('http://127.0.0.1:'+port+'/index.html',{waitUntil:'domcontentloaded'});
      await page.evaluate(()=>document.fonts.ready);
      await setup(page,'human','room');
      const human=await measure(page,roomSelectors);
      await setup(page,'muse','room');
      const muse=await measure(page,roomSelectors);
      const failures=compare(human,muse,vp.name+' human-vs-MUSE room');
      const before=await measure(page,roomSelectors);
      const drawer=await page.evaluate(()=>{
        const root=document.getElementById('museConsole'),mobile=window.innerWidth<=1023;
        const panel=document.getElementById(mobile?'speechPanel':'speechLogPanel');
        root.hidden=false;document.body.classList.add('muse-console-open');
        document.getElementById('museSeats').innerHTML=Array.from({length:8},(_,i)=>'<div class="muse-seat-card '+(i===0?'is-me':'')+'"><span class="muse-seat-color">紅</span><span class="muse-seat-name"><b>'+(i+1)+'號玩家'+(i===0?'<em class="muse-me-badge">我</em>':'')+'</b><small>真人</small></span><button class="muse-suspect-toggle">＋ 嫌疑</button></div>').join('');
        document.getElementById('museBeasts').innerHTML=Array.from({length:4},(_,i)=>'<article class="muse-beast-card"><header><b>第'+(i+1)+'尊獸首</b><span>公開宣稱</span></header><div>完整宣稱資訊</div></article>').join('');
        document.getElementById('museClaims').innerHTML=Array.from({length:24},(_,i)=>'<div>公開陳詞與私人註解 '+(i+1)+'</div>').join('');
        document.getElementById('museVote').innerHTML='<div class="muse-vote-summary"><strong>票型統計摘要</strong></div>';
        const r=root.getBoundingClientRect(),p=panel.getBoundingClientRect(),ps=getComputedStyle(panel),cs=getComputedStyle(root);
        const borders={left:parseFloat(ps.borderLeftWidth),right:parseFloat(ps.borderRightWidth),top:parseFloat(ps.borderTopWidth),bottom:parseFloat(ps.borderBottomWidth)};
        const expected=mobile?{x:Math.round(p.x),y:Math.round(p.y),width:Math.round(p.width),height:Math.round(p.height)}:
          {x:Math.round(p.x+borders.left),y:Math.round(p.y+borders.top),width:Math.round(p.width-borders.left-borders.right),height:Math.round(p.height-borders.top-borders.bottom)};
        return {position:cs.position,x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height),expected};
      });
      const after=await measure(page,roomSelectors);
      failures.push(...compare(before,after,vp.name+' MUSE console open'));
      if(drawer.position!==(vp.width<=1023?'fixed':'absolute'))failures.push(vp.name+' MUSE console must use the same responsive position as the human speech panel');
      for(const key of ['x','y','width','height'])if(Math.abs(drawer[key]-drawer.expected[key])>2)failures.push(vp.name+' MUSE console '+key+' differs from human panel content box');
      const seats=await page.locator('#museSeats .muse-seat-card').count();
      const beasts=await page.locator('#museBeasts .muse-beast-card').count();
      if(seats!==8)failures.push(vp.name+' MUSE console must retain all eight seats');
      if(muse['#intel img']?.objectFit!=='contain')failures.push(vp.name+' MUSE role photo must fully contain the original image');
      if(beasts!==4)failures.push(vp.name+' MUSE console must retain all four beasts');
      await page.screenshot({path:path.join(outDir,vp.name+'-human-room.png'),fullPage:true});
      await page.screenshot({path:path.join(outDir,vp.name+'-muse-room-console.png'),fullPage:true});
      evidence.roomBreakpoints.push({viewport:vp,human,muse,drawer,seats,beasts,failures});
      fs.writeFileSync(path.join(outDir,'measurements.json'),JSON.stringify(evidence,null,2));
      console.log('\n'+vp.name+' '+(failures.length?'FAIL':'PASS'));
      console.log(JSON.stringify({human,muse,drawer,failures},null,2));
      assert.equal(failures.length,0,failures.join('\n'));
      await page.close();
    }
    evidence.layoutParity='PASS'; evidence.frameEdges='PASS'; evidence.turnBlink='CSS trigger PASS; live player turn UNTESTED';
    fs.writeFileSync(path.join(outDir,'measurements.json'),JSON.stringify(evidence,null,2));
    console.log('v10.12.2 MUSE rendered parity PASS; screenshots and measurements saved.');
  }finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
})().catch(e=>{console.error(e);process.exitCode=1;});
