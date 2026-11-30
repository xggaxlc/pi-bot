/**
 * 拖拽提示浮层的纵向定位几何（纯函数，单测在 `test/sidebar-drag-overlay.test.ts`）。
 *
 * 背景（#558 复审 M1）：窄屏时浮层不停靠侧栏外侧，只能跟着指针走。旧实现固定放在指针上方 64px，
 * 而悬停行中部时落点线就在指针上方 0–30px，浮层必然压住落点线和位次徽标（375 宽实测重叠 2674 px²）。
 * 这里改成按落点线相对指针的位置选边：线在指针上方就把浮层放到指针下方，反之放上方；
 * 再按视口可用区间 clamp。两侧都塞不下（指针贴着视口边缘、落点线又紧挨着）时，
 * 退到离落点线更远的一端，保证浮层与落点线/徽标矩形不相交。
 */

/** 浮层与视口上下边缘的最小间距（px）。 */
const VIEWPORT_MARGIN = 8;
/** 浮层与指针之间的纵向间距（px）。 */
const POINTER_GAP = 16;
/** 浮层与「落点线 + 徽标」矩形之间额外要求的净空（px）。 */
const LINE_CLEARANCE = 4;
/** 落点线元素（含位次徽标）的估算高度（px）；实测徽标 14px，取 16 留余量。 */
const LINE_HEIGHT = 16;
/**
 * 浮层卡片高度（px）。实测 48.1px（px-2.5 py-2 + 两行 truncate 文案）。
 * 取偏大的 52：位置计算里估高只会把「放指针上方」的浮层再抬高几像素（与指针的间距不变），
 * 不会挤掉与落点线的净空，比低估安全。
 */
export const OVERLAY_CARD_HEIGHT = 52;

export interface OverlayTopInput {
  /** 指针在视口坐标系里的 Y。 */
  pointerY: number;
  /** 视口高度，用于 clamp。 */
  viewportHeight: number;
  /** 落点线中线在视口坐标系里的 Y；没有落点线（禁放区/取消态）传 null。 */
  lineTop?: number | null;
  /** 卡片高度，默认 {@link OVERLAY_CARD_HEIGHT}。 */
  cardHeight?: number;
  /** 与视口边缘的最小间距，默认 8。 */
  margin?: number;
}

/** 合法区间内取最近值；区间退化时返回下界。 */
function clampInto(value: number, lo: number, hi: number): number {
  if (hi < lo) return lo;
  return Math.min(hi, Math.max(lo, value));
}

/**
 * 计算浮层卡片的 `top`（视口坐标）。
 *
 * - 没有落点线：沿用旧行为，放在指针上方（`pointerY - 间距 - 卡片高`），只做视口 clamp。
 * - 落点线在指针上方（含重合）：优先放到指针下方；否则优先放到指针上方。
 * - 选定的一侧放不下时换另一侧；两侧都不行就钉在离落点线更远的一端。
 */
export function computeOverlayTop(input: OverlayTopInput): number {
  const { pointerY, viewportHeight } = input;
  const cardHeight = input.cardHeight ?? OVERLAY_CARD_HEIGHT;
  const margin = input.margin ?? VIEWPORT_MARGIN;

  const minTop = margin;
  const maxTop = Math.max(minTop, viewportHeight - cardHeight - margin);
  const above = pointerY - POINTER_GAP - cardHeight;
  const below = pointerY + POINTER_GAP;

  const lineTop = input.lineTop;
  if (lineTop === null || lineTop === undefined || !Number.isFinite(lineTop)) {
    return clampInto(above, minTop, maxTop);
  }

  // 落点线矩形（含徽标与净空）换算成「卡片 top 的禁区」
  const bandTop = lineTop - LINE_HEIGHT / 2 - LINE_CLEARANCE;
  const bandBottom = lineTop + LINE_HEIGHT / 2 + LINE_CLEARANCE;
  const belowRegion = { lo: Math.max(minTop, bandBottom), hi: maxTop };
  const aboveRegion = { lo: minTop, hi: Math.min(maxTop, bandTop - cardHeight) };

  // 线在指针上方（含线正好压在指针上）→ 浮层放指针下方，反之放上方
  const preferBelow = lineTop <= pointerY;
  const first = preferBelow ? belowRegion : aboveRegion;
  const second = preferBelow ? aboveRegion : belowRegion;
  const desiredFirst = preferBelow ? below : above;
  const desiredSecond = preferBelow ? above : below;

  if (first.hi >= first.lo) return clampInto(desiredFirst, first.lo, first.hi);
  if (second.hi >= second.lo) return clampInto(desiredSecond, second.lo, second.hi);

  // 视口太矮，两侧都没有能放下卡片又不碰落点线的位置：钉到离落点线更远的一端
  const separationTo = (top: number): number => {
    if (top + cardHeight <= bandTop) return bandTop - (top + cardHeight);
    if (top >= bandBottom) return top - bandBottom;
    return -1;
  };
  return separationTo(maxTop) >= separationTo(minTop) ? maxTop : minTop;
}
