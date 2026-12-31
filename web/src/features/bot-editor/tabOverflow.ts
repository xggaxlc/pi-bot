/**
 * 编辑 Bot 弹窗页签栏（桌面端）的溢出收纳计算 —— 纯函数，供组件与单测共用同一口径。
 *
 * 一行排布：[核心页签…] [可见插件页签…] [「更多」触发器（仅溢出时出现）]。
 * 所有宽度都是 border-box CSS px；`gap` 是相邻两项之间的间距。
 * 只按实测宽度判断，不估算文本长度 —— 字体、语言、图标与技能徽标的差异都在测量值里。
 */
export interface TabOverflowInput {
  /** 页签栏可用内宽；<= 0 / NaN 表示还没量到（首帧、隐藏容器）。 */
  containerWidth: number;
  /** 4 个核心页签的实测宽度（顺序与渲染一致）。 */
  coreWidths: readonly number[];
  /** 全部插件页签的实测宽度（按渲染顺序，包含可能被收纳的那些）。 */
  pluginWidths: readonly number[];
  /** 「更多」触发器的稳定预留宽度（不随当前激活的收纳项变化，避免测量与收纳互为依赖而震荡）。 */
  triggerWidth: number;
  /** 相邻两项之间的间距。 */
  gap: number;
}

const sanitizeWidth = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);

/**
 * 返回栏上最多能完整放下的插件页签数量（0 表示全部收进「更多」）。
 *
 * 规则：
 * - 没有插件页签 → 0；
 * - 宽度不可用（<= 0）→ 全部显示，避免量不到就把页签全收走；
 * - 全部插件页签能放下（不需要触发器）→ 全部可见；
 * - 否则必须出现触发器，从第一个插件页签起贪心累加，直到下一个放不下为止；
 *   连「核心页签 + 触发器」都放不下时返回 0（页签都进触发器）。
 */
export function computeVisiblePluginTabCount({
  containerWidth,
  coreWidths,
  pluginWidths,
  triggerWidth,
  gap,
}: TabOverflowInput): number {
  const pluginCount = pluginWidths.length;
  if (pluginCount === 0) return 0;
  if (!(containerWidth > 0)) return pluginCount;

  const safeGap = Number.isFinite(gap) && gap > 0 ? gap : 0;
  const sumWidths = (values: readonly number[]): number => values.reduce((total, value) => total + sanitizeWidth(value), 0);
  const gapsFor = (itemCount: number): number => safeGap * Math.max(0, itemCount - 1);
  const coreTotal = sumWidths(coreWidths);
  const coreCount = coreWidths.length;

  // 不出现触发器：核心 + 全部插件 + 它们之间的 gap 都放得下。
  if (coreTotal + sumWidths(pluginWidths) + gapsFor(coreCount + pluginCount) <= containerWidth) {
    return pluginCount;
  }

  // 需要触发器：先把「核心 + 触发器」摆上；连这个都放不下时页签全收。
  const safeTrigger = sanitizeWidth(triggerWidth);
  let used = coreTotal + safeTrigger + gapsFor(coreCount + 1);
  if (used > containerWidth) return 0;

  // 每多放一个插件页签：加上它的宽度与一个新 gap（触发器仍在末尾）。
  let visible = 0;
  for (let index = 0; index < pluginCount - 1; index += 1) {
    used += sanitizeWidth(pluginWidths[index] ?? 0) + safeGap;
    if (used <= containerWidth) visible = index + 1;
    else break;
  }
  return visible;
}
