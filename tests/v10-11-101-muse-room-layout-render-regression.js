'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const MIME = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.txt':'text/plain; charset=utf-8', '.svg':'image/svg+xml' };
const server = http.createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
  const file = path.resolve(ROOT, '.' + pathname);
  if (!file.startsWith(ROOT + path.sep) && file !== path.join(ROOT, 'index.html')) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  fs.readFile(file, (error, data) => {
    if (error) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control':'no-store' });
    res.end(data);
  });
});

const selectors = [
  'header.top', '#board', '#board > .bar', '#board > .mtabs', '#board > .cols',
  '#colL', '#colC', '#colR', '#intel', '#chainMarkerCard', '#voteCard',
  '#oval', '#colorBar', '#console', '#speechPanel', '#speechLogPanel'
];
function round(value) { return Math.round(value * 100) / 100; }

async function setRoomFixture(page, tab, muse) {
  await page.evaluate(({ tab, muse }) => {
    const $ = selector => document.querySelector(selector);
    $('#home').hidden = true;
    $('#board').hidden = false;
    $('#board').dataset.tab = tab;
    $('#board').dataset.status = 'playing';
    $('#board').dataset.myTurn = '0';
    $('#intel').innerHTML = '<div class="panel-h">個人情報</div><p>第一回合觀察記錄與角色資訊。</p><p>第二段房間狀態與可見情報。</p>';
    $('#chainMarkerPanel').innerHTML = '<div>玩家一　⭕　待核對</div><div>玩家二　❓　觀察中</div><div>玩家三　❌　已排除</div>';
    $('#voteBody').innerHTML = '<div class="vote-row">第一獸首　玩家一　兩票</div><div class="vote-row">第二獸首　玩家二　一票</div>';
    $('#oval').innerHTML = '<div class="felt"><div class="st"><span>回合 1</span><span>牌桌中央</span></div><div class="beasts">' +
      Array.from({length:4},(_,i)=>'<article class="beast has-zodiac-art"><div class="zodiac-art-frame"><img class="zodiac-art" alt="獸首 '+(i+1)+'" src="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 400 600%27%3E%3Crect width=%27400%27 height=%27600%27 fill=%27%23987%27/%3E%3Ccircle cx=%27200%27 cy=%27200%27 r=%27120%27 fill=%27%23ddd%27/%3E%3C/svg%3E"></div><b>獸首 '+(i+1)+'</b></article>').join('') +
      '</div></div>';
    $('#console').innerHTML = '<div class="panel-h">操作區</div><div class="row wrap"><button class="btn">查驗</button><button class="btn">技能</button><button class="btn">投票</button></div>';
    $('#speechBody').innerHTML = '<div class="say">玩家一：公開陳詞與發言紀錄。</div><div class="say">玩家二：下一段公開陳詞。</div>';
    $('#museSeats').innerHTML = Array.from({length:8},(_,i)=>'<div class="muse-seat-card '+(i===2?'is-me':'')+' '+(i===4?'is-current':'')+'"><span class="muse-seat-color">色</span><span class="muse-seat-name"><b>'+(i+1)+'號玩家'+(i===2?'<em class="muse-me-badge">我</em>':'')+'</b><small>真人 · 座位</small></span><button class="muse-suspect-toggle">嫌疑</button></div>').join('');
    $('#museBeasts').innerHTML = '<article class="muse-beast-card"><header>獸首一 <span>公開宣稱</span></header><div class="muse-beast-claim">玩家一宣稱真</div></article>';
    $('#museClaims').innerHTML = '<div class="muse-claim-entry"><span class="muse-claim-speaker">玩家一</span><span class="muse-claim-summary">這是一段完整的公開宣稱。</span></div>';
    $('#museVote').innerHTML = '<div class="muse-vote-summary"><b>第一名</b><strong>獸首一 · 4 票</strong></div>';
    $('#museEffects').innerHTML = '<div class="muse-effect-row"><b>封鎖</b><span>本輪不能查驗。</span></div>';
    $('#museMarkers').innerHTML = '<div>玩家一：待核對</div><div>玩家二：觀察跳邊</div>';
    document.body.classList.toggle('muse-mode', muse);
    $('#museConsole').hidden = !muse;
    document.body.classList.remove('muse-private-open');
  }, { tab, muse });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function snapshot(page) {
  return page.evaluate(selectors => {
    const rect = element => {
      if (!element) return null;
      const r = element.getBoundingClientRect();
      return { x:r.x, y:r.y, width:r.width, height:r.height };
    };
    const result = {};
    for (const selector of selectors) {
      const element = document.querySelector(selector);
      const style = element ? getComputedStyle(element) : null;
      result[selector] = {
        rect: rect(element),
        display: style && style.display,
        position: style && style.position,
        gridTemplateColumns: style && style.gridTemplateColumns,
        gridTemplateRows: style && style.gridTemplateRows,
        gap: style && style.gap,
        padding: style && style.padding,
        borderTopWidth: style && style.borderTopWidth
      };
    }
    const cols = ['#colL','#colC','#colR'].map(selector => rect(document.querySelector(selector)));
    const widths = cols.map(item => item ? round(item.width) : 0);
    const total = widths.reduce((sum, width) => sum + width, 0);
    result.__columnWidths = widths;
    result.__columnRatios = total ? widths.map(width => round(width / total)) : [];
    result.__grid = getComputedStyle(document.querySelector('#board > .cols')).gridTemplateColumns;
    result.__photoFit = getComputedStyle(document.querySelector('#oval .zodiac-art')).objectFit;
    result.__museConsoleInsideSpeechLog = document.querySelector('#speechLogPanel > #museConsole') !== null;
    result.__museConsoleRect = rect(document.querySelector('#museConsole'));
    const speechPanel = document.querySelector('#speechLogPanel');
    const speechStyle = getComputedStyle(speechPanel);
    result.__speechPanelBorders = { left:parseFloat(speechStyle.borderLeftWidth), right:parseFloat(speechStyle.borderRightWidth), top:parseFloat(speechStyle.borderTopWidth), bottom:parseFloat(speechStyle.borderBottomWidth) };
    result.__notebookInsideConsole = document.querySelector('#museConsole #museNotebook') !== null;
    result.__museSeatCount = document.querySelectorAll('#museConsole .muse-seat-card').length;
    result.__selfBadge = document.querySelector('#museConsole .muse-me-badge')?.textContent || '';
    result.__voteFontSize = getComputedStyle(document.querySelector('#museVoteType')).fontSize;
    result.__seatNameFontSize = getComputedStyle(document.querySelector('#museConsole .muse-seat-name b')).fontSize;
    return result;
  }, selectors);
}

function assertSameGeometry(human, muse, label) {
  for (const selector of selectors) {
    const a = human[selector] && human[selector].rect;
    const b = muse[selector] && muse[selector].rect;
    assert.ok(a && b, label + ': missing geometry for ' + selector);
    for (const key of ['x','y','width','height']) {
      assert.ok(Math.abs(a[key] - b[key]) <= 1, label + ': ' + selector + '.' + key + ' differs: human=' + a[key] + ' MUSE=' + b[key]);
    }
    for (const key of ['display','position','gridTemplateColumns','gridTemplateRows','gap','padding','borderTopWidth']) {
      assert.equal(muse[selector][key], human[selector][key], label + ': ' + selector + ' ' + key + ' differs: human=' + human[selector][key] + ' MUSE=' + muse[selector][key]);
    }
  }
  assert.equal(muse.__grid, human.__grid, label + ': board column tracks differ');
  assert.deepEqual(muse.__columnWidths, human.__columnWidths, label + ': rendered column widths differ');
  assert.deepEqual(muse.__columnRatios, human.__columnRatios, label + ': rendered column ratios differ');
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const browser = await chromium.launch({ headless:true, args:['--no-sandbox','--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport:{ width:1440, height:900 }, reducedMotion:'reduce' });
  await page.route('**/*.js*', route => route.abort());
  await page.route('**/fonts.googleapis.com/**', route => route.abort());
  await page.route('**/fonts.gstatic.com/**', route => route.abort());
  const viewports = [
    { width:1440, height:900, tabs:['table'] },
    { width:1024, height:768, tabs:['table'] },
    { width:961, height:768, tabs:['table'] },
    { width:960, height:800, tabs:['table','speech'] },
    { width:900, height:800, tabs:['table','speech'] },
    { width:700, height:900, tabs:['table','speech'] },
    { width:768, height:1024, tabs:['table','speech'] },
    { width:521, height:844, tabs:['table','speech'] },
    { width:520, height:844, tabs:['table','speech'] },
    { width:390, height:844, tabs:['table','speech'] },
    { width:320, height:720, tabs:['table','speech'] }
  ];
  const report = [];
  try {
    for (const viewport of viewports) {
      await page.setViewportSize({ width:viewport.width, height:viewport.height });
      await page.goto('http://127.0.0.1:' + address.port + '/index.html', { waitUntil:'domcontentloaded' });
      await page.waitForFunction(() => !!document.querySelector('#board > .cols') && getComputedStyle(document.querySelector('#board > .cols')).display === 'grid');
      for (const tab of viewport.tabs) {
        await setRoomFixture(page, tab, false);
        const human = await snapshot(page);
        await setRoomFixture(page, tab, true);
        const muse = await snapshot(page);
        const label = viewport.width + 'x' + viewport.height + '/' + tab;
        assertSameGeometry(human, muse, label);
        assert.equal(muse.__photoFit, 'contain', label + ': MUSE character artwork must use full-image contain rendering');
        assert.equal(muse.__museConsoleInsideSpeechLog, true, label + ': MUSE terminal must overlay the existing human speech-log panel');
        const speechBox = muse['#speechLogPanel'].rect;
        const consoleBox = muse.__museConsoleRect;
        if (speechBox.width > 0 && speechBox.height > 0) {
          assert.ok(Math.abs(consoleBox.x - (speechBox.x + muse.__speechPanelBorders.left)) <= 1, label + ': MUSE terminal left edge must align with the human panel content box');
          assert.ok(Math.abs(consoleBox.y - (speechBox.y + muse.__speechPanelBorders.top)) <= 1, label + ': MUSE terminal top edge must align with the human panel content box');
          assert.ok(Math.abs(consoleBox.width - (speechBox.width - muse.__speechPanelBorders.left - muse.__speechPanelBorders.right)) <= 1, label + ': MUSE terminal width must equal the human panel content width');
          assert.ok(Math.abs(consoleBox.height - (speechBox.height - muse.__speechPanelBorders.top - muse.__speechPanelBorders.bottom)) <= 1, label + ': MUSE terminal height must equal the human panel content height');
        }
        assert.equal(muse.__notebookInsideConsole, true, label + ': MUSE notebook must not add a new room column panel');
        assert.equal(muse.__museSeatCount, 8, label + ': all eight MUSE seats must render');
        assert.equal(muse.__selfBadge, '我', label + ': own seat badge must remain visible');
        assert.equal(muse.__voteFontSize, '16px', label + ': MUSE vote type must remain prominent');
        assert.equal(muse.__seatNameFontSize, '15px', label + ': MUSE seat names must remain prominent');
        report.push({
          viewport:label,
          humanColumnWidths:human.__columnWidths,
          museColumnWidths:muse.__columnWidths,
          humanColumnRatios:human.__columnRatios,
          museColumnRatios:muse.__columnRatios,
          boardRect:human['#board'].rect,
          colsRect:human['#board > .cols'].rect,
          speechLogRect:human['#speechLogPanel'].rect,
          museConsoleRect:muse.__museConsoleRect
        });
      }
    }
    console.log('MUSE ROOM RENDERED GEOMETRY PARITY: PASS');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
