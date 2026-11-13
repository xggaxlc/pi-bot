/**
 * 右侧检查器（协作 / 定时 / 能力等区块）首次打开页面时是否展开。
 *
 * 以前屏宽 ≥ 1100px 默认展开：首屏要多挂载一整列区块（各自拉数据、各自渲染），对只想看聊天的人是纯开销。
 * 现在**一律默认收起**；用户手动开 / 关过一次，就按 `localStorage['pi-right-inspector-open']` 记住的来。
 *
 * @param saved `localStorage.getItem('pi-right-inspector-open')` 的原值（读不到 / 没存过是 `null`）
 */
export function resolveInitialInspectorOpen(saved: string | null): boolean {
  if (saved !== null) return saved === 'true';
  return false;
}
