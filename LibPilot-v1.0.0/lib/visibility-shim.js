/**
 * LibPilot — background-rendering compatibility shim (MAIN world, document_start).
 *
 * Figma stops rendering parts of its editor (the left rail with "Assets" /
 * "Review library updates") when the page is hidden (background tab, occluded
 * or minimized window), and browsers throttle DOM timers and pause
 * requestAnimationFrame / requestIdleCallback in hidden pages (timers drop to
 * about once per second, and to about once a minute after 5 minutes hidden).
 * LibPilot registers this script only while a run is active (see
 * installVisibilityShim / clearVisibilityShim in dashboard.js), so the Figma
 * work tab keeps working when the user switches windows or minimizes the
 * browser.
 *
 * It only changes what the page's own JavaScript observes (this is the MAIN
 * world; the extension's isolated world still sees the real document state):
 *  - document.visibilityState / document.hidden / document.hasFocus() report
 *    a visible, focused page;
 *  - visibilitychange / freeze / resume events are swallowed before page
 *    listeners see them;
 *  - while the page is really hidden, setTimeout / setInterval /
 *    requestAnimationFrame / requestIdleCallback are backed by a tiny Web
 *    Worker: worker timers are not throttled by tab visibility, so Figma keeps
 *    rendering and applying/saving Library updates at foreground speed.
 *    When the page is visible (or if a Worker cannot be created) every call
 *    goes straight to the native function, so normal browsing is untouched.
 */
(() => {
  try {
    if (window.__libpilotVisibilityShim) return;
    window.__libpilotVisibilityShim = true;

    const docProto = Document.prototype;
    const realHiddenDesc = Object.getOwnPropertyDescriptor(docProto, 'hidden');
    const isRealHidden = () => {
      try {
        return !!(realHiddenDesc && realHiddenDesc.get && realHiddenDesc.get.call(document));
      } catch {
        return false;
      }
    };

    try {
      Object.defineProperty(docProto, 'visibilityState', { configurable: true, get: () => 'visible' });
    } catch {
      /* ignore */
    }
    try {
      Object.defineProperty(docProto, 'hidden', { configurable: true, get: () => false });
    } catch {
      /* ignore */
    }
    try {
      Document.prototype.hasFocus = function hasFocus() {
        return true;
      };
    } catch {
      /* ignore */
    }

    // Hidden → visible transitions would notify Figma's own page code that the
    // tab went away; keep those events from reaching page listeners.
    const swallow = (event) => {
      try {
        event.stopImmediatePropagation();
      } catch {
        /* ignore */
      }
    };
    try {
      window.addEventListener('visibilitychange', swallow, true);
      document.addEventListener('visibilitychange', swallow, true);
      document.addEventListener('freeze', swallow, true);
      document.addEventListener('resume', swallow, true);
    } catch {
      /* ignore */
    }

    // ── Unthrottled timers for the hidden state (Web Worker backed) ────────
    const nativeSetTimeout = window.setTimeout.bind(window);
    const nativeClearTimeout = window.clearTimeout.bind(window);
    const nativeSetInterval = window.setInterval.bind(window);
    const nativeClearInterval = window.clearInterval.bind(window);
    const nativeRaf = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : null;
    const nativeCaf = window.cancelAnimationFrame ? window.cancelAnimationFrame.bind(window) : null;
    const nativeRic = window.requestIdleCallback ? window.requestIdleCallback.bind(window) : null;
    const nativeCic = window.cancelIdleCallback ? window.cancelIdleCallback.bind(window) : null;

    // Worker timers run on the worker thread and are not subject to the
    // hidden-tab timer throttling that clamps page timers to ~1 Hz.
    const WORKER_SRC =
      'var t=new Map();' +
      'onmessage=function(e){var d=e.data;if(!d)return;' +
      'if(d.cmd==="set"){var id=d.id;' +
      'if(d.interval){t.set(id,setInterval(function(){postMessage(id);},d.delay));}' +
      'else{t.set(id,setTimeout(function(){t.delete(id);postMessage(id);},d.delay));}}' +
      'else if(d.cmd==="clear"){var h=t.get(d.id);if(h!==undefined){clearTimeout(h);clearInterval(h);t.delete(d.id);}}' +
      '};';
    let worker = null;
    let workerBroken = false;
    const virtual = new Map(); // id -> { cb, args, interval, delay }
    let nextId = 0x40000000; // far above native DOMTimer ids (which start at 1)

    const ensureWorker = () => {
      if (worker || workerBroken) return worker;
      try {
        const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
        worker = new Worker(url);
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* ignore */
        }
        worker.onmessage = (e) => fire(Number(e.data));
        worker.onerror = () => {
          // Worker died unexpectedly: fall back to native (throttled) timers
          // for whatever is still pending, then stay on native timers.
          workerBroken = true;
          worker = null;
          for (const [id, item] of Array.from(virtual.entries())) {
            virtual.delete(id);
            if (item.interval) {
              const rid = nextId++;
              virtual.set(rid, item);
              nativeSetInterval(() => fire(rid), Math.max(4, item.delay || 0));
            } else {
              nativeSetTimeout(() => fire(id, item), item.delay);
            }
          }
        };
      } catch {
        workerBroken = true;
        worker = null;
      }
      return worker;
    };

    const fire = (id, displaced) => {
      const item = displaced || virtual.get(id);
      if (!item) return;
      if (!displaced && !item.interval) virtual.delete(id);
      const cb = item.cb;
      const args = item.args;
      try {
        if (typeof cb === 'function') cb.apply(window, args);
        else if (cb != null) (0, eval)(String(cb));
      } catch (err) {
        // Report the error like a native timer callback would (uncaught,
        // without breaking the scheduler).
        nativeSetTimeout(() => {
          throw err;
        }, 0);
      }
    };

    const armVirtual = (cb, delay, args, interval) => {
      const w = ensureWorker();
      if (!w) return null;
      const id = nextId++;
      virtual.set(id, { cb, args, interval, delay });
      try {
        w.postMessage({ cmd: 'set', id, delay, interval });
      } catch {
        virtual.delete(id);
        return null;
      }
      return id;
    };

    const disarmVirtual = (id) => {
      const n = Number(id);
      if (!virtual.has(n)) return false;
      virtual.delete(n);
      try {
        if (worker) worker.postMessage({ cmd: 'clear', id: n });
      } catch {
        /* ignore */
      }
      return true;
    };

    try {
      window.setTimeout = function setTimeout(cb, delay, ...args) {
        if (typeof cb !== 'function') return nativeSetTimeout(cb, delay, ...args);
        const ms = Math.max(0, Number(delay) || 0);
        if (isRealHidden()) {
          const id = armVirtual(cb, ms, args, false);
          if (id != null) return id;
        }
        return nativeSetTimeout(cb, ms, ...args);
      };
      window.setInterval = function setInterval(cb, delay, ...args) {
        if (typeof cb !== 'function') return nativeSetInterval(cb, delay, ...args);
        const ms = Math.max(0, Number(delay) || 0);
        if (isRealHidden()) {
          const id = armVirtual(cb, ms, args, true);
          if (id != null) return id;
        }
        return nativeSetInterval(cb, ms, ...args);
      };
      window.clearTimeout = function clearTimeout(id) {
        if (disarmVirtual(id)) return;
        return nativeClearTimeout(id);
      };
      window.clearInterval = function clearInterval(id) {
        if (disarmVirtual(id)) return;
        return nativeClearInterval(id);
      };

      window.requestAnimationFrame = function requestAnimationFrame(cb) {
        if (typeof cb !== 'function') return 0;
        if (isRealHidden()) {
          const id = armVirtual(() => cb(performance.now()), 16, [], false);
          if (id != null) return id;
        }
        if (nativeRaf) return nativeRaf(cb);
        return armVirtual(() => cb(performance.now()), 16, [], false) || 0;
      };
      window.cancelAnimationFrame = function cancelAnimationFrame(id) {
        if (disarmVirtual(id)) return;
        try {
          if (nativeCaf) nativeCaf(id);
        } catch {
          /* ignore */
        }
      };

      window.requestIdleCallback = function requestIdleCallback(cb, opts) {
        if (typeof cb !== 'function') return 0;
        if (!isRealHidden() && nativeRic) return nativeRic(cb, opts);
        const withDeadline = () => {
          const start = Date.now();
          const timeout = opts && typeof opts.timeout === 'number' ? opts.timeout : null;
          cb({
            didTimeout: !!(timeout != null && Date.now() - start >= timeout),
            timeRemaining: () => Math.max(0, 50 - (Date.now() - start)),
          });
        };
        const id = armVirtual(withDeadline, 16, [], false);
        if (id != null) return id;
        if (nativeRic) return nativeRic(cb, opts);
        return 0;
      };
      window.cancelIdleCallback = function cancelIdleCallback(id) {
        if (disarmVirtual(id)) return;
        try {
          if (nativeCic) nativeCic(id);
        } catch {
          /* ignore */
        }
      };
    } catch {
      /* ignore */
    }
  } catch {
    /* ignore */
  }
})();
