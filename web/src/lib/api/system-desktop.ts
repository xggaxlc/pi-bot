import type {
  StaleWorkReport,
  SystemChangelogResponse,
  SystemVersionInfo,
  UpdateCheckResult,
  UpgradeLogResponse,
  UpgradeResult,
  UpgradeStatusResponse,
} from '../../types';
import { api } from './client';

export function getSystemVersion(options: { signal?: AbortSignal } = {}): Promise<SystemVersionInfo> {
  // 版本/更新状态必须每次回源：关于页每次打开都要看到真实情况，不能被中间层缓存成旧的。
  return api<SystemVersionInfo>('/api/system/version', { cache: 'no-store', signal: options.signal });
}

export function getSystemChangelog(options: { signal?: AbortSignal } = {}): Promise<SystemChangelogResponse> {
  return api<SystemChangelogResponse>('/api/system/changelog', { cache: 'no-store', signal: options.signal });
}

export function getUpdateStatus(options: { force?: boolean } = {}): Promise<UpdateCheckResult> {
  // 默认走服务端缓存（成功 10min / 失败 60s）：这个请求会去远端取最新提交，每次回源都是一次 git fetch。
  // `force` 只给关于页的「检查更新」按钮用——用户主动点的时候必须看到真实结果。
  const query = options.force ? '?force=1' : '';
  return api<UpdateCheckResult>(`/api/system/update-status${query}`, { cache: 'no-store' });
}

export function triggerUpgrade(body: { target?: string } = {}): Promise<UpgradeResult> {
  return api<UpgradeResult>('/api/system/upgrade', {
    method: 'POST',
    ...(body.target ? { body: { target: body.target } } : {}),
  });
}

export function getUpgradeStatus(options: { signal?: AbortSignal } = {}): Promise<UpgradeStatusResponse> {
  return api<UpgradeStatusResponse>('/api/system/upgrade-status', {
    cache: 'no-store',
    signal: options.signal,
  });
}

export function getUpgradeLog(options: { signal?: AbortSignal } = {}): Promise<UpgradeLogResponse> {
  return api<UpgradeLogResponse>('/api/system/upgrade-log', {
    cache: 'no-store',
    signal: options.signal,
  });
}

/**
 * 卡住的运行行（G-31）。只在打开「设置 → 关于」时查一次：这不是轮询接口，而且后台每分钟自己扫一轮。
 * 服务端扫描失败会回 500 + `ok:false`，`api()` 会抛错——调用方要显示「查不到」，不能当成「没有」。
 */
export function getStaleWork(): Promise<StaleWorkReport> {
  return api<StaleWorkReport>('/api/system/stale-work', { cache: 'no-store' });
}
