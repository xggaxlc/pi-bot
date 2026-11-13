import type { SandboxMode, SecurityPolicy } from '../contracts/settings.js';

/**
 * `security.yaml` 的 `sandbox`（D233）：`auto`（缺省）/ `required` / `off`，一个字段三选一，所以「必须有沙箱」和
 * 「关掉沙箱」天然互斥。认不出的值按 `auto`（不因为手滑写错就关掉，也不因此让 bash 全部拒绝）。`false` / `true` 是第一版
 * 草稿的写法，分别读作 `off` / `auto`。
 *
 * 单独一个文件、不 import 配置：`pi-bot doctor` 要在不加载 `config.ts`（会在测试守卫下抛错）的情况下也能用。
 */
export function parseSandboxMode(value: unknown): SandboxMode {
  if (value === false || value === 'off') return 'off';
  if (value === 'required') return 'required';
  return 'auto';
}

export function sandboxModeOf(policy: Pick<SecurityPolicy, 'sandbox'>): SandboxMode {
  return policy.sandbox ?? 'auto';
}
