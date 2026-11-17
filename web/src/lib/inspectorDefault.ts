/** PC 端默认展开右侧工作台面板的最小视口宽度（对应 Tailwind `lg` 断点 1024px）。 */
export const DESKTOP_INSPECTOR_MIN_WIDTH = 1024;

/**
 * 右侧检查器（工作台面板）首次打开页面时是否展开。
 *
 * - 用户手动开 / 关过一次，就按 `localStorage['pi-right-inspector-open']` 记住的来；
 * - 未手动设置过（`saved === null`）时：PC 端（视口宽度 ≥ 1024px）默认展开，移动端与未知视口（SSR）默认收起。
 *
 * @param saved `localStorage.getItem('pi-right-inspector-open')` 的原值（读不到 / 没存过是 `null`）
 * @param viewportWidth 当前浏览器视口宽度（`window.innerWidth`）；SSR 或未传入时为 `undefined`
 */
export function resolveInitialInspectorOpen(saved: string | null, viewportWidth?: number): boolean {
  if (saved !== null) return saved === 'true';
  if (typeof viewportWidth === 'number' && Number.isFinite(viewportWidth)) {
    return viewportWidth >= DESKTOP_INSPECTOR_MIN_WIDTH;
  }
  return false;
}
