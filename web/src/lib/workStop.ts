/**
 * 「停止这一条」（R-12，07-web-ux §3.4 的第二档停止：只停**这一项**）。
 *
 * 三档停止里，本文件管的是工作卡上的那一个：
 * 1. 输入框的 ■ = 停这一轮回答（`conversation.abort`，不碰后台工作，D131.4，现状不动）；
 * 2. 工作卡上的「停止这一条」= `POST /api/tasks/:id/cancel` → `Platform.cancelTask` →
 *    `WorkService.cancelTask`：目标行落 `cancelled`，再沿**它自己的工单会话**（`taskConversationId`）
 *    扫它派出去的下游（D131 的 parent 级联）。**同会话里的兄弟行一行都不碰** —— 这是 R-12 的验收重点
 *    （`test/stop-single.test.ts` 的正控）；
 * 3. 「全部停止」= `stopAllWork`（另一个入口，语义一字未动）。
 *
 * 后端那条路由早就在（`src/routes/tasks.ts` 的 `POST /api/tasks/:id/cancel`，第 2 条那套编排），本单**没有**
 * 新造状态机、也没加接口：要补的是「入口」。所以这里与「插话 / 继续交代」同一个做法（R-06 / D190）——
 * 判定、文案、路由三者同源，卡片只渲染；卡片里**不许**再写第二份 `status === …`。
 *
 * 两个后端细节决定了这里的形状：
 * - 这条路由**失败也回 200**（`{ok: false, message}`，`test/cancel-queued-phase.test.ts` 钉着这个形状），
 *   所以不能拿 HTTP 状态当成功：`ok` 只认响应体里那个字段（见 {@link runWorkStop}）。
 * - `queued` 的行也能停（`cancelTask` 对排队阶段走 `queued→cancelled`，D170 的账本审计一条不少）。
 */
import type { BoardTask } from '../types';
import type { WorkCardView } from './workCard';
import { api } from './api';
import { type WorkGestureGate } from './workGesture';
import { t as translate } from './i18n';

/** 这张卡现在能做的手势。目前只有一个 —— 留着这个类型是为了与 `continue.ts` 的 `ContinueAction` 同形。 */
export type StopAction = 'stop';

/** 按钮文案的唯一来源（07-web-copy §1 第 9 条「短」）。 */
export const STOP_LABELS: Record<StopAction, string> = { stop: '停止' };
export const getStopLabel = (): string => translate('ws.work.stopBtn');

/** 请求体里那句原因：看板行的 `progress` 会写成「已取消：用户停止」。 */
export const STOP_REASON = '用户停止';

/**
 * 单条停止的唯一路由（`src/routes/tasks.ts` 的 `POST /api/tasks/:id/cancel`）。
 *
 * 这条路由只在这里出现一次：卡片、详情、测试都从这里拿，别再各自拼一遍。
 */
export function stopPath(taskId: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/cancel`;
}

/**
 * 这一行现在能不能单条停止。`null` = 不给入口。
 *
 * `queued` 也算（还没开跑的行同样能取消）；四个终态一律 `null` —— 后端对它们只回
 * 「已结束（…），不能再取消」，摆一个必被拒的按钮就是在骗人。
 */
export function stopState(task: Pick<BoardTask, 'status'>): StopAction | null {
  return task.status === 'queued' || task.status === 'running' ? 'stop' : null;
}

/** 卡片要画的那一个入口：动作、文案、调用目标，三者同源。 */
export interface StopAffordance {
  action: StopAction;
  /** 按钮上那句话，来自 {@link STOP_LABELS}。 */
  label: string;
  method: 'POST';
  /** 已编码好的路由，直接交给 `api()`。 */
  path: string;
  /** 原因：写进看板行的 `progress`（「已取消：用户停止」）。 */
  body: { reason: string };
}

/** 卡片要的那一个入口；`null` = 不显示按钮。判定只看 `status`（唯一判据在 {@link stopState}）。 */
export function stopAffordance(task: Pick<BoardTask, 'id' | 'status'>): StopAffordance | null {
  const action = stopState(task);
  if (!action) return null;
  return {
    action,
    label: getStopLabel(),
    method: 'POST',
    path: stopPath(task.id),
    body: { reason: STOP_REASON },
  };
}

/**
 * 卡片这一侧要的那个入口。**适配器，不做状态判定**（判定在 {@link stopState}）：
 *
 * - 没有看板行 → `null`：没有 `id`，凑不出调用目标；
 * - 分身卡 → `null`：私有分身不是工单，停它要走 `/api/subagents/:id/cancel`（另一条路由，本单不做）；
 * - 状态未知（`undefined`，D189）→ `null`：不摆一个猜出来的按钮。
 */
export function cardStopAffordance(
  card: Pick<WorkCardView, 'direction' | 'status'>,
  task?: BoardTask,
): StopAffordance | null {
  if (!task) return null;
  if (card.direction === 'subagent') return null;
  if (!card.status) return null;
  return stopAffordance({ id: task.id, status: card.status });
}

/** 一次停止的结果。`sent === false` 说明**没有发请求**（被重入闸挡下）。 */
export interface WorkStopResult {
  /** 服务端说停好了（`ok` 只认响应体里那个字段，不认 HTTP 200）。 */
  ok: boolean;
  /** 真的发了请求。 */
  sent: boolean;
  /** 被重入闸挡下。 */
  skipped?: boolean;
  /** 失败时给用户看的一句话（服务端原话优先，网络错误次之，绝不空着）。 */
  message?: string;
}

/** {@link runWorkStop} 的入参。 */
export interface WorkStopInput {
  taskId: string;
  /**
   * 重入闸。与 `runWorkGesture` 用的是**同一个工厂**（{@link createWorkGestureGate}，`Set` 语义：同一个
   * tick 里的两次点击都读得到最新集合）。不给就不去重 —— 测试要量「两次点击几次请求」时才不给。
   */
  gate?: WorkGestureGate;
  /** 请求真的发出那一刻回调（组件用它置灰按钮）。被闸挡下的那次**不会**回调。 */
  onStart?: () => void;
}

/**
 * 点一次 = 发一次。**不重试、不吞异常**：失败时把服务端原话交回去，调用方画在卡上。
 *
 * 幂等不在前端：后端对已经终态的行回 `{ok:false, message:'已结束…'}`（不会写第二遍）；这里只负责
 * 「同一下点两次不发两个请求」和「把拒绝原因带出来」。
 */
export async function runWorkStop(input: WorkStopInput): Promise<WorkStopResult> {
  const key = `stop:${input.taskId}`;
  if (input.gate && !input.gate.begin(key)) {
    return { ok: false, sent: false, skipped: true, message: translate('ws.work.gestureInFlight') };
  }
  try {
    // 路由与行的状态无关（能不能停由 `stopState()` 在渲染时判定），所以这里直接用 `stopPath()`：
    // 一条路由只在一个地方拼。
    input.onStart?.();
    const result = await api<{ ok?: boolean; message?: string }>(stopPath(input.taskId), {
      method: 'POST',
      body: { reason: STOP_REASON },
    });
    const ok = result?.ok !== false;
    return {
      ok,
      sent: true,
      message: ok ? result?.message : result?.message || translate('ws.work.stopFailed'),
    };
  } catch (error) {
    return { ok: false, sent: true, message: error instanceof Error ? error.message : String(error) };
  } finally {
    input.gate?.end(key);
  }
}
