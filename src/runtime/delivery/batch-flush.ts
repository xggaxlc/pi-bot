/**
 * 终态回执与批量合并回执的正文模板与 `SubmissionInput` 构造（H4b，D249 / D258）。
 *
 * H4b 原有的 60s 后台批攒刷桶定时器已在 D249/D258 彻底退出；
 * 本模块保留单条与多条批回执的稳定文案格式与 `BatchFlushRow` / `ReceiptInput` 类型，
 * 供 Outbox（`work-receipts.ts`）与外部内容闭合测试共用。
 */
import { neutralizeIdentityPrefixes } from '../../security/external-content.js';
import { renderPrompt } from '../../prompts/render.js';
import type { FailureReason } from '../turn-limit.js';
import { reportRequestId, subagentReportRequestId } from '../work-ids.js';

/** 批里单条正文的截取长度：长结果点开看板 / 工单看，不让一张批回执淹没父会话上下文。 */
export const BATCH_ITEM_TEXT_LIMIT = 500;
/** 跨 `pi.reset` 回执附带的原始任务摘要上限（仅进模型上下文，不进展示正文）。 */
export const CROSS_RESET_SPEC_LIMIT = 200;

export interface BatchFlushRow {
  readonly workId: string;
  readonly kind: 'assignment' | 'subagent';
  /** 终态：`completed` / `timeout` / `failed`。 */
  readonly status: string;
  readonly failureReason?: FailureReason;
  /** `work_items.completed_at`：批窗口时钟。 */
  readonly completedAt: number;
  readonly originConversationId?: string;
  readonly ownerBotId: string;
  readonly executorBotId: string;
  readonly title: string;
  readonly spec?: string;
  readonly createdAt?: number;
  readonly result: string;
  readonly error: string;
  readonly turns?: number;
  /** 工单续跑轮次（`report:<id>:<round>` 的后半段）；分身的回执 id 不带轮次。 */
  readonly resumeRound: number;
}

/** 一条（单个桶的）`requestId`：工单带 round，分身不带（与 `work-ids.ts` 对齐）。 */
export function singleReceiptRequestId(row: BatchFlushRow): string {
  return row.kind === 'assignment'
    ? reportRequestId(row.workId, row.resumeRound)
    : subagentReportRequestId(row.workId);
}

/** 回执正文页脚：从 `prompts/events/receipt-footer.md` 加载。 */
export function receiptFooter(): string {
  return renderPrompt('events/receipt-footer');
}

function truncate(text: string, limit = BATCH_ITEM_TEXT_LIMIT): string {
  return text.length > limit ? text.slice(0, limit) : text;
}

/** `type:'input'` 的提交形状（底座与测试都按这个读；`entry.data` 的差别只有批那三处）。 */
export interface ReceiptInput {
  readonly type: 'input';
  readonly content: string;
  readonly whenBusy: 'followUp';
  readonly requestId: string;
  readonly entry: { readonly kind: 'app.bot-message'; readonly data: Record<string, unknown> };
}

/**
 * 生成跨 `pi.reset` 回执的简短背景提示（仅注入模型上下文 `content`，不改 `entry.data.text` 界面气泡）。
 */
export function formatCrossResetContext(spec: string | undefined, title?: string): string {
  const cleanSpec = neutralizeIdentityPrefixes((spec ?? '').replace(/\s+/g, ' ').trim());
  const cleanTitle = neutralizeIdentityPrefixes((title ?? '').replace(/\s+/g, ' ').trim());
  if (!cleanSpec || cleanSpec === cleanTitle) {
    return '[背景提示：此任务派发于当前话题上下文重置之前。]';
  }
  const clipped =
    cleanSpec.length > CROSS_RESET_SPEC_LIMIT
      ? `${cleanSpec.slice(0, CROSS_RESET_SPEC_LIMIT)}…`
      : cleanSpec;
  return `[背景提示：此任务派发于当前话题上下文重置之前。原始要求摘要：${clipped}]`;
}

/**
 * 长度 1 的回执：单条 input 与单一 `requestId`（带 `taskId` 以折叠工作卡）。
 */
export function singleReceiptInput(input: {
  readonly row: BatchFlushRow;
  readonly text: string;
  readonly requestId: string;
  readonly now: number;
  readonly crossResetContext?: string;
}): ReceiptInput {
  const { row } = input;
  const entryText = input.text;
  const modelCopy = input.crossResetContext ? `${entryText}\n\n${input.crossResetContext}` : entryText;
  const footer = receiptFooter();
  const content = renderPrompt('events/work-receipt', {
    receipt: { kind: row.kind, id: row.workId, status: row.status, copy: modelCopy, footer },
  });
  if (row.kind === 'subagent') {
    return {
      type: 'input',
      content,
      whenBusy: 'followUp',
      requestId: input.requestId,
      entry: {
        kind: 'app.bot-message',
        data: {
          from: row.ownerBotId,
          to: row.ownerBotId,
          text: entryText,
          direction: 'reply',
          taskId: row.workId,
          notice: 'subagent-done',
          roundStatus: row.status === 'completed' ? 'done' : 'unanswered',
          at: input.now,
        },
      },
    };
  }
  return {
    type: 'input',
    content,
    whenBusy: 'followUp',
    requestId: input.requestId,
    entry: {
      kind: 'app.bot-message',
      data: {
        from: row.executorBotId,
        to: row.ownerBotId,
        text: entryText,
        direction: 'reply',
        taskId: row.workId,
        at: input.now,
      },
    },
  };
}

/**
 * 长度 >= 2 的历史兼容/批量回执：`report-batch:` input（不写 `taskId` 以防工作卡吞掉其它项）。
 */
export function batchReceiptInput(input: {
  readonly rows: readonly BatchFlushRow[];
  readonly texts: readonly string[];
  readonly requestId: string;
  readonly flushAt: number;
  readonly crossResetByWorkId?: ReadonlyMap<string, string>;
}): ReceiptInput {
  const items = input.rows.map((row, index) => ({
    workId: row.workId,
    kind: row.kind,
    status: row.status,
    title: row.title,
    failureReason: row.failureReason ?? '',
    text: truncate(input.texts[index] ?? ''),
  }));
  const owner = input.rows[0]?.ownerBotId ?? '';
  const footer = receiptFooter();
  const displayCopy = [`[本窗口 ${items.length} 项回执]`, ...items.map((item) => item.text)].join('\n\n');
  const modelItems = items.map((item) => {
    const note = input.crossResetByWorkId?.get(item.workId);
    return note ? `${item.text}\n${note}` : item.text;
  });
  const modelCopy = [`[本窗口 ${items.length} 项回执]`, ...modelItems].join('\n\n');
  const content = renderPrompt('events/work-batch', {
    batch: { count: String(items.length), copy: modelCopy, footer },
  });
  return {
    type: 'input',
    content,
    whenBusy: 'followUp',
    requestId: input.requestId,
    entry: {
      kind: 'app.bot-message',
      data: {
        direction: 'reply',
        notice: 'work-batch',
        from: owner,
        to: owner,
        at: input.flushAt,
        text: `${displayCopy}\n\n${footer}`,
        batch: { openedAt: input.rows[0]?.completedAt ?? input.flushAt, closedAt: input.flushAt, items },
      },
    },
  };
}
