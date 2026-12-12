/**
 * 浏览器能力的开关判定（平台侧唯一入口）。
 *
 * 开关落在 `settings.yaml`（`src/domain/settings.ts` 的注册表），这里是**唯一的判定函数**：
 * 抓包输出层（列表 / 详情 / HAR）调它，不要各自去读 `resolveSettings().values['browser.revealSensitive']`。
 * `browser_eval` 的插件文件用 `isBrowserEvalEnabled` 做注册与执行复检，同样不要各处直读设置键。
 *
 * 两条口径：
 *   1. 默认关闭：没有设置项 → `false`，不需要额外兜底。
 *   2. 判定发生在**每次工具调用**时（不是在插件构造时缓存），所以设置一改，下一次调用就换口径，不需要重启。
 */
import {
  BROWSER_CAPABILITIES,
  browserCapabilitySpec,
  type BrowserCapabilityId,
} from '../contracts/browser-capability.js';
import type { SettingValue } from '../contracts/settings.js';
import { resolveSettings } from './settings.js';

/** 设置键（写诊断 / 报错文案时用，避免各处手打字符串）。 */
export const BROWSER_CAPABILITY_SETTING_KEYS: readonly string[] = BROWSER_CAPABILITIES.map((spec) => spec.setting);

/**
 * 能力当前是否开启。
 *
 * `values` 可注入（测试 / 调用方已经读过设置时避免重复读），省略则现读 `resolveSettings()`。
 */
export function isBrowserCapabilityEnabled(
  capability: BrowserCapabilityId,
  values?: Record<string, SettingValue> | Readonly<Record<string, SettingValue>>,
): boolean {
  const spec = browserCapabilitySpec(capability);
  if (!spec) return false;
  const resolved = values ?? resolveSettings().values;
  return resolved[spec.setting] === true;
}

/** 「显示完整敏感信息」当前是否开启（抓包输出层的唯一判据）。 */
export function isBrowserRevealSensitive(values?: Record<string, SettingValue>): boolean {
  return isBrowserCapabilityEnabled('revealSensitive', values);
}

/** 「允许在页面内执行脚本」当前是否开启（browser_eval 注册与每次执行的唯一判据）。 */
export function isBrowserEvalEnabled(
  values?: Record<string, SettingValue> | Readonly<Record<string, SettingValue>>,
): boolean {
  return isBrowserCapabilityEnabled('allowEval', values);
}
