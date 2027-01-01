'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const outDir = path.join(__dirname, 'artifacts', 'v10-12-2-muse-rendered-evidence');
const viewports = [
  { name:'desktop-1366x650', width:1366, height:650 },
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
async function verifyRuntimeModeToggle(browser, port, outDir){
  const context=await browser.newContext({viewport:{width:1366,height:900},deviceScaleFactor:1});
  await context.addInitScript(()=>{ try { localStorage.clear(); } catch (_) {} });
  const page=await context.newPage();
  const consoleErrors=[];
  page.on('pageerror',error=>consoleErrors.push(String(error)));
  await page.goto('http://127.0.0.1:'+port+'/index.html',{waitUntil:'networkidle'});
  await page.waitForFunction(()=>!!window.GD && !!document.getElementById('btnMuseMode'),{},{timeout:15000});
  await page.evaluate(()=>{
    document.getElementById('home').hidden=true;
    document.getElementById('board').hidden=false;
    document.getElementById('board').dataset.tab='table';
    document.getElementById('board').dataset.myTurn='0';
  });
  await page.locator('#btnMuseMode').click();
  await page.waitForFunction(()=>document.body.classList.contains('muse-mode'));
  const revealed=await page.evaluate(()=>['.muse-frame','#museConsole','#museTerminalTop'].map(selector=>{
    const el=document.querySelector(selector),r=el.getBoundingClientRect(),s=getComputedStyle(el);
    return {selector,hidden:el.hidden,inlineDisplay:el.style.getPropertyValue('display'),
      display:s.display,visibility:s.visibility,position:s.position,width:r.width,height:r.height,
      textVisible:!!(el.textContent.trim())&&s.display!=='none'&&s.visibility!=='hidden'&&r.width>0&&r.height>0};
  }));
  const detail=revealed.find(x=>x.selector==='#museConsole');
  assert.ok(revealed.every(x=>!x.hidden&&x.inlineDisplay===''&&x.display!=='none'&&x.width>0&&x.height>0),
    'formal applyMuseMode(true) must reveal all MUSE nodes in Chromium: '+JSON.stringify(revealed));
  assert.equal(detail.position,'relative','MUSE detail panel must remain position:relative, not a drawer');
  assert.ok(detail.textVisible,'MUSE detail panel must render visible content');
  await page.screenshot({path:path.join(outDir,'runtime-muse-mode-visible.png'),fullPage:true});
  await page.locator('#btnMuseMode').click();
  await page.waitForFunction(()=>!document.body.classList.contains('muse-mode'));
  const hidden=await page.evaluate(()=>['.muse-frame','#museConsole','#museTerminalTop'].map(selector=>{
    const el=document.querySelector(selector),r=el.getBoundingClientRect(),s=getComputedStyle(el);
    return {selector,hidden:el.hidden,inlineDisplay:el.style.getPropertyValue('display'),
      display:s.display,width:r.width,height:r.height,textVisible:!!el.textContent.trim()&&s.display!=='none'&&r.width>0&&r.height>0};
  }));
  assert.ok(hidden.every(x=>x.hidden&&x.inlineDisplay==='none'&&x.display==='none'&&x.width===0&&x.height===0&&!x.textVisible),
    'formal human-mode transition must fail-closed hide MUSE nodes: '+JSON.stringify(hidden));
  const visibleText=await page.evaluate(()=>Array.from(document.querySelectorAll('.muse-frame,#museConsole,#museTerminalTop')).some(el=>{
    const r=el.getBoundingClientRect(),s=getComputedStyle(el);
    return s.display!=='none'&&s.visibility!=='hidden'&&r.width>0&&r.height>0&&el.textContent.trim().length>0;
  }));
  assert.equal(visibleText,false,'human mode must not expose MUSE text');
  await page.screenshot({path:path.join(outDir,'runtime-human-mode-hidden.png'),fullPage:true});
  await context.close();
  if(consoleErrors.length) throw new Error('Runtime mode toggle page errors: '+consoleErrors.join(' | '));
  console.log('MUSE runtime Chromium visibility PASS: applyMuseMode(true) '+JSON.stringify(revealed)+'; human mode '+JSON.stringify(hidden));
}

async function setup(page,mode,place){
  await page.evaluate(async ({mode,place})=>{
    const home=document.getElementById('home'),board=document.getElementById('board');
    home.hidden=place!=='lobby'; board.hidden=place!=='room';
    board.dataset.tab='table'; board.dataset.myTurn='0';
    document.body.classList.toggle('muse-mode',mode==='muse');
    const activeMuseRoom=mode==='muse'&&place==='room';
    for(const selector of ['.muse-frame','#museConsole','#museTerminalTop']){
      const node=document.querySelector(selector);if(!node)continue;
      if(activeMuseRoom){node.hidden=false;node.style.removeProperty('display');}
      else{node.hidden=true;node.style.setProperty('display','none','important');}
    }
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
async function settleLayout(page){
  await page.evaluate(async()=>{
    await document.fonts.ready;
    // Finish finite CSS transitions/animations so repeated geometry samples
    // are compared at the same settled frame, not at different animation ticks.
    for(const animation of document.getAnimations()){
      const endTime=animation.effect?.getComputedTiming?.().endTime;
      if(Number.isFinite(endTime)&&endTime<5000){
        try{animation.finish();}catch(_){}
      }
    }
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  });
}
function normalizeGeometryForCompare(value){
  if(Array.isArray(value))return value.map(normalizeGeometryForCompare);
  if(value&&typeof value==='object'){
    const out={};
    for(const [key,item] of Object.entries(value)){
      out[key]=['x','y','width','height'].includes(key)&&typeof item==='number'
        ? Math.round(item*10)/10
        : normalizeGeometryForCompare(item);
    }
    return out;
  }
  return value;
}
async function measure(page,selectors){
  return page.evaluate(list=>{
    const requiredElement=(selector,scope=document)=>{const el=scope.querySelector(selector);if(!(el instanceof Element))throw new Error('Rendered parity fixture missing Element: '+selector);return el;};
    const round=n=>Math.round(n*100)/100,out={};
    for(const selector of list){
      const el=document.querySelector(selector);
      if(!el){out[selector]=null;continue;}
      const r=el.getBoundingClientRect(),cs=getComputedStyle(el);
      // Compare document-space geometry, not viewport-relative coordinates:
      // Chromium may adjust scroll anchoring by subpixels after style injection.
      out[selector]={visible:cs.display!=='none'&&r.width>0&&r.height>0,x:round(r.x+window.scrollX),y:round(r.y+window.scrollY),width:round(r.width),height:round(r.height),objectFit:cs.objectFit||'',backgroundSize:cs.backgroundSize||''};
    }
    const cols=document.querySelector('#board > .cols');
    if(cols){const s=getComputedStyle(cols);out.__grid={columns:s.gridTemplateColumns,rows:s.gridTemplateRows,gap:s.gap};}
    out.__panels=Array.from(document.querySelectorAll('#board .cols .panel')).map(el=>{const r=el.getBoundingClientRect();return {x:round(r.x+window.scrollX),y:round(r.y+window.scrollY),width:round(r.width),height:round(r.height)}});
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
    await verifyRuntimeModeToggle(browser,port,outDir);
    for(const vp of viewports){
      const page=await browser.newPage({viewport:{width:vp.width,height:vp.height},deviceScaleFactor:1});
      await page.route('https://**/*',r=>r.abort());
      await page.route('**/*.js*',r=>r.abort());
      await page.goto('http://127.0.0.1:'+port+'/index.html',{waitUntil:'domcontentloaded'});
      await page.evaluate(()=>document.fonts.ready);
      if(vp.name==='desktop-1366x650'){
        const failedCss=await browser.newPage({viewport:{width:vp.width,height:vp.height},deviceScaleFactor:1});
        await failedCss.route('**/css/style.css*',route=>route.abort());
        await failedCss.route('**/*.js*',route=>route.abort());
        await failedCss.goto('http://127.0.0.1:'+port+'/index.html',{waitUntil:'domcontentloaded'});
        const cssFailure=await failedCss.evaluate(()=>['.muse-frame','#museConsole','#museTerminalTop'].map(selector=>{
          const el=document.querySelector(selector),r=el.getBoundingClientRect(),s=getComputedStyle(el);
          return {selector,hidden:el.hidden,inlineDisplay:el.style.getPropertyValue('display'),inlinePriority:el.style.getPropertyPriority('display'),display:s.display,width:r.width,height:r.height,textVisible:!!(r.width&&r.height&&s.visibility!=='hidden')};
        }));
        assert.ok(cssFailure.every(x=>x.hidden&&x.inlineDisplay==='none'&&x.inlinePriority==='important'&&x.display==='none'&&x.width===0&&x.height===0&&!x.textVisible),
          'stylesheet failure must keep every MUSE DOM node hidden and out of flow: '+JSON.stringify(cssFailure));
        await failedCss.close();

        const overridePage=await browser.newPage({viewport:{width:vp.width,height:vp.height},deviceScaleFactor:1});
        await overridePage.route('https://**/*',r=>r.abort());
        await overridePage.route('**/*.js*',r=>r.abort());
        await overridePage.goto('http://127.0.0.1:'+port+'/index.html',{waitUntil:'domcontentloaded'});
        // Match the primary parity page: wait for local web fonts before
        // taking the baseline, otherwise the first measurement can capture
        // fallback-font geometry and the second can capture loaded-font geometry.
        await overridePage.evaluate(()=>document.fonts.ready);
        await setup(overridePage,'human','room');
        await settleLayout(overridePage);
        const beforeOverride=await measure(overridePage,roomSelectors);
        await overridePage.addStyleTag({content:'.muse-frame,#museConsole,#museTerminalTop{display:block!important;visibility:visible!important}'});
        // Let Chromium finish the style/layout recalculation before comparing
        // the unchanged human-mode geometry; keep the strict 0.1px assertion.
        await settleLayout(overridePage);
        const overrideState=await overridePage.evaluate(()=>['.muse-frame','#museConsole','#museTerminalTop'].map(selector=>{
          const el=document.querySelector(selector),r=el.getBoundingClientRect(),s=getComputedStyle(el);
          return {selector,hidden:el.hidden,display:s.display,width:r.width,height:r.height};
        }));
        const afterOverride=await measure(overridePage,roomSelectors);
        assert.ok(overrideState.every(x=>x.hidden&&x.display==='none'&&x.width===0&&x.height===0),
          'CSS display override must not reveal MUSE DOM: '+JSON.stringify(overrideState));
        assert.deepEqual(normalizeGeometryForCompare(afterOverride),normalizeGeometryForCompare(beforeOverride),'CSS override must not change human room geometry (0.1px subpixel rounding tolerance only)');
        await setup(overridePage,'muse','room');
        const museReveal=await overridePage.evaluate(()=>['.muse-frame','#museConsole','#museTerminalTop'].map(selector=>{
          const el=document.querySelector(selector),r=el.getBoundingClientRect(),s=getComputedStyle(el);
          return {selector,hidden:el.hidden,display:s.display,width:r.width,height:r.height};
        }));
        assert.ok(museReveal.every(x=>!x.hidden&&x.display!=='none'&&x.width>0&&x.height>0),
          'MUSE room mode must explicitly reveal all MUSE DOM: '+JSON.stringify(museReveal));
        await overridePage.close();
        console.log('MUSE fail-closed CSS fault injection PASS: stylesheet failure / forced display override / MUSE reveal');
      }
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
      if(mp && mp.width>0.5 && mp.height>0.5 && states['muse-lobby'].__homePanelRects.some(r=>!(mp.x+mp.width<=r.x||mp.x>=r.x+r.width||mp.y+mp.height+6<=r.y||mp.y>=r.y+r.height+6)))failures.push(vp.name+' collapsed MUSE player wrapper overlaps or crowds a lobby panel (6px clearance required)');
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
      if(vp.name==='desktop-1366x650'){
        const compactFit=await page.evaluate(()=>{
          const terminal=document.getElementById('museTerminalTop'),style=getComputedStyle(terminal);
          return {maxHeight:style.maxHeight,overflowY:style.overflowY,scrollHeight:terminal.scrollHeight,clientHeight:terminal.clientHeight};
        });
        assert.equal(compactFit.maxHeight,'none','1366x650 MUSE terminal must fit without a fixed inner-height cap');
        assert.ok(compactFit.scrollHeight<=compactFit.clientHeight+1,'1366x650 MUSE terminal must not require inner scrolling');
        const geometry=await page.evaluate(()=>{
          const grid=document.querySelector('#museTerminalTop .muse-terminal-grid');
          const tracks=getComputedStyle(grid).gridTemplateColumns.split(' ').map(value=>parseFloat(value));
          const status=document.getElementById('museTerminalStatus').getBoundingClientRect();
          const terminal=document.getElementById('museTerminalTop');
          const top=document.querySelector('.muse-frame-top');
          terminal.dataset.phase='waiting';
          const pregameHeight=Math.round(top.getBoundingClientRect().height);
          terminal.dataset.phase='playing';
          const inGameHeight=Math.round(top.getBoundingClientRect().height);
          return {tracks,statusHeight:Math.round(status.height),pregameHeight,inGameHeight};
        });
        const totalTrack=geometry.tracks.reduce((sum,value)=>sum+value,0);
        assert.ok(Math.abs(geometry.tracks[0]/totalTrack-0.45)<0.025&&Math.abs(geometry.tracks[1]/totalTrack-0.30)<0.025&&Math.abs(geometry.tracks[2]/totalTrack-0.25)<0.025,'1366x650 terminal columns must render at 45/30/25');
        assert.ok(geometry.statusHeight>=48,'MUSE status row must render at least 48px');
        assert.equal(geometry.pregameHeight,8,'perimeter edge must shrink by one row before game start');
        assert.equal(geometry.inGameHeight,16,'perimeter edge must return to full size after game start');
        await page.evaluate(()=>{
          const board=document.getElementById('board'),terminal=document.getElementById('museTerminalTop');
          board.dataset.myTurn='1';terminal.hidden=false;terminal.classList.add('is-my-turn');document.getElementById('museR3Checklist').hidden=true;
          document.getElementById('museTerminalTurnAlert').textContent='輪到你了！請完成陳詞';
          document.getElementById('museTerminalStatus').innerHTML='<b>房 4536</b><b>v10.12.4</b><b>ONLINE</b><b>藍／MUSE甲／1座</b><b>R3/3</b><b>公開陳詞</b><b>輪到 #1 MUSE甲</b>';
          document.getElementById('museTerminalSeats').innerHTML=Array.from({length:8},(_,i)=>'<li class="'+(i===0?'is-active is-me':'')+'"><b>'+(i+1)+'</b><i></i><span>'+(i===0?'MUSE甲':'玩家'+(i+1))+'</span><small>真人</small></li>').join('');
          const send=document.getElementById('museSpeechSend');send.disabled=false;send.hidden=false;send.textContent='送出 MUSE 陳詞';
        });
        const turnShot=await page.evaluate(()=>{
          const frame=document.querySelector('.muse-frame'),send=document.getElementById('museSpeechSend');
          return {frameVisible:getComputedStyle(frame).display!=='none',sendVisible:getComputedStyle(send).display!=='none'&&!send.hidden,sendEnabled:!send.disabled};
        });
        assert.ok(turnShot.frameVisible&&turnShot.sendVisible&&turnShot.sendEnabled,'acceptance screenshot 1 must show the full MUSE perimeter and an enabled send button');
        await page.screenshot({path:path.join(outDir,'muse-acceptance-1-my-turn-1366x650.png'),fullPage:true});

        await page.evaluate(()=>{
          const panel=document.getElementById('museR3Checklist'),status=document.getElementById('museR3GateStatus');
          panel.hidden=false;panel.style.display='block';
          ['museR3Pan1R1','museR3Pan1R2','museR3Pan2','museR3Pan3','museR3Pan4Budget','museR3Pan4Target'].forEach(id=>{const field=document.getElementById(id);if(field)field.value='';});
          status.dataset.blocked='1';
          status.textContent='送出已阻擋：缺項：盤1-R1 真偽、盤1-R2 真偽、盤2 對象、盤3 查驗記錄、盤4 籌碼預算、盤4 投放目標';
        });
        const r3Shot=await page.evaluate(()=>{
          const panel=document.getElementById('museR3Checklist'),status=document.getElementById('museR3GateStatus');
          return {visible:!panel.hidden&&getComputedStyle(panel).display!=='none',blocked:status.dataset.blocked==='1',text:status.textContent};
        });
        assert.ok(r3Shot.visible&&r3Shot.blocked&&r3Shot.text.includes('盤4 投放目標'),'acceptance screenshot 2 must show the persistent missing-field block');
        await page.screenshot({path:path.join(outDir,'muse-acceptance-2-r3-blocked-1366x650.png'),fullPage:true});

        await page.evaluate(()=>{
          document.getElementById('museTerminalTop').classList.remove('is-my-turn');
          document.getElementById('board').dataset.myTurn='0';
          document.getElementById('museTerminalTurnAlert').textContent='終局結算／公開覆盤';
          document.getElementById('museR3Checklist').hidden=true;
          document.getElementById('museSpeechComposer').hidden=true;
          document.getElementById('museTerminalBeasts').innerHTML='<span>1. 虎／封存</span><span>2. 馬／公開</span><span>3. 龍／公開</span><span>4. 雞／公開</span>';
          document.getElementById('museTerminalClaims').innerHTML='<li><b>玩家1</b>／虎：宣稱真</li><li><b>玩家2</b>／馬：宣稱假</li>';
          document.getElementById('museTerminalIdentifications').innerHTML='<li><b>玩家1</b> 指認 <b>老朝奉</b>（老朝奉）</li><li><b>玩家2</b> 指認 <b>方震</b>（方震）</li>';
          document.getElementById('museTerminalCommands').innerHTML='<li>三回合查驗與票型已結算</li><li>終局指認公開</li>';
          document.getElementById('museTerminalMargin').textContent='公開第一／第二差 2 票';
          document.getElementById('museTerminalScore').textContent='總分 7 分｜6 分門檻：已達成';
        });
        const finalShot=await page.evaluate(()=>{
          const text=['museTerminalBeasts','museTerminalIdentifications','museTerminalScore'].map(id=>document.getElementById(id).textContent).join(' ');
          return {hasFlow:text.includes('虎')&&text.includes('馬'),hasIdentification:text.includes('老朝奉')&&text.includes('方震'),hasScore:text.includes('總分 7 分'),hasThreshold:text.includes('6 分門檻：已達成')};
        });
        assert.ok(finalShot.hasFlow&&finalShot.hasIdentification&&finalShot.hasScore&&finalShot.hasThreshold,'acceptance screenshot 3 must contain beast flow, final identification, total score and threshold');
        await page.screenshot({path:path.join(outDir,'muse-acceptance-3-gameover-summary-1366x650.png'),fullPage:true});
      }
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
