/**
 * 全局定时任务页的状态与动作（R-09 / D199）—— **只被设置里的懒加载页引用**。
 *
 * 为什么另起一个文件而不是塞进 `lib/scheduleRun.ts`：那个文件在**入口 chunk** 里（时间线上的
 * `ScheduledReportCard` 静态引用它），把这 200 行放进去实测会让入口 +0.8 KiB（61.1 → 61.9）。
 * 动作 / 状态机 / 状态词只有「设置 · 定时任务」这一个使用者，所以它们跟着懒加载的
 * `features/settings/ScheduleTab.tsx` 走，首屏一个字节都不涨。
 *
 * 三条规矩：
 * 1. 暂停 / 恢复是**同一条 PATCH**（`enabled` 假 / 真），按钮文案由 `scheduleToggleLabel` 决定 ——
 *    已暂停的那条写「恢复」，写反了就是点一下继续停。
 * 2. 送达方式在这一页**只展示**：改它走创建 / 编辑弹窗（D220 起 `PATCH` 收 `deliver`，三档见 `lib/scheduleDeliver`）。
 * 3. 运行记录**只在展开时拉**，见 `createScheduleTabStore` 的 `toggleRuns`。
 */
import { listScheduleRuns, listSchedules, runScheduleNow, updateSchedule } from '../../../lib/api';
import { normalizeScheduleDeliver } from '../../../lib/scheduleDeliver';
import { formatScheduleTime, reportStatusLabel } from '../../../lib/scheduleRun';
import type { ScheduledTask, ScheduledTaskRun } from '../../../types';
import { t as translate } from '../../../lib/i18n';

/** 卡片上的三条动作。`pause` / `resume` 走同一条 PATCH，`run` 走 `POST …/run`。 */
export type ScheduleAction = 'pause' | 'resume' | 'run';

/**
 * 暂停 / 恢复那颗按钮的文案：**已暂停的那条必须写「恢复」**。
 *
 * `Partial` 收 `enabled` 是为了让「只有这一位」的调用方（和测试）不用伪造整行 `ScheduledTask`。
 */
export function scheduleToggleLabel(enabled: boolean): string {
  return enabled ? translate('ws.sched.action.pause') : translate('ws.sched.action.resume');
}

export function scheduleActionLabel(action: ScheduleAction): string {
  if (action === 'pause') return translate('ws.sched.action.pause');
  if (action === 'resume') return translate('ws.sched.action.resume');
  return translate('ws.sched.action.runNow');
}

/**
 * 状态列。词与侧栏 `ScheduledTasksSection` 同一套：执行中 > 启用中 > 单次已执行 > 已暂停。
 *
 * 单次计划（`kind: 'at'`）跑完会自己变成 `enabled: false`，那不是「暂停」，是「已经执行过了」。
 */
export function scheduleStateLabel(
  task: Pick<ScheduledTask, 'enabled' | 'kind' | 'runCount' | 'runningRunId'>,
): string {
  if (task.runningRunId) return translate('ws.sched.state.running');
  if (task.enabled) return translate('ws.sched.state.enabled');
  if (task.kind === 'at' && task.runCount > 0) return translate('ws.sched.state.finished');
  return translate('ws.sched.state.paused');
}

/**
 * 送达方式（只读一行，D220 三档）：`if_needed` = 有问题才通知（没事不出声），`wake` = 写完卡片再叫醒 Bot 让它跟进，
 * `card` = 只写一张卡片。不认识的值按 `wake`（与后端读库一致）。
 */
export function scheduleDeliverLabel(deliver?: string | null): string {
  const mode = normalizeScheduleDeliver(deliver);
  if (mode === 'if_needed') return translate('ws.sched.tabDeliver.ifNeeded');
  if (mode === 'card') return translate('ws.sched.tabDeliver.card');
  return translate('ws.sched.tabDeliver.wake');
}

/** 下一次触发：停用就是没有下一次 —— 不要拿旧的 `nextRunAt` 假装还在排队。 */
export function scheduleNextLabel(
  task: Pick<ScheduledTask, 'enabled' | 'nextRunAt' | 'timezone'>,
): string {
  if (!task.enabled) return translate('ws.sched.nextPaused');
  return formatScheduleTime(task.nextRunAt, task.timezone) || '—';
}

/** 上一次执行：时间 + 结果词；没跑过就说没跑过（不显示 1970）。 */
export function scheduleLastLabel(
  task: Pick<ScheduledTask, 'lastRunAt' | 'lastStatus' | 'timezone'>,
): string {
  if (!task.lastRunAt) return translate('ws.sched.lastNever');
  return `${formatScheduleTime(task.lastRunAt, task.timezone) || translate('ws.sched.unknownTime')} ${reportStatusLabel(task.lastStatus)}`;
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
        set({ status: 'error', plans: [], listError: messageOf(error, translate('ws.sched.loadTasksFailed')) });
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
        setRun(id, { status: 'error', runs: [], error: messageOf(error, translate('ws.sched.loadRunsFailed')) });
      }
    },

    async act(id, action) {
      set({ busyId: id, actionError: null });
      try {
        const updated = await act(id, action);
        set({ plans: state.plans.map((plan) => (plan.id === id ? { ...plan, ...updated } : plan)) });
      } catch (error) {
        // 不吞异常：这一句会画成一张卡下面的红色错误行。
        set({ actionError: { id, text: messageOf(error, translate('ws.sched.actionFailed', { action: scheduleActionLabel(action) })) } });
      } finally {
        set({ busyId: null });
      }
    },
  };
}
