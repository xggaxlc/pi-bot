/**
 * 侧栏「可更新」角标的判断规则。
 *
 * 角标只是提示，**绝不触发升级**：升级永远由用户在「设置-关于」里自己点。这里的规则全部是纯函数
 * （时间与隐藏状态都从外面传进来），所以能脱离 React / DOM 在根测试里跑，见 `test/update-badge.test.ts`。
 */

/**
 * 前端轮询节奏：12 分钟。
 *
 * 比服务端成功缓存 TTL（10 分钟）略长一点，避免每次都恰好撞在过期边缘、白跑一次回源；
 * 和 10 分钟同量级，意味着「远端有了新提交」最多十几分钟后角标就出现。
 */
export const UPDATE_POLL_TTL_MS = 12 * 60 * 1000;

/** 角标只看这两件事：有没有更新、这次查询是不是失败。其余字段与展示无关。 */
export interface UpdateBadgeStatus {
  hasUpdate?: boolean;
  error?: unknown;
}

/**
 * 是否显示角标。
 *
 * 只认 `hasUpdate === true`：查询失败（结果里带 `error`）与「确实没有更新」一律不显示，
 * 也**不显示「已是最新」**——那是有更新时才需要说话的角标，平时应该彻底安静。
 */
export function shouldShowUpdateBadge(result: UpdateBadgeStatus | null | undefined): boolean {
  if (!result) return false;
  if (result.error) return false;
  return result.hasUpdate === true;
}

export interface ShouldPollUpdateInput {
  /** 当前时间（毫秒）。 */
  now: number;
  /** 上次查询**开始**的时间；`null` 表示本次会话还没查过（启动后第一次）。 */
  lastCheckedAt: number | null;
  /** `document.hidden`：页面在后台时不查，省流量也不惊动 `git fetch`。 */
  hidden: boolean;
  /** 覆盖轮询间隔；默认 `UPDATE_POLL_TTL_MS`。 */
  ttlMs?: number;
}

/**
 * 这一拍该不该去查更新。
 *
 * - 页面在后台 → 不查（回到可见时由同一个判断补查，距上次超过 TTL 才真的去问）。
 * - 还没查过 → 查（启动后第一次）。
 * - 距上次查询不足 TTL → 不查（邻居这一拍只是定时器空转）。
 */
export function shouldPollUpdate(input: ShouldPollUpdateInput): boolean {
  const { now, lastCheckedAt, hidden, ttlMs = UPDATE_POLL_TTL_MS } = input;
  if (hidden) return false;
  if (lastCheckedAt === null || !Number.isFinite(lastCheckedAt)) return true;
  return now - lastCheckedAt >= ttlMs;
}
