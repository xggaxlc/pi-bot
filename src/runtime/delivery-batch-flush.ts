/**
 * 刷桶器（C1-h 工单 H4b，D172）：把可合并的工单 / 分身回执攒进一个窗口，一次交给来源会话。
 *
 * 方案：[c1h-h4b-plan.md](../../docs/archive/refactor/c1h-h4b-plan.md) §2.3 / §5；规格：
 * [账本 §3.3](../../docs/archive/refactor/01-spec-workitems-ledger.md)。本模块**只认注入端口**：读候选行、提交、确认、
 * 改 `meta`、时钟、timer、日志。不 import `platform.ts` / `scheduler.ts`，也不读墙钟（`now` 由端口给）。
 *
 * 三条不变量，写歪了就是**重投**或**漏一条**：
 *
 * 1. **`report` 相位不 `sleep`。** 行先落成终态 + `receipt='required'`（与状态同一个 savepoint），窗口只由这里的
 *    timer 刷。父会话忙**不**推迟 `flushAt`：`BATCH_MAX_MS` 的硬顶就是为「一直有活干的父会话」写的。
 * 2. **长度 ≥2 的桶只交一个 `report-batch:` input**，不再交各条自己的 `report:` / `subagent-report:`；长度 1 仍用
 *    原来的 id 与原来的 input 形状（规格 §3.3「桶里只有 1 条：不用批形状」）。
 * 3. **第一交用 {@link BatchFlushPorts.claim} 的多行 CAS，不碰 `receipt_attempts`。** 那个计数是**重交**的次数，
 *    第一交记成 1 的话，真死了的时候巡检抢不到唯一的 `:re`（`delivery-ledger.ts` 的 `setReceiptId` 注释）。
 *
 * 分桶只调 `bucketReceipts`，不复制窗口公式（`min(openedAt + 120_000, lastAt + 60_000)`）。
 */
import { renderPrompt } from '../prompts/render.js';
import { bucketReceipts, type BatchCandidate, type ReceiptBatch } from './delivery-batch.js';
import { confirmReceipt, type ReceiptRecord } from './delivery-confirm.js';
import { SWEEP_FIRST_DELAY_MS, SWEEP_INTERVAL_MS, nextReceiptCheckAt } from './delivery-sweep.js';
import type { FailureReason } from './turn-limit.js';
import { reportBatchRequestId, reportRequestId, subagentReportRequestId } from './work-ids.js';

/** 批里每一条正文的长度上限（账本 §3.3 的 `text`，与执行方 dm 卡的摘要同值）。 */
export const BATCH_ITEM_TEXT_LIMIT = 500;

/**
 * 一条等着送出的可合并终态行（`work_items` 的那几列）。`originConversationId` 是**来源会话**：工单的
 * `fromConversationId`、分身的 `parentConversationId` 是同一列（账本 §3.3）——桶的键就是它，不是 `workId`。
 */
export interface BatchFlushRow {
  readonly workId: string;
  readonly kind: 'assignment' | 'subagent';
  /** 终态：`completed` / `timeout` / `failed`（可合并的才进桶）。 */
  readonly status: string;
  readonly failureReason?: FailureReason;
  /** `work_items.completed_at`：桶的时钟。 */
  readonly completedAt: number;
  readonly originConversationId?: string;
  readonly ownerBotId: string;
  readonly executorBotId: string;
  readonly title: string;
  readonly result: string;
  readonly error: string;
  readonly turns?: number;
  /** 工单续跑轮次（`report:<id>:<round>` 的后半段）；分身的回执 id 不带轮次。 */
  readonly resumeRound: number;
}

/** 这条回执单独交时的正文（标题句 + 正文，**不含页脚**）；`waive` = 这一行不再发。 */
export type BatchTextResult =
  | { readonly action: 'text'; readonly text: string }
  | { readonly action: 'waive'; readonly reason: 'no-origin' | 'parent-terminal' };

/** 一次批提交的形状（`submit` 端口只负责把它送进会话，形状由本模块定）。 */
export interface BatchSubmitRequest {
  readonly requestId: string;
  readonly originConversationId: string;
  readonly rows: readonly BatchFlushRow[];
  /** 与 `rows` 一一对应的正文（**不含页脚**；批里已按 500 截断）。 */
  readonly texts: readonly string[];
  /** 这个桶什么时候该刷（`batch.closedAt` / `data.at`）。 */
  readonly flushAt: number;
  readonly now: number;
}

/** 刷桶器要的外部能力。全部注入：测试用假实现，不真等。 */
export interface BatchFlushPorts {
  /** 注入的墙钟。 */
  now(): number;
  /** 候选行：`kind IN ('assignment','subagent')`、`delivered_at IS NULL`、`receipt='required'`、`receipt_id` 空。 */
  candidates(): Promise<readonly BatchFlushRow[]>;
  /** 这一行的正文；拿不到来源会话 / 分身的父工单已终态 → `waive`。 */
  textOf(row: BatchFlushRow): Promise<BatchTextResult>;
  /**
   * 抢第一交：把桶里**每一行**的 `receipt_id` 都写成同一个 id，条件是它们都还没有 id、`receipt='required'`。
   * 返回 `false` = 另一个刷桶器 / 另一轮扫描先赢了，**不要** `submit`。不碰 `receipt_attempts`。
   */
  claim(request: { readonly workIds: readonly string[]; readonly requestId: string }): boolean;
  /** 真正提交一次（长度 1 用原 id + 原形状，≥2 用批形状，见 {@link singleReceiptInput} / {@link batchReceiptInput}）。 */
  submit(request: BatchSubmitRequest): Promise<void>;
  /** 底座里这个 id 的记录；不存在的 id 返回 `undefined`（不抛）。 */
  record(requestId: string): Promise<ReceiptRecord | undefined>;
  /** 盖章：整桶一次写同一个时间戳（`delivered_at`）。 */
  stamp(workIds: readonly string[], at: number): void;
  /** 排队中：写 `meta.next_check_at`（每行按自己的 `completed_at` 退避）。 */
  nextCheck(rows: readonly BatchFlushRow[], now: number): void;
  /** 这一行不再发（永久放弃）：`receipt` 从 `required` 改成 `waived`。 */
  waive(workIds: readonly string[], reason: 'no-origin' | 'parent-terminal'): void;
  /** 一个进程内 timer。回调可能返回 promise（测试直接 await 它）。 */
  setTimer(callback: () => void | Promise<void>, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  /** 单桶失败时的出口，不静默。 */
  log?(message: string, error?: unknown): void;
  /** 一行一件事的观测记录（方案 §5）：哪条回执进了哪个批、批里几条、结果如何。不打正文。 */
  info?(message: string): void;
  /** 可选：覆盖首扫延迟与常规扫描间隔（测试/快速兜底用）。 */
  readonly firstDelayMs?: number;
  readonly intervalMs?: number;
}

/** 一次扫描的结果。重叠被丢掉时 `scanned` 是 0，且这一次没读库。 */
export interface BatchFlushOutcome {
  readonly skipped: boolean;
  readonly scanned: number;
  /** 这一扫真正交出去的行数（不是桶数：1 个桶 3 行 → `flushed=3`，与日志里的 `n=` 同一口径）。 */
  readonly flushed: number;
  /** 还没到 `flushAt` 的桶数。 */
  readonly pending: number;
}

/** 刷桶器本体：`start()` 之后 30 秒首扫，其后按最近一个 `flushAt` 与 60 秒里的小者排下一拍。 */
export interface BatchFlusher {
  start(): void;
  stop(): void;
  /**
   * 手动扫一次（测试与「启动后立刻对账」用）。重叠时就地返回 `{skipped: true}`。
   *
   * `options.now` 只给测试 / 运维用（「把这个窗口现在刷掉」，例如停机前）：缺省走注入的时钟，不读墙钟。
   * `options.force` 跳过窗口等待立即全部投递，同时保持真实 `now` 作为 `delivered_at` 与 `entry.data.at`。
   */
  scanOnce(options?: { readonly now?: number; readonly force?: boolean }): Promise<BatchFlushOutcome>;
}

/** 单条回执的 requestId：工单带轮次，分身不带（D42 的两个前缀函数，别在这里手写字符串）。 */
export function singleReceiptRequestId(row: BatchFlushRow): string {
  return row.kind === 'assignment'
    ? reportRequestId(row.workId, row.resumeRound)
    : subagentReportRequestId(row.workId);
}

/** 回执页脚（D228）：单条任务、单条分身与批量回执共用 `events/receipt-footer` 这一句。 */
export function receiptFooter(): string {
  return renderPrompt('events/receipt-footer');
}

/** 截断到 `limit` 个字符（`slice` 按 UTF-16 码元，与 dm 卡摘要同一个口径）。 */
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
 * 长度 1 的桶：**原来的**单条 input 与**原来的** requestId（规格 §3.3）。`taskId` 留着——单条本来就会折成一张
 * 工作卡；批不写它（写了会把同窗其它项盖住）。
 */
export function singleReceiptInput(input: {
  readonly row: BatchFlushRow;
  readonly text: string;
  readonly requestId: string;
  readonly now: number;
}): ReceiptInput {
  const { row } = input;
  const entryText = input.text;
  const footer = receiptFooter();
  const content = renderPrompt('events/work-receipt', {
    receipt: { kind: row.kind, id: row.workId, status: row.status, copy: entryText, footer },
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
 * 长度 ≥2 的桶：一个 `report-batch:` input，**不交**各条自己的回执（规格 §3.3 的那段正文与 `entry.data`）。
 *
 * `data.at` 用 `flushAt` 而不是「现在」：重放（崩溃、重启、两个刷桶器重叠）重算出来的是同一个时刻。
 */
export function batchReceiptInput(input: {
  readonly rows: readonly BatchFlushRow[];
  readonly texts: readonly string[];
  readonly requestId: string;
  readonly flushAt: number;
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
  const content = renderPrompt('events/work-batch', {
    batch: { count: String(items.length), copy: displayCopy, footer },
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
        // 不写 `taskId`：写了会按协作的时间线规则折进一张工作卡，把同窗其它项盖住（账本 §3.3）。
        batch: { openedAt: input.rows[0]?.completedAt ?? input.flushAt, closedAt: input.flushAt, items },
      },
    },
  };
}

/**
 * 造一个刷桶器。**不自动启动**：接线方显式 `start()`（`platform.start()` 里那一行），所以本模块单独合进来时
 * 一个 timer 都没有。
 */
export function createBatchFlusher(ports: BatchFlushPorts): BatchFlusher {
  let timer: unknown;
  let stopped = true;
  let busy = false;
  let scheduled = false;
  /** 这一扫记下来的「最近一个还没到的 `flushAt`」，用来排下一拍。 */
  let nextFlushAt = Number.POSITIVE_INFINITY;

  /** 一条桶到点之后的一次交付：取正文 → 抢 id → 提交 → 按 H1 确认。 */
  const flushBucket = async (
    origin: string,
    bucket: ReceiptBatch,
    rows: readonly BatchFlushRow[],
    now: number,
    force = false,
  ): Promise<number> => {
    const byId = new Map(rows.map((row) => [row.workId, row]));
    const texts = new Map<string, string>();
    let dropped: string[] = [];
    for (const item of bucket.items) {
      const row = byId.get(item.workId);
      if (row === undefined) continue;
      try {
        const text = await ports.textOf(row);
        if (text.action === 'text') {
          texts.set(row.workId, text.text);
          continue;
        }
        if (text.reason === 'no-origin') {
          // 整桶的收件人都不在：一条都发不出去（同一来源会话），整桶 waived。
          const all = bucket.items.map((one) => one.workId);
          ports.waive(all, 'no-origin');
          for (const workId of all) ports.info?.(`waive work=${workId} reason=no-origin`);
          return 0;
        }
        dropped.push(row.workId);
      } catch (error) {
        // 单行解析失败不拖累整桶：这一行留给下一扫（不 waive，那不是永久放弃）。
        ports.log?.(`刷桶：${row.workId} 取正文失败`, error);
      }
    }
    if (dropped.length > 0) {
      // 分身的父工单已终态：这一行不再发，桶要**重新**算长度和 id（3 条掉 1 条就退回单条形状）。
      ports.waive(dropped, 'parent-terminal');
      for (const workId of dropped) ports.info?.(`waive work=${workId} reason=parent-terminal`);
      const remaining = bucket.items.filter((item) => texts.has(item.workId));
      if (remaining.length === 0) return 0;
      let flushed = 0;
      for (const next of bucketReceipts(remaining)) {
        if (!force && now < next.flushAt) {
          nextFlushAt = Math.min(nextFlushAt, next.flushAt);
          continue;
        }
        flushed += await flushBucket(origin, next, rows, now, force);
      }
      return flushed;
    }

    const ordered = bucket.items.map((item) => byId.get(item.workId)).filter((row): row is BatchFlushRow => row !== undefined);
    if (ordered.length === 0) return 0;
    const requestId =
      ordered.length >= 2
        ? reportBatchRequestId(origin, bucket.openedAt)
        : singleReceiptRequestId(ordered[0]!);
    const workIds = ordered.map((row) => row.workId);
    if (!ports.claim({ workIds, requestId })) {
      ports.log?.(`刷桶：${requestId} 已经被另一次扫描抢走，本轮不提交`);
      return 0;
    }
    const requested = ordered.map((row) => texts.get(row.workId) ?? '');
    await ports.submit({
      requestId,
      originConversationId: origin,
      rows: ordered,
      texts: ordered.length >= 2 ? requested.map((text) => truncate(text)) : requested,
      flushAt: bucket.flushAt,
      now,
    });
    let result = 'submitted';
    try {
      const record = await ports.record(requestId);
      const verdict = confirmReceipt({ requestId, record, now });
      if (verdict.action === 'stamp') {
        ports.stamp(workIds, verdict.deliveredAt);
        ports.info?.(`stamp requestId=${requestId} n=${ordered.length} deliveredAt=${verdict.deliveredAt}`);
      } else if (verdict.action === 'observe') {
        ports.nextCheck(ordered, now);
        result = 'queued';
        const nextCheckAt = Math.max(...ordered.map((row) => nextReceiptCheckAt({ completedAt: row.completedAt, now })));
        ports.info?.(
          `flush origin=${origin} openedAt=${bucket.openedAt} flushAt=${bucket.flushAt} n=${ordered.length} ` +
            `ids=${workIds.join(',')} requestId=${requestId} result=queued nextCheckAt=${nextCheckAt}`,
        );
        return ordered.length;
      }
    } catch (error) {
      // id 已经写下了：确认失败只是「还没盖章」，巡检会按同一个 id 再看（不在这里改 id、不改回 NULL）。
      ports.log?.(`刷桶：${requestId} 提交之后确认失败`, error);
    }
    ports.info?.(
      `flush origin=${origin} openedAt=${bucket.openedAt} flushAt=${bucket.flushAt} n=${ordered.length} ` +
        `ids=${workIds.join(',')} requestId=${requestId} result=${result}`,
    );
    return ordered.length;
  };

  const scanOnce = async (options?: { readonly now?: number; readonly force?: boolean }): Promise<BatchFlushOutcome> => {
    // 旗标先看再置：同一 tick 里第二次调用（或上一扫还没 await 完）就地返回，连 `candidates()` 都不读。
    if (busy) return { skipped: true, scanned: 0, flushed: 0, pending: 0 };
    busy = true;
    try {
      const now = options?.now ?? ports.now();
      const force = options?.force === true;
      const rows = await ports.candidates();
      nextFlushAt = Number.POSITIVE_INFINITY;
      const byOrigin = new Map<string, BatchFlushRow[]>();
      const noOrigin: string[] = [];
      for (const row of rows) {
        const origin = row.originConversationId;
        if (origin === undefined || origin === '') {
          noOrigin.push(row.workId);
          continue;
        }
        const group = byOrigin.get(origin);
        if (group === undefined) byOrigin.set(origin, [row]);
        else group.push(row);
      }
      if (noOrigin.length > 0) {
        // 来源会话没有（迁移留下的空列）：不进桶，永久放弃（规格 §2.3 的 `waived`）。
        ports.waive(noOrigin, 'no-origin');
        for (const workId of noOrigin) ports.info?.(`waive work=${workId} reason=no-origin`);
      }
      let flushed = 0;
      let pending = 0;
      for (const [origin, group] of byOrigin) {
        // 分桶前先滤掉不可合并的（`bucketReceipts` 自己也会滤）：`turn_limit` / 取消 / 定时永不进桶。
        const candidates: BatchCandidate[] = group.map((row) => ({
          workId: row.workId,
          kind: row.kind,
          status: row.status,
          failureReason: row.failureReason,
          completedAt: row.completedAt,
        }));
        for (const bucket of bucketReceipts(candidates)) {
          if (!force && now < bucket.flushAt) {
            pending += 1;
            nextFlushAt = Math.min(nextFlushAt, bucket.flushAt);
            continue;
          }
          flushed += await flushBucket(origin, bucket, group, now, force);
        }
      }
      if (pending > 0) ports.info?.(`pending origins=${pending} nextFlushAt=${nextFlushAt}`);
      return { skipped: false, scanned: rows.length, flushed, pending };
    } finally {
      busy = false;
    }
  };

  const tick = (): Promise<void> => {
    scheduled = false;
    return scanOnce({ force: true })
      .catch((error) => {
        // 整次扫描失败（`candidates()` 自己抛）：记一笔，等下一刻。定时器不能因为一次失败就停。
        ports.log?.('刷桶：整次扫描失败', error);
      })
      .then(() => {
        if (!stopped) schedule(delayOf());
      });
  };

  /** 下一拍：最近的 `flushAt` 与兜底周期取小；没有在等的桶就常规节拍。 */
  const delayOf = (): number => {
    const interval =
      ports.intervalMs ??
      (process.env.PI_BATCH_FLUSH_INTERVAL_MS ? Number(process.env.PI_BATCH_FLUSH_INTERVAL_MS) : SWEEP_INTERVAL_MS);
    if (!Number.isFinite(nextFlushAt)) return interval;
    const wait = nextFlushAt - ports.now();
    return Math.min(interval, Math.max(wait, 1_000));
  };

  const schedule = (delayMs: number): void => {
    scheduled = true;
    timer = ports.setTimer(tick, delayMs);
  };

  return {
    start(): void {
      if (!stopped) return;
      stopped = false;
      const firstDelay =
        ports.firstDelayMs ??
        (process.env.PI_BATCH_FLUSH_FIRST_DELAY_MS
          ? Number(process.env.PI_BATCH_FLUSH_FIRST_DELAY_MS)
          : SWEEP_FIRST_DELAY_MS);
      // 与巡检同一个首扫延迟：让启动期的对账先跑完（账本 §3.2）。
      if (!scheduled) schedule(firstDelay);
    },
    stop(): void {
      stopped = true;
      if (!scheduled) return;
      scheduled = false;
      ports.clearTimer(timer);
      timer = undefined;
    },
    scanOnce,
  };
}
