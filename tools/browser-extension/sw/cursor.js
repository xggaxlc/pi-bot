// // 光标动画：页面绘制函数（箭头/圆环/高亮）+ SW 侧驱动（移动、收尾清理、开关读取）。
// 依赖（调用时）：runtime 的 runInPage、task 的 sleepCancellable/throwIfCancelled、state 的 lastCursorPos。

function pibextCursorMovePage(arg) {
  // 自包含：虚拟光标的创建与移动在本函数内完成（注入页面后没有外层作用域）。
  const pts = (arg && arg.points) || [];
  if (!pts.length) return { moved: false };
  let box = document.getElementById('pibot-cursor');
  if (!box) {
    box = document.createElement('div');
    box.id = 'pibot-cursor';
    box.innerHTML =
      '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4 2 L20 12 L11.2 13.2 L8 22 Z" fill="#047857" stroke="#ffffff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    box.style.cssText =
      'position:fixed;z-index:2147483647;pointer-events:none;width:22px;height:22px;left:0;top:0;will-change:transform;';
    document.documentElement.appendChild(box);
  }
  if (window.__pibotCursorTimer) clearInterval(window.__pibotCursorTimer);
  const startedAt = performance.now();
  function step() {
    const elapsed = performance.now() - startedAt;
    let pt = pts[pts.length - 1];
    for (let i = 0; i < pts.length; i += 1) {
      if (pts[i].atMs >= elapsed) {
        pt = pts[i];
        break;
      }
    }
    box.style.transform = 'translate(' + (pt.x - 3) + 'px,' + (pt.y - 2) + 'px)';
    if (elapsed >= pts[pts.length - 1].atMs) clearInterval(window.__pibotCursorTimer);
  }
  step();
  window.__pibotCursorTimer = setInterval(step, 16);
  return { moved: true, points: pts.length };
}

function pibextCursorFxPage(arg) {
  // 自包含：目标高亮环的创建与淡出在本函数内完成，淡出后自删，不留残留节点。
  const x = arg && typeof arg.x === 'number' ? arg.x : 0;
  const y = arg && typeof arg.y === 'number' ? arg.y : 0;
  const old = document.getElementById('pibot-cursor-ring');
  if (old) old.remove();
  const ring = document.createElement('div');
  ring.id = 'pibot-cursor-ring';
  ring.style.cssText =
    'position:fixed;z-index:2147483646;pointer-events:none;width:38px;height:38px;left:0;top:0;box-sizing:border-box;border:2px solid #047857;border-radius:9999px;opacity:0.95;transform:translate(' +
    (x - 19) +
    'px,' +
    (y - 19) +
    'px) scale(1.25);transition:transform 650ms cubic-bezier(0.16,1,0.3,1),opacity 650ms cubic-bezier(0.4,0,1,1);';
  document.documentElement.appendChild(ring);
  requestAnimationFrame(() => {
    ring.style.transform = 'translate(' + (x - 19) + 'px,' + (y - 19) + 'px) scale(1)';
    ring.style.opacity = '0';
  });
  setTimeout(() => {
    if (ring.parentNode) ring.remove();
  }, 750);
  return { highlighted: true };
}

function pibextCursorCleanupPage(arg) {
  // 自包含：清掉虚拟光标与高亮环、停掉移动计时器；重复调用安全。
  const mode = (arg && arg.mode) || 'all';
  if (window.__pibotCursorTimer) {
    clearInterval(window.__pibotCursorTimer);
    window.__pibotCursorTimer = null;
  }
  if (mode === 'all' || mode === 'cursor') {
    const box = document.getElementById('pibot-cursor');
    if (box) box.remove();
  }
  if (mode === 'all' || mode === 'ring') {
    const ring = document.getElementById('pibot-cursor-ring');
    if (ring) ring.remove();
  }
  return { cleaned: true };
}

// ------------------------------------------------------------------ task state / stop

async function cursorFxEnabled() {
  try {
    const s = await chrome.storage.local.get(LOCAL_CURSOR_FX_KEY);
    return s[LOCAL_CURSOR_FX_KEY] !== false;
  } catch {
    return true;
  }
}

async function moveCursorFx(tabId, frameId, loc) {
  if (!loc || typeof loc.x !== 'number' || typeof loc.y !== 'number') return;
  if (!(await cursorFxEnabled())) return;
  throwIfCancelled(currentTask);
  const key = `${tabId}:${typeof frameId === 'number' ? frameId : 0}`;
  const vw = loc.viewport && typeof loc.viewport.width === 'number' ? loc.viewport.width : 800;
  const vh = loc.viewport && typeof loc.viewport.height === 'number' ? loc.viewport.height : 600;
  const from = lastCursorPos.get(key) || { x: vw / 2, y: vh / 2 };
  const plan = BrowserExtMotion.planCursorPath(from, { x: loc.x, y: loc.y });
  lastCursorPos.set(key, { x: loc.x, y: loc.y });
  if (plan.totalMs <= 0) return;
  let moved = false;
  try {
    await runInPage(tabId, pibextCursorMovePage, { points: plan.points }, frameId);
    moved = true;
  } catch {
    moved = false;
  }
  if (moved) await sleepCancellable(plan.totalMs);
}

async function highlightFx(tabId, frameId, loc) {
  if (!loc || typeof loc.x !== 'number' || typeof loc.y !== 'number') return;
  if (!(await cursorFxEnabled())) return;
  try {
    await runInPage(tabId, pibextCursorFxPage, { x: loc.x, y: loc.y }, frameId);
  } catch {
    return;
  }
  setTimeout(() => {
    runInPage(tabId, pibextCursorCleanupPage, { mode: 'all' }, frameId).catch(() => {});
  }, 950);
}
