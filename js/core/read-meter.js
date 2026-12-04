/* Firestore read meter (diagnostics only; OFF unless enabled).
 * Enable with ?readmeter=1 once, or localStorage gd_readmeter=1. Disable: ?readmeter=0.
 * It counts client-side billable reads by wrapping the compat SDK's DocumentReference.get,
 * Query.get, onSnapshot and Transaction.get. It makes no network calls and never changes results.
 * NOT counted: reads that Security Rules perform with get()/exists() (billed server-side).
 */
(function (root) {
  'use strict';
  const GD = root.GD = root.GD || {};
  const KEY = 'gd_readmeter';
  const counts = Object.create(null);   // category -> { reads, calls }
  let total = 0;
  let installed = false;
  let timer = null;

  function enabled() {
    try {
      const m = /[?&]readmeter=([01])/.exec(root.location && root.location.search || '');
      if (m) { root.localStorage.setItem(KEY, m[1]); return m[1] === '1'; }
      return root.localStorage.getItem(KEY) === '1';
    } catch (_) { return false; }
  }

  function category(path, kind) {
    const p = String(path || '').replace(/^\/+/, '');
    const parts = p.split('/');
    const col = parts[0] || '?';
    let name = col;
    if (col === 'GudongOnlineGame') {
      name = parts.length === 1 ? 'room-collection(lobby)' : parts.length === 2 ? 'room-doc' : 'room/' + (parts[2] || '?');
    } else if (col === 'GudongRoomSecurity') {
      name = parts.length <= 2 ? 'security-root' : 'security/' + (parts[2] === 'generations' ? (parts[4] || '?') : (parts[2] || '?'));
    }
    return kind + ' ' + name;
  }
  function add(cat, n) {
    const c = counts[cat] || (counts[cat] = { reads: 0, calls: 0 });
    c.calls += 1; c.reads += n; total += n;
  }
  function pathOf(target) {
    // DocumentReference.path, or Query's collection path where exposed.
    return (target && (target.path || (target._query && target._query.path && target._query.path.canonicalString && target._query.path.canonicalString()))) || '?';
  }

  function wrapGet(proto, kind, sizeOf) {
    if (!proto || typeof proto.get !== 'function' || proto.get.__meter) return;
    const original = proto.get;
    proto.get = function () {
      const target = this;
      const result = original.apply(this, arguments);
      if (result && typeof result.then === 'function') {
        result.then(snap => add(category(pathOf(target), kind), sizeOf(snap)), () => {});
      }
      return result;
    };
    proto.get.__meter = true;
  }
  const docSize = () => 1;
  const querySize = snap => Math.max(1, snap && typeof snap.size === 'number' ? snap.size : 1);

  function wrapSnapshot(proto, isDoc) {
    if (!proto || typeof proto.onSnapshot !== 'function' || proto.onSnapshot.__meter) return;
    const original = proto.onSnapshot;
    proto.onSnapshot = function () {
      const target = this;
      const args = Array.prototype.slice.call(arguments);
      const idx = args.findIndex(a => typeof a === 'function' || (a && typeof a.next === 'function'));
      if (idx >= 0) {
        const cb = args[idx];
        const fn = typeof cb === 'function' ? cb : cb.next.bind(cb);
        const wrapped = function (snap) {
          try {
            let n = 1;
            if (!isDoc && snap) {
              // First delivery bills every doc; later ones bill the changed docs.
              const changes = typeof snap.docChanges === 'function' ? snap.docChanges().length : 0;
              n = Math.max(1, changes || snap.size || 1);
            }
            add(category(pathOf(target), 'listen'), n);
          } catch (_) { /* never break the listener */ }
          return fn.apply(this, arguments);
        };
        args[idx] = typeof cb === 'function' ? wrapped : Object.assign({}, cb, { next: wrapped });
      }
      return original.apply(this, args);
    };
    proto.onSnapshot.__meter = true;
  }

  function wrapTx(proto) {
    if (!proto || typeof proto.get !== 'function' || proto.get.__meter) return;
    const original = proto.get;
    proto.get = function (ref) {
      const result = original.apply(this, arguments);
      if (result && typeof result.then === 'function') {
        const p = pathOf(ref);
        result.then(() => add(category(p, 'tx.get'), 1), () => {});
      }
      return result;
    };
    proto.get.__meter = true;
  }

  function install(fs) {
    if (installed) return true;
    const ns = fs || (root.firebase && root.firebase.firestore);
    if (!ns) return false;
    wrapGet(ns.DocumentReference && ns.DocumentReference.prototype, 'get', docSize);
    wrapGet(ns.Query && ns.Query.prototype, 'query.get', querySize);
    wrapSnapshot(ns.DocumentReference && ns.DocumentReference.prototype, true);
    wrapSnapshot(ns.Query && ns.Query.prototype, false);
    wrapTx(ns.Transaction && ns.Transaction.prototype);
    installed = true;
    return true;
  }

  function report(log) {
    const rows = Object.keys(counts).sort((a, b) => counts[b].reads - counts[a].reads)
      .map(k => ({ category: k, reads: counts[k].reads, calls: counts[k].calls }));
    const out = { totalClientReads: total, rows, note: 'Excludes rule-internal get()/exists() reads.' };
    if (log !== false && root.console) {
      console.info('[read-meter] total client reads this page load:', total);
      if (console.table) console.table(rows);
    }
    return out;
  }
  function reset() { Object.keys(counts).forEach(k => delete counts[k]); total = 0; }

  GD.readMeter = { enabled, install, report, reset, _counts: counts };

  if (enabled()) {
    if (!install()) {
      // The SDK scripts load before this file; retry once the page is ready as a fallback.
      if (root.document && root.document.addEventListener) {
        root.document.addEventListener('DOMContentLoaded', () => install());
      }
    }
    timer = root.setInterval ? root.setInterval(() => { if (total) report(); }, 60000) : null;
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = GD.readMeter;
})(typeof window !== 'undefined' ? window : global);
