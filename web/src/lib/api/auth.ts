import { api } from './client';

/** 访问密码凭据的来源：未启用 / 部署方环境变量（只读）/ 密码文件（可改）。 */
export type PasswordSource = 'none' | 'env' | 'file';

/** `GET /api/auth/password-status` 的响应体；**不含**密码、哈希或盐。 */
export interface PasswordStatus {
  enabled: boolean;
  source: PasswordSource;
  /** 当前凭据是不是 scrypt 哈希（`false` = 旧版明文文件，改密码后自动升级）。 */
  hashed: boolean;
  canSet: boolean;
  canChange: boolean;
}

export interface PasswordChangeResult {
  ok: boolean;
  /** 成功即 `true`：所有会话已失效，前端必须回登录页，不能假装还在登录态。 */
  relogin: boolean;
}

/** 读当前凭据来源与能力。未启用密码时无需登录即可读（决定要不要显示风险提示）。 */
export function fetchPasswordStatus(): Promise<PasswordStatus> {
  return api<PasswordStatus>('/api/auth/password-status', { cache: 'no-store' });
}

/**
 * 设置（未启用时）或修改（文件来源时）访问密码。
 *
 * 服务端不签新 Cookie：成功后旧登录态一律作废，调用方负责重载页面回登录页。
 */
export function setOrChangePassword(input: {
  currentPassword?: string;
  newPassword: string;
}): Promise<PasswordChangeResult> {
  return api<PasswordChangeResult>('/api/auth/password', {
    method: 'POST',
    body: input,
  });
}
