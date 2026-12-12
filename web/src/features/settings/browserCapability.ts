/**
 * 设置 → 浏览器 → 能力开关的纯逻辑（便于单测）：把契约里的开关折成一行行视图，并把一次切换折成最小请求体。
 *
 * 口径：
 *   - 只读写**设置表里的键**（`/api/settings`），不自造存储；
 *   - 一次只发被点的那一个键，不回写整张设置表；
 *   - 开关状态只认 `values[key] === true`：缺省、非布尔的脏值一律按关闭处理（默认关闭）。
 */
import type { SettingsPayload, SettingValue } from '../../types';
import { BROWSER_CAPABILITIES, type BrowserCapabilityId } from '../../../../src/contracts/browser-capability.js';

export interface BrowserCapabilityRow {
  id: BrowserCapabilityId;
  /** `settings.yaml` 里的键，也是 UI 的 DOM id 后缀。 */
  setting: string;
  label: string;
  /** 说明正文（打开后 / 关闭时 / 切换范围与建议），来自契约，前端不再抄一份。 */
  lines: readonly string[];
  enabled: boolean;
}

/** 设置表 → 开关行。`payload` 为空（还没读到 / 读失败）时按默认关闭显示。 */
export function browserCapabilityRows(payload: Pick<SettingsPayload, 'values'> | null): BrowserCapabilityRow[] {
  const values = payload?.values ?? {};
  return BROWSER_CAPABILITIES.map((spec) => ({
    id: spec.id,
    setting: spec.setting,
    label: spec.label,
    lines: spec.lines,
    enabled: values[spec.setting] === true,
  }));
}

/** 一次切换只发这一个键。 */
export function browserCapabilityPatch(setting: string, enabled: boolean): { values: Record<string, SettingValue> } {
  return { values: { [setting]: enabled } };
}
