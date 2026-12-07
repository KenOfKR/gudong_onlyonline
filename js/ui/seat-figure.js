/* ui/seat-figure.js — 座位人物（純展示，無網路、無輪詢）
 * 動物由座位編號決定、配色由玩家顏色決定；只吃公開布林；不讀身分、票內容、鑑定結果。 */
(function (GD) {
  'use strict';
  const INK = '#2B2420';
  const A = [['兔', '#F4EDE4'], ['蛙', '#9CCB86'], ['熊貓', '#F6F3EE'], ['梟', '#C9A27A'],
    ['蝟', '#B58E6B'], ['狐', '#E88F4F'], ['狼', '#A9B0B8'], ['企鵝', '#3A4550']];
  // 每種動物：[頭後（耳／刺）, 頭前（口鼻／斑紋）]
  const S = [
    f => [`<ellipse cx="25" cy="12" rx="4.2" ry="11" fill="${f}"/><ellipse cx="39" cy="12" rx="4.2" ry="11" fill="${f}"/><ellipse cx="25" cy="13" rx="1.8" ry="7" fill="#F2B8B5"/><ellipse cx="39" cy="13" rx="1.8" ry="7" fill="#F2B8B5"/>`, `<ellipse cx="32" cy="35" rx="2" ry="1.5" fill="#E7A3A0"/>`],
    f => [`<circle cx="23" cy="19" r="5.5" fill="${f}"/><circle cx="41" cy="19" r="5.5" fill="${f}"/>`, ''],
    f => [`<circle cx="19" cy="19" r="5.5" fill="${INK}"/><circle cx="45" cy="19" r="5.5" fill="${INK}"/>`, `<ellipse cx="26" cy="29" rx="4" ry="5" fill="${INK}"/><ellipse cx="38" cy="29" rx="4" ry="5" fill="${INK}"/><ellipse cx="32" cy="35" rx="2.2" ry="1.6" fill="${INK}"/>`],
    f => [`<path d="M18 22 L20 8 L30 16Z" fill="${f}"/><path d="M46 22 L44 8 L34 16Z" fill="${f}"/>`, `<circle cx="26" cy="29" r="5.2" fill="#FFF8E7"/><circle cx="38" cy="29" r="5.2" fill="#FFF8E7"/><path d="M29.5 34 L32 38 L34.5 34Z" fill="#E8A030"/>`],
    f => [`<path d="M17 31 L15 21 L21 23 L22 12 L28 18 L32 9 L36 18 L42 12 L43 23 L49 21 L47 31Z" fill="#6B4E3A"/>`, `<ellipse cx="32" cy="34" rx="8" ry="6" fill="#F3DFC8"/><circle cx="32" cy="33" r="1.8" fill="${INK}"/>`],
    f => [`<path d="M18 23 L19 7 L30 16Z" fill="${f}"/><path d="M46 23 L45 7 L34 16Z" fill="${f}"/>`, `<path d="M19 33 Q32 32 45 33 Q40 44 32 44 Q24 44 19 33Z" fill="#FFF3E6"/><circle cx="32" cy="35" r="1.8" fill="${INK}"/>`],
    f => [`<path d="M18 24 L17 8 L29 17Z" fill="${f}"/><path d="M46 24 L47 8 L35 17Z" fill="${f}"/>`, `<path d="M24 34 Q32 32 40 34 Q38 44 32 44 Q26 44 24 34Z" fill="#D5DADF"/><ellipse cx="32" cy="34.5" rx="2.4" ry="1.7" fill="${INK}"/>`],
    f => ['', `<ellipse cx="32" cy="34" rx="10" ry="9" fill="#F5F2EC"/><path d="M29 33 L32 37 L35 33Z" fill="#E8932F"/>`]
  ];
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let uid = 0;
  const mix = (h, t, k) => { h = String(h).replace('#', ''); if (h.length === 3) h = h.replace(/./g, '$&$&'); const c = [0, 2, 4].map(j => parseInt(h.substr(j, 2), 16)), q = parseInt(t.substr(1, 2), 16); return c.some(isNaN) ? '#' + h : '#' + c.map(v => Math.round(v + (q - v) * k).toString(16).padStart(2, '0')).join(''); };
  const seatOf = n => { n = Number(n); return Number.isFinite(n) ? ((Math.floor(n) % 8) + 8) % 8 : 0; };

  // o：{ detail（lite 全景／full 特寫）, seat, color, name, me, turn, speak, think, done, called, pass, away, bot, empty }（全為公開事實）
  function render(o) {
    o = o || {};
    const i = seatOf(o.seat), [, fur] = A[i];
    if (o.empty) {
      return `<svg class="fg is-empty" viewBox="0 0 64 68" aria-hidden="true"><circle cx="32" cy="32" r="14" fill="none"/><path d="M17 63 Q17 47 32 47 Q47 47 47 63" fill="none"/></svg>`;
    }
    const col = /^#[0-9a-f]{3,8}$/i.test(o.color || '') ? o.color : '#C98B5A';
    const [back, front] = S[i](fur);
    const g = o.detail === 'full', u = ++uid, bf = g ? `url(#fgB${u})` : col, hf = g ? `url(#fgF${u})` : fur;
    const defs = g ? `<defs><radialGradient id="fgF${u}" cx=".38" cy=".3" r=".8"><stop offset="0" stop-color="${mix(fur, '#ffffff', .45)}"/><stop offset=".6" stop-color="${fur}"/><stop offset="1" stop-color="${mix(fur, '#000000', .22)}"/></radialGradient><linearGradient id="fgB${u}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${mix(col, '#ffffff', .28)}"/><stop offset="1" stop-color="${mix(col, '#000000', .25)}"/></linearGradient><linearGradient id="fgW${u}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#D4A674"/><stop offset="1" stop-color="#9B6B3F"/></linearGradient></defs>` : '';
    const hl = g ? `<ellipse cx="26" cy="21" rx="6" ry="3.2" fill="#fff" opacity=".35"/><ellipse cx="22" cy="35" rx="3" ry="2" fill="#E8836B" opacity=".35"/><ellipse cx="42" cy="35" rx="3" ry="2" fill="#E8836B" opacity=".35"/>` : '';
    const edge = `<path class="fg-edge" d="M0 118 Q60 106 120 118 L120 140 L0 140Z" fill="${g ? `url(#fgW${u})` : '#B98757'}"/><path class="fg-rim" d="M0 118 Q60 106 120 118" fill="none"/>`;
    const cls = ['fg', o.turn && 'is-turn', o.speak && 'is-speak', o.think && 'is-think', o.done && 'is-done',
      o.called && 'is-called', o.pass && 'is-pass', o.away && 'is-away', o.bot && 'is-bot', o.me && 'is-me'].filter(Boolean).join(' ');
    const arm = (x, side) => `<g class="fg-arm ${side}"><rect x="${x}" y="48" width="7" height="13" rx="3.5" fill="${bf}"/><circle cx="${x + 3.5}" cy="62" r="3.4" fill="${fur}"/></g>`;
    return `<svg class="${cls}${g ? ' full' : ''}" viewBox="0 0 120 140"><title>座位${i + 1} ${esc(o.name)}（${A[i][0]}）</title>${defs}<g class="fg-root" transform="translate(60 56) scale(1.75) translate(-32 -30)">` +
      `<ellipse class="fg-spot" cx="32" cy="64" rx="27" ry="5"/>` +
      `<g class="fg-fig"><g class="fg-body"><path d="M17 63 Q17 45 32 45 Q47 45 47 63Z" fill="${bf}"/>${arm(11, 'l')}${arm(46, 'r')}</g>` +
      `<g class="fg-head">${back}<circle cx="32" cy="30" r="15" fill="${hf}"/>${front}${hl}` +
      `<circle class="fg-eye" cx="26" cy="29" r="2"/><circle class="fg-eye" cx="38" cy="29" r="2"/>` +
      `<circle class="fg-hl" cx="26.7" cy="28.3" r=".7"/><circle class="fg-hl" cx="38.7" cy="28.3" r=".7"/>` +
      `<ellipse class="fg-mouth" cx="32" cy="40.5" rx="2.3" ry="1"/></g></g>` +
      `<g class="fg-think"><circle cx="24" cy="3" r="2"/><circle cx="32" cy="3" r="2"/><circle cx="40" cy="3" r="2"/></g>` +
      `<g class="fg-bub"><rect x="40" y="2" width="22" height="14" rx="6"/><path d="M43 15 L41 21 L49 15Z"/><circle class="fg-bd" cx="46" cy="9" r="1.7"/><circle class="fg-bd" cx="51" cy="9" r="1.7"/><circle class="fg-bd" cx="56" cy="9" r="1.7"/></g>` +
      `<g class="fg-stamp"><circle cx="53" cy="56" r="7"/><path class="fg-ck" d="M49.5 56.2 L52.2 59 L57 53.4"/></g>` +
      `<g class="fg-bot"><rect x="1" y="50" width="12" height="10" rx="2.5"/><circle class="fg-hl" cx="5" cy="54" r="1.2"/><circle class="fg-hl" cx="9" cy="54" r="1.2"/><rect x="6.3" y="46.5" width="1.4" height="3.5"/></g></g>${edge}</svg>`;
  }

  // 分頁在背景時暫停動畫（只切換 class；不輪詢、不連網）
  try {
    const d = typeof document !== 'undefined' ? document : null;
    if (d && d.documentElement && d.addEventListener) {
      const sync = () => d.documentElement.classList.toggle('gd-bg', !!d.hidden);
      d.addEventListener('visibilitychange', sync); sync();
    }
  } catch (e) { /* 純展示：失敗即略過 */ }

  GD.SeatFigure = { render, animal: i => A[seatOf(i)][0] };
})(window.GD);
