/**
 * 一项工作一张卡（W-h0，07-web §3 Phase 0 / §3.0 第 2 条、07-web-ux §3.1）。
 *
 * 现在一条工单在时间线上会拆成好几行：派单工具卡、`app.task-card`、
 * `app.bot-message` 回执、`[任务 #…]` 报告块，各有各的样式和入口。这个模块把它们按**结构化字段
 * `entry.taskId`** 聚合成一张卡（`components/WorkCard.tsx`）：
 *
 * - 聚合键只认 `entry.taskId`（`app.bot-message` / `app.task-card` / 派单工具结果的视图模型都带它，
 *   `src/runtime/live-view.ts` 的 `toThreadEntry`）。**不解析正文**：文本是文案，文案会变（D123）。
 * - 组内第一条 entry 的位置画卡，其余的 entry 不再单独成行；状态取**最新一条**带状态的事件
 *   （看板行 `tasks` 有这行时以它为准，它由 SSE 实时刷新）。
 * - 没有 `taskId` 的历史 entry 一律不参与聚合，继续走旧渲染器（C7-14 / 07-web §4 第 2 条）。
 * - 只有服务端标了 `handoff` 的 `app.bot-message`（真派单）才算一项工作：普通 `send_message` 也带
 *   `direction: 'request'`，但它不是活，不能建卡（D189）。
 *
 * 这里是**纯函数**：不碰 React、不碰网络，根测试（`test/web-render-workcard.test.ts`）直接跑它 + 渲染断言。
 * Phase 1 的 W-h 会把数据源换成 `WorkItemView`（`work_items.id`），组件形状不变。
 */
import type { BoardTask, ThreadEntry } from '../types';
import { t } from './i18n';
import { isDispatchToolEntry } from './dispatchCollapse';
import type { WorkDecisionView } from './workDecision';
import { stripMarkdownInline, toDecisionView } from './workDecision';

/** 卡片里的一个阶段 —— 一条 entry 折进来的一种形态。 */
export type WorkStageKind = 'dispatch' | 'card' | 'reply' | 'progress' | 'round';

export interface WorkStage {
  /** 原始 entry id（React key 用） */
  entryId: string;
  /** 这条 entry 的时间（`entry.ts`，没有就是 0） */
  at: number;
  kind: WorkStageKind;
  /** 阶段名（人话，例如「已派出」「交付回执」） */
  label: string;
  /** 展开态显示的正文（`app.task-card` 只有摘要，可能为空） */
  text: string;
  /** 折叠态「最新」一行用的摘要 */
  summary: string;
  /** 正文被平台截断过（`report_to_user` 的 `progress` / `plan_change` 超 500 字）。 */
  truncated?: boolean;
}

/** `work-progress` 的种类前缀（C1-d / D148），供工作卡阶段与独立进展行共用。 */
export const PROGRESS_LABEL: Record<string, string> = {
  progress: '进展',
  result: '结论',
  blocked: '卡住了',
  plan_change: '换了做法',
  decision: '需要你决定',
};

export function getProgressLabel(kind?: string): string {
  switch (kind ?? 'progress') {
    case 'result':
      return t('chat.row.progressResult');
    case 'blocked':
      return t('chat.row.progressBlocked');
    case 'plan_change':
      return t('chat.row.progressPlanChange');
    case 'decision':
      return t('chat.row.progressDecision');
    case 'progress':
    default:
      return t('chat.row.progressTag');
  }
}

/** 这张卡是谁的活：派给别的 Bot / 别的 Bot 派来的 / 自己的后台任务（私有分身）。 */
export type WorkDirection = 'outbound' | 'inbound' | 'subagent';

export interface WorkCardView {
  taskId: string;
  title: string;
  direction: WorkDirection;
  /** 对方 Bot（派给谁 / 谁派来的）；分身为空 */
  peerBotId?: string;
  /**
   * 状态。`undefined` = **不知道**（看板行没有、时间线上也没有终态）：卡上不画状态徽标，绝不默认成「进行中」（D189）。
   */
  status?: BoardTask['status'];
  /** 折叠态那句「最新」：最后一个有内容的阶段 */
  latest: string;
  /** 展开态：各阶段按时间线顺序 */
  stages: WorkStage[];
  /** 这项工作的决定卡（未回答的在卡下就地展开；已回答 / 已关闭的折成一行） */
  decisions: WorkDecisionView[];
}

export interface WorkCardLayout {
  /** 按首次出现排序的卡片 */
  cards: WorkCardView[];
  /** `entries` 下标 → 画在这一行的工作卡（组内第一条） */
  anchors: Map<number, WorkCardView>;
  /** 已被卡片覆盖的 `entries` 下标（不再单独画一行） */
  hidden: Set<number>;
  byTaskId: Map<string, WorkCardView>;
}

const TASK_STATUSES: BoardTask['status'][] = ['queued', 'running', 'completed', 'failed', 'cancelled', 'timeout'];

/** `entry.status` 是自由字符串（历史数据里什么都有），只接受看板认识的那几个。 */
export function asWorkStatus(value: unknown): BoardTask['status'] | undefined {
  return typeof value === 'string' && TASK_STATUSES.includes(value as BoardTask['status'])
    ? (value as BoardTask['status'])
    : undefined;
}

/** 私有分身的 id 以 `sa` 开头（D131）。它不是看板行，但对用户同样是「一项工作」。 */
export function isSubagentWorkId(taskId: string): boolean {
  return taskId.startsWith('sa');
}

/**
 * 这条 entry 属于哪个阶段；`undefined` = 不参与聚合。
 *
 * 判定只看结构化字段（`role` / `notice` / `direction` / `taskId`）。**用户消息永远不折**：
 * `message_task` 的「追加要求」也是 `role:'user' + taskId`（`src/runtime/work.ts` 写进工单会话），
 * 折进卡片等于把用户自己说的话藏起来（07-web-ux：你的消息始终可见）。
 *
 * 另外见 `buildWorkCardLayout`：`progress`（`app.note`）只能**挂到已有的卡上**，不能自己建卡。
 */
export function workStageKind(entry: ThreadEntry): WorkStageKind | undefined {
  if (entry.standalone === true) return undefined;
  if (!workGroupKey(entry)) return undefined;
  switch (entry.role) {
    case 'tool':
      // 派单工具结果：`assign_task`。别的工具（bash / read / spawn_subagent …）
      // 不是「一项工作」，照旧各自渲染（开发者视图里也还在）。
      return isDispatchToolEntry(entry) ? 'dispatch' : undefined;
    case 'task-card':
      return 'card';
    case 'bot-message':
      if (entry.notice === 'subagent-done') return 'reply';
      if (entry.notice === 'worker-round') return 'round';
      // reply 是回执（我派出去的活回来了）。request 有两种：真派单（别人派给我，服务端标了 `handoff`）和
      // 普通消息 `send_message` —— 后者也带 `direction: 'request'`，但它不是一项工作：折进卡就会凭空造出
      // 一张「进行中」的空卡（D189 的现场）。判定只认服务端写好的 `handoff`，不猜正文、不猜 id 形状。
      if (entry.direction === 'reply') return 'reply';
      return entry.handoff === true ? 'dispatch' : undefined;
    case 'note':
      // Swarm 结构化通知与独立条目（如外部频道消息）不折进工单卡片。
      if (entry.swarmNotice || entry.standalone === true) return undefined;
      // `report_to_user` 的进展 / 平台的「已取消」通知。注意：DM 里的 `app.note` 没有 `byTaskId`
      // （写它的是不带任务作用域的 write，实测），所以它正常不会出现在卡里；只有工单会话里那份带 id。
      return 'progress';
    case 'work-progress':
      // C1-d / D148：结构化的进展。决定卡不是一行阶段，它挂在卡下（`WorkCardView.decisions`）。
      return entry.progressKind === 'decision' ? undefined : 'progress';
    default:
      return undefined;
  }
}

/**
 * 聚合成哪一项工作：`workId` 优先，否则 `taskId`（交互稿 §1.1）。
 *
 * `dm:<会话 id>` 是主会话里的决定卡：不是一项工作，没有工作卡可挂，也不应该拉一张空卡出来。
 */
export function workGroupKey(entry: ThreadEntry): string | undefined {
  const workId = (entry.workId ?? '').trim();
  if (workId) return workId.startsWith('dm:') ? undefined : workId;
  return entry.taskId;
}

/** 阶段名。`direction` 决定派单这一行是「已派出」还是「收到派单」。 */
function stageLabel(kind: WorkStageKind, direction: WorkDirection, entry: ThreadEntry): string {
  switch (kind) {
    case 'dispatch':
      return direction === 'inbound' ? t('chat.stage.receivedDispatch') : t('chat.stage.sentDispatch');
    case 'card':
      return entry.phase === 'delivered' ? t('chat.stage.deliveredReceipt') : t('chat.stage.statusUpdate');
    case 'reply':
      return direction === 'subagent' ? t('chat.stage.subagentReceipt') : t('chat.stage.deliveredReceipt');
    case 'progress':
      return getProgressLabel(entry.progressKind);
    case 'round':
      return t('chat.stage.roundEnd');
    default:
      return '';
  }
}

/**
 * 平台在回执 / 报告的第一行加了表头（`[任务 #t2 完成] 写周报`、`[分身 #sa1 完成] 改评审意见`，由
 * `prompts/events/*-header-*.md` 渲染）。卡片上已经有标题和状态，摘要里把这一行去掉。
 *
 * 两端都接受全角与半角是**防御性**的：生产表头两端都是半角（`xxd` 查过 `prompts/events/*-header-*.md`，
 * 首字节 `0x5b`），能剥掉是既有能力，不是这次修的 bug。全角 `［` 只会出现在**正文**里 —— D233 的
 * `neutralizeIdentityPrefixes()` 把别人写的伪造前缀降级成全角（`src/security/external-content.ts`）：
 * 如果那段伪造文本恰好是一条回执正文的开头，摘要里就会看到一个全角表头。
 *
 * ⚠️ 只用于**显示**（标题兜底 + 摘要），不参与任何判定：判定一律看结构化字段。
 */
const HEADER_PREFIX = /^(?:\[|［)(?:任务|分身) #[^\]］]*[\]］]\s*/;

/** 拆出表头尾巴（标题）与正文。没有表头时 `head` 为空、`body` 是全文。 */
export function splitHeader(text: string): { head: string; body: string } {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return { head: '', body: '' };
  const newline = trimmed.indexOf('\n');
  const firstLine = newline === -1 ? trimmed : trimmed.slice(0, newline);
  const rest = newline === -1 ? '' : trimmed.slice(newline + 1).trim();
  if (!HEADER_PREFIX.test(firstLine)) return { head: '', body: trimmed };
  return { head: firstLine.replace(HEADER_PREFIX, '').trim(), body: rest };
}

/** 单行化 + 截断，折叠态那一行用。 */
function clip(text: string, limit = 160): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

function firstNonEmpty(values: (string | undefined)[]): string | undefined {
  for (const value of values) {
    const trimmed = (value ?? '').trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

/** 这条 entry 想让卡显示成什么方向。第一条能判断的说了算（卡片身份在派发那一刻就定了）。 */
function entryDirection(entry: ThreadEntry, kind: WorkStageKind): WorkDirection | undefined {
  if (entry.taskId && isSubagentWorkId(entry.taskId)) return 'subagent';
  if (kind === 'card') {
    if (entry.cardDirection === 'inbound') return 'inbound';
    if (entry.cardDirection === 'outbound') return 'outbound';
    return undefined;
  }
  if (kind === 'dispatch') {
    // 工具结果 = 我派出去；`app.bot-message` 的 request = 别人派给我（工单会话里那条）。
    return entry.role === 'bot-message' ? 'inbound' : 'outbound';
  }
  if (kind === 'reply') return 'outbound';
  return undefined;
}

/**
 * 这个阶段让卡变成什么状态。
 *
 * `undefined` = 这条不改变状态（进展、没有状态的卡片），继续往前找：状态取**最新一条带状态的事件**。
 * 回执到了就是「已完成」；成败细节以看板行为准（有行时优先用行，它由 SSE 实时刷新）。
 */
function stageStatus(entry: ThreadEntry, kind: WorkStageKind): BoardTask['status'] | undefined {
  if (kind === 'card') return asWorkStatus(entry.status);
  // 派单只说「交出去了」，**不宣布它正在跑**：没有回执、也没有看板行时，这张卡就是不知道状态（D189）。
  // 失败仍然只看工具结果自己（D44）。
  if (kind === 'dispatch') return entry.failed ? 'failed' : undefined;
  if (kind === 'reply' || kind === 'round') {
    switch (entry.roundStatus) {
      case 'done':
        return 'completed';
      case 'unanswered':
        return 'failed';
      case 'cancelled':
        return 'cancelled';
      default:
        return kind === 'reply' ? 'completed' : undefined;
    }
  }
  return undefined;
}

interface GroupItem {
  entry: ThreadEntry;
  index: number;
  kind: WorkStageKind;
}

function buildCard(taskId: string, items: GroupItem[], taskRow: BoardTask | undefined): WorkCardView {
  // 阶段按时间线顺序（第二轮挂上来的进展可能比第一条强信号更早）。
  const ordered = [...items].sort((a, b) => a.index - b.index);
  const direction = ordered.map((item) => entryDirection(item.entry, item.kind)).find((value) => value !== undefined) ?? 'outbound';

  // 决定卡不是阶段：它自己一栏，按时间线顺序（同一工作可以有多张，旧的已回答折成一行）。
  const decisions: WorkDecisionView[] = [];
  for (const item of ordered) {
    const view = toDecisionView(item.entry);
    if (view) decisions.push(view);
  }

  const stages: WorkStage[] = ordered
    .filter((item) => toDecisionView(item.entry) === undefined)
    .map(({ entry, kind }) => {
    const raw = (entry.text ?? '').trim();
    const { body, head } = splitHeader(raw);
    const text = kind === 'card' ? (entry.summary ?? '').trim() : raw;
    const summary =
      kind === 'reply' || kind === 'round' || kind === 'progress'
        ? // 折叠态那一行是**纯文本一行**：回执 / 进展的正文是给渲染器看的 markdown（`## 结论`、`**基线**`、
          // `` `merge-base` ``、`- 第一点`），原样塞进 `clip()` 只会把符号一起截进去（用户看到的现场）。
          // 先按行剥符号再单行截断——`stripMarkdownInline` 的标题 / 列表规则是行锚的，所以必须在压成一行**之前**剥。
          clip(stripMarkdownInline(body || head || raw))
        : // 派单工具结果是**给模型看的**输出（带“任务 #id 已派给…”这种术语），不当摘要；
          // 工单会话里那条 request（别人的派单）正文就是 spec，摘要能直接用。
          kind === 'dispatch' && entry.role === 'tool'
          ? ''
          : // 交付回执卡（`app.task-card`）的 `summary` 是回执正文的前 500 字，同样是 markdown。
            clip(stripMarkdownInline(text));
    return {
      entryId: entry.id,
      at: entry.ts,
      kind,
      label: stageLabel(kind, direction, entry),
      text,
      summary,
      ...(entry.truncated ? { truncated: true } : {}),
    };
  });

  // 看板行在，就以行为准（它由 SSE 实时刷新，D187 之后 `queued→running` 也会推）。行不在（历史数据 / 刚建好还没拉
  // 到 / 事件在路上）只能看时间线，但**「排队中」不能这么来**：它只是派发那一刻写进卡里的快照，派单已经落了地，
  // 这句话就不再是「现在的状态」。所以派发成功过的卡不显示 `queued`——否则一张正在跑 55 分钟的工单会一直挂着
  // 「排队中」（D187 的现场）。
  // 时间线上没有任何终态时 `fromTimeline` 是 `undefined`：**状态未知**，不拿 'running' 顶上（D189）。
  const fromTimeline = [...ordered].reverse().map((item) => stageStatus(item.entry, item.kind)).find((value) => value !== undefined);
  const dispatched = ordered.some((item) => item.kind === 'dispatch' && !item.entry.failed);
  const status = taskRow?.status ?? (fromTimeline === 'queued' && dispatched ? 'running' : fromTimeline);

  const peerBotId =
    direction === 'subagent'
      ? undefined
      : direction === 'inbound'
        ? firstNonEmpty(ordered.map((item) => item.entry.from))
        : firstNonEmpty(ordered.map((item) => item.entry.to));

  const replyText = [...ordered].reverse().find((item) => item.kind === 'reply')?.entry.text ?? '';
  const title =
    firstNonEmpty(ordered.map((item) => item.entry.title)) ??
    firstNonEmpty([taskRow?.title]) ??
    firstNonEmpty([splitHeader(replyText).head]) ??
    // 没有名字就不编一个（D189）：以前这里兜 '未命名任务'，于是任何一条被判成工作的消息都长出了这张假卡。
    // 真要留一张卡（历史数据只剩正文）就叫「消息」，它至少是真话。
    t('lib.work.messageFallback');

  const latestStage = [...stages].reverse().find((stage) => stage.summary);
  // 进展的正文（`report_to_user` 写的就是「进展：…」这种人话）已经自带前缀就不再加一遍。
  const latest = latestStage
    ? latestStage.summary.startsWith(latestStage.label)
      ? latestStage.summary
      : `${latestStage.label}：${latestStage.summary}`
    : '';

  return { taskId, title, direction, peerBotId, status, latest, stages, decisions };
}

/**
 * 把一份 `entries` 聚合成工作卡。
 *
 * 返回的 `anchors` / `hidden` 是给时间线用的：组内第一条画卡，其余跳过。`cards` 按卡在时间线上出现的位置排序。
 *
 * 两条约束（防误合并）：
 * 1. 只有「强信号」阶段（派单 / task-card / 回执）能建卡；`app.note` 这类进展只能**挂到已有的卡上**。
 *    否则一条孤立的系统通知（它的 `taskId` 可能只是跑它的那个运行时任务 id）会凭空造出一张空卡。
 * 2. 不同 `taskId` 永不合并（并行派活各一张卡）。
 * 3. 状态只认事实：看板行 / 回执 / round 终态。什么都没有时状态是 `undefined`，卡上**不画徽标** ——
 *    以前这里兜底成 `running`，于是被叫停的工单旁边那条普通消息永远挂着「进行中」（D189）。
 */
export function buildWorkCardLayout(entries: ThreadEntry[], tasks: BoardTask[] = []): WorkCardLayout {
  const taskRows = new Map(tasks.map((task) => [task.id, task]));
  const groups = new Map<string, { items: GroupItem[] }>();
  const attach = (entry: ThreadEntry, index: number, kind: WorkStageKind): void => {
    const key = workGroupKey(entry);
    if (!key) return;
    const existing = groups.get(key);
    if (existing) {
      existing.items.push({ entry, index, kind });
    } else {
      groups.set(key, { items: [{ entry, index, kind }] });
    }
  };

  // 第一轮：强信号阶段建卡。
  entries.forEach((entry, index) => {
    const kind = workStageKind(entry);
    if (!kind || kind === 'progress') return;
    attach(entry, index, kind);
  });
  // 第二轮：进展 / 决定卡 / 系统通知挂到已有的卡上（没有卡就保持旧渲染）。
  entries.forEach((entry, index) => {
    const kind = workStageKind(entry);
    const decision = toDecisionView(entry) !== undefined;
    if (kind !== 'progress' && !decision) return;
    const key = workGroupKey(entry);
    if (!key || !groups.has(key)) return;
    attach(entry, index, 'progress');
  });

  const layout: WorkCardLayout = { cards: [], anchors: new Map(), hidden: new Set(), byTaskId: new Map() };
  const ordered: { anchor: number; card: WorkCardView }[] = [];
  for (const [taskId, group] of groups) {
    // 卡画在这组 entry 里最早的那一条的位置。
    const anchor = Math.min(...group.items.map((item) => item.index));
    const card = buildCard(taskId, group.items, taskRows.get(taskId));    ordered.push({ anchor, card });
    layout.byTaskId.set(taskId, card);
    layout.anchors.set(anchor, card);
    for (const item of group.items) {
      if (item.index !== anchor) layout.hidden.add(item.index);
    }
  }
  ordered.sort((a, b) => a.anchor - b.anchor);
  layout.cards = ordered.map((item) => item.card);
  return layout;
}
