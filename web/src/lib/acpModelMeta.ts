import { t } from './i18n';
/**
 * 将 ACP 模型目录自带的积分倍率描述（如 `x0.29 credits`、`x0.00 credits`）格式化为紧凑标签；
 * 对非倍率的普通长描述返回 `undefined`，避免污染模型选择器。
 */
export function formatAcpModelMultiplier(description?: string): string | undefined {
  const trimmed = description?.trim();
  if (!trimmed) return undefined;
  const match = /^x\s*([0-9]+(?:\.[0-9]+)?)\s*credits?$/i.exec(trimmed);
  if (!match) return undefined;
  const numeric = Number(match[1]);
  if (!Number.isFinite(numeric)) return undefined;
  return numeric === 0 ? t('dialogs.acpMeta.free') : `${match[1]}x`;
}
