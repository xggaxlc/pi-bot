/**
 * 扩展版本比较（纯函数）：扩展连上中继时上报**自己那份** `manifest.version`，平台拿它跟
 * 「当前平台内置包版本」比，决定设置页要不要提示用户更新。
 *
 * 四种状态（其余一律 `unknown`，不提示）：
 * - `outdated`：装的比平台内置旧 → 提示「有新版本，请更新」；
 * - `upToDate`：一致；
 * - `newer`：装的比平台内置新（用户装了更新的包，平台还没升） → 只显示版本号，不催更新；
 * - `unknown`：老版本扩展不上报，或任一侧不是 `x.y.z` → 什么都不提示。
 *
 * 只认三段数字（`0.2.0`，允许 `v` 前缀与首尾空白），多余段/非数字按 unknown 处理，不猜。
 * 业务代码里不要再用 `!==` 直接比版本字符串：`0.10.0` 与 `0.9.0` 的字符串顺序是反的。
 */

export type BrowserExtVersionState = 'upToDate' | 'outdated' | 'newer' | 'unknown';

const VERSION_TRIPLE = /^\s*v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})\s*$/;

/** 解析 `x.y.z`；不合法（空、缺段、多段、非数字）返回 null。 */
export function parseVersionTriple(raw: string | null | undefined): [number, number, number] | null {
  if (typeof raw !== 'string') return null;
  const match = VERSION_TRIPLE.exec(raw);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** 三元版本比较：`a < b` 返回 -1，相等 0，`a > b` 返回 1。 */
export function compareVersionTriples(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): -1 | 0 | 1 {
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return 0;
}

/** 上报版本 vs 平台内置版本 → 四种状态之一；任一侧解析不出来就是 `unknown`。 */
export function browserExtVersionState(
  reported: string | null | undefined,
  builtin: string | null | undefined,
): BrowserExtVersionState {
  const current = parseVersionTriple(reported);
  const latest = parseVersionTriple(builtin);
  if (!current || !latest) return 'unknown';
  const order = compareVersionTriples(current, latest);
  if (order < 0) return 'outdated';
  if (order > 0) return 'newer';
  return 'upToDate';
}
