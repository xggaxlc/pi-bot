const ACP_PLATFORM_SHORT_LABEL_ALIAS: Record<string, string> = {
  antigravity: 'agy',
};

/** 紧凑展示用的外部 ACP 平台短名（`antigravity` 简写为 `agy`；无别名原样返回）。 */
export function formatAcpPlatformLabel(acpAgentId?: string | null): string {
  const trimmed = acpAgentId?.trim() ?? '';
  if (!trimmed) return '';
  const key = trimmed.toLowerCase();
  // 只认别名表自己的键：普通对象查 `constructor` / `toString` 会命中继承来的原型成员。
  return Object.prototype.hasOwnProperty.call(ACP_PLATFORM_SHORT_LABEL_ALIAS, key)
    ? ACP_PLATFORM_SHORT_LABEL_ALIAS[key]
    : trimmed;
}
