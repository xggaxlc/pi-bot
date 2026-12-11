// MAIN world（页面真实 JS 环境）：被动统计 fetch / XMLHttpRequest 的在飞请求，给 browser_wait(networkIdle) 用。
// 为什么在页面里数：MV3 的 service worker 会休眠，事件可能在它睡着时错过；页面里的计数与页面同生命周期，
// 只要脚本在 document_start 装好，之后发起的请求（含工具调用前就发出的慢接口）都能被算进去。
// 只被动计数：不改请求参数、不改返回值、不改 Promise 语义；读取方是 SW 的 executeScript(world:'MAIN')。
(function () {
  'use strict';
  if (window.__pibextNetInstalled) return;
  window.__pibextNetInstalled = true;

  const MAX_PENDING = 20;
  const slots = new Map();
  let seq = 0;
  const state = {
    inflight: 0,
    pending: [],
    started: 0,
    finished: 0,
    failed: 0,
    lastStartAt: 0,
    lastEndAt: 0,
    patchedAt: Date.now(),
    patchError: '',
  };
  window.__pibextNet = state;

  function syncPending() {
    const list = [];
    slots.forEach((item) => {
      if (list.length < MAX_PENDING) list.push({ url: item.url, method: item.method, startedAt: item.startedAt });
    });
    state.pending = list;
    state.inflight = slots.size;
  }

  function begin(url, method) {
    seq += 1;
    const id = seq;
    slots.set(id, {
      url: String(url || '').slice(0, 300),
      method: String(method || 'GET').toUpperCase().slice(0, 10),
      startedAt: Date.now(),
    });
    state.started += 1;
    state.lastStartAt = Date.now();
    syncPending();
    return id;
  }

  function end(id, ok) {
    if (!slots.delete(id)) return;
    if (ok) state.finished += 1;
    else state.failed += 1;
    state.lastEndAt = Date.now();
    syncPending();
  }

  try {
    const originalFetch = window.fetch;
    if (typeof originalFetch === 'function') {
      window.fetch = function pibextTrackedFetch(input, init) {
        const url = typeof input === 'string' ? input : input && input.url ? input.url : '';
        const method = (init && init.method) || (input && input.method) || 'GET';
        const id = begin(url, method);
        let promise;
        try {
          promise = originalFetch.apply(this, arguments);
        } catch (err) {
          end(id, false);
          throw err;
        }
        if (promise && typeof promise.then === 'function') {
          // 两个分支都吞掉返回值：不制造未处理的 rejection。
          promise.then(
            () => end(id, true),
            () => end(id, false),
          );
        } else {
          end(id, true);
        }
        return promise;
      };
    }
  } catch (e) {
    state.patchError += 'fetch:' + (e && e.message ? e.message : String(e)) + ' ';
  }

  try {
    const XHR = window.XMLHttpRequest;
    if (XHR && XHR.prototype && typeof XHR.prototype.send === 'function') {
      const originalOpen = XHR.prototype.open;
      const originalSend = XHR.prototype.send;
      XHR.prototype.open = function pibextTrackedOpen(method, url) {
        try {
          this.__pibextNetMeta = { method: String(method || 'GET'), url: String(url || '') };
        } catch (e) {
          // ignore
        }
        return originalOpen.apply(this, arguments);
      };
      XHR.prototype.send = function pibextTrackedSend() {
        const xhr = this;
        const meta = xhr.__pibextNetMeta || { method: 'GET', url: '' };
        const id = begin(meta.url, meta.method);
        let done = false;
        const finish = (ok) => {
          if (done) return;
          done = true;
          end(id, ok);
        };
        try {
          xhr.addEventListener('loadend', () => finish(true));
        } catch (e) {
          // ignore
        }
        try {
          return originalSend.apply(xhr, arguments);
        } catch (err) {
          finish(false);
          throw err;
        }
      };
    }
  } catch (e) {
    state.patchError += 'xhr:' + (e && e.message ? e.message : String(e)) + ' ';
  }
})();
