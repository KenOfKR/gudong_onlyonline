/* ============================================================================
 * js/ui/font-scale.js — 全站文字尺寸統一增加 1.5px，不縮放版面與圖示。
 * 只調整有自身字級設定的元素；繼承字級的子元素不重複累加。
 * ========================================================================== */
(function () {
  'use strict';
  const adjusted = new WeakSet();
  const EPSILON = 0.05;
  function bumpTree(rootNode) {
    if (!rootNode || rootNode.nodeType !== 1) return;
    const nodes = [rootNode, ...rootNode.querySelectorAll('*')];
    nodes.forEach(node => {
      if (adjusted.has(node)) return;
      const ownSize = parseFloat(getComputedStyle(node).fontSize);
      const parentSize = node.parentElement ? parseFloat(getComputedStyle(node.parentElement).fontSize) : 0;
      if (!Number.isFinite(ownSize)) return;
      if (!node.parentElement || Math.abs(ownSize - parentSize) > EPSILON) {
        node.style.setProperty('font-size', (ownSize + 1.5) + 'px', 'important');
      }
      adjusted.add(node);
    });
  }
  function start() {
    bumpTree(document.body);
    const observer = new MutationObserver(records => records.forEach(record =>
      record.addedNodes.forEach(node => { if (node.nodeType === 1) bumpTree(node); })
    ));
    observer.observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
