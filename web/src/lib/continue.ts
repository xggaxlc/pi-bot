/**
 * 「插话」还是「继续交代 / 重试」：这张工单现在能做什么（R-05，07-web 的 W-i 第一段）。
 *
 * 这里是**纯函数**：不碰 React、不碰网络，根测试（`test/continue-state.test.ts`）直接跑它。卡片（R-06）
 * 只消费 `continueAffordance()` 一个返回值——判定、按钮文案、调用目标三者同源，卡片里不再写第二套
 * status 判断或路由字符串。
 *
 * 判定（D190 收窄 + D263 放宽后）：
 * - `running` → `'interject'`：「插话」，把一句新要求递进这项工作的工单会话。
 * - `failed` + 可续跑的失败原因（`isResumableFailureReason`，即 `turn_limit` / `provider_error`）：
 *   - `turn_limit` → `'continue'`：「继续交代」，这一轮工具轮次用完了，接着跑；
 *   - `provider_error` → `'retry'`：「重试」，供应商刚才拒绝了（配额 / 限流 / 配置），恢复后再试一次。
 *   两者是**同一条路由、同一个任务会话**（`POST /api/tasks/:id/continue`，无 body），只是用户心智不同。
 * - `failed` 的其它失败原因（`unknown` / 空串）→ `null`：后端也不接，别的点下去是 400。
 * - `completed` / `cancelled` / `queued` / `timeout` → `null`（理由见 `continueState()` 的分支注释）。
 *
 * 「哪种失败原因可续跑」的**唯一来源是 `src/contracts/work.ts` 的 `isResumableFailureReason`**（D263），
 * 后端闸门 / CAS / 对账读的是同一份 allowlist；这里连文案分流的字面量也不抄：`provider_error` 走
 * `PROVIDER_ERROR_REASON`（叫「重试」，见 {@link continueState}）。
 */
import { PROVIDER_ERROR_REASON, isResumableFailureReason } from '../../../src/contracts/work.js';
import type { BoardTask } from '../types';
import { t } from './i18n';

/** 这张卡现在能做的手势，`null` = 什么都不显示。 */
export type ContinueAction = 'interject' | 'continue' | 'retry';

/** 按钮文案的唯一来源（07-web-copy §1 第 9 条「短」）。 */
export const CONTINUE_LABELS: Record<ContinueAction, string> = {
  interject: '插话',
  continue: '继续交代',
  retry: '重试',
};

/** `turn_limit` 的口径说明：接着跑，不重派。 */
export function getContinueLabel(action: ContinueAction): string {
  switch (action) {
    case 'interject':
      return t('chat.continue.interject');
    case 'continue':
      return t('chat.continue.continue');
    case 'retry':
      return t('chat.continue.retry');
  }
}
const getContinueNote = () => t('chat.continue.noteContinue');
const getRetryNote = () => t('chat.continue.noteRetry');

/**
 * 「继续交代 / 重试」的唯一路由（`src/routes/tasks.ts:86`）。两种动作共用它：同一会话接着跑。
 *
 * `api.ts` 的 `continueTask()` 也用这个函数拼路径：这条路由只在这里出现一次。
 */
export function continuePath(taskId: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/continue`;
}

/**
 * 「插话」的唯一路由：给一个已存在的会话提交一句话（`src/routes/threads.ts:283`）。
 *
 * 服务端那边是 `message_task` 的 HTTP 等价物——`POST /api/bots/:botId/messages` 带
 * `{ threadId: 工单会话, mode: 'steer' }`，走 `sendUserMessage`（`api.ts` 的 `postMessage`）。
 */
export function interjectPath(botId: string): string {
  return `/api/bots/${encodeURIComponent(botId)}/messages`;
}

/** 卡片要画的那一个入口：动作、文案、调用目标，三者同源。 */
export interface ContinueAffordance {
  action: ContinueAction;
  /** 按钮上那句话，来自 {@link CONTINUE_LABELS}。 */
  label: string;
  method: 'POST';
  /** 已编码好的路由，直接交给 `fetch`。 */
  path: string;
  /**
   * 插话要带上的请求体骨架（正文由输入框补）：`threadId` 是这项工作的工单会话，`mode: 'steer'`
   * 表示插进当前工具轮。`'continue'` / `'retry'` 都没有 body——那条路由不收指令（`src/routes/tasks.ts:83`）。
   */
  body?: { mode: 'steer'; threadId?: string };
  /** 「继续交代 / 重试」旁边那句口径说明，见 {@link continueCaveat}（别的动作没有）。 */
  caveat?: string;
}

/** 这张卡现在能做什么。`null` = 两个手势都不给。 */
export function continueState(task: Pick<BoardTask, 'status' | 'failureReason'>): ContinueAction | null {
  switch (task.status) {
    // 这一轮在跑：能做的只有插话。`message_task` 把正文递进工单会话（`src/runtime/work.ts:446`），
    // 前端等价物是 `POST /api/bots/:botId/messages` + `{threadId, mode:'steer'}`。
    case 'running':
      return 'interject';
    // 停住的行：能接着跑的只有「可续跑的失败原因」那两种（D263 的共享 allowlist：`turn_limit` /
    // `provider_error`），别的失败原因点下去是 400。判据读 `src/contracts/work.ts` 的
    // `isResumableFailureReason`，与后端闸门（`continueTask`）和 CAS 是同一份，不在前端抄字面量。
    //
    // 两者的区分只在**文案**：`turn_limit` 是「这一轮轮次用完了，接着跑」→「继续交代」；
    // `provider_error` 是「供应商刚才拒绝了（配额 / 限流 / 配置），恢复后再试一次」→「重试」。
    // 路由、会话、账本都一样，见 {@link continueAffordance}。
    case 'failed': {
      const reason = task.failureReason;
      if (!isResumableFailureReason(reason)) return null;
      return reason === PROVIDER_ERROR_REASON ? 'retry' : 'continue';
    }
    // 已完成的行不给「继续交代」（D190）：后端没有「给已经结束的工单再收一句话」的入口——那是
    // 07-web-ux §3.3 的 `continueId` / D133，另开一单。这里先回 `null`，不摆一个必被拒的按钮。
    case 'completed':
      return null;
    // 用户自己停的：不给「接着跑」的入口（规格 R-05 明确）。
    case 'cancelled':
      return null;
    // 还没开始。工单会话要等 `open` 才建（`types.ts` 的 `taskConversationId`），此时没有可插话的会话；
    // 续跑那条 CAS 又要求 `from:'failed'`。两条路都不通，而且这一行要改的是派单本身，不是补一句话。
    case 'queued':
      return null;
    // **与 `cancelled` 同类，不是与 `failed` 同类**：超时是墙钟到点的结算，不是模型自己停手。
    // 续跑 CAS 只认 `from:'failed'`，`messageTask` 对终态也只放行 `failed + turn_limit`，所以没有入口。
    case 'timeout':
      return null;
    default:
      return null;
  }
}

/**
 * 「继续交代 / 重试」旁边那句话，一句（`continueAffordance()` 的 `caveat`）。
 *
 * D263 之后**仍然没有「点了后端会拒」的情形**：能出现 `'continue'` / `'retry'` 的两种失败原因正是后端
 * 共享 allowlist 里的那两个。区别只在信息量——`turn_limit` 接着跑就能跑完；`provider_error` 还要
 * 额度 / 鉴权真的恢复，没恢复会再失败一次，所以多说一句。
 */
export function continueCaveat(task: Pick<BoardTask, 'status' | 'failureReason'>): string | undefined {
  const state = continueState(task);
  if (state === 'continue') return getContinueNote();
  if (state === 'retry') return getRetryNote();
  return undefined;
}

/**
 * 卡片要的那一个入口；`null` = 不显示按钮。
 *
 * 只读 `id` / `status` / `toBotId` / `taskConversationId` / `failureReason` 五个字段，
 * 所以看板行（`BoardTask`）与将来的 `WorkItemView` 都能直接喂进来。
 */
export function continueAffordance(
  task: Pick<BoardTask, 'id' | 'status' | 'toBotId' | 'taskConversationId' | 'failureReason'>,
): ContinueAffordance | null {
  const action = continueState(task);
  if (!action) return null;
  const shared = { action, label: getContinueLabel(action), method: 'POST' as const };
  // `continue` 与 `retry` 走**同一条**路由、同一个任务会话，而且都没有 body（D263）。
  const affordance: ContinueAffordance =
    action === 'interject'
      ? { ...shared, path: interjectPath(task.toBotId), body: { mode: 'steer', threadId: task.taskConversationId } }
      : { ...shared, path: continuePath(task.id) };
  const caveat = continueCaveat(task);
  return caveat ? { ...affordance, caveat } : affordance;
}
