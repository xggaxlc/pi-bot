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
import { conversationIdOf } from '../domain/conversation-id.js';
import { parentWorkOrderIsTerminal } from './parent-terminal.js';
import {
  EMPTY_FINAL_ERROR,
  PROVIDER_ERROR_EMPTY,
  PROVIDER_ERROR_PREFIX,
  PROVIDER_ERROR_REASON,
  TURN_LIMIT_NO_TEXT,
  TURN_LIMIT_REASON,
  failureCopy,
  type FailureReason,
} from './turn-limit.js';
import { reportCopyRequestId, reportRequestId, subagentReportRequestId } from './work-ids.js';
import type { WorkDelivery, WorkDeliveryPorts, WorkTerminalStatus } from './work-task.js';
import { taskCardModelMessage } from './task-card-context.js';
import { neutralizeIdentityPrefixes } from '../security/external-content.js';
import { SUBAGENT_NO_TEXT } from './work-task-phases/shared.js';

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
  /** 按 Bot id 查询展示名（`app.task-card` 被动上下文标注用）。 */
  botNameOf?: (botId: string) => string | undefined;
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

/**
 * 回执正文的材料（标题句 + 正文）。工单 / 分身两套标题句都从这里出：`report` 相位的单条回执与刷桶器的批条目
 * 用的是**同一份**文案（批里的 `text` 就是它截断 500，账本 §3.3）。
 */
export interface ReceiptCopyInput {
  readonly kind: 'assignment' | 'subagent';
  readonly workId: string;
  readonly status: WorkTerminalStatus;
  readonly title: string;
  readonly result: string;
  /** `work_items.error`：失败时给 `failureCopy` 兜底的那句原文（`provider_error` 用得上）。 */
  readonly error?: string;
  readonly failureReason?: FailureReason;
  readonly turns?: number;
  readonly maxTurns?: number;
  /** 执行会话里的实时失败原文（`liveFailure`）；`provider_error` 的 `errorText` 取它。 */
  readonly errorText?: string;
  /** 空收尾失败时另附的本轮进度文本（非最终结论；`result` 保持空串）。 */
  readonly progressText?: string;
}

function emptyFinalBodyOf(error: string, progressText?: string): string {
  const progress = neutralizeIdentityPrefixes((progressText ?? '').trim());
  return progress ? `${error}

执行过程进度（非最终结论）：
${progress}` : error;
}

function receiptFailureCopyOf(input: ReceiptCopyInput): ReturnType<typeof failureCopy> | undefined {
  if (input.status !== 'failed') return undefined;
  if (input.failureReason === PROVIDER_ERROR_REASON && input.errorText === undefined) {
    const stored = (input.error ?? '').trim();
    if (stored.startsWith(PROVIDER_ERROR_PREFIX) || stored === PROVIDER_ERROR_EMPTY) {
      return { error: stored, progress: '模型服务出错' };
    }
    return failureCopy({ failureReason: input.failureReason, errorText: stored || undefined });
  }
  return failureCopy({
    failureReason: input.failureReason,
    turns: input.turns,
    maxTurns: input.maxTurns,
    errorText: input.errorText,
  });
}

/**
 * 回执正文：标题句 + 正文，**不含页脚**（页脚三种回执共用一句，见 `receiptFooter`）。
 *
 * 与旧 `reportWorkOrder` / `subagent.report` 的拼法逐字相同——这是用户看得见的那几行，别顺手改。
 */
export function receiptCopyOf(input: ReceiptCopyInput): string {
  const title = neutralizeIdentityPrefixes(input.title);
  if (input.kind === 'subagent') {
    const vars = { run: { id: input.workId, title } };
    const header =
      input.status === 'completed'
        ? renderPrompt('events/subagent-header-completed', vars)
        : input.status === 'timeout'
          ? renderPrompt('events/subagent-header-timeout', vars)
          : renderPrompt('events/subagent-header-failed', vars);
    // D233：交付正文里伪造的来源标记降级。
    const errorText = (input.error ?? '').trim();
    const body =
      neutralizeIdentityPrefixes(input.result.trim()) ||
      (input.status === 'failed' && input.error === EMPTY_FINAL_ERROR
        ? emptyFinalBodyOf(input.error, input.progressText)
        : input.status === 'failed' && errorText && errorText !== SUBAGENT_NO_TEXT
          ? neutralizeIdentityPrefixes(errorText)
          : renderPrompt('events/subagent-empty'));
    return `${header}\n\n${body}`;
  }
  const failure = receiptFailureCopyOf(input);
  const header =
    input.status === 'completed'
      ? renderPrompt('events/task-header-completed', { task: { id: input.workId, title } })
      : input.status === 'timeout'
        ? renderPrompt('events/task-header-timeout', { task: { id: input.workId, title } })
        : failure?.header
          ? // 命名失败的标题是动态文本（turn_limit 的文案在 `turn-limit.ts`），留在 TS。
            `[任务 #${input.workId} ${failure.header}] ${title}`
          : renderPrompt('events/task-header-failed', { task: { id: input.workId, title } });
  const text = neutralizeIdentityPrefixes(input.result.trim());
  const body = failure
    ? text
      ? `${text}\n\n${failure.error}`
      : input.failureReason === TURN_LIMIT_REASON
        ? `${TURN_LIMIT_NO_TEXT}\n\n${failure.error}`
        : failure.error
    : text ||
      (input.status === 'failed' && input.error === EMPTY_FINAL_ERROR
        ? emptyFinalBodyOf(input.error, input.progressText)
        : renderPrompt('events/task-empty'));
  return `${header}\n\n${body}`;
}

/** 一条 `WorkDelivery` 的正文材料（相位带过来的那一份，不改写）。 */
export function copyInputOf(delivery: WorkDelivery): ReceiptCopyInput {
  return {
    kind: delivery.kind === 'subagent' ? 'subagent' : 'assignment',
    workId: delivery.workId,
    status: delivery.status,
    title: delivery.title,
    result: delivery.result,
    error: delivery.error,
    ...(delivery.failureReason === undefined ? {} : { failureReason: delivery.failureReason }),
    ...(delivery.turns === undefined ? {} : { turns: delivery.turns }),
    ...(delivery.maxTurns === undefined ? {} : { maxTurns: delivery.maxTurns }),
    ...(delivery.errorText === undefined ? {} : { errorText: delivery.errorText }),
    ...(delivery.progressText ? { progressText: delivery.progressText } : {}),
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
 * 终态交付里「父会话回执 input 之外」的副作用（执行方 DM 卡 / 记忆蒸馏 / journal / 进度文案），
 * 由 ReceiptOutbox 完成单条受控派发后调用，避免二次向父会话提交 `input`。
 */
export async function deliverTerminalSides(wiring: WorkDeliveryWiring, delivery: WorkDelivery): Promise<void> {
  if (delivery.kind === 'assignment') {
    const copy = receiptCopyOf(copyInputOf(delivery));
    await assignmentSides(wiring, delivery, copy);
    return;
  }
  if (delivery.kind === 'subagent') {
    await subagentSides(wiring, delivery);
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
  if (delivery.kind === 'subagent') {
    wiring.setProgress(delivery.workId, '已取消', Date.now());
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
  const copy = receiptCopyOf(copyInputOf(delivery));

  const round = task?.resumeRound ?? 0;
  const parent = await parentOf(wiring, delivery.originConversationId);
  if (parent && delivery.originConversationId) {
    try {
      await parent.submit(
        {
          type: 'input',
          content: renderPrompt('events/work-receipt', {
            receipt: {
              kind: 'assignment',
              id: delivery.workId,
              status: delivery.status,
              copy,
              footer: renderPrompt('events/receipt-footer'),
            },
          }),
          whenBusy: 'followUp',
          requestId: reportRequestId(delivery.workId, round),
          entry: {
            kind: 'app.bot-message',
            data: {
              from: task?.toBotId ?? '',
              to: delivery.fromBotId ?? '',
              text: copy,
              direction: 'reply',
              taskId: delivery.workId,
              at: Date.now(),
            },
          },
        },
        ctx,
      );
    } catch (error) {
      log.warn(`submitting assignment receipt ${delivery.workId} to origin conversation failed`, error);
    }
  }
  await assignmentSides(wiring, delivery, copy);
}

/**
 * 工单终态里「父会话 input 以外」的三步：执行方 dm 的卡片、完成时的记忆蒸馏、`progress` 文案。
 *
 * `copy` 是这条回执的正文（`receiptCopyOf`）：卡片摘要用它的前 500 个字符，与旧形状同值。
 */
async function assignmentSides(wiring: WorkDeliveryWiring, delivery: WorkDelivery, copy: string): Promise<void> {
  const task = wiring.db.getTask(delivery.workId);
  const failure = failureOf(delivery);
  const round = task?.resumeRound ?? 0;
  const body = copy.slice(copy.indexOf('\n\n') + 2);

  // 执行方 dm 拿一张 display card（`type:'write'`），不叫醒它：工作已经在工单会话里做完了。
  const dm = await parentOf(wiring, delivery.dmConversationId);
  if (dm) {
    const at = Date.now();
    const peerBotId = delivery.fromBotId ?? '';
    try {
      await dm.submit(
        {
          type: 'write',
          requestId: reportCopyRequestId(delivery.workId, round),
          entry: {
            kind: 'app.task-card',
            data: {
              taskId: delivery.workId,
              from: peerBotId,
              to: task?.toBotId ?? '',
              title: delivery.title,
              status: delivery.status,
              direction: 'inbound',
              phase: 'delivered',
              summary: body.slice(0, 500),
              at,
            },
            model: taskCardModelMessage({
              direction: 'inbound',
              phase: 'delivered',
              taskId: delivery.workId,
              title: delivery.title,
              peerBotId,
              peerBotName: peerBotId ? wiring.botNameOf?.(peerBotId) : undefined,
              status: delivery.status,
              at,
            }),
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
    // `parentOf` 已经挡掉了空 id，这里再 narrowing 一次是给队列清理用的（它要会话 id 直接读 inbox）。
    if (parent && parentCid) {
      const copy = receiptCopyOf(copyInputOf(delivery));
      try {
        await parent.submit(
          {
            type: 'input',
            content: renderPrompt('events/work-receipt', {
              receipt: {
                kind: 'subagent',
                id: delivery.workId,
                status: delivery.status,
                copy,
                footer: renderPrompt('events/receipt-footer'),
              },
            }),
            whenBusy: 'followUp',
            requestId: subagentReportRequestId(delivery.workId),
            entry: {
              kind: 'app.bot-message',
              data: {
                from: delivery.botId,
                to: delivery.botId,
                text: copy,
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
      } catch (error) {
        log.warn(`submitting subagent receipt ${delivery.workId} to parent conversation failed`, error);
      }
    }
  }
  await subagentSides(wiring, delivery);
}

/** 分身终态里「父会话 input 以外」的两步：完成时的 journal 一句、`progress` 文案。 */
async function subagentSides(wiring: WorkDeliveryWiring, delivery: WorkDelivery): Promise<void> {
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
