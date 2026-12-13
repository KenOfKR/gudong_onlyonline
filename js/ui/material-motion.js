/* Additive visual motion only. This module does not change game state or input flow. */
(function () {
  'use strict';

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const maxTilt = 8;
  const knownMarks = new Set();
  const voteRevealStages = new Map();
  // 開票動畫保護：從籌碼開始飛到「蓋章動畫結束後再 1 秒」，桌面不換成下一回合的獸首。
  // 最長保護 12 秒，動畫萬一卡住也一定會放行。
  const HOLD_AFTER_MS = 1000, HOLD_MAX_MS = 12000;
  const hold = { key: '', until: 0, maxUntil: 0, timer: 0 };
  function holdBegin(key) { hold.key = key; hold.until = Infinity; hold.maxUntil = Date.now() + HOLD_MAX_MS; window.clearTimeout(hold.timer); hold.timer = window.setTimeout(() => holdRelease(key), HOLD_MAX_MS); }
  function holdEnd(key) {
    if (hold.key !== key) return;
    hold.until = Date.now() + HOLD_AFTER_MS;
    window.clearTimeout(hold.timer);
    hold.timer = window.setTimeout(() => holdRelease(key), HOLD_AFTER_MS);
  }
  function holdRelease(key) {
    if (hold.key !== key) return;
    hold.key = ''; hold.until = 0; window.clearTimeout(hold.timer);
    if (window.GD && window.GD.UI && typeof window.GD.UI.render === 'function') window.GD.UI.render();
  }
  function holdBlocks(newKey) {
    const now = Date.now();
    return !!hold.key && newKey !== hold.key && now < hold.until && now < hold.maxUntil;
  }
  window.GD = window.GD || {};
  window.GD.VoteRevealHold = { blocks: holdBlocks };
  const sealAnimationMs = 1420;
  const markerKey = node => [node.dataset.roundIndex, node.dataset.playerId, node.dataset.chainMarkerRemove].join('|');

  function clearTilt(node) {
    node.style.removeProperty('--tilt-x');
    node.style.removeProperty('--tilt-y');
    node.classList.remove('tilting');
  }

  function tilt(node, event) {
    if (!node.isConnected || !event || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const x = (event.clientX - box.left) / box.width - .5;
    const y = (event.clientY - box.top) / box.height - .5;
    const tiltX = Math.max(-maxTilt, Math.min(maxTilt, -y * maxTilt * 2));
    const tiltY = Math.max(-maxTilt, Math.min(maxTilt, x * maxTilt * 2));
    node.style.setProperty('--tilt-x', `${tiltX.toFixed(2)}deg`);
    node.style.setProperty('--tilt-y', `${tiltY.toFixed(2)}deg`);
    node.classList.add('tilting');
  }

  function interactiveToken(target) {
    return target instanceof Element ? target.closest('.beast') : null;
  }

  function restartStamp(node, duration = 420) {
    node.classList.remove('stamp-hit');
    void node.offsetWidth;
    node.classList.add('stamp-hit');
    window.setTimeout(() => node.classList.remove('stamp-hit'), duration);
  }

  function waitForSealAnimation(node) {
    if (!node) return Promise.resolve();
    return new Promise(resolve => {
      let finished = false;
      const finish = event => {
        if (event && (event.target !== node || event.animationName !== 'seal-impact')) return;
        if (finished) return;
        finished = true;
        clearTimeout(fallback);
        node.removeEventListener('animationend', finish);
        resolve();
      };
      const fallback = window.setTimeout(() => finish(), sealAnimationMs + 180);
      node.addEventListener('animationend', finish);
    });
  }

  function watchTokens() {
    const chains = document.getElementById('chains');
    if (!chains) return;
    const observer = new MutationObserver(records => {
      for (const record of records) {
        for (const added of record.addedNodes) {
          if (!(added instanceof Element)) continue;
          const marks = added.matches('.chain-personal-mark') ? [added] : [...added.querySelectorAll('.chain-personal-mark')];
          for (const mark of marks) {
            const key = markerKey(mark);
            if (knownMarks.has(key)) continue;
            knownMarks.add(key);
            if (!reduceMotion) mark.classList.add('stamp-drop');
          }
        }
      }
    });
    observer.observe(chains, { childList: true, subtree: true });
  }

  function revealGroup(key) {
    return [...document.querySelectorAll('.beasts[data-reveal-key]')]
      .find(group => group.dataset.revealKey === key) || null;
  }

  function activateSeal(group, kind) {
    if (!group) return null;
    const seal = group.querySelector(`.beast[data-seal-kind="${kind}"]`);
    if (!seal) return null;
    if (seal.classList.contains('seal-active')) return seal;
    seal.classList.add('seal-active');
    restartStamp(seal, sealAnimationMs);
    const notify = window.GD && window.GD.TurnNotify;
    if (notify && notify.playStamp) notify.playStamp(kind);
    return seal;
  }

  function restoreSeal(group, kind) {
    if (!group) return;
    const seal = group.querySelector(`.beast[data-seal-kind="${kind}"]`);
    if (seal) seal.classList.add('seal-active');
  }

  function scanVoteReveals() {
    document.querySelectorAll('.beasts[data-reveal-key]').forEach(group => {
      const first = group.querySelector('.beast[data-seal-kind="archive"]');
      const secondKind = group.querySelector('.beast[data-seal-kind="true"], .beast[data-seal-kind="fake"]');
      if (!first || !secondKind) return;
      const key = group.dataset.revealKey;
      const stage = voteRevealStages.get(key) || 0;
      if (stage === 0) {
        voteRevealStages.set(key, 1);
        holdBegin(key);
        revealVoteSeals(key, group);
      } else if (stage === 1) {
        // 籌碼還在飛：整塊重畫後把還沒落下的籌碼再藏起來，章也先不蓋。
        if (window.GD && window.GD.ChipReveal) window.GD.ChipReveal.reapply(key, group);
      } else {
        restoreSeal(group, 'archive');
        if (stage >= 2) restoreSeal(group, secondKind.dataset.sealKind);
      }
    });
  }

  async function revealVoteSeals(key, initialGroup) {
    // Stage 1: every vote chip flies from its seat to its beast and stacks up (skippable).
    // The seals only start after the last chip has landed.
    const chips = window.GD && window.GD.ChipReveal;
    if (chips) { try { await chips.play(key, initialGroup); } catch (_) { /* chips are cosmetic; never block the stamp */ } }
    // Both result seals are one reveal beat: start them in the same frame and
    // keep both visible if the board rerenders while the animations finish.
    voteRevealStages.set(key, 2);
    const group = revealGroup(key) || initialGroup;
    const first = activateSeal(group, 'archive');
    const secondKind = group.querySelector('.beast[data-seal-kind="true"], .beast[data-seal-kind="fake"]')?.dataset.sealKind;
    const second = secondKind ? activateSeal(group, secondKind) : null;
    await Promise.all([first, second].filter(Boolean).map(waitForSealAnimation));

    voteRevealStages.set(key, 3);
    holdEnd(key);
    const split = key.lastIndexOf('-');
    const event = {
      gameId: split < 0 ? key : key.slice(0, split),
      roundNum: split < 0 ? 0 : Number(key.slice(split + 1)),
      completedAt: Date.now()
    };
    if (window.GD && window.GD.bus) window.GD.bus.emit('voteRevealComplete', event);
  }

  function watchVoteReveals() {
    const oval = document.getElementById('oval');
    if (!oval) return;
    const observer = new MutationObserver(scanVoteReveals);
    observer.observe(oval, { childList: true, subtree: true });
    scanVoteReveals();
  }

  function animateRemoval(mark) {
    const key = markerKey(mark);
    knownMarks.delete(key);
    if (reduceMotion) return;
    const rect = mark.getBoundingClientRect();
    const ghost = mark.cloneNode(true);
    ghost.removeAttribute('data-chain-marker-remove');
    ghost.removeAttribute('data-round-index');
    ghost.removeAttribute('data-player-id');
    ghost.classList.remove('stamp-drop');
    ghost.classList.add('stamp-remove');
    Object.assign(ghost.style, {
      position: 'fixed', left: `${rect.left}px`, top: `${rect.top}px`,
      width: `${rect.width}px`, height: `${rect.height}px`, margin: '0',
      zIndex: '200', pointerEvents: 'none'
    });
    document.body.appendChild(ghost);
    ghost.addEventListener('animationend', () => ghost.remove(), { once: true });
  }

  function bind() {
    watchTokens();
    watchVoteReveals();
    if (reduceMotion) return;

    document.addEventListener('pointermove', event => {
      if (event.pointerType === 'touch') return;
      const node = interactiveToken(event.target);
      if (node) tilt(node, event);
    }, { passive: true });

    document.addEventListener('pointerout', event => {
      const node = interactiveToken(event.target);
      if (node && (!event.relatedTarget || !node.contains(event.relatedTarget))) clearTilt(node);
    }, { passive: true });

    document.addEventListener('pointerdown', event => {
      const token = interactiveToken(event.target);
      if (token) {
        tilt(token, event);
      }
      const mark = event.target.closest && event.target.closest('.chain-personal-mark');
      if (mark) restartStamp(mark);
    }, { passive: true, capture: true });

    document.addEventListener('pointerup', event => {
      if (event.pointerType !== 'touch') return;
      const node = interactiveToken(event.target);
      if (node) window.setTimeout(() => clearTilt(node), 140);
    }, { passive: true });

    document.addEventListener('click', event => {
      const mark = event.target.closest && event.target.closest('.chain-personal-mark');
      if (mark) animateRemoval(mark);
    }, true);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind, { once: true });
  else bind();
})();
