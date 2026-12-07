/* ============================================================================
 * ui/hall-scene.js — 古董鑑寶廳（微縮剖面）背景與牌桌外殼（純外觀；字串模板 SVG；離線；無網路、無輪詢）
 * 內容：木地板、六角地毯、後牆（窗櫺、博古架、匾額）、朱漆柱與樑、紙燈籠。日光／夜燈只切換 CSS 變數與 opacity。
 * 本檔不讀任何房間資料；只保存「日夜」這個本機偏好（localStorage，try/catch）。
 * ========================================================================== */
(function (GD) {
  'use strict';
  if (!GD) return;
  const KEY = 'gd.hall.night';
  const S = { night: false, mounted: false };
  try { S.night = typeof localStorage !== 'undefined' && localStorage.getItem(KEY) === '1'; } catch (e) { /* 純偏好：失敗即略過 */ }

  const stop = (o, v, op) => `<stop offset="${o}" style="stop-color:var(${v})"${op ? ` stop-opacity="${op}"` : ''}/>`;
  /* 博古架上的小古物：原點在格子底部中央 */
  const ITEMS = [
    '<path d="M-9 0C-14-14-6-20-4-30V-36H4V-30C6-20 14-14 9 0Z" fill="#F4F1EA" stroke="#2E5C8A" stroke-width="1.6"/><path d="M-8-16H8M-9-8H9" stroke="#2E5C8A" stroke-width="1.5" fill="none"/>',
    '<path d="M-13-22H13L10-10H-10Z" fill="#9C6B2E"/><path d="M-9-10L-11 0M9-10L11 0M0-10V0" stroke="#7A4F1E" stroke-width="3"/><path d="M-13-22Q-16-29-11-29M13-22Q16-29 11-29" stroke="#7A4F1E" stroke-width="2.4" fill="none"/>',
    '<circle cy="-19" r="14" fill="#C79A4A" stroke="#7A4F1E" stroke-width="1.6"/><circle cy="-19" r="8" fill="none" stroke="#7A4F1E" stroke-width="1.2"/><path d="M-7 0L0-6L7 0" stroke="#7A4F1E" stroke-width="2.4" fill="none"/>',
    '<circle cy="-18" r="13" fill="#8FC9A6" stroke="#3F7A5A" stroke-width="1.6"/><circle cy="-18" r="4.5" fill="#F1E6CB" stroke="#3F7A5A"/><path d="M-6 0L0-5L6 0" stroke="#7A4F1E" stroke-width="2.4" fill="none"/>',
    '<ellipse cy="-9" rx="14" ry="9" fill="#B98B3F" stroke="#7A4F1E" stroke-width="1.4"/><rect x="-6" y="-27" width="12" height="8" rx="2" fill="#9C6B2E"/><path d="M0-30Q-5-36 0-42" stroke="#fff" stroke-opacity=".5" stroke-width="2" fill="none"/>',
    '<path d="M-12-6C-12-19 12-19 12-6Z" fill="#B5552E" stroke="#6E2D14" stroke-width="1.4"/><path d="M12-12Q20-14 19-20M-12-12Q-19-10-17-4" stroke="#6E2D14" stroke-width="2.2" fill="none"/><circle cy="-21" r="2.4" fill="#6E2D14"/>'
  ];
  function shelf(x, off) {
    let s = `<rect x="${x}" y="84" width="160" height="168" rx="3" style="fill:var(--hs-shelf-in)" stroke="#5B3719" stroke-width="5"/>`;
    for (let r = 1; r < 3; r++) s += `<rect x="${x}" y="${84 + 56 * r - 2}" width="160" height="5" fill="#6B4020"/>`;
    s += `<rect x="${x + 78}" y="86" width="4" height="164" fill="#6B4020"/>`;
    for (let r = 0; r < 3; r++) for (let c = 0; c < 2; c++) s += `<g transform="translate(${x + 40 + 80 * c} ${84 + 56 * (r + 1) - 4})">${ITEMS[(off + r * 2 + c) % ITEMS.length]}</g>`;
    return s;
  }
  function lantern(x) {
    return `<path d="M${x} 56V92" stroke="#5B3719" stroke-width="2"/>` +
      `<ellipse cx="${x}" cy="122" rx="23" ry="29" fill="#D6492F" stroke="#8E2A1B" stroke-width="1.6"/><path d="M${x - 14} 100Q${x - 9} 122 ${x - 14} 144M${x + 14} 100Q${x + 9} 122 ${x + 14} 144M${x} 94V150" stroke="#8E2A1B" stroke-width="1.4" fill="none"/>` +
      `<rect x="${x - 10}" y="90" width="20" height="7" rx="2" fill="#B58328"/><rect x="${x - 10}" y="148" width="20" height="7" rx="2" fill="#B58328"/><path d="M${x} 155V172" stroke="#E0A92E" stroke-width="2.4"/>`;
  }
  function pillar(x) {
    return `<rect x="${x}" y="14" width="32" height="306" fill="url(#hs-pillar)"/><rect x="${x}" y="70" width="32" height="6" fill="#E0A92E" opacity=".85"/><rect x="${x}" y="250" width="32" height="6" fill="#E0A92E" opacity=".85"/><rect x="${x - 6}" y="318" width="44" height="16" rx="3" fill="#B9AA94"/>`;
  }
  function scene() {
    let planks = '';
    for (let i = -4; i <= 4; i++) planks += `<path d="M${400 + i * 76} 282L${400 + i * 100} 690" stroke="#3B2412" stroke-opacity=".10" stroke-width="2"/>`;
    return `<svg class="hs" viewBox="0 0 800 784" preserveAspectRatio="xMidYMid meet" xmlns="http://www.w3.org/2000/svg" focusable="false">` +
      `<defs>` +
      `<linearGradient id="hs-wall" x1="0" y1="0" x2="0" y2="1">${stop(0, '--hs-wall-1')}${stop(1, '--hs-wall-2')}</linearGradient>` +
      `<linearGradient id="hs-floor" x1="0" y1="0" x2="0" y2="1">${stop(0, '--hs-floor-1')}${stop(1, '--hs-floor-2')}</linearGradient>` +
      `<radialGradient id="hs-carpet" cx=".5" cy=".5" r=".62">${stop(0, '--hs-carpet-1')}${stop(1, '--hs-carpet-2')}</radialGradient>` +
      `<linearGradient id="hs-win" x1="0" y1="0" x2="0" y2="1">${stop(0, '--hs-win-1')}${stop(1, '--hs-win-2')}</linearGradient>` +
      `<linearGradient id="hs-pillar" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#9E2D1C"/><stop offset=".45" stop-color="#C9432C"/><stop offset="1" stop-color="#8A2417"/></linearGradient>` +
      `<radialGradient id="hs-glow"><stop offset="0" stop-color="#FFC66B" stop-opacity=".95"/><stop offset="1" stop-color="#FFC66B" stop-opacity="0"/></radialGradient>` +
      `</defs>` +
      /* 懸浮陰影與地板厚度 */
      `<ellipse cx="400" cy="752" rx="352" ry="20" fill="#2B2420" opacity=".2"/>` +
      `<path d="M8 690H792V722Q792 728 786 728H14Q8 728 8 722Z" fill="#6B4020"/><path d="M8 690H792V700H8Z" fill="#8A5A2E"/>` +
      /* 後牆 */
      `<rect x="0" y="14" width="800" height="268" fill="url(#hs-wall)"/><rect x="0" y="236" width="800" height="46" fill="#7A4A25" opacity=".32"/>` +
      /* 地板與六角地毯 */
      `<path d="M0 282H800L792 690H8Z" fill="url(#hs-floor)"/>${planks}` +
      `<path d="M32 423L184 236H616L768 423L616 610H184Z" fill="url(#hs-carpet)" stroke="#E0A92E" stroke-width="3"/>` +
      `<path d="M64 423L204 258H596L736 423L596 588H204Z" fill="none" stroke="#E0A92E" stroke-opacity=".65" stroke-width="1.6" stroke-dasharray="7 6"/>` +
      /* 後牆陳設：窗櫺、匾額、博古架 */
      `<rect x="296" y="66" width="208" height="172" rx="4" fill="url(#hs-win)" stroke="#5B3719" stroke-width="7"/>` +
      `<circle cx="458" cy="112" r="13" fill="#FFF6D0" style="opacity:var(--hs-moon)"/>` +
      `<path d="M348 70V234M400 70V234M452 70V234M300 124H500M300 180H500" stroke="#5B3719" stroke-width="5"/>` +
      `<rect x="338" y="26" width="124" height="28" rx="4" fill="#9E2D1C" stroke="#E0A92E" stroke-width="2"/><text x="400" y="47" text-anchor="middle" font-size="19" font-weight="700" fill="#F5D08A" style="font-family:'PingFang TC','Noto Sans TC','Microsoft JhengHei',sans-serif" letter-spacing="6">鑑寶</text>` +
      shelf(66, 0) + shelf(574, 3) +
      `<rect x="0" y="14" width="800" height="38" fill="#5B3719"/><rect x="0" y="40" width="800" height="5" fill="#E0A92E" opacity=".8"/><rect x="0" y="52" width="800" height="5" fill="#3B2412" opacity=".5"/>` +
      pillar(12) + pillar(756) +
      /* 日光光束（夜間淡出）與夜間壓暗（只蓋牆與地面） */
      `<path d="M300 238L500 238L610 560L330 560Z" fill="#FFF3C9" style="opacity:var(--hs-shaft)"/>` +
      `<g style="opacity:var(--hs-dim)" fill="#0E1030"><rect x="0" y="14" width="800" height="268"/><path d="M0 282H800L792 690H8Z"/></g>` +
      /* 燈籠與夜燈暖光 */
      `<g style="opacity:var(--hs-lamp)"><circle cx="262" cy="122" r="86" fill="url(#hs-glow)"/><circle cx="538" cy="122" r="86" fill="url(#hs-glow)"/><ellipse cx="400" cy="423" rx="330" ry="210" fill="url(#hs-glow)" opacity=".55"/></g>` +
      lantern(262) + lantern(538) +
      `</svg>`;
  }

  /* 外殼：背景（靜態）＋舞台（桌、動態層 #ovalDyn）＋工具列。只在第一次掛載時寫入一次。 */
  function shell() {
    return `<div class="hall" id="hall"><div class="hall-bg" aria-hidden="true">${scene()}</div>` +
      `<div class="stage" id="stage"><div class="tbl" aria-hidden="true"><i class="t-skirt"></i><i class="t-rim"></i><i class="t-top"></i></div><div class="dyn" id="ovalDyn"></div></div>` +
      `<div class="hall-tools"><button type="button" class="hall-btn" data-hall="night" aria-label="切換日光與夜燈" aria-pressed="false"><span class="hb-d">☀️</span><span class="hb-n">🌙</span></button></div></div>`;
  }
  function apply(el) {
    if (!el) return;
    if (el.classList) { el.classList.toggle('night', !!S.night); }
    const b = el.querySelector && el.querySelector('[data-hall="night"]');
    if (b && b.setAttribute) b.setAttribute('aria-pressed', S.night ? 'true' : 'false');
  }
  function toggleNight(el) {
    S.night = !S.night;
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(KEY, S.night ? '1' : '0'); } catch (e) { /* 略過 */ }
    apply(el);
  }
  function mount(el) {
    if (!el || el.__hallMounted) return false;
    el.__hallMounted = true;
    if (el.classList) el.classList.add('hall-wrap');
    el.innerHTML = shell();
    if (el.addEventListener) el.addEventListener('click', e => {
      const b = e.target && e.target.closest ? e.target.closest('[data-hall]') : null;
      if (b && b.dataset && b.dataset.hall === 'night') toggleNight(el);
    });
    apply(el);
    return true;
  }
  GD.HallScene = { state: S, scene, shell, mount, apply, toggleNight };
})(window.GD);
