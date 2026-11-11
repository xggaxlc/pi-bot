import type { StaleRunningCandidate } from '../db.js';
import { createLogger } from '../log.js';
import type { Logger } from '../log.js';

const log = createLogger('stale-work');

/**
 * G-31：drain 的 `sleeping` 在旧版本下永久卡住，**旧版本既不唤醒也不报错**——看板行永远 `running`、harness 任务
 * 永远 `sleeping`、日志一行都没有，白占 `runtime.concurrency` 名额（C1-e 演练实测）。这里把它变成**看得见**的：
 * 每一轮扫一次「看板说在跑、但已经没人能推进它」的行，写进 `/health`、`GET /api/system/stale-work` 与日志。
 *
 * ## 判据（为什么不是「`running` 且 `updated_at` 超过 N 分钟」就完了）
 *
 * `updated_at` 单独不能判：看板行**一轮只在开始/收尾时写两次**，跑 30 分钟的分身从头到尾一个 `running` 不变，
 * 光看年龄会把健康的长任务全报成卡住。真正的判据是 **harness 那边还能不能推进它**（`inspect()` 的
 * `state.kind`），年龄只用来过滤「刚写下的交接窗口」：
 *
 * | harness 状态 | 判定 |
 * |---|---|
 * | 任务不存在 | 卡住（`runtime_missing`）：对账/重启没写回看板，或者行是旧版本留下的 |
 * | `blocked` | 卡住（`runtime_blocked`）：没有定义能接手（`task_too_old` 就是回滚留下的那种） |
 * | `sleeping` 且 `until` 已经过去超过 `STALE_SLEEP_OVERDUE_MS` | 卡住（`sleep_overdue`）：没人叫它。健康 drain 每 2s 醒一次，不会欠这么久 |
 * | 没有 `runtime_task_id` | 卡住（`no_runtime_task`）：写了 `running` 却从来没有运行时任务 |
 * | `running` / `pending` / `waiting` / `completing` / 未到期的 `sleeping` | **不报**：worker 还在，或者只是排队/等子任务 |
 *
 * 两个常量：
 *
 * - `STALE_RUNNING_MIN_AGE_MS = 2 分钟`：交接窗口的上界。`assignTask` 先写看板行、紧接着建运行时任务（毫秒级），
 *   收尾也是先写 harness 再写看板；2 分钟足够跨过任何一次正常交接，又短到让真正卡住的行在下一轮扫描里就露面。
 * - `STALE_SLEEP_OVERDUE_MS = 60 秒`：健康 drain 的 `sleepUntil` 是 2s 一轮，`until` 过点 60 秒还没被叫醒就只能是
 *   没人叫它（时钟回拨/换机器也留了这个余量）。**只报过期的 `sleeping`**：还没到点的睡眠是正常状态。
 *
 * 「看不到」不能写成「没有」：扫描自己失败时报告 `ok: false` + `error`，`/health` 因此变 `degraded`，`/api` 返回 5xx；
 * 绝不把失败折成 `total: 0`。
 */
export const STALE_RUNNING_MIN_AGE_MS = 2 * 60_000;
export const STALE_SLEEP_OVERDUE_MS = 60_000;
/** 多久扫一轮。一分钟一次：卡住的行不是秒级事件，扫描还要读一次 harness。 */
export const STALE_WORK_INTERVAL_MS = 60_000;
/** 第一轮在监听之后多久跑：下一轮事件循环，别和启动抢（与每日备份的 `MAINTENANCE_FIRST_DELAY_MS` 同一思路）。 */
export const STALE_WORK_FIRST_DELAY_MS = 5_000;
/** `/health` 正文里最多列几条（其余只报 `total`）：健康检查的正文要小。 */
export const HEALTH_STALE_WORK_ITEMS = 5;

export type StaleRunningReason = 'no_runtime_task' | 'runtime_missing' | 'runtime_blocked' | 'sleep_overdue';

export const STALE_RUNNING_REASON_LABEL: Record<StaleRunningReason, string> = {
  no_runtime_task: '没有运行时任务',
  runtime_missing: '运行时任务已不存在',
  runtime_blocked: '运行时没有定义能接手',
  sleep_overdue: '该唤醒却没人叫它',
};

/** 看板行说的那种工作。与 `InFlightWorkItem.type` 的前三种同义（回滚闸门的文案从这里取，别写两份）。 */
export type StaleWorkKind = StaleRunningCandidate['kind'];

/** 怎么清。与回滚闸门（`npm run upgrade:rollback-check`）共用同一句话。 */
export const CLEAR_ACTION_BY_KIND: Record<StaleWorkKind, string> = {
  task: '工单：cancel_task（或卡片上的取消）',
  subagent: '分身：侧栏「分身」里取消',
  schedule: '定时运行：等它跑完（或到计划里停掉下一次）',
};

export interface StaleRunningItem {
  kind: StaleWorkKind;
  id: string;
  title: string;
  botId: string;
  botName: string | null;
  runtimeTaskId: string | null;
  /** 行的最后一次看板写入（定时运行是 `started_at`）。 */
  at: number;
  /** `checkedAt - at`：多久没动过了。 */
  ageMs: number;
  status: 'running';
  reason: StaleRunningReason;
  /** 一句人话证据，面板直接显示（不含路径 / 栈）。 */
  detail: string;
  /** 怎么清（与回滚闸门同一句）。 */
  action: string;
}

export interface StaleRunningReport {
  /** `false` = 这次没查成，`total` 的 0 不代表「没有」。 */
  ok: boolean;
  /** 这一轮的时钟；`null` 只在进程刚起来、第一轮还没跑过时出现（「还没查」）。 */
  checkedAt: number | null;
  /** 候选行的年龄下界（`STALE_RUNNING_MIN_AGE_MS`）。 */
  minAgeMs: number;
  /** 判定的条数（可能多于 `items.length`）。 */
  total: number;
  /** 候选行读满了一页，可能还有更多。 */
  truncated: boolean;
  items: StaleRunningItem[];
  error?: string;
}

/** `/health` 之前的第一份状态：还没查过 ≠ 没有。 */
export function unprobedStaleWork(minAgeMs = STALE_RUNNING_MIN_AGE_MS): StaleRunningReport {
  return { ok: true, checkedAt: null, minAgeMs, total: 0, truncated: false, items: [] };
}

/**
 * harness 一侧的最小视图。真身是 `HarnessInspection.tasks`（pi-durable），这里只要 id + 状态，
 * 这样分类器可以在没有 harness 的单测里跑。
 */
export interface HarnessTaskView {
  id: string;
  state: { kind: string; until?: number; reason?: string };
}

interface StaleVerdict {
  reason: StaleRunningReason;
  detail: string;
}

function when(at: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  return `${minutes} 分钟`;
}

/** 一张看板行到底卡没卡。返回 `null` = 还有 worker，不报。 */
function judge(candidate: StaleRunningCandidate, live: ReadonlyMap<string, HarnessTaskView>, now: number, sleepOverdueMs: number): StaleVerdict | null {
  if (!candidate.runtimeTaskId) {
    return { reason: 'no_runtime_task', detail: `看板写着在跑，但这一行从来没有拿到运行时任务 id（已经 ${when(candidate.at, now)}）` };
  }
  const task = live.get(candidate.runtimeTaskId);
  if (!task) {
    return {
      reason: 'runtime_missing',
      detail: `运行时里已经没有任务 #${candidate.runtimeTaskId}（已经 ${when(candidate.at, now)}）：重启对账没有写回看板，或这是旧版本留下的行`,
    };
  }
  if (task.state.kind === 'blocked') {
    const why = task.state.reason ? `（${task.state.reason}）` : '';
    return {
      reason: 'runtime_blocked',
      detail: `运行时没有能接手任务 #${candidate.runtimeTaskId} 的定义${why}：它不会再有进展`,
    };
  }
  if (task.state.kind === 'sleeping') {
    const until = task.state.until;
    if (typeof until === 'number' && Number.isFinite(until) && until < now - sleepOverdueMs) {
      const late = Math.max(0, Math.round((now - until) / 60_000));
      return {
        reason: 'sleep_overdue',
        detail: `任务 #${candidate.runtimeTaskId} 该在 ${new Date(until).toISOString()} 醒来，已经晚了 ${late} 分钟还没人叫它`,
      };
    }
  }
  // running / pending / waiting / completing / 未到期的 sleeping：worker 还在或只是排队，不报。
  return null;
}

/**
 * 候选 × harness 视图 → 报告。纯函数：不读库、不看时间（`now` 由调用方给），单测直接喂假数据。
 */
export function classifyStaleRunning(input: {
  candidates: readonly StaleRunningCandidate[];
  live: readonly HarnessTaskView[];
  now: number;
  minAgeMs?: number;
  sleepOverdueMs?: number;
  botNames?: ReadonlyMap<string, string>;
  limit?: number;
}): { total: number; truncated: boolean; items: StaleRunningItem[] } {
  const minAgeMs = input.minAgeMs ?? STALE_RUNNING_MIN_AGE_MS;
  const sleepOverdueMs = input.sleepOverdueMs ?? STALE_SLEEP_OVERDUE_MS;
  const limit = Math.max(1, input.limit ?? HEALTH_STALE_WORK_ITEMS);
  const live = new Map(input.live.map((task) => [task.id, task]));
  const items: StaleRunningItem[] = [];
  let total = 0;
  for (const candidate of input.candidates) {
    const verdict = judge(candidate, live, input.now, sleepOverdueMs);
    if (!verdict) continue;
    total += 1;
    if (items.length >= limit) continue;
    items.push({
      kind: candidate.kind,
      id: candidate.id,
      title: candidate.title,
      botId: candidate.botId,
      botName: input.botNames?.get(candidate.botId) ?? null,
      runtimeTaskId: candidate.runtimeTaskId,
      at: candidate.at,
      ageMs: Math.max(0, input.now - candidate.at),
      status: 'running',
      reason: verdict.reason,
      detail: verdict.detail,
      action: CLEAR_ACTION_BY_KIND[candidate.kind],
    });
  }
  // 候选读满了一页说明「可能还有」，即使这一页全被判成健康也要说（`WorkService` 会再并上库层上限）。
  const truncated = total > items.length;
  return { total, truncated, items };
}

/** 一行日志：`grep` 得到 id、kind、reason、年龄。 */
export function describeStaleRunningItem(item: StaleRunningItem): string {
  const who = item.botName ?? (item.botId || '-');
  return (
    `stale running row: kind=${item.kind} id=${item.id} status=${item.status} age=${Math.round(item.ageMs / 60_000)}min ` +
    `reason=${item.reason} bot=${who} title=${item.title || '-'}`
  );
}

export interface StaleWorkMonitorOptions {
  /** 一轮扫描（`WorkService.staleRunningWork()`）。抛错 = 这一轮没查成。 */
  collect: () => Promise<StaleRunningReport>;
  now?: () => number;
  intervalMs?: number;
  firstDelayMs?: number;
  logger?: Pick<Logger, 'info' | 'warn'>;
}

/**
 * 定时扫描 + 一份快照。`/health` 只读快照（不在请求路径上开库、不 await harness），`/api/system/stale-work`
 * 调 `refresh()` 拿最新结果。日志只在**出现 / 消失**时写：`grep stale running row` 就是卡住过什么。
 */
export class StaleWorkMonitor {
  private readonly collect: () => Promise<StaleRunningReport>;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly firstDelayMs: number;
  private readonly logger: Pick<Logger, 'info' | 'warn'>;
  private snapshot: StaleRunningReport = unprobedStaleWork();
  private seen = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private inFlight: Promise<StaleRunningReport> | null = null;

  constructor(options: StaleWorkMonitorOptions) {
    this.collect = options.collect;
    this.now = options.now ?? Date.now;
    this.intervalMs = options.intervalMs ?? STALE_WORK_INTERVAL_MS;
    this.firstDelayMs = options.firstDelayMs ?? STALE_WORK_FIRST_DELAY_MS;
    this.logger = options.logger ?? log;
  }

  /** 最近一轮的结果（第一轮之前是「还没查过」）。 */
  current(): StaleRunningReport {
    return this.snapshot;
  }

  /** 开始定时扫描。只 arm 一个 `unref()` 的定时器，不挡监听。 */
  start(): void {
    if (this.timer || this.stopped) return;
    this.arm(this.firstDelayMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** 立刻扫一轮（同一时刻只跑一个：定时器与接口共用）。错误折成 `ok: false`，不抛。 */
  async refresh(): Promise<StaleRunningReport> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.run().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async run(): Promise<StaleRunningReport> {
    try {
      const report = await this.collect();
      this.snapshot = report;
      this.logTransitions(report);
      return report;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 不能把「没查成」折成「没有」：快照里留 ok:false，/health 会因它变 degraded。
      this.logger.warn(`卡住的行扫描失败（这次不能说“没有”）：${message}`);
      const report: StaleRunningReport = {
        ...unprobedStaleWork(this.snapshot.minAgeMs),
        ok: false,
        checkedAt: this.now(),
        error: message,
      };
      this.snapshot = report;
      return report;
    }
  }

  private logTransitions(report: StaleRunningReport): void {
    const next = new Set(report.items.map((item) => `${item.kind}:${item.id}`));
    for (const item of report.items) {
      if (this.seen.has(`${item.kind}:${item.id}`)) continue;
      this.logger.warn(describeStaleRunningItem(item));
    }
    for (const key of this.seen) {
      if (next.has(key)) continue;
      this.logger.info(`stale running row cleared: ${key}`);
    }
    this.seen = next;
  }

  private arm(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh().finally(() => {
        if (this.stopped) return;
        this.arm(this.intervalMs);
      });
    }, Math.max(0, delayMs));
    this.timer.unref?.();
  }
}
