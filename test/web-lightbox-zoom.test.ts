/**
 * 图片灯箱手势缩放的数学（`web/src/features/dialogs/lib/imageLightboxZoom.ts`）与组件接线。
 *
 * 坐标系约定：所有 Point 都是相对「视口中心」的偏移（灯箱内容区整屏、图片未缩放时居中于其中）。
 * 这里钉住的核心行为：
 * 1. 缩放 1×–4×，以锚点为中心缩放时锚点下的图像点不跳；
 * 2. 平移有界：放大超出视口的轴才能拖，且边缘不越过视口（不露黑边）；没超出就居中；
 * 3. 双指捏合按距离比缩放、以两指中点为锚点（中点在动就跟着平移）；
 * 4. 双击 1× ↔ 2.5×、滚轮同锚点缩放、双击判定窗口；
 * 5. 组件真的把 wheel 挂成非 passive（`preventDefault` 才有效）、手势区带 `touch-none`、手势后压制 click。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb, readWebSource } from './helpers/web.js';

const {
  DEFAULT_ZOOM_STATE,
  LIGHTBOX_DRAG_THRESHOLD,
  LIGHTBOX_DOUBLE_TAP_DELAY,
  LIGHTBOX_DOUBLE_TAP_DISTANCE,
  LIGHTBOX_DOUBLE_TAP_SCALE,
  LIGHTBOX_MAX_SCALE,
  LIGHTBOX_MIN_SCALE,
  clampOffset,
  clampScale,
  distance,
  isDefaultZoom,
  isDoubleTap,
  midpoint,
  normalizeZoom,
  panBy,
  pinchZoom,
  sameZoomState,
  toggleDoubleTapZoom,
  wheelZoomFactor,
  zoomAround,
} = await importWeb<typeof import('../web/src/features/dialogs/lib/imageLightboxZoom.js')>('features/dialogs/lib/imageLightboxZoom');

const CONTENT = { width: 1000, height: 1000 };
const VIEWPORT = { width: 800, height: 800 };

/** 画布上某视口坐标点，在给定缩放状态下对应的图像局部坐标（相对图片中心）。 */
function localPointAt(state: { scale: number; x: number; y: number }, point: { x: number; y: number }) {
  return { x: (point.x - state.x) / state.scale, y: (point.y - state.y) / state.scale };
}

/** 图像局部坐标在当前缩放下落在视口的哪个位置。 */
function screenPointOf(state: { scale: number; x: number; y: number }, local: { x: number; y: number }) {
  return { x: state.x + local.x * state.scale, y: state.y + local.y * state.scale };
}

test('clampScale 限制在 1×–4×，NaN 落到 1×、±∞ 落到边界', () => {
  assert.equal(LIGHTBOX_MIN_SCALE, 1);
  assert.equal(LIGHTBOX_MAX_SCALE, 4);
  assert.equal(clampScale(0.5), 1);
  assert.equal(clampScale(1), 1);
  assert.equal(clampScale(2.5), 2.5);
  assert.equal(clampScale(9), 4);
  assert.equal(clampScale(Number.NaN), 1);
  assert.equal(clampScale(Number.POSITIVE_INFINITY), 4);
  assert.equal(clampScale(Number.NEGATIVE_INFINITY), 1);
});

test('zoomAround 以锚点为心：缩放前后锚点下的图像点不跳', () => {
  const anchor = { x: 200, y: -100 };
  const before = { ...DEFAULT_ZOOM_STATE };
  const next = zoomAround(before, 2, anchor, CONTENT, VIEWPORT);

  assert.equal(next.scale, 2);
  const localBefore = localPointAt(before, anchor);
  const localAfter = localPointAt(next, anchor);
  assert.ok(Math.abs(localBefore.x - localAfter.x) < 1e-9);
  assert.ok(Math.abs(localBefore.y - localAfter.y) < 1e-9);
  assert.deepEqual(next, { scale: 2, x: -200, y: 100 });
});

test('zoomAround 连续缩放仍保持锚点（从 2× 到 3×）', () => {
  const anchor = { x: -120, y: 80 };
  const zoomed = zoomAround(DEFAULT_ZOOM_STATE, 2, anchor, CONTENT, VIEWPORT);
  const local = localPointAt(zoomed, anchor);
  const next = zoomAround(zoomed, 3, anchor, CONTENT, VIEWPORT);
  assert.equal(next.scale, 3);
  const after = screenPointOf(next, local);
  assert.ok(Math.abs(after.x - anchor.x) < 1e-9);
  assert.ok(Math.abs(after.y - anchor.y) < 1e-9);
});

test('zoomAround 受 1×–4× 限制，且平移不越界', () => {
  const maxed = zoomAround(DEFAULT_ZOOM_STATE, 99, { x: 390, y: 390 }, CONTENT, VIEWPORT);
  assert.equal(maxed.scale, LIGHTBOX_MAX_SCALE);
  const maxOffset = (CONTENT.width * LIGHTBOX_MAX_SCALE - VIEWPORT.width) / 2;
  assert.ok(Math.abs(maxed.x) <= maxOffset + 1e-9);
  assert.ok(Math.abs(maxed.y) <= maxOffset + 1e-9);

  const shrunk = zoomAround({ scale: 2, x: -200, y: 100 }, 0.2, { x: 200, y: -100 }, CONTENT, VIEWPORT);
  assert.deepEqual(shrunk, DEFAULT_ZOOM_STATE, '缩回 1× 时偏移一并归零');
});

test('zoomAround 缩放倍率没变时不平移；小图（缩放后仍小于视口）保持居中', () => {
  const stays = zoomAround({ scale: 1, x: 0, y: 0 }, 0.5, { x: 300, y: 300 }, CONTENT, VIEWPORT);
  assert.deepEqual(stays, DEFAULT_ZOOM_STATE);

  const tiny = { width: 100, height: 100 };
  const small = zoomAround(DEFAULT_ZOOM_STATE, 2, { x: 40, y: 40 }, tiny, VIEWPORT);
  assert.deepEqual(small, { scale: 2, x: 0, y: 0 }, '缩放后仍比视口小：居中，不露黑边');
});

test('panBy：只有放大超出视口的轴能拖，拖到边缘为止', () => {
  const at1x = panBy(DEFAULT_ZOOM_STATE, { x: 120, y: -80 }, CONTENT, VIEWPORT);
  assert.deepEqual(at1x, DEFAULT_ZOOM_STATE, '1× 时不能拖动');

  const panned = panBy({ scale: 2, x: 0, y: 0 }, { x: 100, y: -50 }, CONTENT, VIEWPORT);
  assert.deepEqual(panned, { scale: 2, x: 100, y: -50 });

  const max = (CONTENT.width * 2 - VIEWPORT.width) / 2; // 600
  const clamped = panBy({ scale: 2, x: 0, y: 0 }, { x: 9999, y: -9999 }, CONTENT, VIEWPORT);
  assert.deepEqual(clamped, { scale: 2, x: max, y: -max });
});

test('clampOffset 两轴独立：没超出视口的轴强制居中', () => {
  const wide = { width: 1000, height: 400 };
  const offset = clampOffset({ x: 1000, y: 300 }, 2, wide, VIEWPORT);
  assert.deepEqual(offset, { x: 600, y: 0 }, '宽 2000 > 800 可拖，高 800 = 800 不可拖');
});

test('pinchZoom：距离比决定倍率，双指中点下的图像点跟着当前中点走', () => {
  const startState = { ...DEFAULT_ZOOM_STATE };
  const start = { state: startState, a: { x: -100, y: 0 }, b: { x: 100, y: 0 } };
  const current = { a: { x: -200, y: 0 }, b: { x: 200, y: 0 } };
  const zoomed = pinchZoom(start, current, CONTENT, VIEWPORT);
  assert.equal(zoomed.scale, 2);
  assert.deepEqual(zoomed, { scale: 2, x: 0, y: 0 });

  // 双指同时向右下移动（距离不变）：画面跟着中点平移，中点下的图像点不跳。
  const moved = { a: { x: 0, y: 60 }, b: { x: 400, y: 60 } };
  const panned = pinchZoom(start, moved, CONTENT, VIEWPORT);
  assert.equal(panned.scale, 2);
  assert.deepEqual(panned, { scale: 2, x: 200, y: 60 });
  const startMid = midpoint(start.a, start.b);
  const local = localPointAt(zoomed, startMid);
  const screenAfter = screenPointOf(panned, local);
  const movedMid = midpoint(moved.a, moved.b);
  assert.ok(Math.abs(screenAfter.x - movedMid.x) < 1e-9);
  assert.ok(Math.abs(screenAfter.y - movedMid.y) < 1e-9);
});

test('pinchZoom：以起始快照为基准（不累积误差），缩回 1× 居中，超上限夹到 4×', () => {
  const start = { state: { scale: 2, x: 100, y: 50 }, a: { x: -100, y: 0 }, b: { x: 100, y: 0 } };
  const same = pinchZoom(start, { a: { x: -100, y: 0 }, b: { x: 100, y: 0 } }, CONTENT, VIEWPORT);
  assert.deepEqual(same, { scale: 2, x: 100, y: 50 }, '两指没动时状态不变');

  const shrunk = pinchZoom(start, { a: { x: -50, y: 0 }, b: { x: 50, y: 0 } }, CONTENT, VIEWPORT);
  assert.deepEqual(shrunk, { scale: 1, x: 0, y: 0 });

  const huge = pinchZoom(start, { a: { x: -10000, y: 0 }, b: { x: 10000, y: 0 } }, CONTENT, VIEWPORT);
  assert.equal(huge.scale, LIGHTBOX_MAX_SCALE);
});

test('pinchZoom：两指重合 / 非法坐标时不炸（保持原状态）', () => {
  const state = { scale: 2, x: 100, y: 50 };
  const samePoint = pinchZoom({ state, a: { x: 0, y: 0 }, b: { x: 0, y: 0 } }, { a: { x: 50, y: 0 }, b: { x: -50, y: 0 } }, CONTENT, VIEWPORT);
  assert.deepEqual(samePoint, state);
});

test('toggleDoubleTapZoom：1× ↔ 2.5×，以点按位置为锚点', () => {
  const anchor = { x: 200, y: 0 };
  const zoomed = toggleDoubleTapZoom(DEFAULT_ZOOM_STATE, anchor, CONTENT, VIEWPORT);
  assert.equal(zoomed.scale, LIGHTBOX_DOUBLE_TAP_SCALE);
  const local = localPointAt(DEFAULT_ZOOM_STATE, anchor);
  const screenAfter = screenPointOf(zoomed, local);
  assert.ok(Math.abs(screenAfter.x - anchor.x) < 1e-9);
  assert.ok(Math.abs(screenAfter.y - anchor.y) < 1e-9);

  assert.deepEqual(toggleDoubleTapZoom(zoomed, anchor, CONTENT, VIEWPORT), DEFAULT_ZOOM_STATE);
  assert.deepEqual(
    toggleDoubleTapZoom({ scale: 1.4, x: 30, y: 20 }, anchor, CONTENT, VIEWPORT),
    DEFAULT_ZOOM_STATE,
    '只要放大过，再双击就回到 1× 居中',
  );
});

test('wheelZoomFactor：上滚放大、下滚缩小，ctrl 捏合更灵敏，极端值有界', () => {
  assert.equal(wheelZoomFactor(0), 1);
  assert.equal(wheelZoomFactor(Number.NaN), 1);
  assert.ok(wheelZoomFactor(-100) > 1, '向上滚（deltaY < 0）放大');
  assert.ok(wheelZoomFactor(100) < 1, '向下滚（deltaY > 0）缩小');
  assert.ok(Math.abs(wheelZoomFactor(-100) * wheelZoomFactor(100) - 1) < 1e-9);
  assert.ok(wheelZoomFactor(-10, { ctrlKey: true }) > wheelZoomFactor(-10));
  assert.ok(wheelZoomFactor(-3, { deltaMode: 1 }) > wheelZoomFactor(-3));
  assert.equal(wheelZoomFactor(-1e9), 4);
  assert.equal(wheelZoomFactor(1e9), 0.25);
});

test('距离与中点', () => {
  assert.equal(distance({ x: 0, y: 0 }, { x: 3, y: 4 }), 5);
  assert.deepEqual(midpoint({ x: -10, y: 20 }, { x: 30, y: -40 }), { x: 10, y: -10 });
});

test('isDoubleTap：时间窗口、位移阈值与同类目标', () => {
  const first = { time: 1000, x: 10, y: 10, onImage: true };
  assert.equal(isDoubleTap(null, first), false);
  assert.equal(isDoubleTap(first, { time: 1000 + LIGHTBOX_DOUBLE_TAP_DELAY - 1, x: 15, y: 15, onImage: true }), true);
  assert.equal(isDoubleTap(first, { time: 1000 + LIGHTBOX_DOUBLE_TAP_DELAY + 1, x: 15, y: 15, onImage: true }), false);
  assert.equal(
    isDoubleTap(first, { time: 1100, x: LIGHTBOX_DOUBLE_TAP_DISTANCE + 100, y: 10, onImage: true }),
    false,
  );
  assert.equal(isDoubleTap(first, { time: 900, x: 10, y: 10, onImage: true }), false, '时间倒流不算双击');
  assert.equal(isDoubleTap(first, { time: 1100, x: 12, y: 12, onImage: false }), false, '图内与空白不算同一目标');
  assert.equal(isDoubleTap(first, { time: 1100, x: 12, y: 12 }), true, '未标注 onImage 时只看时间与距离');
});

test('sameZoomState / isDefaultZoom', () => {
  assert.equal(sameZoomState(DEFAULT_ZOOM_STATE, { scale: 1, x: 0, y: 0 }), true);
  assert.equal(sameZoomState(DEFAULT_ZOOM_STATE, { scale: 1, x: 1, y: 0 }), false);
  assert.equal(isDefaultZoom(DEFAULT_ZOOM_STATE), true);
  assert.equal(isDefaultZoom({ scale: 1.001, x: 0, y: 0 }), true);
  assert.equal(isDefaultZoom({ scale: 2, x: 0, y: 0 }), false);
});

test('normalizeZoom 把非法缩放与越界偏移拉回合法范围', () => {
  assert.deepEqual(normalizeZoom({ scale: 0, x: 9999, y: -9999 }, CONTENT, VIEWPORT), DEFAULT_ZOOM_STATE);
  const clamped = normalizeZoom({ scale: 8, x: 99999, y: 99999 }, CONTENT, VIEWPORT);
  assert.equal(clamped.scale, LIGHTBOX_MAX_SCALE);
  const max = (CONTENT.width * LIGHTBOX_MAX_SCALE - VIEWPORT.width) / 2;
  assert.deepEqual(clamped, { scale: LIGHTBOX_MAX_SCALE, x: max, y: max });
});

/* ------------------------------------------------------------------------------------------------
 * 组件接线：这些点静态渲染/单测测不到，按仓库惯例用源码断言钉住。
 * ---------------------------------------------------------------------------------------------- */

const lightboxSource = readWebSource('features/dialogs/ImageLightbox.tsx');

test('组件：手势数学走 features/dialogs/lib/imageLightboxZoom，手势区 touch-none + select-none 且禁长按菜单', () => {
  assert.match(lightboxSource, /from '\.\/lib\/imageLightboxZoom'/);
  assert.match(lightboxSource, /touch-none/);
  assert.match(lightboxSource, /select-none/);
  assert.match(lightboxSource, /WebkitTouchCallout/);
  assert.match(lightboxSource, /draggable=\{false\}/);
  assert.ok(LIGHTBOX_DRAG_THRESHOLD >= 4 && LIGHTBOX_DRAG_THRESHOLD <= 12);
});

test('组件：wheel 监听是非 passive 的（能 preventDefault），缩放用原生 wheel 而非 React onWheel', () => {
  assert.match(lightboxSource, /addEventListener\('wheel',\s*onWheel,\s*\{\s*passive:\s*false\s*\}\)/);
  assert.match(lightboxSource, /event\.preventDefault\(\)/);
  assert.doesNotMatch(lightboxSource, /onWheel=/);
});

test('组件：完整处理 pointerdown/move/up/cancel，且手势/多指后压制松手 click', () => {
  assert.match(lightboxSource, /addEventListener\('pointerdown',\s*onPointerDown\)/);
  assert.match(lightboxSource, /addEventListener\('pointermove',\s*onPointerMove\)/);
  assert.match(lightboxSource, /addEventListener\('pointerup',\s*onPointerUp\)/);
  assert.match(lightboxSource, /addEventListener\('pointercancel',\s*onPointerCancel\)/);
  assert.match(lightboxSource, /suppressClickRef\.current/);
  assert.match(lightboxSource, /closest\('button, a, \[role="button"\]'\)/, '控件上的按下不进入手势');
  assert.match(
    lightboxSource,
    /if \(suppressClickRef\.current\) \{[\s\S]*?return;[\s\S]*?\}\s*if \(event\.target === event\.currentTarget/,
    'click 先看压制标记，再决定点空白关闭',
  );
  assert.match(lightboxSource, /data-lightbox-gesture=""/, '铺满整屏的手势层（空白点击落点）');
  assert.match(lightboxSource, /isBlankLayerTarget\(event\.target\)/, '点手势层空白也关闭灯箱');
});

test('组件：切图 / 关闭重开重置缩放（viewKey + open 状态变化）', () => {
  assert.match(lightboxSource, /const viewKey = /);
  assert.match(lightboxSource, /needsReset/);
  assert.match(lightboxSource, /setZoom\(DEFAULT_ZOOM_STATE\)/);
  assert.match(lightboxSource, /pointersRef\.current\.clear\(\)/);
});

test('组件：监听在 Radix Portal 真正挂载后才挂上（回调 ref 记节点 + contentNode 依赖）', () => {
  // Portal 的挂载在 layout effect 里（首帧返回 null），只靠 effect 里的 ref 判空会永远挂不上监听。
  assert.match(lightboxSource, /const \[contentNode, setContentNode\] = useState<HTMLDivElement \| null>\(null\)/);
  assert.match(lightboxSource, /setContentNode\(node\)/);
  assert.match(lightboxSource, /ref=\{attachContentRef\}/);
  assert.match(lightboxSource, /if \(!present \|\| !contentNode\) return;/);
  assert.match(lightboxSource, /\[present, contentNode, applyZoom\]/);
});
