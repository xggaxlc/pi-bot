import type { PasswordStatus } from '../../../lib/api/auth';
import { t } from '../../../lib/i18n';

/**
 * 访问密码卡片的纯逻辑（无 React、无网络）：三态判据 + 表单校验。
 *
 * 抽出来是为了让 `SecurityTab` / 单测都能直接钉住口径：卡片只负责取数与提交，规则全在这里。
 */

/** 卡片形态：设置（未启用）/ 修改（密码文件）/ 只读（环境变量管理）。 */
export type PasswordCardMode = 'set' | 'change' | 'managed';

/** 新密码长度上下限，与后端 `src/runtime/auth-service.ts` 的 `validateNewPassword` 同口径。 */
export const AUTH_PASSWORD_MIN_LENGTH = 8;
export const AUTH_PASSWORD_MAX_LENGTH = 200;

export function passwordCardMode(status: PasswordStatus): PasswordCardMode {
  if (status.source === 'env') return 'managed';
  if (status.source === 'file') return 'change';
  return 'set';
}

export interface PasswordDraft {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

export const EMPTY_PASSWORD_DRAFT: PasswordDraft = Object.freeze({
  currentPassword: '',
  newPassword: '',
  confirmPassword: '',
});

/**
 * 提交前的本地校验：返回一句中文错误，或 `null`（可提交）。
 *
 * 只做「不发请求就能判定」的部分；原密码错 / 环境变量托管这类服务端判据一律交给接口，
 * 前端不复制服务端的全部密码规则（重复实现迟早漂移）。
 */
export function validatePasswordDraft(mode: PasswordCardMode, draft: PasswordDraft): string | null {
  if (mode === 'managed') return t('settings.password.errManaged');
  if (mode === 'change' && !draft.currentPassword) return t('settings.password.errCurrentRequired');
  const next = draft.newPassword;
  if (!next) return t('settings.password.errNewRequired');
  if (/[\r\n\0]/.test(next)) return t('settings.password.errNewline');
  if (next !== next.trim()) return t('settings.password.errWhitespace');
  const length = Array.from(next).length;
  if (length < AUTH_PASSWORD_MIN_LENGTH) return t('settings.password.errTooShort', { min: AUTH_PASSWORD_MIN_LENGTH });
  if (length > AUTH_PASSWORD_MAX_LENGTH) return t('settings.password.errTooLong', { max: AUTH_PASSWORD_MAX_LENGTH });
  if (next !== draft.confirmPassword) return t('settings.password.errMismatch');
  if (mode === 'change' && next === draft.currentPassword) return t('settings.password.errSame');
  return null;
}

/** 提交成功后：清登录态并回登录页（唯一的「成功即离开」动作）。 */
export function reloadForRelogin(): void {
  window.location.reload();
}
