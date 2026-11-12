/**
 * 定时任务「一次运行」的文案与时间格式（S-a，03-spec-scheduler §2.1）。
 *
 * 时间线上那张汇报卡、它的归并行、以及运行记录对话框（`components/ScheduleRunsDialog.tsx`）都在这里取词，
 * 免得同一件事在两处叫两个名字。纯函数、不碰 React，根测试可以直接 import（`test/web-render.test.ts`）。
 *
 * 两套状态词，别混：
 * - 汇报卡 / 归并行（时间线上给用户看的一句话）：`reportStatusLabel` → 已完成 / 没完成 / 超时 / 已停止。
 * - 运行记录对话框的徽标（带图标的那种）：写在对话框里，`skipped` 用 `skipReasonLabel`。
 *
 * `skipped` 不是失败：它是「这一档没跑」。落到 default「执行失败」会让人以为计划一直在出错。
 */
import { listScheduleRuns, listSchedules, runScheduleNow, updateSchedule } from './api';
import type { ScheduledRunStatus, ScheduledTask, ScheduledTaskRun } from '../types';

/**
 * 停机多久以内还会补跑（`src/runtime/scheduler.ts` 的 `RESTART_CATCHUP_GRACE_MS`）。
 * 前后端各写一份常量（前端不该 import 服务端模块），改判定时两处一起改；文案用分钟数，不写死「15」。
 */
export const RESTART_CATCHUP_GRACE_MINUTES = 15;

/** 汇报卡正文默认显示几行（§2.1：超过才有「展开剩余」）。 */
export const SCHEDULED_REPORT_PREVIEW_LINES = 8;

/** 归并行里「首行」最多几个字。 */
export const SCHEDULED_REPORT_LINE_CLIP = 40;

/** 时间线上那次运行的状态词（短句）。缺状态的老 entry 不判失败，只说「已结束」。 */
export function reportStatusLabel(status?: ScheduledRunStatus | string | null): string {
  switch (status) {
    case 'completed':
      return '已完成';
    case 'failed':
      return '没完成';
    case 'timeout':
      return '超时';
    case 'cancelled':
      return '已停止';
    case 'running':
      return '运行中';
    case 'skipped':
      return '跳过';
    default:
      return '已结束';
  }
}

/** 失败和超时用红边（§2.1）。`skipped` / `cancelled` 不是失败。 */
export function isReportFailure(status?: ScheduledRunStatus | string | null): boolean {
  return status === 'failed' || status === 'timeout';
}

/**
 * 「这一档为什么没跑」（§2.1 / §3）。
 *
 * `overlap` = 上一次还在跑；`restart-miss` = 停机超过宽限期，不补跑；未知或空 = 只说「这次跳过」。
 */
export function skipReasonLabel(reason?: string | null): string {
  switch (reason) {
    case 'overlap':
      return '上一次还在跑，这次跳过';
    case 'restart-miss':
      return `停机超过 ${RESTART_CATCHUP_GRACE_MINUTES} 分钟，这次不补跑`;
    default:
      return '这次跳过';
  }
}

/**
 * 「M月D日 HH:mm」，按计划时区。
 *
 * 为什么不用 `toLocaleString`：zh-CN 下 `month: 'numeric'` 出来是 `1/2 09:05`（`'long'` 又给「一月」），
 * 而规格要的是 `1月2日 09:05`。选项与规格逐字一致，只是自己拼——`formatToParts` 给的还是同一份 ICU 结果。
 *
 * 时区非法（计划里存了脏值）回退 ISO：不猜「今天 / 明天」，服务器时区不可靠（03 E5）。
 */
export function formatScheduleTime(ts?: number | null, timeZone?: string | null): string {
  if (!ts) return '';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      ...(timeZone ? { timeZone } : {}),
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const value = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
    const month = value('month');
    const day = value('day');
    const hour = value('hour');
    const minute = value('minute');
    if (!month || !day) return date.toISOString();
    return `${month}月${day}日 ${hour}:${minute}`;
  } catch {
    return date.toISOString();
  }
}

/** 归并行用的一行摘要：第一条非空行，最多 {@link SCHEDULED_REPORT_LINE_CLIP} 字。 */
export function reportFirstLine(text?: string | null): string {
  const line = (text ?? '').split('\n').find((item) => item.trim().length > 0) ?? '';
  const trimmed = line.trim();
  return trimmed.length > SCHEDULED_REPORT_LINE_CLIP
    ? `${trimmed.slice(0, SCHEDULED_REPORT_LINE_CLIP)}…`
    : trimmed;
}

// ------------------------------------------------------- 全局定时任务页（R-09 / D199）
//
// 设置 · 「定时任务」页签是一张**跨 Bot** 的总表。后端四条路由早就有（`GET /api/schedules`、
// `PATCH /api/schedules/:id`、`POST /api/schedules/:id/run`、`GET /api/schedules/:id/runs`），
// 这里只做「一次动作 = 一次请求」的封装与文案，一个新接口都不加。
//
// 三条不写在组件里的规则（都能被单测直接钉住，见 `test/web-render-schedule-tab.test.ts`）：
// 1. 暂停 / 恢复是**同一条 PATCH**（`enabled` 假 / 真），按钮文案由 `scheduleToggleLabel` 决定 ——
//    已暂停的那条写「恢复」，写反了就是点一下继续停。
// 2. 送达方式**只展示、不给控件**：`PATCH` 的 patch 类型（`ScheduleDraft`）里没有 `deliver`，
//    创建时固定写 `'card'`，所以这里不画动作 —— 假 UI 比没有更糟。
// 3. 运行记录**只在展开时拉**，见 `createScheduleTabStore` 的 `toggleRuns`。

/** 卡片上的三条动作。`pause` / `resume` 走同一条 PATCH，`run` 走 `POST …/run`。 */
export type ScheduleAction = 'pause' | 'resume' | 'run';

/**
 * 暂停 / 恢复那颗按钮的文案：**已暂停的那条必须写「恢复」**。
 *
 * `Partial` 收 `enabled` 是为了让「只有这一位」的调用方（和测试）不用伪造整行 `ScheduledTask`。
 */
export function scheduleToggleLabel(enabled: boolean): '暂停' | '恢复' {
  return enabled ? '暂停' : '恢复';
}

export function scheduleActionLabel(action: ScheduleAction): string {
  if (action === 'pause') return '暂停';
  if (action === 'resume') return '恢复';
  return '立即运行';
}

/**
 * 状态列。词与侧栏 `ScheduledTasksSection` 同一套：执行中 > 启用中 > 单次已执行 > 已暂停。
 *
 * 单次计划（`kind: 'at'`）跑完会自己变成 `enabled: false`，那不是「暂停」，是「已经执行过了」。
 */
export function scheduleStateLabel(
  task: Pick<ScheduledTask, 'enabled' | 'kind' | 'runCount' | 'runningRunId'>,
): string {
  if (task.runningRunId) return '执行中';
  if (task.enabled) return '启用中';
  if (task.kind === 'at' && task.runCount > 0) return '单次已执行';
  return '已暂停';
}

/** 送达方式（只读一行）：`card` = 只写一张卡片，`wake` = 写完再叫醒 Bot 让它跟进。 */
export function scheduleDeliverLabel(deliver?: string | null): string {
  return deliver === 'wake' ? '写完卡片再叫醒 Bot' : '只写一张卡片';
}

/** 下一次触发：停用就是没有下一次 —— 不要拿旧的 `nextRunAt` 假装还在排队。 */
export function scheduleNextLabel(
  task: Pick<ScheduledTask, 'enabled' | 'nextRunAt' | 'timezone'>,
): string {
  if (!task.enabled) return '—（已暂停）';
  return formatScheduleTime(task.nextRunAt, task.timezone) || '—';
}

/** 上一次执行：时间 + 结果词；没跑过就说没跑过（不显示 1970）。 */
export function scheduleLastLabel(
  task: Pick<ScheduledTask, 'lastRunAt' | 'lastStatus' | 'timezone'>,
): string {
  if (!task.lastRunAt) return '从未执行';
  return `${formatScheduleTime(task.lastRunAt, task.timezone) || '时间未知'} ${reportStatusLabel(task.lastStatus)}`;
}

/**
 * 一条动作 = **一次**请求，返回并回列表的那一行（不再重拉列表 —— 否则一次点击两个请求）。
 *
 * 路由都是现成的：`pause` / `resume` 是 `PATCH /api/schedules/:id` 带 `enabled: false / true`，
 * `run` 是 `POST /api/schedules/:id/run`（响应里带 `schedule`）。
 */
export async function scheduleAction(id: string, action: ScheduleAction): Promise<ScheduledTask> {
  if (action === 'run') return (await runScheduleNow(id)).schedule;
  return updateSchedule(id, { enabled: action === 'resume' });
}

/** 一张卡的运行记录：三态互斥；`runs` 只在 `ready` 时有意义。 */
export interface ScheduleRunsEntry {
  status: 'loading' | 'ready' | 'error';
  runs: ScheduledTaskRun[];
  error: string;
}

export interface ScheduleTabState {
  status: 'loading' | 'ready' | 'error';
  plans: ScheduledTask[];
  /** 列表读取失败的那句话（与单条动作的失败分开：它们不是同一件事）。 */
  listError: string;
  /** 当前展开的那张卡；`null` = 全收起（此时一条 `/runs` 都没发过）。 */
  expandedId: string | null;
  runs: Record<string, ScheduleRunsEntry>;
  /** 正在跑动作的那一行（按钮置灰）。 */
  busyId: string | null;
  actionError: { id: string; text: string } | null;
}

export const EMPTY_SCHEDULE_TAB: ScheduleTabState = {
  status: 'loading',
  plans: [],
  listError: '',
  expandedId: null,
  runs: {},
  busyId: null,
  actionError: null,
};

/** 可注入的三个副作用（单测里换成计数桩；线上走 `lib/api` 的真请求）。 */
export interface ScheduleTabDeps {
  list?: () => Promise<ScheduledTask[]>;
  loadRuns?: (id: string) => Promise<ScheduledTaskRun[]>;
  act?: (id: string, action: ScheduleAction) => Promise<ScheduledTask>;
}

export interface ScheduleTabStore {
  get(): ScheduleTabState;
  subscribe(listener: () => void): () => void;
  /** 进页面：只拉计划列表，**一条运行记录都不拉**。 */
  start(): Promise<void>;
  /** 点开才拉；收起不发请求；已拉过的不重拉（上次失败的话重试）。 */
  toggleRuns(id: string): Promise<void>;
  act(id: string, action: ScheduleAction): Promise<void>;
}

const messageOf = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

/**
 * 全局定时任务页的状态机（框架无关：不 import React，node 单测直接 import）。
 *
 * 组件只做 `useSyncExternalStore(subscribe, get)` + 画 HTML；**「什么时候发请求」全在这里**，
 * 所以「展开前没有 `/runs`、展开后恰好一次」是可测的行为而不是注释里的承诺。
 */
export function createScheduleTabStore(deps: ScheduleTabDeps = {}): ScheduleTabStore {
  const list = deps.list ?? (() => listSchedules());
  const loadRuns = deps.loadRuns ?? ((id: string) => listScheduleRuns(id));
  const act = deps.act ?? scheduleAction;
  let state: ScheduleTabState = EMPTY_SCHEDULE_TAB;
  const listeners = new Set<() => void>();
  const set = (patch: Partial<ScheduleTabState>): void => {
    state = { ...state, ...patch };
    for (const listener of Array.from(listeners)) listener();
  };
  const setRun = (id: string, entry: ScheduleRunsEntry): void => {
    set({ runs: { ...state.runs, [id]: entry } });
  };

  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async start() {
      set({ status: 'loading', listError: '' });
      try {
        const plans = await list();
        set({ status: 'ready', plans: Array.isArray(plans) ? plans : [] });
      } catch (error) {
        set({ status: 'error', plans: [], listError: messageOf(error, '读取定时任务失败') });
      }
    },

    async toggleRuns(id) {
      if (state.expandedId === id) {
        set({ expandedId: null });
        return;
      }
      set({ expandedId: id });
      const cached = state.runs[id];
      if (cached && cached.status === 'ready') return;
      setRun(id, { status: 'loading', runs: [], error: '' });
      try {
        const runs = await loadRuns(id);
        setRun(id, { status: 'ready', runs: Array.isArray(runs) ? runs : [], error: '' });
      } catch (error) {
        setRun(id, { status: 'error', runs: [], error: messageOf(error, '读取运行记录失败') });
      }
    },

    async act(id, action) {
      set({ busyId: id, actionError: null });
      try {
        const updated = await act(id, action);
        set({ plans: state.plans.map((plan) => (plan.id === id ? { ...plan, ...updated } : plan)) });
      } catch (error) {
        // 不吞异常：这一句会画成一张卡下面的红色错误行。
        set({ actionError: { id, text: messageOf(error, `${scheduleActionLabel(action)}失败`) } });
      } finally {
        set({ busyId: null });
      }
    },
  };
}
