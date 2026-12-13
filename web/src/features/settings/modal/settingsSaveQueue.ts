import type { SettingValue } from '../../../types';

/**
 * 通用设置「点击即保存」的排队与回滚判定（纯函数，便于独立回归测试）。
 *
 * 两个时序 bug 的根因都是「判重 / 回滚基准取了错误的快照」：
 * 1. 连续改同一字段时，若拿**已确认保存值**判重，第二次点击会与尚未返回的第一次请求比较，
 *    误判成「没变」而不入队 —— 最后一次选择丢失。判重必须对**最新意向值**（含排队中 / 在途）。
 * 2. 请求失败时若回滚到**入队时捕获的旧值**，并发排队场景下会用很早以前的快照覆盖掉中间已成功
 *    写入服务端的值。回滚必须读**失败时刻的最新已确认值**。
 *
 * 这里把这些判定拆成纯函数；`useSettingsForm.saveSetting` 只负责把它们接到 ref / state / api 上。
 */

/** 存储值（`toStoredValue` 的结果），与 `SettingValue` 同构。 */
export type SettingStoredValue = SettingValue;

/** 判重 / 比较用的相等：布尔按真假，数字与字符串按字符串规范化后比较（兼容 `undefined`）。 */
export function settingValuesEqual(
  a: SettingStoredValue | undefined,
  b: SettingStoredValue | undefined,
): boolean {
  if (typeof a === 'boolean' || typeof b === 'boolean') return Boolean(a) === Boolean(b);
  return String(a ?? '') === String(b ?? '');
}

export interface SettingSaveDecision {
  /** 本次点击是否需要发请求。 */
  enqueue: boolean;
  /** 判定后的最新意向值：入队时前进到本次值，否则保持原样。 */
  intent: SettingStoredValue | undefined;
}

/**
 * 点击时决定是否入队。
 *
 * 判重基准是**最新意向值**（`intent`），不是已确认值（`confirmed`）：`intent` 为空（加载后还没点过）
 * 时退到 `confirmed`。只要新值与最新意向不同就入队 —— 这样 `false → true → false` 会依次发出两个请求，
 * 第二次点击不会被「已确认值仍是 false」误判成没变。
 */
export function decideSettingSave(
  confirmed: SettingStoredValue | undefined,
  intent: SettingStoredValue | undefined,
  next: SettingStoredValue,
): SettingSaveDecision {
  const basis = intent ?? confirmed;
  if (settingValuesEqual(basis, next)) return { enqueue: false, intent };
  return { enqueue: true, intent: next };
}

export interface SettingFailurePlan {
  /** 这次失败的请求是否仍是最新意向、需要由它回滚界面。 */
  rollback: boolean;
  /** 回滚目标：失败时刻的最新已确认值，没有就退到默认值。 */
  target: SettingStoredValue;
  /** 处理后的最新意向：命中回滚时收回 target，否则保持用户更新的意向。 */
  intent: SettingStoredValue | undefined;
}

/**
 * 失败时决定回滚目标与是否回滚。
 *
 * - 回滚基准 `target` 读**失败时刻的最新已确认值**（而不是入队时捕获的旧值），保证 `A → B(成功) → C(失败)`
 *   回滚到 `B` 而不是 `A`。
 * - 仅当这次请求仍是最新意向（`intent === stored`）时才回滚界面；若失败时用户已经继续改成了更新的值，
 *   `rollback=false`，交给后面那次请求，绝不覆盖更新的界面值。
 */
export function planSettingFailure(
  confirmed: SettingStoredValue | undefined,
  intent: SettingStoredValue | undefined,
  stored: SettingStoredValue,
  fallback: SettingStoredValue,
): SettingFailurePlan {
  const target = confirmed ?? fallback;
  if (settingValuesEqual(intent, stored)) {
    return { rollback: true, target, intent: target };
  }
  return { rollback: false, target, intent };
}
