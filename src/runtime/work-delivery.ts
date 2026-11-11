/**
 * `app.work` 的三条交付口（G4b-wire）：把相位带出来的 `WorkDelivery` 接到**现有**的回执形状上。
 *
 * 为什么是一个新文件而不是塞进 `platform.ts`：本文件是「薄转调」的落点，H4 的 `delivery-ledger.ts`
 * 接管 `terminal` / `cancel` 时只换 `platform.ts` 里的绑定（两行），不用在 3000 行的 `Platform` 里做手术。
 *
 * 三条口径：
 *
 * 1. **不写状态。** 终态是 `apply`（G1）的活，相位在调这里之前已经写完；这里只写「已经写完之后才能写的东西」：
 *    回执 / 卡片 / journal / `progress` 文案（后者走 `setWorkItemProgress` 的窄 UPDATE，不改 `status`）。
 * 2. **文案与形状逐字沿用旧定义**：工单 `report:<id>[:round]` + `report-copy:` 的 dm 卡（`assignment.ts` 的
 *    `reportWorkOrder`）、分身 `subagent-report:<runId>`（`subagent.ts` 的 `report`）、工单取消的 `app.note`。
 *    卡片 / 回执的幂等继续靠 requestId（D42）：重放撞上同一个 id 不会插第二条。
 * 3. **定时运行不在这里实现**：它走 `delivery.routine` → 平台注入的回调（`settleRoutine` + 现有
 *    `writeReportCard` / `submitWake`），H4 换的是那一层。`cancel` 对定时运行只结一次账（`countRun:false`）。
 *
 * 分身复用的一个旧判定：父工单已终态就丢掉 follow-up（`parentWorkOrderIsTerminal`，§1.3）。
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Conversation, Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import { createLogger } from '../log.js';
import { renderPrompt } from '../prompts/render.js';
import { conversationIdOf } from './ids.js';
import { parentWorkOrderIsTerminal } from './parent-terminal.js';
import { TURN_LIMIT_NO_TEXT, TURN_LIMIT_REASON, failureCopy } from './turn-limit.js';
import { reportCopyRequestId, reportRequestId, subagentReportRequestId } from './work-ids.js';
import type { WorkDelivery, WorkDeliveryPorts } from './work-task.js';

const log = createLogger('work-delivery');
const ctx: Context = BACKGROUND_CONTEXT;

/** 本文件的全部外部能力：库里读一行、拿会话、旧定义最后那几步（蒸馏 / journal / 进度）。 */
export interface WorkDeliveryWiring {
  db: BotDb;
  harness: () => Harness;
  /** 工单完成后排一条记忆蒸馏（旧 `reportWorkOrder` 的最后一步）。 */
  scheduleTaskMemoryDistill?: (taskId: string) => Promise<void>;
  /** 分身的 journal 一句（旧 `subagent.ts` 的 `report`，`onceKey` 让它只写一次）。 */
  appendJournal?: (input: { botId: string; text: string; src: string; onceKey?: string }) => boolean;
  /** 只改 `progress` 的窄写（`work-items-mutate.ts` 的 `setWorkItemProgress`）。 */
  setProgress: (workId: string, progress: string, now: number) => void;
  /** 定时运行的收尾：平台注入（`settleRoutine` + 现有通知），本文件不实现。 */
  routine: (delivery: WorkDelivery) => Promise<void>;
}

export function createWorkDeliveryPorts(wiring: WorkDeliveryWiring): WorkDeliveryPorts {
  return {
    terminal: (delivery) => deliverTerminal(wiring, delivery),
    cancel: (delivery) => deliverCancel(wiring, delivery),
    routine: (delivery) => wiring.routine(delivery),
  };
}

/** 终态回执：工单 → 派单方会话 + 执行方 dm 卡；分身 → 父会话；定时 → 平台注入的 routine 口。 */
async function deliverTerminal(wiring: WorkDeliveryWiring, delivery: WorkDelivery): Promise<void> {
  switch (delivery.kind) {
    case 'assignment':
      await deliverAssignment(wiring, delivery);
      return;
    case 'subagent':
      await deliverSubagent(wiring, delivery);
      return;
    default:
      // 定时运行的终态只走 `delivery.routine`（`workKindPolicy().receipt === 'owner-dm'`）。
      await wiring.routine(delivery);
  }
}

/**
 * 取消回执：display-only，不叫醒模型。
 *
 * - 工单：派单方会话一条 `app.note`（与旧 `abort` 同一句、同一个形状——它本来就没有 requestId）。
 * - 分身：旧 `abort` 什么都不发，这里也不发。
 * - 定时运行：结一次账（`countRun:false`，清坑不 +1），没有 note。
 */
async function deliverCancel(wiring: WorkDeliveryWiring, delivery: WorkDelivery): Promise<void> {
  if (delivery.kind === 'routine_run') {
    await wiring.routine(delivery);
    return;
  }
  if (delivery.kind !== 'assignment') return;

  wiring.setProgress(delivery.workId, '已取消', Date.now());
  const parent = await parentOf(wiring, delivery.originConversationId);
  if (!parent) return;
  await parent.submit(
    {
      type: 'write',
      entry: {
        kind: 'app.note',
        data: { text: `任务 #${delivery.workId}「${delivery.title}」已取消`, level: 'warn', at: Date.now() },
      },
    },
    ctx,
  );
}

/** 工单的回执正文：标题 / 正文 / 页脚三段，与旧 `reportWorkOrder` 拼法逐字相同。 */
async function deliverAssignment(wiring: WorkDeliveryWiring, delivery: WorkDelivery): Promise<void> {
  const task = wiring.db.getTask(delivery.workId);
  const failure = failureOf(delivery);
  const header =
    delivery.status === 'completed'
      ? renderPrompt('events/task-header-completed', { task: { id: delivery.workId, title: delivery.title } })
      : delivery.status === 'timeout'
        ? renderPrompt('events/task-header-timeout', { task: { id: delivery.workId, title: delivery.title } })
        : failure?.header
          ? // 命名失败的标题是动态文本（turn_limit 的文案在 `turn-limit.ts`），留在 TS。
            `[任务 #${delivery.workId} ${failure.header}] ${delivery.title}`
          : renderPrompt('events/task-header-failed', { task: { id: delivery.workId, title: delivery.title } });
  const text = delivery.result.trim();
  const body = failure
    ? text
      ? `${text}\n\n${failure.error}`
      : delivery.failureReason === TURN_LIMIT_REASON
        ? `${TURN_LIMIT_NO_TEXT}\n\n${failure.error}`
        : failure.error
    : text || renderPrompt('events/task-empty');

  // 轮次让回执的 requestId 跟着走：续跑轮复用第一轮的 id 会被底座去重，派单方永远看不到第二条。
  const round = task?.resumeRound ?? 0;
  const parent = await parentOf(wiring, delivery.originConversationId);
  if (parent) {
    await parent.submit(
      {
        type: 'input',
        content: `${header}\n\n${body}\n\n${renderPrompt('events/task-footer')}`,
        whenBusy: 'followUp',
        requestId: reportRequestId(delivery.workId, round),
        entry: {
          kind: 'app.bot-message',
          data: {
            from: task?.toBotId ?? '',
            to: delivery.fromBotId ?? '',
            text: `${header}\n\n${body}`,
            direction: 'reply',
            taskId: delivery.workId,
            at: Date.now(),
          },
        },
      },
      ctx,
    );
  }

  // 执行方 dm 拿一张 display card（`type:'write'`），不叫醒它：工作已经在工单会话里做完了。
  const dm = await parentOf(wiring, delivery.dmConversationId);
  if (dm) {
    try {
      await dm.submit(
        {
          type: 'write',
          requestId: reportCopyRequestId(delivery.workId, round),
          entry: {
            kind: 'app.task-card',
            data: {
              taskId: delivery.workId,
              from: delivery.fromBotId ?? '',
              to: task?.toBotId ?? '',
              title: delivery.title,
              status: delivery.status,
              direction: 'inbound',
              phase: 'delivered',
              summary: body.slice(0, 500),
              at: Date.now(),
            },
          },
        },
        ctx,
      );
    } catch (error) {
      log.warn(`writing the delivery card for task ${delivery.workId} failed`, error);
    }
  }

  if (delivery.status === 'completed') {
    try {
      await wiring.scheduleTaskMemoryDistill?.(delivery.workId);
    } catch (error) {
      log.warn(`scheduling memory distillation for task ${delivery.workId} failed`, error);
    }
  }

  const progress = progressOf(delivery, failure?.progress);
  if (progress !== undefined) wiring.setProgress(delivery.workId, progress, Date.now());
}

/** 分身的回执：父会话一条 follow-up + 完成时的 journal 一句；父工单已终态则整段丢掉（§1.3）。 */
async function deliverSubagent(wiring: WorkDeliveryWiring, delivery: WorkDelivery): Promise<void> {
  const parentCid = delivery.parentConversationId;
  if (parentCid && parentWorkOrderIsTerminal(wiring, parentCid)) {
    log.info(`subagent ${delivery.workId} dropped follow-up: parent work order ${parentCid} is already terminal`);
  } else {
    const parent = await parentOf(wiring, parentCid);
    if (parent) {
      const vars = { run: { id: delivery.workId, title: delivery.title } };
      const header =
        delivery.status === 'completed'
          ? renderPrompt('events/subagent-header-completed', vars)
          : delivery.status === 'timeout'
            ? renderPrompt('events/subagent-header-timeout', vars)
            : renderPrompt('events/subagent-header-failed', vars);
      const body = delivery.result.trim() || renderPrompt('events/subagent-empty');
      await parent.submit(
        {
          type: 'input',
          content: `${header}\n\n${body}\n\n${renderPrompt('events/subagent-footer')}`,
          whenBusy: 'followUp',
          requestId: subagentReportRequestId(delivery.workId),
          entry: {
            kind: 'app.bot-message',
            data: {
              from: delivery.botId,
              to: delivery.botId,
              text: `${header}\n\n${body}`,
              direction: 'reply',
              taskId: delivery.workId,
              notice: 'subagent-done',
              roundStatus: delivery.status === 'completed' ? 'done' : 'unanswered',
              at: Date.now(),
            },
          },
        },
        ctx,
      );
    }
  }

  if (delivery.status === 'completed' && delivery.result.trim()) {
    try {
      wiring.appendJournal?.({
        botId: delivery.botId,
        text: `分身「${delivery.title}」完成：${firstSentenceOf(delivery.result)}`,
        src: `subagent/${delivery.workId}`,
        onceKey: `journaled:subagent:${delivery.workId}`,
      });
    } catch (error) {
      log.warn(`appending the journal line for subagent ${delivery.workId} failed`, error);
    }
  }

  const progress = progressOf(delivery);
  if (progress !== undefined) wiring.setProgress(delivery.workId, progress, Date.now());
}

/** `failed` 才有命名失败文案；其余状态没有（`turn-limit.ts` 的三值规则，D146）。 */
function failureOf(delivery: WorkDelivery): ReturnType<typeof failureCopy> | undefined {
  if (delivery.status !== 'failed') return undefined;
  return failureCopy({
    failureReason: delivery.failureReason,
    turns: delivery.turns,
    maxTurns: delivery.maxTurns,
    errorText: delivery.errorText,
  });
}

/**
 * 终态行上的 `progress` 文案：与旧 `markSettled` 的四个分支同一句（`WorkCard` 读 `status`，派单对话框读
 * `progress`）。取消由 {@link deliverCancel} 写。
 */
function progressOf(delivery: WorkDelivery, failureProgress?: string): string | undefined {
  if (failureProgress) return failureProgress;
  if (delivery.status === 'completed') return '已完成';
  if (delivery.status === 'failed') return delivery.error || '执行中断或失败';
  if (delivery.status === 'timeout') return delivery.error || '执行超时';
  return undefined;
}

/** 一句 journal 文案的前半句：与 `memory/journal.ts` 的 `firstSentence` 同一条（不 import 它是为了不拖整份模块）。 */
function firstSentenceOf(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

/** 拿一个会话；`undefined` 的 id 或坏 handle 都当「没有」（旧定义对 dm 卡也是这么兜的）。 */
async function parentOf(wiring: WorkDeliveryWiring, conversationId: string | undefined): Promise<Conversation | undefined> {
  if (!conversationId) return undefined;
  return (await wiring.harness().conversation(conversationIdOf(conversationId), ctx)) ?? undefined;
}
