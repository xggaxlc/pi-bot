/**
 * 应用状态：七片 + 一个单例 store（W-f 的六片 + R-08 / D200 的 `unread`，07-spec-web-store §2.1）。
 *
 * 片的划分就是「谁跟谁一起变」：
 * - `session`  首屏 `/api/bootstrap` 的投影（bots / groups / models / statuses / templates / version /
 *              compaction / globalSettings）+ 当前 Bot。路由只改 `activeBotId`。
 * - `threads`  当前会话：`conversationId`、entries、截断标记、运行指示、拉取状态、话题列表。
 * - `board`    看板：tasks、schedules、默认时区。
 * - `approvals` 待审批行。
 * - `subagents` 分身缓存，**按 Bot 分桶**（检查器展开才拉，不进首屏）。
 * - `unread`   侧栏未读（R-08 / D200）：本地已知的行 + 本窗口的已读水线 + 每只 Bot 的条数。
 * - `ui`       壳层里值得记住的开合：设置页签（`null` = 关着）、工作详情、移动侧栏、跳到定时任务那一次请求。
 *
 * 与 hash 双向同步的只有 `activeBotId` / `settingsTab` / `ui.work.id` 这三样（§2.1 / §3.2）。
 * **设置页内部的表单一律不进 store**（§2.3「永远不迁」）：它们不是服务端投影，进了只会让 store 变成杂物间。
 */

import { mergeSubagentRuns, upsertSubagentRun } from '../lib/boardUpsert';
import {
  appendWorkPage,
  mergeWorkPage1,
  metaEqual,
  upsertPagedWorkRow,
  type PagedWorkItemLike,
  type WorkPaginationMeta,
} from '../lib/workPaging';
import { INITIAL_TRANSCRIPT_STATE, type TranscriptState } from '../lib/transcriptLoad';
import {
  applyReadMark,
  foldUnread,
  markManyRead,
  pruneUnread,
  readWatermarks,
  writeWatermarks,
  type UnreadRow,
  type UnreadState,
} from '../lib/unread';
import { resolveConfirmableReadSeq } from '../lib/unreadAnchor';
import type {
  AcpAgentStatus,
  ApprovalRequest,
  BoardTask,
  BotConfig,
  BotGroup,
  BotTemplateSummary,
  CompactionPolicy,
  LiveStateView,
  ModelInfo,
  PagedWorkList,
  ScheduledTask,
  SecurityPolicy,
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

export const DEFAULT_SECURITY_POLICY: SecurityPolicy = {
  preset: 'standard',
  backgroundApproval: 'auto_allow',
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
  globalSecurityPolicy: SecurityPolicy;
  activeBotId: string | null;
  acpAgents: AcpAgentStatus[];
  sseReconnectSeq: number;
  /**
   * 记忆写入的版本号：SSE 的 `memory` 帧进 `web/src/app/appStore.ts` 的 `noteMemoryWrite`，这里 +1。
   *
   * 键是 botId，共享记忆（user scope）用 `MEMORY_REV_GLOBAL_KEY`（`web/src/store/reducers.ts`）；工作台
   * 「记忆与能力」卡片订阅 `memoryRevFor(...)` 这个标量，值一变就重取一次用量 —— 不轮询，也不用关掉侧栏再打开。
   */
  memoryRev: Record<string, number>;
}

export interface ThreadsSlice {
  conversationId: string | null;
  entries: ThreadEntry[];
  /** 当前话题比一轮返回的上限长：主窗口只显示最近 N 条；与 `entriesCursor` 一起表示还能往上加载更早。 */
  truncated: boolean;
  /** 主窗往更早翻页的游标；`null` 表示当前话题已经到头（或首屏未截断）。 */
  entriesCursor: string | null;
  /** 当前话题起点（`pi.reset` 的 seq，`0` = 从未重置）；用于 snapshot / 刷新 / 更早页的边界裁剪。 */
  topicSeq: number | null;
  live: LiveStateView | null;
  transcript: TranscriptState;
  topics: Topic[];
  topicsTruncated: boolean;
  topicsLoading: boolean;
  topicsError: string;
  /**
   * 服务端分页状态（`GET /api/threads/:cid/topics?paged=1`）。`topics` 是**已经加载**的页，新→旧顺序；
   * `topicsCursor` 是下一页的游标（`null` = 已到最老一页），`topicsTotal` 是服务端扫到的全部话题数。
   */
  topicsCursor: string | null;
  topicsTotal: number;
  /** 「加载更多」在途：与首屏 `topicsLoading` 分开，否则按钮会把整块列表变骨架。 */
  topicsLoadingMore: boolean;
  /** 历史话题搜索关键词（空串 = 全部）。 */
  topicsQuery: string;
}

export interface BoardSlice {
  tasks: BoardTask[];
  tasksError: string | null;
  collaborationsByBotId: Record<string, BoardTask[]>;
  collaborationMetaByBotId: Record<string, WorkPaginationMeta>;
  schedules: ScheduledTask[];
  defaultTimezone: string;
}

export interface ApprovalsSlice {
  rows: ApprovalRequest[];
}

export interface SubagentsSlice {
  /** 一个 Bot 一份「最后已知」的分身列表；切 Bot 不会串号（键不同），重新展开会立刻拉一次。 */
  runsByBotId: Record<string, SubagentRun[]>;
  /** 按 Bot 记录分身分页游标与服务端真实统计（active / archived / total）。 */
  metaByBotId: Record<string, WorkPaginationMeta>;
}

/**
 * 侧栏未读（R-08 / D200）。三样东西必须一起变，所以是一片：
 * - `rows`：本地已知的未读行（`/api/unread` 的整表，或 `activity` 事件替换后的结果）；
 * - `marks`：本窗口的已读水线（与服务端 `bot_read_watermarks` 同步，`localStorage` 作本地快速缓存）；
 * - `byBotId`：算好的条数（当前活跃 Bot 仅在满足可见 + 聚焦 + 活跃 + 触底门控时归零，未看底前保留未读数）。
 */
export type UnreadSlice = UnreadState;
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
  unread: UnreadSlice;
  ui: UiSlice;
}

export const INITIAL_STATE: AppState = {
  session: {
    bots: [],
    groups: [],
    models: [],
    statuses: {},
    templates: [],
    version: '',
    compaction: DEFAULT_COMPACTION,
    globalSettings: {},
    globalSecurityPolicy: DEFAULT_SECURITY_POLICY,
    activeBotId: null,
    acpAgents: [],
    sseReconnectSeq: 0,
    memoryRev: {},
  },
  threads: {
    conversationId: null,
    entries: [],
    truncated: false,
    entriesCursor: null,
    topicSeq: null,
    live: null,
    transcript: INITIAL_TRANSCRIPT_STATE,
    topics: [],
    topicsTruncated: false,
    topicsLoading: false,
    topicsError: '',
    topicsCursor: null,
    topicsTotal: 0,
    topicsLoadingMore: false,
    topicsQuery: '',
  },
  board: {
    tasks: [],
    tasksError: null,
    collaborationsByBotId: {},
    collaborationMetaByBotId: {},
    schedules: [],
    defaultTimezone: '',
  },
  approvals: { rows: [] },
  subagents: { runsByBotId: {}, metaByBotId: {} },
  unread: { rows: {}, marks: {}, byBotId: {} },
  ui: { settingsTab: null, work: null, mobileMenuOpen: false, focusSchedulesSeq: 0 },
};

export const store = createStore<AppState>(INITIAL_STATE);

/** 服务端已确认的每只 Bot 已读水线（不入 `state.unread`，保持七片及初始形状不变）。 */
let serverReadMarks: Record<string, number> = {};

/**
 * 当前是否允许自动推进活跃 Bot 的已读水线（默认 `false` = fail-closed）。
 * 只有聊天视图挂载且同时满足「页面可见 + 窗口聚焦 + 非挂机 + 视口在底 + 初始定位完成 + 不在唤醒补拉窗内」时才开启。
 */
let activeBotAutoReadAllowed = false;

/** 单测用：每个用例从一个干净状态开始（不共享上一轮的残留）。 */
export function resetStore(initial: AppState = INITIAL_STATE): void {
  serverReadMarks = {};
  activeBotAutoReadAllowed = false;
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

/** 分身轮询器写回（`subagents.byBotId`）。轮询规则仍在 `features/inspector/lib/pollSchedule.ts`，这里只存结果。 */
export function setSubagentRuns(botId: string, runs: SubagentRun[]): void {
  patch('subagents', (slice) =>
    slice.runsByBotId[botId] === runs ? slice : { ...slice, runsByBotId: { ...slice.runsByBotId, [botId]: runs } },
  );
}

function applyPagedSyncToBuckets<T extends PagedWorkItemLike>(
  rowsByBotId: Record<string, T[]>,
  metaByBotId: Record<string, WorkPaginationMeta>,
  botId: string,
  page: PagedWorkList<T>,
  requestStartedAt: number,
): { rowsByBotId: Record<string, T[]>; metaByBotId: Record<string, WorkPaginationMeta> } | null {
  const existingRows = rowsByBotId[botId];
  const existingMeta = metaByBotId[botId];
  const merged = mergeWorkPage1(existingRows, existingMeta, page, requestStartedAt);
  if (existingRows !== undefined && merged.rows === existingRows && merged.meta === existingMeta) {
    return null;
  }
  return {
    rowsByBotId: merged.rows === existingRows ? rowsByBotId : { ...rowsByBotId, [botId]: merged.rows },
    metaByBotId: merged.meta === existingMeta ? metaByBotId : { ...metaByBotId, [botId]: merged.meta },
  };
}

function applyPagedAppendToBuckets<T extends PagedWorkItemLike>(
  rowsByBotId: Record<string, T[]>,
  metaByBotId: Record<string, WorkPaginationMeta>,
  botId: string,
  page: PagedWorkList<T>,
): { rowsByBotId: Record<string, T[]>; metaByBotId: Record<string, WorkPaginationMeta> } | null {
  const existingRows = rowsByBotId[botId];
  const existingMeta = metaByBotId[botId];
  const appended = appendWorkPage(existingRows, existingMeta, page);
  if (existingRows !== undefined && appended.rows === existingRows && appended.meta === existingMeta) {
    return null;
  }
  return {
    rowsByBotId: appended.rows === existingRows ? rowsByBotId : { ...rowsByBotId, [botId]: appended.rows },
    metaByBotId: appended.meta === existingMeta ? metaByBotId : { ...metaByBotId, [botId]: appended.meta },
  };
}

function patchMetaBucket(
  metaByBotId: Record<string, WorkPaginationMeta>,
  botId: string,
  patchFields: Partial<Pick<WorkPaginationMeta, 'loadingMore' | 'error' | 'loadMoreError'>>,
): Record<string, WorkPaginationMeta> | null {
  const current = metaByBotId[botId];
  if (!current && patchFields.error === undefined && patchFields.loadMoreError === undefined) return null;
  const base: WorkPaginationMeta = current ?? {
    counts: { total: 0, active: 0, archived: 0 },
    nextCursor: null,
    hasMorePagesLoaded: false,
    loadingMore: false,
    error: null,
    loadMoreError: null,
  };
  const next: WorkPaginationMeta = { ...base, ...patchFields };
  if (metaEqual(current, next)) return null;
  return { ...metaByBotId, [botId]: next };
}

/** 收到 SSE `subagent` 事件时原地合并单条分身记录并同步维护真实计数。 */
export function upsertSubagent(run: SubagentRun): void {
  patch('subagents', (slice) => {
    const existingMeta = slice.metaByBotId[run.botId];
    if (!existingMeta) {
      const current = slice.runsByBotId[run.botId] ?? [];
      const next = upsertSubagentRun(current, run);
      if (next === slice.runsByBotId[run.botId]) return slice;
      return { ...slice, runsByBotId: { ...slice.runsByBotId, [run.botId]: next } };
    }
    const updated = upsertPagedWorkRow(slice.runsByBotId[run.botId], existingMeta, run);
    if (updated.rows === slice.runsByBotId[run.botId] && updated.meta === existingMeta) return slice;
    return {
      runsByBotId: updated.rows === slice.runsByBotId[run.botId]
        ? slice.runsByBotId
        : { ...slice.runsByBotId, [run.botId]: updated.rows },
      metaByBotId: updated.meta === existingMeta || !updated.meta
        ? slice.metaByBotId
        : { ...slice.metaByBotId, [run.botId]: updated.meta },
    };
  });
}

/** 将 `/api/subagents` 非分页数组响应与内存状态合并，保留在途期间到达的更新 SSE 事件。 */
export function syncSubagentRuns(botId: string, fetched: SubagentRun[], requestStartedAt = 0): void {
  patch('subagents', (slice) => {
    const existing = slice.runsByBotId[botId];
    const next = mergeSubagentRuns(existing, fetched, requestStartedAt);
    if (existing !== undefined && next === existing) return slice;
    return { ...slice, runsByBotId: { ...slice.runsByBotId, [botId]: next } };
  });
}

/** 将 `/api/subagents?paged=1` 首页响应与真实计数合并写入 store。 */
export function syncSubagentPage(botId: string, page: PagedWorkList<SubagentRun>, requestStartedAt = 0): void {
  patch('subagents', (slice) => {
    const next = applyPagedSyncToBuckets(slice.runsByBotId, slice.metaByBotId, botId, page, requestStartedAt);
    return next ? { runsByBotId: next.rowsByBotId, metaByBotId: next.metaByBotId } : slice;
  });
}

/** 追加点击「加载更多」拿到的更早一页分身记录。 */
export function appendSubagentPage(botId: string, page: PagedWorkList<SubagentRun>): void {
  patch('subagents', (slice) => {
    const next = applyPagedAppendToBuckets(slice.runsByBotId, slice.metaByBotId, botId, page);
    return next ? { runsByBotId: next.rowsByBotId, metaByBotId: next.metaByBotId } : slice;
  });
}

export function setSubagentPageLoadingMore(botId: string, loadingMore: boolean): void {
  patch('subagents', (slice) => {
    const nextMeta = patchMetaBucket(slice.metaByBotId, botId, {
      loadingMore,
      ...(loadingMore ? { loadMoreError: null } : {}),
    });
    return nextMeta ? { ...slice, metaByBotId: nextMeta } : slice;
  });
}

export function setSubagentPageError(botId: string, error: string | null, isMore = false): void {
  patch('subagents', (slice) => {
    const nextMeta = patchMetaBucket(
      slice.metaByBotId,
      botId,
      isMore ? { loadingMore: false, loadMoreError: error } : { error },
    );
    return nextMeta ? { ...slice, metaByBotId: nextMeta } : slice;
  });
}

/** 将 `/api/tasks?crossBot=1&paged=1` 首页响应与真实计数合并写入 store。 */
export function syncCollaborationPage(botId: string, page: PagedWorkList<BoardTask>, requestStartedAt = 0): void {
  patch('board', (slice) => {
    const next = applyPagedSyncToBuckets(
      slice.collaborationsByBotId,
      slice.collaborationMetaByBotId,
      botId,
      page,
      requestStartedAt,
    );
    return next
      ? { ...slice, collaborationsByBotId: next.rowsByBotId, collaborationMetaByBotId: next.metaByBotId }
      : slice;
  });
}

/** 追加点击「加载更多」拿到的更早一页跨 Bot 协作记录。 */
export function appendCollaborationPage(botId: string, page: PagedWorkList<BoardTask>): void {
  patch('board', (slice) => {
    const next = applyPagedAppendToBuckets(slice.collaborationsByBotId, slice.collaborationMetaByBotId, botId, page);
    return next
      ? { ...slice, collaborationsByBotId: next.rowsByBotId, collaborationMetaByBotId: next.metaByBotId }
      : slice;
  });
}

export function setCollaborationPageLoadingMore(botId: string, loadingMore: boolean): void {
  patch('board', (slice) => {
    const nextMeta = patchMetaBucket(slice.collaborationMetaByBotId, botId, {
      loadingMore,
      ...(loadingMore ? { loadMoreError: null } : {}),
    });
    return nextMeta ? { ...slice, collaborationMetaByBotId: nextMeta } : slice;
  });
}

export function setCollaborationPageError(botId: string, error: string | null, isMore = false): void {
  patch('board', (slice) => {
    const nextMeta = patchMetaBucket(
      slice.collaborationMetaByBotId,
      botId,
      isMore ? { loadingMore: false, loadMoreError: error } : { error },
    );
    return nextMeta ? { ...slice, collaborationMetaByBotId: nextMeta } : slice;
  });
}

/** 收到 SSE `task` 事件时同步更新已加载的跨 Bot 协作分桶与真实计数。 */
export function upsertCollaborationTask(task: BoardTask): void {
  if (!task.id || task.fromBotId === task.toBotId) return;
  const targets = new Set<string>();
  if (task.fromBotId) targets.add(task.fromBotId);
  if (task.toBotId) targets.add(task.toBotId);
  if (targets.size === 0) return;

  patch('board', (slice) => {
    let nextRowsByBot = slice.collaborationsByBotId;
    let nextMetaByBot = slice.collaborationMetaByBotId;
    let changed = false;

    for (const botId of targets) {
      const existingRows = nextRowsByBot[botId];
      const existingMeta = nextMetaByBot[botId];
      if (existingRows === undefined && existingMeta === undefined) continue;
      const updated = upsertPagedWorkRow(existingRows, existingMeta, task);
      if (updated.rows !== existingRows) {
        nextRowsByBot = { ...nextRowsByBot, [botId]: updated.rows };
        changed = true;
      }
      if (updated.meta && updated.meta !== existingMeta) {
        nextMetaByBot = { ...nextMetaByBot, [botId]: updated.meta };
        changed = true;
      }
    }

    return changed
      ? { ...slice, collaborationsByBotId: nextRowsByBot, collaborationMetaByBotId: nextMetaByBot }
      : slice;
  });
}

export function clearBoardCollaborations(): void {
  patch('board', (slice) => {
    if (
      Object.keys(slice.collaborationsByBotId).length === 0 &&
      Object.keys(slice.collaborationMetaByBotId).length === 0
    ) {
      return slice;
    }
    return { ...slice, collaborationsByBotId: {}, collaborationMetaByBotId: {} };
  });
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
 * - 空 hash / 未知 botId → 选侧栏第一项（`pickBotId` → `firstSidebarBotId`：置顶 → 分组 → 全部智能体，
 *   不按接口数组原序），随后由调用方把 hash `replace` 成规范形态；
 * - `settings/:tab` 只认已知页签，坏值当成没写；
 * - `work/:id` 优先用已经开着的那一份行，否则从看板行反查（刷新场景）；两处都没有就退回会话层。
 */
export function applyRoute(route: Route): void {
  store.set((state) => {
    const botId = pickBotId(route.botId, state.session.bots, state.session.groups);
    const session = botId === state.session.activeBotId ? state.session : { ...state.session, activeBotId: botId };
    const open = state.ui.work && workIdOf(state.ui.work) === route.workId ? state.ui.work : findWork(state.board.tasks, route.workId);
    const work = route.workId ? open : null;
    if (session === state.session && state.ui.settingsTab === route.settingsTab && state.ui.work === work) return state;
    return { ...state, session, ui: { ...state.ui, settingsTab: route.settingsTab, work } };
  });
}

// ------------------------------------------------------------------ 未读（R-08 / D200）
//
// 服务端只给「每只 Bot 的 DM 最近 entry seq」（`/api/unread` 的行，`activity` 事件里也是同一个形状）；
// 「读到哪了」是本窗口自己的事，只存在 `localStorage`。三个入口都很薄，规则全在 `lib/unread.ts` 的纯函数里：
// `applyUnreadRows()`（整表 / 推送）、`markActiveBotRead()`（切 Bot）、`pruneUnreadBots()`（别的窗口删了 Bot）。

/** 两个记录逐键比较：值相同（`rows` 比引用、`marks` / `byBotId` 比数字）就算这一片没变，订阅者不被通知。 */
function sameRecord(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => a[key] === b[key]);
}

const sameUnread = (a: UnreadState, b: UnreadState): boolean =>
  sameRecord(a.rows, b.rows) && sameRecord(a.marks, b.marks) && sameRecord(a.byBotId, b.byBotId);

/** 记录服务端返回的已读水线（只升不降），供去重判断哪些本地水线需要同步到服务端。 */
export function recordServerReadMark(botId: string, readSeq: number): void {
  if (!botId || typeof readSeq !== 'number' || !Number.isFinite(readSeq) || readSeq < 0) return;
  const normalized = Math.trunc(readSeq);
  const prev = serverReadMarks[botId];
  if (typeof prev !== 'number' || normalized > prev) {
    serverReadMarks = { ...serverReadMarks, [botId]: normalized };
  }
}

export function getServerReadMarks(): Record<string, number> {
  return serverReadMarks;
}

/** 更新「是否允许自动推进当前活跃 Bot 水线」的门控状态。 */
export function setActiveBotAutoReadAllowed(allowed: boolean): void {
  activeBotAutoReadAllowed = allowed;
}

export function isActiveBotAutoReadAllowed(): boolean {
  return activeBotAutoReadAllowed;
}

/** 写回 `localStorage` 作为本地快速缓存。`writeWatermarks` 自己吞掉配额 / 隐私模式的失败。 */
function persistMarks(previous: Record<string, number>): void {
  const marks = store.get().unread.marks;
  if (marks !== previous) writeWatermarks(marks);
}

/**
 * 首屏把 `localStorage` 里的水线读回内存（一次），早于第一次 `/api/unread` 返回，避免首屏闪烁。
 */
export function hydrateUnread(storage?: Storage): void {
  const marks = readWatermarks(storage);
  const before = store.get().unread.marks;
  store.set((state) =>
    sameRecord(state.unread.marks, marks) ? state : { ...state, unread: { ...state.unread, marks } },
  );
  persistMarks(before);
}

function activeConfirmableReadSeq(state: AppState, incomingRows?: readonly UnreadRow[]): number {
  const activeBotId = state.session.activeBotId;
  if (!activeBotId || state.threads.transcript.loading) return 0;
  const incomingRow = incomingRows?.find((row) => row.botId === activeBotId);
  const activeRow = incomingRow ?? state.unread.rows[activeBotId];
  if (
    activeRow?.conversationId &&
    state.threads.conversationId &&
    state.threads.conversationId !== activeRow.conversationId
  ) {
    return 0;
  }
  return resolveConfirmableReadSeq(state.threads.entries, activeRow?.latestSeq ?? 0);
}

/**
 * 收到一批未读行：**替换行 + 合并服务端/本地水线并重算**（`foldUnread()`），然后把水线缓存写回 `localStorage`。
 *
 * `replaceAll: true` = 整表（`GET /api/unread`）；`false` = 只替换 `rows` 里出现的这些 Bot（`activity` 事件）。
 * 自动已读开启时，水线推进上限严格受当前窗口已实际加载的正文（`activeLoadedSeq`）约束，绝不越过尚未拉取的回复（#467）。
 */
export function applyUnreadRows(rows: readonly UnreadRow[], options: { replaceAll?: boolean } = {}): void {
  for (const row of rows) {
    if (row.readSeq !== undefined) recordServerReadMark(row.botId, row.readSeq);
  }
  const before = store.get().unread.marks;
  store.set((state) => {
    const unread = foldUnread({
      ...state.unread,
      incoming: rows,
      replaceAll: options.replaceAll ?? false,
      activeBotId: state.session.activeBotId,
      autoMarkActiveRead: activeBotAutoReadAllowed,
      activeLoadedSeq: activeConfirmableReadSeq(state, rows),
    });
    return sameUnread(state.unread, unread) ? state : { ...state, unread };
  });
  persistMarks(before);
}

/**
 * 收到服务端跨端已读事件（SSE `read`）或写入确认：单调推进水线并立刻重算未读数。
 */
export function applyReadWatermark(botId: string, readSeq: number): void {
  recordServerReadMark(botId, readSeq);
  const before = store.get().unread.marks;
  store.set((state) => {
    const unread = applyReadMark(
      state.unread,
      botId,
      readSeq,
      state.session.activeBotId,
      false,
    );
    return unread === state.unread ? state : { ...state, unread };
  });
  persistMarks(before);
}

/**
 * 用户显式或自动确认已读（滚到底部 / 点底部胶囊 / 发消息 / 进会话且一屏看完）：
 * - 传入有效的 `seqOverride` 时，推进到该序号（若当前窗口已加载正文，同时受已加载正文上限保护）；
 * - 未传 `seqOverride` 时，按当前已加载正文可确认的最大序号（`activeConfirmableReadSeq`）推进：
 *   - 若新话题（如 `/reset` 后已加载 `pi.reset`）确实无新未读条目，可推进到 `min(maxLoadedSeq, latestSeq)` 清掉旧话题未读；
 *   - 若正文尚未加载（空窗口或补拉未到），保持原有水线不动，绝不按服务端 `latestSeq` 盲目吞未读（#467）。
 * 返回推进后的水线 seq（若无活跃 Bot 返回 `undefined`）。
 */
export function markActiveBotRead(seqOverride?: number): number | undefined {
  const before = store.get().unread.marks;
  const validOverride =
    typeof seqOverride === 'number' &&
    Number.isFinite(seqOverride) &&
    seqOverride > 0 &&
    seqOverride < Number.MAX_SAFE_INTEGER
      ? Math.trunc(seqOverride)
      : undefined;
  let resultSeq: number | undefined;
  store.set((state) => {
    const activeBotId = state.session.activeBotId;
    if (!activeBotId) return state;
    const loadedSeq = activeConfirmableReadSeq(state);
    const targetSeq =
      validOverride !== undefined
        ? loadedSeq > 0
          ? Math.min(validOverride, loadedSeq)
          : validOverride
        : loadedSeq;
    if (targetSeq <= 0) {
      resultSeq = state.unread.marks[activeBotId];
      return state;
    }
    const unread = applyReadMark(state.unread, activeBotId, targetSeq, activeBotId, false);
    resultSeq = unread.marks[activeBotId];
    return unread === state.unread ? state : { ...state, unread };
  });
  persistMarks(before);
  return resultSeq;
}

/** 批量将指定 Bot 的已读水线推进至各自最新 seq（由 `useUnreadAndTasks` 自动防抖同步至服务端并跨端广播）。 */
export function markBotsRead(botIds: readonly string[]): void {
  if (botIds.length === 0) return;
  const before = store.get().unread.marks;
  store.set((state) => {
    const unread = markManyRead(state.unread, botIds, state.session.activeBotId, false);
    return unread === state.unread ? state : { ...state, unread };
  });
  persistMarks(before);
}

/** 别的窗口删了 Bot：丢掉不在清单里的行与水线（残留会让侧栏徽标与标题栏总数挂着幽灵数字）。 */
export function pruneUnreadBots(botIds: readonly string[]): void {
  const keep = new Set(botIds);
  const nextServerMarks: Record<string, number> = {};
  for (const [botId, seq] of Object.entries(serverReadMarks)) {
    if (keep.has(botId)) nextServerMarks[botId] = seq;
  }
  serverReadMarks = nextServerMarks;
  const before = store.get().unread.marks;
  store.set((state) => {
    const unread = pruneUnread(state.unread, botIds, state.session.activeBotId, activeBotAutoReadAllowed);
    return unread === state.unread ? state : { ...state, unread };
  });
  persistMarks(before);
}
