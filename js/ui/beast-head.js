/* ============================================================================
 * ui/beast-head.js — 十二生肖鎏金獸首（純外觀、字串模板 SVG、離線、無網路）
 * 輸入只有：生肖名稱、是否可點選(pick)、序號(idx)、可選的 uid（避免 id 重複）。
 * 十二尊使用同一套金色、同一組閃光時序規則；外觀與任何鑑定結果無關。
 * 設計：輪廓（含外框）+ 色調層（內耳、口鼻）+ 凹線 + 五官 + 高光 + 掃光 + 星芒。
 * ========================================================================== */
(function (GD) {
  'use strict';
  if (!GD) return;
  const OUT = '#5C3A08', ENG = '#7A5410', EYE = '#34200A', HI = '#FFF6D0';
  const f1 = n => String(Math.round(n * 10) / 10);

  /* ---------- 形狀小工具（全部輸出純字串；對稱件以座標鏡射，不用 <g> 以便放進 clipPath） ---------- */
  // 只支援絕對座標的 M L C Q Z H V；用來把左半邊的路徑鏡射到右半邊
  const mir = d => { let cmd = '', i = 0; return d.replace(/([MLCQZHV])|(-?\d*\.?\d+)/g, (m, c, n) => {
    if (c) { cmd = c; i = 0; return c; }
    const v = parseFloat(n); let out = v;
    if (cmd === 'H') out = 100 - v; else if (cmd === 'V') out = v; else if (i % 2 === 0) out = 100 - v;
    i++; return f1(out);
  }); };
  const P = (d, a) => `<path d="${d}"${a || ''}/>`;
  const PS = (d, a) => P(d, a) + P(mir(d), a);
  const EL = (cx, cy, rx, ry, rot, a) => `<ellipse cx="${f1(cx)}" cy="${f1(cy)}" rx="${f1(rx)}" ry="${f1(ry)}"${rot ? ` transform="rotate(${f1(rot)} ${f1(cx)} ${f1(cy)})"` : ''}${a || ''}/>`;
  const ELS = (cx, cy, rx, ry, rot, a) => EL(cx, cy, rx, ry, rot, a) + EL(100 - cx, cy, rx, ry, -(rot || 0), a);
  const CI = (cx, cy, r, a) => `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r)}"${a || ''}/>`;
  const CIS = (cx, cy, r, a) => CI(cx, cy, r, a) + CI(100 - cx, cy, r, a);
  // 環形扇面（羊角）：角度為螢幕座標（順時針為正）
  const ring = (cx, cy, R, r, a0, a1) => {
    const p = (rr, a) => [cx + rr * Math.cos(a * Math.PI / 180), cy + rr * Math.sin(a * Math.PI / 180)];
    const [x0, y0] = p(R, a0), [x1, y1] = p(R, a1), [x2, y2] = p(r, a1), [x3, y3] = p(r, a0), big = Math.abs(a1 - a0) > 180 ? 1 : 0;
    return `M${f1(x0)} ${f1(y0)}A${R} ${R} 0 ${big} 1 ${f1(x1)} ${f1(y1)}L${f1(x2)} ${f1(y2)}A${r} ${r} 0 ${big} 0 ${f1(x3)} ${f1(y3)}Z`;
  };
  const ringS = (cx, cy, R, r, a0, a1) => {
    const cap = (a) => { const m = (R + r) / 2, w = (R - r) / 2; return [cx + m * Math.cos(a * Math.PI / 180), cy + m * Math.sin(a * Math.PI / 180), w]; };
    const [ex, ey, ew] = cap(a1), [sx, sy, sw] = cap(a0);
    return P(ring(cx, cy, R, r, a0, a1)) + CI(ex, ey, ew) + CI(sx, sy, sw)
      + P(ring(100 - cx, cy, R, r, 180 - a1, 180 - a0)) + CI(100 - ex, ey, ew) + CI(100 - sx, sy, sw);
  };

  const D = ' fill="url(#bhD)"', L = ' fill="url(#bhL)"', DK = ` fill="${EYE}" stroke="none"`;
  const eye = (x, y, r) => `<circle cx="${f1(x)}" cy="${f1(y)}" r="${r}"${DK}/><circle cx="${f1(x + r * .38)}" cy="${f1(y - r * .42)}" r="${f1(r * .36)}" fill="${HI}" stroke="none"/>`;
  const eyes = (y, dx, r) => eye(50 - dx, y, r) + eye(50 + dx, y, r);
  const dots = (y, dx, r) => CI(50 - dx, y, r, DK) + CI(50 + dx, y, r, DK);
  const tooth = (x, y, w, h) => `<rect x="${f1(x)}" y="${f1(y)}" width="${w}" height="${h}" rx="1.2" fill="${HI}" stroke="${OUT}" stroke-width="1.1"/>`;

  /* ---------- 十二尊：[輪廓（含外框）, 色調層, 凹線, 五官] ---------- */
  const A = {
    '鼠': [
      CIS(24, 28, 15) + P('M50 26C31 26 20 42 22 58C24 72 38 80 50 92C62 80 76 72 78 58C80 42 69 26 50 26Z'),
      CIS(24, 28, 8.4, D),
      PS('M44 35Q50 39 56 35M36 72L9 63M37 76L7 77M38 80L11 91') + P('M50 84V90'),
      eyes(55, 12, 3.4) + EL(50, 85, 4.8, 3.4, 0, DK) + CI(51.4, 83.8, 1.2, ` fill="${HI}" stroke="none"`) + tooth(46.2, 89, 3.6, 8) + tooth(50.2, 89, 3.6, 8)
    ],
    '牛': [
      PS('M34 40C12 42 2 30 7 5C12 18 24 26 40 30Z') + ELS(14, 53, 12, 6, -14) + EL(50, 52, 25, 24) + EL(50, 76, 19, 13, 0, L),
      ELS(15, 53, 6.5, 3, -14, D),
      PS('M29 44Q36 40 43 44M12 12Q16 22 26 28') + P('M43 33Q50 24 57 33Q50 30 43 33Z'),
      eyes(50, 14, 3.3) + ELS(43, 77, 2.9, 4.3, 0, DK)
        + CI(50, 87.5, 5.2, ` fill="none" stroke="${OUT}" stroke-width="3.6"`) + CI(50, 87.5, 5.2, ' fill="none" stroke="#F3C54A" stroke-width="1.8"')
    ],
    '虎': [
      CIS(27, 26, 10.5) + PS('M27 53L10 57L16 62L8 69L27 71Z') + CI(50, 54, 28.5) + EL(50, 70, 15, 11, 0, L),
      CIS(27, 26, 5.4, D),
      P('M41 32H59M43 38H57M41 44H59M50 31V47') + PS('M24 47L33 51M23 56L33 57M26 64L34 62M31 46Q38 42 45 46'),
      eyes(54, 12, 3.2) + P('M45 63.5H55L50 70.5Z', DK) + P('M50 70.5V75M50 75Q43 80 38 76M50 75Q57 80 62 76', ` fill="none" stroke="${EYE}" stroke-width="1.6" stroke-linecap="round"`)
        + PS('M41 77L43.6 86L46.2 78Z', ` fill="${HI}" stroke="${OUT}" stroke-width="1.1"`)
    ],
    '兔': [
      ELS(37, 27, 9.5, 27, -6) + EL(50, 68, 24, 21) + CIS(38, 77, 12),
      ELS(37.6, 29, 4.4, 20, -6, D),
      PS('M33.5 76L12 71M33.5 80L12 86') + P('M50 77.5V80M50 80Q45 84 41 80M50 80Q55 84 59 80'),
      eyes(65, 12, 3.5) + P('M46.2 72.6H53.8L50 77.6Z', DK) + tooth(46.9, 83, 3, 8) + tooth(50.1, 83, 3, 8)
    ],
    '龍': [
      PS('M40 37C32 25 28 14 21 3C32 5 38 14 45 29Z') + PS('M31 17L14 12L26 25Z') + PS('M25 47L4 38L11 50L1 59L12 63L5 76L27 71Z')
        + P('M22 52C22 32 36 26 50 26C64 26 78 32 78 52C80 68 66 79 50 81C34 79 20 68 22 52Z') + EL(50, 76, 17, 11, 0, L),
      PS('M31 49Q38 41 46 48Q38 55 31 49Z', DK),
      PS('M27 41L46 44M33 74C14 72 9 86 5 96') + P('M42 34Q50 30 58 34M40 40Q50 35 60 40M36 84Q50 91 64 84'),
      CI(50, 12, 6.6, ` fill="${HI}" stroke="${OUT}" stroke-width="1.8"`) + CI(48.2, 10.2, 1.8, ' fill="#fff" stroke="none"') + ELS(43, 76, 2.6, 2.2, 0, DK)
        + PS('M40 84L42.6 92L45.4 85Z', ` fill="${HI}" stroke="${OUT}" stroke-width="1.1"`)
    ],
    '蛇': [
      EL(50, 84, 34, 9) + EL(50, 74, 25, 8.5) + P('M50 12C80 14 87 42 71 60C65 67 59 71 56 77L44 77C41 71 35 67 29 60C13 42 20 14 50 12Z')
        + P('M50 6C63 7 70 18 67 30C64 40 57 45 50 45C43 45 36 40 33 30C30 18 37 7 50 6Z'),
      '',
      PS('M24 30C20 46 28 59 40 68') + P('M42 38.5Q50 43 58 38.5') + P('M50 50L56 58L50 66L44 58Z') + PS('M31 44L35 50L31 56L27 50Z') + PS('M26 84L31.5 79L37 84L31.5 89Z') + P('M45 74L50 69L55 74L50 79Z'),
      ELS(42.5, 25, 3.7, 4.8, 0, DK) + PS('M42.5 21V29', ` stroke="${HI}" stroke-width="1.5" stroke-linecap="round"`) + dots(35, 3.6, 1.3)
        + P('M50 42V56M50 56L45 62M50 56L55 62', ` fill="none" stroke="#9A3A1C" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"`)
    ],
    '馬': [
      PS('M32 14C6 22 3 56 19 81C20 62 22 46 32 34Z') + PS('M33 24L28 1L47 14Z')
        + P('M34 14C42 6 58 6 66 14L72 46C74 62 70 76 66 84C62 94 38 94 34 84C30 76 26 62 28 46Z') + EL(50, 85, 15, 8, 0, L),
      P('M42 7C42 26 47 34 50 43C53 34 58 26 58 7C54 15 46 15 42 7Z', D) + PS('M34.5 19L33 7L42 14Z', D),
      PS('M19 30Q13 50 21 70M26 24Q19 44 25 62') + P('M40 90Q50 94 60 90'),
      eyes(48, 12, 3.3) + ELS(43, 85, 2.6, 3.4, 0, DK)
    ],
    '羊': [
      ringS(21, 42, 17, 8.5, -75, 235) + ELS(19, 69, 11, 4.8, 26) + P('M50 34C34 34 30 48 31 60C32 76 42 90 50 92C58 90 68 76 69 60C70 48 66 34 50 34Z') + P('M43 88Q50 102 57 88Z') + EL(50, 80, 11, 8, 0, L),
      ELS(19, 69, 6, 2.4, 26, D),
      P('M44 41Q50 33 56 41') + PS('M34 52Q40 48 45 51'),
      ELS(41, 58, 3.6, 2.9, 0, DK) + ELS(46.2, 80, 1.8, 2.6, 0, DK) + P('M42 87Q50 91 58 87', ` fill="none" stroke="${EYE}" stroke-width="1.5" stroke-linecap="round"`)
    ],
    '猴': [
      CIS(19, 52, 12.5) + CI(50, 50, 28.5) + P('M35 29Q38 10 47 22Q52 7 58 22Q63 11 65 30Z') + EL(50, 75, 16, 12.5, 0, L),
      CIS(19, 52, 7.2, D) + P('M28 53C34 39 46 46 50 48C54 46 66 39 72 53C78 70 64 86 50 88C36 86 22 70 28 53Z', L),
      PS('M34 49Q38 45 44 49') + P('M40 78Q50 86 60 78M50 70V74'),
      eyes(55, 10, 3.3) + dots(69, 4, 1.5)
    ],
    '雞': [
      P('M58 36C85 34 95 54 88 72C83 85 66 91 50 89C38 87 30 78 32 68L52 52Z') + CI(37, 27, 8.2, D) + CI(48.5, 20, 9.6, D) + CI(60, 25, 8.2, D)
        + CI(46, 50, 22) + P('M28 45L3 52L28 56Z', L) + P('M28 58L8 60L28 64Z', L) + P('M32 62C26 70 24 85 35 83C43 81 42 70 40 62Z', D),
      EL(53, 57, 5.4, 4.2, 0, ' fill="url(#bhD)" opacity=".55"'),
      P('M28 56L7 59.5') + P('M63 51Q75 53 81 63M58 63Q70 67 75 79M52 75Q60 81 62 87') + P('M33 43Q38 40 43 43') + P('M44 13Q46 19 44.5 24M54 14Q56 19 54 23'),
      eye(39, 46, 3.7) + dots(48, 3.5, 0.9)
    ],
    '狗': [
      PS('M34 30C10 24 2 54 9 76C15 89 30 79 31 64C32 52 36 42 37 36Z') + EL(50, 54, 22, 23) + EL(50, 71, 14.5, 11, 0, L),
      CI(63, 49, 9.5, ' fill="url(#bhD)" stroke="none" opacity=".75"'),
      PS('M26 48Q22 62 25 72') + P('M50 69V75M50 75Q43 81 37 76M50 75Q57 81 63 76'),
      eyes(50, 10, 3.3) + dots(42, 10, 1.9) + EL(50, 64.5, 6.8, 4.6, 0, DK) + CI(52.2, 63, 1.5, ` fill="${HI}" stroke="none"`) + P('M45 77Q50 95 55 77Z', D)
    ],
    '豬': [
      PS('M27 43C20 33 10 30 3 34C6 46 14 55 27 55Z') + EL(50, 57, 30.5, 26) + EL(50, 69, 16.5, 12, 0, L),
      PS('M26 43C20 36 12 35 7 38C10 46 16 51 26 52Z', D) + ELS(28, 65, 5, 4, 0, ' fill="url(#bhD)" stroke="none" opacity=".6"'),
      P('M43 38Q50 35 57 38') + PS('M28 46Q33 42 38 45') + P('M43 82Q50 86 57 82'),
      eyes(52, 17, 3.1) + ELS(44, 69, 3, 4.6, 0, DK)
    ]
  };
  const KEYS = Object.keys(A), PH = [5.4, 6.2, 6.9, 5.8];
  const sil = a => a[0];

  const defs = (k, n) => `<defs>`
    + `<linearGradient id="bhG${k}" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="96"><stop offset="0" stop-color="#FFEFAE"/><stop offset=".38" stop-color="#F2C44E"/><stop offset=".72" stop-color="#D49A27"/><stop offset="1" stop-color="#9A6812"/></linearGradient>`
    + `<linearGradient id="bhD${k}" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="96"><stop offset="0" stop-color="#D9A233"/><stop offset="1" stop-color="#8A5C10"/></linearGradient>`
    + `<linearGradient id="bhL${k}" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="96"><stop offset="0" stop-color="#FFF8D2"/><stop offset="1" stop-color="#F3D27A"/></linearGradient>`
    + `<linearGradient id="bhS${k}" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff" stop-opacity=".9"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>`
    + `<linearGradient id="bhP${k}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8A3426"/><stop offset="1" stop-color="#3C130C"/></linearGradient>`
    + `<radialGradient id="bhO${k}" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#FFD66B" stop-opacity=".95"/><stop offset="1" stop-color="#FFD66B" stop-opacity="0"/></radialGradient>`
    + `<clipPath id="bhC${k}">${sil(A[KEYS[n]])}</clipPath></defs>`;
  // 以 id 後綴區分同頁多個實例（預設用序號；預覽頁可傳 uid）；把 url(#bhX) 補上後綴
  const bind = (s, k) => s.replace(/url\(#bh([GDLSPO])\)/g, `url(#bh$1${k})`);

  // render(生肖名, { pick: 是否可點選, idx: 序號(決定閃光相位), uid: 區分 id, label: 是否帶標題(無障礙) })
  const render = (name, o) => {
    const a = A[name]; if (!a) return '';
    o = o || {};
    const i = Math.abs(Math.floor(Number(o.idx)) || 0) % 4, n = KEYS.indexOf(name);
    const k = String(o.uid != null ? o.uid : 't' + i).replace(/[^A-Za-z0-9_-]/g, '');
    const st = `--bh-t:${PH[i]}s;--bh-d:-${(i * 1.7 + n * .37).toFixed(2)}s`;
    const aria = o.label ? '' : ' aria-hidden="true"', ttl = o.label ? `<title>${name}首</title>` : '';
    const body = bind(`<g fill="url(#bhG)" stroke="${OUT}" stroke-width="2" stroke-linejoin="round">${a[0]}</g>`
      + `<g stroke="none">${a[1]}</g>`
      + `<g fill="none" stroke="${ENG}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${a[2]}</g>`
      + `<g stroke="${OUT}" stroke-width=".9">${a[3]}</g>`, k);
    return `<svg class="bh${o.pick ? ' is-pick' : ''}" viewBox="0 0 100 108"${aria} style="${st}">${ttl}${defs(k, n)}`
      + `<circle class="bh-glow" cx="50" cy="52" r="52" fill="url(#bhO${k})"/>`
      + `<ellipse cx="50" cy="105" rx="42" ry="3.2" fill="#000" opacity=".28"/>`
      + `<path d="M18 92H82L88 103H12Z" fill="url(#bhP${k})" stroke="#E0A92E" stroke-width="1.6" stroke-linejoin="round"/><rect x="10" y="102" width="80" height="4.6" rx="2.3" fill="#E0A92E" stroke="${OUT}" stroke-width=".8"/>`
      + body
      + `<g clip-path="url(#bhC${k})"><ellipse cx="36" cy="30" rx="16" ry="7.5" fill="#fff" opacity=".32" transform="rotate(-30 36 30)"/><g transform="rotate(22 50 50)"><rect class="bh-sheen" x="-20" y="-34" width="14" height="180" fill="url(#bhS${k})" opacity="0"/></g></g>`
      + `<g transform="translate(${i % 2 ? 90 : 10} ${i < 2 ? 14 : 30})"><path class="bh-spark" d="M0-6L1.5-1.5L6 0L1.5 1.5L0 6L-1.5 1.5L-6 0L-1.5-1.5Z" fill="#FFF3C4" stroke="none"/></g></svg>`;
  };

  // 分頁在背景時暫停閃光（與 seat-figure.js 共用同一個 class，重複設定無副作用）
  try {
    const d = typeof document !== 'undefined' ? document : null;
    if (d && d.addEventListener && d.documentElement && d.documentElement.classList) {
      const sync = () => d.documentElement.classList.toggle('gd-bg', !!d.hidden);
      d.addEventListener('visibilitychange', sync); sync();
    }
  } catch (err) { /* 無 DOM 環境（測試）略過 */ }

  GD.BeastHead = { render, names: KEYS.slice() };
})(window.GD);
