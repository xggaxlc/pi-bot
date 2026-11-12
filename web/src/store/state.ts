/**
 * 应用状态：六片 + 一个单例 store（W-f，`docs/archive/refactor/07-spec-web-store.md` §2.1）。
 *
 * 片的划分就是「谁跟谁一起变」：
 * - `session`  首屏 `/api/bootstrap` 的投影（bots / groups / models / statuses / templates / version /
 *              compaction / globalSettings）+ 当前 Bot。路由只改 `activeBotId`。
 * - `threads`  当前会话：`conversationId`、entries、截断标记、运行指示、拉取状态、话题列表。
 * - `board`    看板：tasks、schedules、默认时区。
 * - `approvals` 待审批行。
 * - `subagents` 分身缓存，**按 Bot 分桶**（检查器展开才拉，不进首屏）。
 * - `ui`       壳层里值得记住的开合：设置页签（`null` = 关着）、工作详情、移动侧栏、跳到定时任务那一次请求。
 *
 * 与 hash 双向同步的只有 `activeBotId` / `settingsTab` / `ui.work.id` 这三样（§2.1 / §3.2）。
 * **设置页内部的表单一律不进 store**（§2.3「永远不迁」）：它们不是服务端投影，进了只会让 store 变成杂物间。
 */

import { INITIAL_TRANSCRIPT_STATE, type TranscriptState } from '../lib/transcriptLoad';
import type {
  ApprovalRequest,
  BoardTask,
  BotConfig,
  BotGroup,
  BotTemplateSummary,
  CompactionPolicy,
  LiveStateView,
  ModelInfo,
  ScheduledTask,
  SubagentRun,
  ThreadEntry,
  Topic,
} from '../types';
import { createStore } from './createStore';
import { workIdOf } from './reducers';
import { pickBotId, type Route, type SettingsTab } from './route';

/** 压缩策略的兜底值（原先是 `App.tsx` 里的 `DEFAULT_COMPACTION`，搬来与其它首屏默认值放一起）。 */
export const DEFAULT_COMPACTION: CompactionPolicy = {
  enabled: true,
  reserveTokens: 16384,
  keepRecentTokens: 20000,
  backgroundTokens: 32768,
};

export interface SessionSlice {
  bots: BotConfig[];
  groups: BotGroup[];
  models: ModelInfo[];
  statuses: Record<string, string>;
  templates: BotTemplateSummary[];
  version: string;
  compaction: CompactionPolicy;
  globalSettings: Record<string, unknown>;
  activeBotId: string | null;
}

export interface ThreadsSlice {
  conversationId: string | null;
  entries: ThreadEntry[];
  /** 当前话题比一轮返回的上限长：主窗口只显示最近 N 条，顶部要说明「更早的未加载」（不静默截断）。 */
  truncated: boolean;
  live: LiveStateView | null;
  transcript: TranscriptState;
  topics: Topic[];
  topicsTruncated: boolean;
  topicsLoading: boolean;
  topicsError: string;
}

export interface BoardSlice {
  tasks: BoardTask[];
  schedules: ScheduledTask[];
  defaultTimezone: string;
}

export interface ApprovalsSlice {
  rows: ApprovalRequest[];
}

export interface SubagentsSlice {
  /** 一个 Bot 一份「最后已知」的分身列表；切 Bot 不会串号（键不同），重新展开会立刻拉一次。 */
  runsByBotId: Record<string, SubagentRun[]>;
}

export interface UiSlice {
  /** `null` = 设置关着；非空 = 开着并停在该页签（hash `#/b/:id/settings/:tab`）。 */
  settingsTab: SettingsTab | null;
  /**
   * 工作详情开着哪一张（§2.1 `ui.workId` / §5）。存行而不是只存 id：分身行、入口卡合成的行都不在 `board.tasks`
   * 里，只靠 id 反查会把详情弹窗关掉。刷新后 hash 只带回 id，那时才从看板行反查（见 `applyRoute`）。
   */
  work: BoardTask | null;
  mobileMenuOpen: boolean;
  /** 侧栏「查看该 Bot 的定时任务」那一次请求：+1 让 ChatArea 打开检查器并滚过去。 */
  focusSchedulesSeq: number;
}

export interface AppState {
  session: SessionSlice;
  threads: ThreadsSlice;
  board: BoardSlice;
  approvals: ApprovalsSlice;
  subagents: SubagentsSlice;
  ui: UiSlice;
}

export const INITIAL_STATE: AppState = {
  session: {
    bots: [],
    groups: [],
    models: [],
    statuses: {},
    templates: [],
    version: '0.1.0',
    compaction: DEFAULT_COMPACTION,
    globalSettings: {},
    activeBotId: null,
  },
  threads: {
    conversationId: null,
    entries: [],
    truncated: false,
    live: null,
    transcript: INITIAL_TRANSCRIPT_STATE,
    topics: [],
    topicsTruncated: false,
    topicsLoading: false,
    topicsError: '',
  },
  board: { tasks: [], schedules: [], defaultTimezone: '' },
  approvals: { rows: [] },
  subagents: { runsByBotId: {} },
  ui: { settingsTab: null, work: null, mobileMenuOpen: false, focusSchedulesSeq: 0 },
};

export const store = createStore<AppState>(INITIAL_STATE);

/** 单测用：每个用例从一个干净状态开始（不共享上一轮的残留）。 */
export function resetStore(initial: AppState = INITIAL_STATE): void {
  store.set(() => initial);
}

type Recipe<S> = (slice: S) => S;

/**
 * 只换这一片。recipe 返回同一个引用 = 这一片没变，连 state 都不换（订阅者一次也不被通知）。
 * 这是「不引 immer」的代价：每个改动点自己写 `{ ...slice, 字段: 值 }`，换来的是没有新依赖、没有 proxy。
 */
function patch<K extends keyof AppState>(key: K, recipe: Recipe<AppState[K]>): void {
  store.set((state) => {
    const next = recipe(state[key]);
    if (next === state[key]) return state;
    return { ...state, [key]: next } as AppState;
  });
}

export const actions = {
  session: (recipe: Recipe<SessionSlice>) => patch('session', recipe),
  threads: (recipe: Recipe<ThreadsSlice>) => patch('threads', recipe),
  board: (recipe: Recipe<BoardSlice>) => patch('board', recipe),
  approvals: (recipe: Recipe<ApprovalsSlice>) => patch('approvals', recipe),
  subagents: (recipe: Recipe<SubagentsSlice>) => patch('subagents', recipe),
  ui: (recipe: Recipe<UiSlice>) => patch('ui', recipe),
};

/** 分身轮询器写回（`subagents.byBotId`）。轮询规则仍在 `lib/pollSchedule.ts`，这里只存结果。 */
export function setSubagentRuns(botId: string, runs: SubagentRun[]): void {
  patch('subagents', (slice) =>
    slice.runsByBotId[botId] === runs ? slice : { runsByBotId: { ...slice.runsByBotId, [botId]: runs } },
  );
}

/** 看板行里按 id 找一张工单（刷新后 hash 只剩 id 时用）。 */
export function findWork(tasks: readonly BoardTask[], workId: string | null): BoardTask | null {
  if (!workId) return null;
  return tasks.find((task) => task.id === workId) ?? null;
}

export function openWork(task: BoardTask): void {
  patch('ui', (ui) => (ui.work === task ? ui : { ...ui, work: task }));
}

/** 关掉工作详情。**不清 hash**：hash 由 App 的同步 effect 按 store 状态写（单向数据流，避免两处都改）。 */
export function closeWork(): void {
  patch('ui', (ui) => (ui.work === null ? ui : { ...ui, work: null }));
}

export function setSettingsTab(tab: SettingsTab | null): void {
  patch('ui', (ui) => (ui.settingsTab === tab ? ui : { ...ui, settingsTab: tab }));
}

/**
 * hash → store（`App` 在挂载时、`hashchange` 时调用）。
 *
 * 三条规则与 §3.2 一致：
 * - 空 hash / 未知 botId → 选 `bots[0]`（`pickBotId`），随后由调用方把 hash `replace` 成规范形态；
 * - `settings/:tab` 只认已知页签，坏值当成没写；
 * - `work/:id` 优先用已经开着的那一份行，否则从看板行反查（刷新场景）；两处都没有就退回会话层。
 */
export function applyRoute(route: Route): void {
  store.set((state) => {
    const botId = pickBotId(
      route.botId,
      state.session.bots.map((bot) => bot.id),
    );
    const session = botId === state.session.activeBotId ? state.session : { ...state.session, activeBotId: botId };
    const open = state.ui.work && workIdOf(state.ui.work) === route.workId ? state.ui.work : findWork(state.board.tasks, route.workId);
    const work = route.workId ? open : null;
    if (session === state.session && state.ui.settingsTab === route.settingsTab && state.ui.work === work) return state;
    return { ...state, session, ui: { ...state.ui, settingsTab: route.settingsTab, work } };
  });
}
