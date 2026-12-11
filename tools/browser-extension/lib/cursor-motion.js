// 虚拟光标运动规划（纯函数，无 DOM / chrome.* 依赖）：由起点、终点算弧线路径点列与总时长。
// service worker 执行 click/fill 前用它驱动页面动画层；node 单测用 vm 直跑本文件断言（同 logic.js 口径）
// 参数量级参考主流实现：Fitts 式时长 + 弧线偏移，全部收口为常量便于单测锁定。
(function (global) {
  'use strict';

  const CURSOR_MOTION_PARAMS = {
    baseMs: 80,
    perBitMs: 70,
    minMs: 140,
    maxMs: 380,
    arc: 0.1,
    steps: 16,
    leanDeg: 9,
  };

  function num(v, fallback) {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  }

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  // smootherstep：两端速度为 0 的平滑进度。
  function easeSmootherstep(t) {
    const x = clamp(t, 0, 1);
    return x * x * x * (x * (x * 6 - 15) + 10);
  }

  function planCursorPath(from, to) {
    const fx = num(from && from.x, 0);
    const fy = num(from && from.y, 0);
    const tx = num(to && to.x, fx);
    const ty = num(to && to.y, fy);
    const dx = tx - fx;
    const dy = ty - fy;
    const distance = Math.hypot(dx, dy);
    const p = CURSOR_MOTION_PARAMS;
    if (distance < 0.5) {
      return { points: [{ x: tx, y: ty, atMs: 0 }], totalMs: 0, durationMs: 0, distance, steps: 0 };
    }
    const bits = Math.log2(distance / 8 + 1);
    const totalMs = Math.round(clamp(p.baseMs + p.perBitMs * bits, p.minMs, p.maxMs));
    const steps = Math.max(2, Math.min(p.steps, Math.ceil(distance / 28)));
    // 控制点：中点 + 垂直偏移（弧线）；偏移方向按 leanDeg 旋向行进方向，模拟手腕倾斜的弧度。
    const ux = dx / distance;
    const uy = dy / distance;
    let ox = -uy * (p.arc * distance);
    let oy = ux * (p.arc * distance);
    const side = Math.floor(Math.abs(fx + fy + tx + ty)) % 2 === 0 ? 1 : -1;
    ox *= side;
    oy *= side;
    const leanRad = (p.leanDeg * Math.PI) / 180;
    const cos = Math.cos(leanRad);
    const sin = Math.sin(leanRad);
    const rx = ox * cos - oy * sin;
    const ry = ox * sin + oy * cos;
    const cx = (fx + tx) / 2 + rx;
    const cy = (fy + ty) / 2 + ry;
    const points = [];
    for (let i = 0; i <= steps; i += 1) {
      const t = easeSmootherstep(i / steps);
      const inv = 1 - t;
      const x = inv * inv * fx + 2 * inv * t * cx + t * t * tx;
      const y = inv * inv * fy + 2 * inv * t * cy + t * t * ty;
      points.push({
        x: i === steps ? tx : x,
        y: i === steps ? ty : y,
        atMs: Math.round((totalMs * i) / steps),
      });
    }
    points[0] = { x: fx, y: fy, atMs: 0 };
    return { points, totalMs, durationMs: totalMs, distance, steps };
  }

  global.BrowserExtMotion = { planCursorPath, CURSOR_MOTION_PARAMS };
})(globalThis);
