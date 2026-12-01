import type { PasswordStatus } from './api/auth';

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
  if (mode === 'managed') return '访问密码由部署环境变量管理，无法在此修改';
  if (mode === 'change' && !draft.currentPassword) return '请输入当前密码';
  const next = draft.newPassword;
  if (!next) return '请输入新密码';
  if (/[\r\n\0]/.test(next)) return '密码不能包含换行符';
  if (next !== next.trim()) return '密码首尾不能包含空格等空白字符';
  const length = Array.from(next).length;
  if (length < AUTH_PASSWORD_MIN_LENGTH) return `新密码至少 ${AUTH_PASSWORD_MIN_LENGTH} 个字符`;
  if (length > AUTH_PASSWORD_MAX_LENGTH) return `新密码最多 ${AUTH_PASSWORD_MAX_LENGTH} 个字符`;
  if (next !== draft.confirmPassword) return '两次输入的新密码不一致';
  if (mode === 'change' && next === draft.currentPassword) return '新密码不能与当前密码相同';
  return null;
}

/** 提交成功后：清登录态并回登录页（唯一的「成功即离开」动作）。 */
export function reloadForRelogin(): void {
  window.location.reload();
}
