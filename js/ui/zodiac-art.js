/* Decorative zodiac PNGs only; vote names and game data remain untouched. */
(function () {
  'use strict';

  const FILES = {
    '鼠': 'rat.png', '牛': 'ox.png', '虎': 'tiger.png', '兔': 'rabbit.png',
    '龍': 'dragon.png', '蛇': 'snake.png', '馬': 'horse.png', '羊': 'ram.png',
    '猴': 'monkey.png', '雞': 'rooster.png', '狗': 'dog.png', '豬': 'boar.png'
  };

  function labelFor(node) {
    if (node.classList.contains('beast') || node.matches('button[data-act="inspect"]')) {
      return node.dataset.arg || node.querySelector('.zodiac-name, b')?.textContent.trim() || '';
    }
    const ballot = node.querySelector('[data-act="ballot"]');
    if (ballot) return (ballot.dataset.arg || '').split('|')[0];
    const label = node.querySelector('.zodiac-name, .row > b.lg, b');
    return label ? label.textContent.trim().replace(/^[【\[]|[】\]]$/g, '') : '';
  }

  function decorate(node) {
    if (!(node instanceof Element) || node.querySelector('.zodiac-art-frame')) return;
    if (!node.matches('.beast, .vote-row, button[data-act="inspect"], .panel.sm.center')) return;
    if (node.matches('.panel.sm.center') && !node.querySelector('[data-act="ballot"]')) return;
    const ballot = node.querySelector('[data-act="ballot"]');
    const name = labelFor(node);
    const file = FILES[name];
    if (!file) return;

    const frame = document.createElement('span');
    frame.className = 'zodiac-art-frame';
    frame.setAttribute('aria-hidden', 'true');
    const image = document.createElement('img');
    image.className = 'zodiac-art';
    image.alt = '';
    image.decoding = 'async';
    image.loading = 'lazy';
    const src = `assets/zodiac/${file}`;
    frame.style.setProperty('--zodiac-mask', `url("${src}")`);
    image.addEventListener('load', () => {
      node.classList.add('has-zodiac-art');
    }, { once: true });
    image.addEventListener('error', () => {
      frame.remove();
      node.classList.remove('has-zodiac-art');
    }, { once: true });
    image.src = src;
    frame.appendChild(image);

    const label = node.querySelector('.zodiac-name, .row > b.lg, b');
    if (label) label.classList.add('zodiac-name');
    if (ballot) node.classList.add('zodiac-ballot');
    node.insertBefore(frame, node.firstChild);
  }

  function scan(root) {
    if (!(root instanceof Element)) return;
    decorate(root);
    root.querySelectorAll('.beast, .vote-row, button[data-act="inspect"], .panel.sm.center').forEach(decorate);
  }

  function start() {
    const board = document.getElementById('board');
    if (!board) return;
    scan(board);
    const observer = new MutationObserver(records => {
      for (const record of records) record.addedNodes.forEach(scan);
    });
    observer.observe(board, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
