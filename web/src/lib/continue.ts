/**
 * 「插话」还是「继续交代」：这张工单现在能做什么（R-05，07-web 的 W-i 第一段）。
 *
 * 这里是**纯函数**：不碰 React、不碰网络，根测试（`test/continue-state.test.ts`）直接跑它。卡片（R-06）
 * 只消费 `continueAffordance()` 一个返回值——判定、按钮文案、调用目标三者同源，卡片里不再写第二套
 * status 判断或路由字符串。
 *
 * 规格（`remaining-work-plan` R-05）给的三条，加上 `queued` / `timeout` 两个由实现判的：
 * - `running`   → `'interject'`：「插话」，把一句新要求递进这项工作的工单会话。
 * - `failed` / `completed` → `'continue'`：「继续交代」，让同一项工作接着跑。
 * - `cancelled` → `null`。
 * - `queued` / `timeout` → `null`（理由写在 `continueState()` 的分支注释里）。
 *
 * **与 D146 那个「继续」按钮不是一回事**：`WorkCard.tsx` 上已有的「继续」只服务「撞轮次上限」
 * （`failed && failureReason === 'turn_limit'`），按规格 §3.3 不合并；本模块是 W-i 的判定。
 * `continueCaveat()` 把两处口径不一致的情形标出来（后端只接 turn_limit 的续跑），要不要收窄由 PM 定。
 */
import type { BoardTask } from '../types';

/** 这张卡现在能做的手势，`null` = 什么都不显示。 */
export type ContinueAction = 'interject' | 'continue';

/** 按钮文案的唯一来源（07-web-copy §1 第 9 条「短」）。 */
export const CONTINUE_LABELS: Record<ContinueAction, string> = {
  interject: '插话',
  continue: '继续交代',
};

/**
 * 「继续交代」的唯一路由（`src/routes/tasks.ts:86`）。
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
   * 表示插进当前工具轮。`'continue'` 没有 body——那条路由不收指令（`src/routes/tasks.ts:83`）。
   */
  body?: { mode: 'steer'; threadId?: string };
  /** 后端可能不接的情形，见 {@link continueCaveat}。 */
  caveat?: string;
}

/** 这张卡现在能做什么。`null` = 两个手势都不给。 */
export function continueState(task: Pick<BoardTask, 'status'>): ContinueAction | null {
  switch (task.status) {
    // 这一轮在跑：能做的只有插话。`message_task` 把正文递进工单会话（`src/runtime/work.ts:446`），
    // 前端等价物是 `POST /api/bots/:botId/messages` + `{threadId, mode:'steer'}`。
    case 'running':
      return 'interject';
    // 规格给的就是「继续交代」。注意后端只接 `failed && failure_reason === 'turn_limit'` 的续跑
    // （`src/runtime/work.ts:542` 那条 CAS），别的组合点下去是 400——不藏起来，见 `continueCaveat()`。
    case 'failed':
    case 'completed':
      return 'continue';
    // 用户自己停的：不给「接着跑」的入口（规格 R-05 明确）。
    case 'cancelled':
      return null;
    // 还没开始。工单会话要等 `open` 才建（`types.ts` 的 `taskConversationId`），此时没有可插话的会话；
    // 续跑那条 CAS 又要求 `from:'failed'`。两条路都不通，而且这一行要改的是派单本身，不是补一句话。
    case 'queued':
      return null;
    // **与 `cancelled` 同类，不是与 `failed` 同类**：超时是墙钟到点的结算，不是模型自己停手。
    // 续跑 CAS 只认 `from:'failed'`，`messageTask` 对终态也只放行 `failed + turn_limit`
    // （`src/runtime/work.ts:446` 的第一个分支），所以点「继续交代」只会拿到「不是轮次上限停住的」。
    case 'timeout':
      return null;
    default:
      return null;
  }
}

/**
 * 规格里那两个「点了后端会拒绝」的情形，一句话原因（卡片当副标题用，也可以不显示）。
 *
 * 这不是第二套判定：`continueState()` 已经答了「显示哪个手势」，这里只答「这个手势后端接不接」，
 * 依据只有一条——`continueTask()` 的 CAS 是 `from:'failed' AND failure_reason='turn_limit'`
 * （`src/runtime/work.ts:542`），`messageTask` 对终态也只放行这一种（同文件 446 行那个分支）。
 * 若要收窄成「只有 turn_limit 才显示」，改 `continueState()` 一行 + 测试一条即可。
 */
export function continueCaveat(task: Pick<BoardTask, 'status' | 'failureReason'>): string | undefined {
  if (task.status === 'completed') {
    return '这项已经完成了：后端目前只能从「撞轮次上限」的没完成状态接着跑。';
  }
  if (task.status === 'failed' && (task.failureReason ?? '') !== 'turn_limit') {
    return '这次停下的原因不是轮次上限，后端不能接着跑。';
  }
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
  const shared = { action, label: CONTINUE_LABELS[action], method: 'POST' as const };
  const affordance: ContinueAffordance =
    action === 'interject'
      ? { ...shared, path: interjectPath(task.toBotId), body: { mode: 'steer', threadId: task.taskConversationId } }
      : { ...shared, path: continuePath(task.id) };
  const caveat = continueCaveat(task);
  return caveat ? { ...affordance, caveat } : affordance;
}
