/* Decorative zodiac PNGs only; vote names and game data remain untouched. */
(function () {
  'use strict';

  const FILES = {
    '鼠': 'rat.png', '牛': 'ox.png', '虎': 'tiger.png', '兔': 'rabbit.png',
    '龍': 'dragon.png', '蛇': 'snake.png', '馬': 'horse.png', '羊': 'ram.png',
    '猴': 'monkey.png', '雞': 'rooster.png', '狗': 'dog.png', '豬': 'boar.png'
  };

  function labelFor(node) {
    return node.dataset.arg || node.querySelector('.zodiac-name, b')?.textContent.trim() || '';
  }

  function decorate(node) {
    if (!(node instanceof Element) || node.querySelector('.zodiac-art-frame')) return;
    if (!node.matches('.beast')) return;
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
    node.insertBefore(frame, node.firstChild);
  }

  function scan(root) {
    if (!(root instanceof Element)) return;
    decorate(root);
    root.querySelectorAll('.beast').forEach(decorate);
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
