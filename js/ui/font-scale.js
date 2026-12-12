/* ============================================================================
 * js/ui/font-scale.js — 使用者可調的文字大小（小／標準／大／特大）。
 * 「標準」維持原本的全站 +1.5px；只調整有自身字級設定的元素，繼承字級的子元素不重複累加。
 * 選擇存在本機 localStorage（不可用時退回標準，不影響功能）。瀏覽器自己的縮放（Ctrl/⌘ +/-）
 * 本來就會等比放大，這裡不會與它衝突。視窗尺寸改變時會重新量測，讓媒體查詢改過的字級不會卡住。
 * 不讀寫任何遊戲資料、不連網。
 * ========================================================================== */
(function (root) {
  'use strict';
  const GD = root.GD = root.GD || {};
  const doc = root.document;
  const KEY = 'gudong_font_level';
  const ATTR = 'data-fs-base';
  const EPSILON = 0.05;
  const LEVELS = [
    { id: 0, label: '小', delta: 0 },
    { id: 1, label: '標準', delta: 1.5 },
    { id: 2, label: '大', delta: 3.5 },
    { id: 3, label: '特大', delta: 6 }
  ];
  let level = 1;
  let seen = new WeakSet();
  try { const v = parseInt(root.localStorage.getItem(KEY), 10); if (v >= 0 && v < LEVELS.length) level = v; } catch (_) { /* storage blocked */ }

  const delta = () => LEVELS[level].delta;
  function apply(node, base) {
    if (delta() === 0) node.style.removeProperty('font-size');
    else node.style.setProperty('font-size', (base + delta()) + 'px', 'important');
  }
  function bumpTree(rootNode) {
    if (!rootNode || rootNode.nodeType !== 1) return;
    const nodes = [rootNode, ...rootNode.querySelectorAll('*')];
    nodes.forEach(node => {
      if (seen.has(node)) return;
      const own = parseFloat(root.getComputedStyle(node).fontSize);
      const parentSize = node.parentElement ? parseFloat(root.getComputedStyle(node.parentElement).fontSize) : 0;
      seen.add(node);
      if (!Number.isFinite(own)) return;
      if (!node.parentElement || Math.abs(own - parentSize) > EPSILON) {
        node.setAttribute(ATTR, String(own));
        apply(node, own);
      }
    });
  }
  function reapplyAll() { doc.querySelectorAll('[' + ATTR + ']').forEach(node => apply(node, parseFloat(node.getAttribute(ATTR)))); }
  function remeasureAll() {
    doc.querySelectorAll('[' + ATTR + ']').forEach(node => { node.style.removeProperty('font-size'); node.removeAttribute(ATTR); });
    seen = new WeakSet();
    bumpTree(doc.body);
  }
  function label() { return LEVELS[level].label; }
  function refreshButtons() {
    doc.querySelectorAll('[data-act="fontscale"]').forEach(btn => {
      btn.textContent = '字·' + label();
      btn.setAttribute('aria-label', '調整文字大小，目前' + label());
      btn.title = '調整文字大小（目前：' + label() + '）';
    });
  }
  function set(next) {
    const n = Math.max(0, Math.min(LEVELS.length - 1, Number(next) | 0));
    if (n === level) return level;
    level = n;
    try { root.localStorage.setItem(KEY, String(level)); } catch (_) { /* optional */ }
    reapplyAll(); refreshButtons();
    return level;
  }
  const cycle = () => set((level + 1) % LEVELS.length);

  function start() {
    bumpTree(doc.body);
    refreshButtons();
    const observer = new MutationObserver(records => records.forEach(record =>
      record.addedNodes.forEach(node => { if (node.nodeType === 1) { bumpTree(node); node.querySelectorAll && refreshButtonsIn(node); } })
    ));
    function refreshButtonsIn(node) { if (node.matches && node.matches('[data-act="fontscale"]') || (node.querySelector && node.querySelector('[data-act="fontscale"]'))) refreshButtons(); }
    observer.observe(doc.body, { childList: true, subtree: true });
    let timer = 0, lastW = root.innerWidth;
    root.addEventListener('resize', () => {
      if (root.innerWidth === lastW) return;           // 只在寬度真的變了才重量，避免手機網址列伸縮造成重工
      lastW = root.innerWidth; root.clearTimeout(timer); timer = root.setTimeout(remeasureAll, 250);
    });
    if (GD.UI && typeof GD.UI.on === 'function') GD.UI.on('fontscale', cycle);
  }
  GD.FontScale = { levels: LEVELS, get level() { return level; }, set, cycle };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})(typeof window !== 'undefined' ? window : globalThis);
