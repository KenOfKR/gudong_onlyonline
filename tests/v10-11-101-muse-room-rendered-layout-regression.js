'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const outDir = path.join(__dirname, 'artifacts');
const outFile = path.join(outDir, 'muse-room-layout-measurements.json');
const viewports = [
  { name: 'desktop-1440', width: 1440, height: 900 },
  { name: 'desktop-1024', width: 1024, height: 768 },
  { name: 'tablet-breakpoint-960', width: 960, height: 800 },
  { name: 'tablet-768', width: 768, height: 1024 },
  { name: 'mobile-breakpoint-520', width: 520, height: 900 },
  { name: 'mobile-390', width: 390, height: 844 }
];
const selectors = {
  bar: '#board > .bar', tabs: '#board > .mtabs', cols: '#board > .cols',
  colL: '#colL', colC: '#colC', colR: '#colR', intel: '#intel',
  markers: '#chainMarkerCard', votes: '#voteCard',
  centerPanel: '#colC > .panel:first-child', oval: '#oval',
  console: '#console', speech: '#speechPanel', speechLog: '#speechLogPanel',
  museConsole: '#museConsole', museSeatsCell: '#museConsole .muse-seats-cell',
  museSeats: '#museSeats', museNotesCell: '#museConsole .muse-notes-cell',
  museNotebook: '#museNotebook', museVoteType: '#museVoteType', museVote: '#museVote',
  museGrid: '#museConsole .muse-grid'
};

function startServer() {
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    const target = path.resolve(root, '.' + pathname);
    if (!target.startsWith(root + path.sep) && target !== path.join(root, 'index.html')) {
      res.writeHead(403); res.end('forbidden'); return;
    }
    fs.readFile(target, (error, bytes) => {
      if (error) { res.writeHead(404); res.end('not found'); return; }
      const ext = path.extname(target);
      const types = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.txt':'text/plain; charset=utf-8', '.svg':'image/svg+xml' };
      res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream', 'cache-control':'no-store' });
      res.end(bytes);
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function prepare(page, muse) {
  await page.evaluate(isMuse => {
    document.getElementById('home').hidden = true;
    const board = document.getElementById('board');
    board.hidden = false;
    board.dataset.tab = 'table';
    board.dataset.myTurn = '0';
    document.body.classList.toggle('muse-mode', isMuse);
    document.getElementById('museConsole').hidden = !isMuse;
    document.getElementById('intel').innerHTML =
      '<div class="panel-h">玩家情報</div>' +
      '<div class="row between"><b>紅色座位</b><span>真人在線</span></div>' +
      '<div class="row between"><b>藍色座位</b><span>等待查驗</span></div>' +
      '<div class="row between"><b>綠色座位</b><span>公開情報</span></div>' +
      '<div class="row between"><b>黃色座位</b><span>待確認</span></div>';
    document.getElementById('chains').innerHTML = '<div>R1 → R2 → R3</div><div>順序標記資訊</div>';
    document.getElementById('voteBody').innerHTML = '<div class="row between"><b>獸首票型</b><span>目前輪次</span></div><div>公開統計摘要</div>';
    document.getElementById('console').innerHTML = '<div class="panel-h">操作資訊</div><div>目前階段與玩家狀態</div>';
    document.getElementById('speechBody').innerHTML = '<div>玩家公開陳詞內容</div><div>第二則公開陳詞</div>';
    const seatNames = ['青龍','白虎','朱雀','玄武','麒麟','貔貅','饕餮','獬豸'];
    document.getElementById('museSeats').innerHTML = seatNames.map((name, i) =>
      '<div class="muse-seat-card ' + (i === 2 ? 'is-me ' : '') + (i === 4 ? 'is-current' : '') + '">' +
      '<span class="muse-seat-color">' + (i+1) + '</span>' +
      '<span class="muse-seat-name"><b>' + name + (i === 2 ? '<i class="muse-me-badge">我</i>' : '') + '</b><small>真人玩家</small></span>' +
      '<span class="muse-suspect-toggle">標記</span></div>').join('');
    document.getElementById('museBeasts').innerHTML = '<div class="muse-beast-card">獸首宣稱</div><div class="muse-beast-card">查驗紀錄</div>';
    document.getElementById('museClaims').textContent = '玩家公開宣稱，文字換行展示。';
    document.getElementById('museVote').textContent = '票型統計與待投票人數。';
    document.getElementById('museEffects').textContent = '封鎖、偷襲、擾亂狀態。';
    document.getElementById('museMarkers').textContent = 'R1、R2、R3 個人標記。';
  }, muse);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function measure(page) {
  return page.evaluate(map => {
    const boardRect = document.getElementById('board').getBoundingClientRect();
    const round = value => Math.round(value * 100) / 100;
    const result = {};
    for (const [key, selector] of Object.entries(map)) {
      const element = document.querySelector(selector);
      if (!element) { result[key] = null; continue; }
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      const visible = style.display !== 'none' && rect.width > 0 && rect.height > 0;
      result[key] = {
        visible,
        x: round(rect.left - boardRect.left),
        y: round(rect.top - boardRect.top),
        width: round(rect.width),
        height: round(rect.height)
      };
    }
    const cols = document.querySelector('#board > .cols');
    const colsRect = cols.getBoundingClientRect();
    const museConsole = document.getElementById('museConsole').getBoundingClientRect();
    const snapshot = selector => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const cs = getComputedStyle(el);
      return {
        display:cs.display, fontSize:cs.fontSize, lineHeight:cs.lineHeight,
        padding:cs.padding, margin:cs.margin, gap:cs.gap,
        borderWidth:cs.borderWidth, minHeight:cs.minHeight, height:cs.height,
        maxWidth:cs.maxWidth, maxHeight:cs.maxHeight, aspectRatio:cs.aspectRatio,
        gridTemplateColumns:cs.gridTemplateColumns, gridTemplateRows:cs.gridTemplateRows,
        transform:cs.transform
      };
    };
    result.computed = {
      bar:snapshot('#board > .bar'), colC:snapshot('#colC'),
      centerPanel:snapshot('#colC > .panel:first-child'), oval:snapshot('#oval'),
      cols:snapshot('#board > .cols'),
      barChildren:[...document.querySelector('#board > .bar').children].map(el => {
        const r=el.getBoundingClientRect(), cs=getComputedStyle(el);
        return {id:el.id, className:el.className, x:round(r.x-boardRect.x), y:round(r.y-boardRect.y), width:round(r.width), height:round(r.height), fontSize:cs.fontSize, lineHeight:cs.lineHeight, padding:cs.padding, margin:cs.margin};
      })
    };
    result.roomScopeMatched = document.body.matches('body.muse-mode:has(#board:not([hidden]))');
    result.boardHidden = document.getElementById('board').hidden;
    result.bodyOverflow = {x:getComputedStyle(document.body).overflowX,y:getComputedStyle(document.body).overflowY,height:getComputedStyle(document.body).height};
    result.gridColumnsText = getComputedStyle(cols).gridTemplateColumns;
    result.gridRowsText = getComputedStyle(cols).gridTemplateRows;
    result.mainTrackPx = (result.gridColumnsText.match(/[0-9.]+px/g) || []).map(parseFloat);
    result.museGridColumnsText = getComputedStyle(document.querySelector('#museConsole .muse-grid')).gridTemplateColumns;
    result.museGridTrackPx = (result.museGridColumnsText.match(/[0-9.]+px/g) || []).map(parseFloat);
    result.museConsoleAfterRoom = museConsole.top >= colsRect.bottom - 1;
    result.museSeatCount = document.querySelectorAll('#museSeats .muse-seat-card').length;
    result.museNotebookInNotesCell = document.getElementById('museNotebook').parentElement.classList.contains('muse-notes-cell');
    result.gridColumns = getComputedStyle(cols).gridTemplateColumns.split(' ').map(Number).filter(Number.isFinite).map(round);
    result.gridRows = getComputedStyle(cols).gridTemplateRows.split(' ').map(Number).filter(Number.isFinite).map(round);
    return result;
  }, selectors);
}
function round(value) { return Math.round(value * 100) / 100; }

function compare(human, muse) {
  const failures = [];
  for (const key of Object.keys(selectors)) {
    if (key.startsWith('muse')) continue;
    const a = human[key], b = muse[key];
    if (!a || !b) { failures.push(key + ': missing in one mode'); continue; }
    if (a.visible !== b.visible) { failures.push(key + ': visibility differs (' + a.visible + ' vs ' + b.visible + ')'); continue; }
    if (!a.visible) continue;
    for (const field of ['x','y','width','height']) {
      const delta = Math.abs(a[field] - b[field]);
      const tolerance = field === 'height' ? Math.max(3, a[field] * 0.025) : 2;
      if (delta > tolerance) failures.push(key + '.' + field + ': human=' + a[field] + ' MUSE=' + b[field] + ' delta=' + round(delta) + ' tolerance=' + round(tolerance));
    }
  }
  const colsA = human.gridColumns, colsB = muse.gridColumns;
  if (colsA.length !== colsB.length || colsA.some((v,i) => Math.abs(v - colsB[i]) > 2)) {
    failures.push('column tracks differ: human=' + colsA.join('/') + ' MUSE=' + colsB.join('/'));
  }
  const rowsA = human.gridRows, rowsB = muse.gridRows;
  if (rowsA.length !== rowsB.length || rowsA.some((v,i) => Math.abs(v - rowsB[i]) > 2)) {
    failures.push('row tracks differ: human=' + rowsA.join('/') + ' MUSE=' + rowsB.join('/'));
  }
  return failures;
}

(async () => {
  const server = await startServer();
  const port = server.address().port;
  const browser = await chromium.launch({ headless:true });
  const measurements = { version:'10.11.101', browser:'Chromium', viewports:[] };
  try {
    for (const viewport of viewports) {
      const page = await browser.newPage({ viewport:{ width:viewport.width, height:viewport.height }, deviceScaleFactor:1 });
      await page.route('https://**/*', route => route.abort());
      await page.route('**/*.js*', route => route.abort());
      await page.goto('http://127.0.0.1:' + port + '/index.html', { waitUntil:'domcontentloaded' });
      await page.waitForSelector('#board', { state:'attached' });
      await page.evaluate(() => document.fonts.ready);
      await prepare(page, false);
      const human = await measure(page);
      await prepare(page, true);
      const muse = await measure(page);
      const failures = compare(human, muse);
      if (!muse.museConsole.visible) failures.push('MUSE console is not visible in MUSE mode');
      if (!muse.museConsoleAfterRoom) failures.push('MUSE console overlaps or precedes the human room panels');
      if (Math.abs(muse.museConsole.width - muse.cols.width) > 2) failures.push('MUSE console width does not match the human room content width');
      if (muse.museSeatCount !== 8) failures.push('MUSE seat region must render exactly eight seats');
      if (!muse.museSeats.visible || !muse.museSeatsCell.visible) failures.push('MUSE eight-seat panel is not visible');
      if (!muse.museNotebook.visible || !muse.museNotesCell.visible || !muse.museVoteType.visible) failures.push('MUSE notes/vote-type region is not visible');
      if (!muse.museNotebookInNotesCell) failures.push('MUSE notebook must remain inside the dashboard notes cell');
      if (!muse.museGrid.visible) failures.push('MUSE dashboard grid is not visible');
      const mainTracks = muse.mainTrackPx, dashboardTracks = muse.museGridTrackPx;
      if (mainTracks.length !== dashboardTracks.length || mainTracks.length === 0) failures.push('MUSE dashboard grid track count differs from human room');
      else {
        const sumMain = mainTracks.reduce((a,b) => a+b,0), sumDash = dashboardTracks.reduce((a,b) => a+b,0);
        for (let i=0;i<mainTracks.length;i++) if (Math.abs(mainTracks[i]/sumMain - dashboardTracks[i]/sumDash) > 0.01) failures.push('MUSE dashboard column ratio differs from human room at track ' + i);
      }
      measurements.viewports.push({ ...viewport, human, muse, failures });
      fs.mkdirSync(outDir, { recursive:true });
      fs.writeFileSync(outFile, JSON.stringify(measurements, null, 2));
      console.log('\n[' + viewport.name + ' ' + viewport.width + 'x' + viewport.height + ']');
      console.log('HUMAN', JSON.stringify(human));
      console.log('MUSE ', JSON.stringify(muse));
      if (failures.length) {
        console.error('LAYOUT MISMATCH', failures.join('\n'));
        throw new Error(viewport.name + ': human/MUSE room geometry mismatch');
      }
      console.log('PASS: human/MUSE rendered panel bounding boxes and grid tracks match');
      await page.close();
    }
    fs.mkdirSync(outDir, { recursive:true });
    fs.writeFileSync(outFile, JSON.stringify(measurements, null, 2));
    console.log('\nRendered measurements saved: ' + path.relative(root, outFile));
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
