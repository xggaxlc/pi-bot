/**
 * 图片灯箱的缩放/平移数学（Web 端，移动端捏合 + 双击 + 桌面滚轮）。
 *
 * 坐标系：所有 `Point` 都是相对**视口中心**的像素偏移 —— 灯箱内容区是整屏（`fixed inset-0`），
 * 未缩放的图片用 flex 居中，所以「图片布局中心」与「视口中心」重合，DOM 层只要把 `clientX/clientY`
 * 减去视口中心即可。`ZoomState.x/y` 是相对这个中心的平移量，`scale` 以图片未缩放的布局尺寸为 1。
 *
 * 平移边界（{@link clampOffset}）：某一轴放大后超出视口时，最多把图片边缘拖到视口边缘（不露黑边）；
 * 没超出视口（含 1× 或小图）时该轴强制居中，不能把图片拖离中心。
 */

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface ZoomState {
  scale: number;
  x: number;
  y: number;
}

export const LIGHTBOX_MIN_SCALE = 1;
export const LIGHTBOX_MAX_SCALE = 4;
/** 双击 / 双指轻点放大到的倍率（再双击回 1×）。 */
export const LIGHTBOX_DOUBLE_TAP_SCALE = 2.5;
/** 单指位移超过这个像素数才算拖动/平移（同时压制松手后的 click）。真机轻点抖动偶尔 6px，留到 8px。 */
export const LIGHTBOX_DRAG_THRESHOLD = 8;
/** 两次轻点的最大间隔（毫秒）与最大位移（像素），用来识别双击。 */
export const LIGHTBOX_DOUBLE_TAP_DELAY = 300;
export const LIGHTBOX_DOUBLE_TAP_DISTANCE = 32;

export const DEFAULT_ZOOM_STATE: ZoomState = { scale: LIGHTBOX_MIN_SCALE, x: 0, y: 0 };

/** 一次轻点的记录（时间用 `performance.now()`；坐标为视口中心相对坐标）。 */
export interface TapRecord {
  time: number;
  x: number;
  y: number;
  /** 两次轻点必须落在同一类目标上（图内 vs 空白），避免贴边误判成双击。 */
  onImage?: boolean;
}

/** 捏合的起始快照：开始时的缩放状态 + 两根手指的位置（坐标同 `Point`）。 */
export interface PinchStart {
  state: ZoomState;
  a: Point;
  b: Point;
}

export interface WheelZoomOptions {
  /** 触控板双指捏合在桌面浏览器里是 `ctrlKey + wheel`，步长更细。 */
  ctrlKey?: boolean;
  /** `WheelEvent.deltaMode`：0 像素、1 行、2 页。 */
  deltaMode?: number;
}

/** 限制到 1×–4×；非有限值按 1× 处理（NaN），±∞ 落到边界。 */
export function clampScale(scale: number): number {
  if (Number.isNaN(scale)) return LIGHTBOX_MIN_SCALE;
  return Math.min(LIGHTBOX_MAX_SCALE, Math.max(LIGHTBOX_MIN_SCALE, scale));
}

export function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function midpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function sameZoomState(a: ZoomState, b: ZoomState): boolean {
  return a.scale === b.scale && a.x === b.x && a.y === b.y;
}

function clampOffsetAxis(value: number, max: number): number {
  if (!Number.isFinite(value) || max <= 0) return 0;
  const clamped = Math.min(max, Math.max(-max, value));
  return clamped === 0 ? 0 : clamped; // 不返回 -0，避免 deepEqual / 序列化时看着不一样
}

/**
 * 把平移量限制在边界内。1× 一律居中（偏移为 0）；某轴放大的内容尺寸 `content * scale` 超过视口时才允许
 * 在该轴平移，上限是 `(scaled - viewport) / 2`（图片边缘刚好贴住视口边缘）；没超过时该轴只能是 0
 * （居中，不露黑边）。
 */
export function clampOffset(offset: Point, scale: number, content: Size, viewport: Size): Point {
  if (!(scale > LIGHTBOX_MIN_SCALE)) return { x: 0, y: 0 };
  const scaledWidth = content.width * scale;
  const scaledHeight = content.height * scale;
  const maxX = Number.isFinite(scaledWidth) ? Math.max(0, (scaledWidth - viewport.width) / 2) : 0;
  const maxY = Number.isFinite(scaledHeight) ? Math.max(0, (scaledHeight - viewport.height) / 2) : 0;
  return {
    x: clampOffsetAxis(offset.x, maxX),
    y: clampOffsetAxis(offset.y, maxY),
  };
}

/** 归一化：缩放夹到 1×–4×，平移夹到边界内。 */
export function normalizeZoom(state: ZoomState, content: Size, viewport: Size): ZoomState {
  const scale = clampScale(state.scale);
  const offset = clampOffset(state, scale, content, viewport);
  return { scale, x: offset.x, y: offset.y };
}

export function isDefaultZoom(state: ZoomState): boolean {
  return state.scale <= LIGHTBOX_MIN_SCALE + 0.001 && Math.abs(state.x) < 0.5 && Math.abs(state.y) < 0.5;
}

/**
 * 以视口坐标 `anchor` 为锚点把缩放变成 `nextScale`：锚点下的图像点在缩放前后保持不动。
 *
 * 推导：锚点下的图像局部坐标 `l = (anchor - offset) / scale`；缩放后要求 `offset' + scale' * l = anchor`，
 * 即 `offset' = anchor - (scale' / scale) * (anchor - offset)`。最后过边界限制（贴边时锚点会略有偏移，
 * 这是有界平移的预期结果）。
 */
export function zoomAround(
  state: ZoomState,
  nextScale: number,
  anchor: Point,
  content: Size,
  viewport: Size,
): ZoomState {
  const currentScale = clampScale(state.scale);
  const scale = clampScale(nextScale);
  if (scale === currentScale) {
    return normalizeZoom({ scale, x: state.x, y: state.y }, content, viewport);
  }
  const ratio = scale / currentScale;
  const x = anchor.x - ratio * (anchor.x - state.x);
  const y = anchor.y - ratio * (anchor.y - state.y);
  return normalizeZoom({ scale, x, y }, content, viewport);
}

/** 单指拖动 `delta`（相对拖动起点的位移）。1× 时由边界限制自然回落到居中。 */
export function panBy(
  state: ZoomState,
  delta: Point,
  content: Size,
  viewport: Size,
): ZoomState {
  const scale = clampScale(state.scale);
  return normalizeZoom({ scale, x: state.x + delta.x, y: state.y + delta.y }, content, viewport);
}

/**
 * 双指捏合：缩放比例 = 当前两指距离 / 起始两指距离（基于起始快照计算，不累积误差），
 * 锚点是两指中点 —— 起始中点下的图像点跟着当前中点走，所以双指同时移动时天然跟随平移。
 */
export function pinchZoom(
  start: PinchStart,
  current: { a: Point; b: Point },
  content: Size,
  viewport: Size,
): ZoomState {
  const base = normalizeZoom(start.state, content, viewport);
  const startDistance = distance(start.a, start.b);
  const currentDistance = distance(current.a, current.b);
  if (!Number.isFinite(startDistance) || startDistance < 1 || !Number.isFinite(currentDistance) || currentDistance <= 0) {
    return base;
  }
  const nextScale = clampScale(base.scale * (currentDistance / startDistance));
  const ratio = nextScale / base.scale;
  const startMid = midpoint(start.a, start.b);
  const currentMid = midpoint(current.a, current.b);
  const x = currentMid.x - ratio * (startMid.x - base.x);
  const y = currentMid.y - ratio * (startMid.y - base.y);
  return normalizeZoom({ scale: nextScale, x, y }, content, viewport);
}

/** 双击切换：已放大（> 1×）就回到 1× 居中；在 1× 则放大到 2.5×，以点按位置为锚点。 */
export function toggleDoubleTapZoom(
  state: ZoomState,
  anchor: Point,
  content: Size,
  viewport: Size,
): ZoomState {
  if (state.scale > LIGHTBOX_MIN_SCALE + 0.01) {
    return normalizeZoom({ ...DEFAULT_ZOOM_STATE }, content, viewport);
  }
  return zoomAround(state, LIGHTBOX_DOUBLE_TAP_SCALE, anchor, content, viewport);
}

/**
 * 滚轮每格（每个事件）的缩放倍率：向下滚（`deltaY > 0`）缩小、向上滚放大。
 * 指数曲线让触控板的小步长也顺滑；`ctrlKey`（触控板捏合）用更大的灵敏度。结果夹在 0.25–4 之间保证有限。
 */
export function wheelZoomFactor(deltaY: number, options: WheelZoomOptions = {}): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 1;
  const unit = options.deltaMode === 1 ? 16 : options.deltaMode === 2 ? 400 : 1;
  const sensitivity = options.ctrlKey ? 0.01 : 0.0015;
  const factor = Math.exp(-deltaY * unit * sensitivity);
  return Math.min(4, Math.max(0.25, factor));
}

/** 两次轻点是否构成双击（间隔、距离都在阈值内，且落在同类目标上）。 */
export function isDoubleTap(previous: TapRecord | null | undefined, next: TapRecord): boolean {
  if (!previous) return false;
  const elapsed = next.time - previous.time;
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > LIGHTBOX_DOUBLE_TAP_DELAY) return false;
  if (previous.onImage !== undefined && next.onImage !== undefined && previous.onImage !== next.onImage) {
    return false;
  }
  return Math.hypot(next.x - previous.x, next.y - previous.y) <= LIGHTBOX_DOUBLE_TAP_DISTANCE;
}
