/**
 * 工作卡上的手势（插话 / 继续交代 / 重试）怎么真的发出去（R-06，07-web W-i 第二段）。
 *
 * 三层，判定仍然只有一处：
 * 1. {@link workAffordance} 是**适配器** —— 把卡片视图 + 看板行拼成 `continueAffordance()` 要的那五个字段，
 *    顺手挡掉几种「没有手势」的情形（分身卡 / 状态未知 / 没有工单会话）。这里**没有任何 status 分支**：
 *    「在跑 → 插话、可续跑的失败 → 继续交代 / 重试」仍然只在 `lib/continue.ts` 一处（D190，R-05，D263）。
 * 2. {@link runWorkGesture} —— 一次点击 = 一次请求。`'continue'` / `'retry'` 走 `api.ts` 的 `continueTask()`
 *    （同一路由、无 body），`'interject'` 走 `continueAffordance().path`（**路由字符串只出现在
 *    `continue.ts`**）+ 输入框那句话。
 *    失败时把服务端原话带回去，调用方画在卡上 —— 不吞异常。
 * 3. {@link createWorkGestureGate} —— 同一下点两次只发一次（真正的幂等在后端那条同步 UPDATE，D146）。
 *
 * 卡片（`features/board/WorkCard`）只从这里拿结果，
 * 不写 `status === …`、也不写路由字符串。
 */
import type { BoardTask } from '../types';
import type { WorkCardView } from './workCard';
import { continueAffordance, type ContinueAffordance } from './continue';
import { api, continueTask } from './api';
import { t as translate } from './i18n';

/** 卡片能提供的那两个字段（`WorkCardView.status` 可能是 `undefined` = 不知道，D189）。 */
export type WorkAffordanceCard = Pick<WorkCardView, 'direction' | 'status'>;

/**
 * 这项工作的那**一个**手势；`null` = 什么都不显示。
 *
 * 只做适配与「目标不存在」的过滤，**不做状态判定**：
 * - 没有看板行 → `null`：没有 `id` / `toBotId` / 工单会话，凑不出调用目标；
 * - 分身卡 → `null`：私有分身不是工单，没有可插话的工单会话（D131）；
 * - 状态未知 → `null`：不知道是在跑还是已经停住，不摆一个猜出来的按钮（D189）；
 * - 插话但工单会话还没建（`taskConversationId` 空）→ `null`：`threadId` 缺省会把话递进 DM，目标就错了。
 */
export function workAffordance(card: WorkAffordanceCard, task?: BoardTask): ContinueAffordance | null {
  if (!task) return null;
  if (card.direction === 'subagent') return null;
  if (!card.status) return null;
  const affordance = continueAffordance({
    id: task.id,
    status: card.status,
    toBotId: task.toBotId,
    taskConversationId: task.taskConversationId,
    failureReason: task.failureReason,
  });
  if (affordance?.action === 'interject' && !affordance.body?.threadId) return null;
  return affordance;
}

/**
 * 按钮文案拆成「动词 + 后缀」，卡与详情共用一份，视觉上连续（动词实心、后缀浅一档）。
 *
 * 为什么不留一整个字符串：既有断言 `>继续<`（`test/web-render-workcard.test.ts`，R-06 要求那 12 例
 * 一条不改）钉着「继续」这个词单独成节点；文案的唯一来源仍是 `CONTINUE_LABELS`，这里只负责切。
 */
export function splitGestureLabel(label: string): { verb: string; rest: string } {
  for (const verb of [translate('ws.work.gestureVerbContinue'), '继续', '繼續', 'Continue']) {
    if (label.startsWith(verb)) return { verb, rest: label.slice(verb.length) };
  }
  return { verb: label, rest: '' };
}

/** 「同一下点两次只发一次」的闸（与 `lib/decisionAnswer` 的 `DecisionGate` 同形）。 */
export interface WorkGestureGate {
  has(key: string): boolean;
  begin(key: string): boolean;
  end(key: string): void;
}

/** 新建一道闸。组件用 `useRef` 持有一个，测试直接 new 一个。 */
export function createWorkGestureGate(): WorkGestureGate {
  const inFlight = new Set<string>();
  return {
    has: (key) => inFlight.has(key),
    begin: (key) => {
      if (inFlight.has(key)) return false;
      inFlight.add(key);
      return true;
    },
    end: (key) => {
      inFlight.delete(key);
    },
  };
}

/** 一次手势的结果：`sent` = 真的发了请求（被闸挡下 / 本地校验没过时是 `false`）。 */
export interface WorkGestureResult {
  ok: boolean;
  sent: boolean;
  /** 失败时给用户看的一句话（服务端原话优先，网络错误次之，绝不空着）。 */
  message?: string;
  /** `'continue'` / `'retry'` 的回执：这一行已经 `running`，这次点击没有开新的一轮（D146）。 */
  already?: boolean;
  /** `'continue'` / `'retry'` 的回执：续跑的是第几轮。 */
  round?: number;
  /** 被重入闸挡下，没有发请求。 */
  skipped?: boolean;
}

/** {@link runWorkGesture} 的入参。 */
export interface WorkGestureInput {
  /** `workAffordance()` 的返回值（判定与路由都在里面）。 */
  affordance: ContinueAffordance;
  /** 这一行的 id（`continueTask()` 用它拼路由，`continue.ts` 是唯一拼的地方）。 */
  taskId: string;
  /** `'interject'` 要带上的那句话（正文由输入框给）。`'continue'` / `'retry'` 忽略它。 */
  text?: string;
  /** 重入闸；不给就不去重（测试里想量「两次点击几次请求」时可以不给）。 */
  gate?: WorkGestureGate;
}

/**
 * 点一次 = 发一次。**不重试、不吞异常**：失败时把原因原样返回，调用方画在卡上。
 *
 * - `'continue'` / `'retry'`：`continueTask(taskId)`（`POST /api/tasks/:id/continue`，无 body；幂等在后端那条
 *   UPDATE）。两种动作走同一条路由、同一个任务会话（D263），差别只在按钮文案；
 * - `'interject'`：`POST {affordance.path}`（`/api/bots/:botId/messages`）带
 *   `{ mode: 'steer', threadId: 工单会话, text }`，走 `sendUserMessage`。
 */
export async function runWorkGesture(input: WorkGestureInput): Promise<WorkGestureResult> {
  const { affordance, taskId, gate } = input;
  const key = `${affordance.action}:${taskId}`;
  if (gate && !gate.begin(key)) {
    return { ok: false, sent: false, skipped: true, message: translate('ws.work.gestureInFlight') };
  }
  try {
    if (affordance.action === 'continue' || affordance.action === 'retry') {
      const result = await continueTask(taskId);
      return { ok: true, sent: true, already: result?.already, round: result?.round };
    }
    const text = (input.text ?? '').trim();
    if (!text) return { ok: false, sent: false, message: translate('ws.work.gestureEmptyNote') };
    await api(affordance.path, { method: 'POST', body: { ...affordance.body, text } });
    return { ok: true, sent: true };
  } catch (error) {
    return { ok: false, sent: true, message: error instanceof Error ? error.message : String(error) };
  } finally {
    if (gate) gate.end(key);
  }
}
