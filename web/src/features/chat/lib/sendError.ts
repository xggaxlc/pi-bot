import { t } from '../../../lib/i18n';
/**
 * 发送失败时按服务端错误码给文案（G-14，D152）。码在后端定，文案在前端定：一句中文 + 下一步做什么。
 * 没有码的错误还是「发送失败」+ 后端原文，不会被吞。
 *
 * 显示位置是输入框下方那条 `role="alert"` 提示（`Composer` 的 `attachError`），不再弹浏览器原生弹窗。
 */
export const SEND_ERROR_MESSAGES: Record<string, string> = {
  no_model: '还没有可用的模型。请先在「设置 → 模型厂商」里添加一个，再发消息。',
};

export function sendErrorMessage(err: unknown): string {
  const code = typeof (err as { code?: unknown } | null)?.code === 'string' ? (err as { code: string }).code : '';
  if (code === 'no_model') return t('chat.sendError.noModel');
  const known = Object.prototype.hasOwnProperty.call(SEND_ERROR_MESSAGES, code) ? SEND_ERROR_MESSAGES[code] : undefined;
  if (known) return known;
  const detail = err instanceof Error ? err.message : String(err ?? '');
  return t('chat.sendError.prefix', { error: detail || t('chat.sendError.unknown') });
}
