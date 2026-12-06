/**
 * 定时汇报卡的归并（S-a，03-spec-scheduler §2.1）。
 *
 * 每小时一次的计划在时间线上会刷出一串**完全同构**的卡：同一计划、同一标题，只有正文里几个数字不一样。
 * 这里把「同一计划的连续几次汇报」收成一叠：画最后一条（头），更早的那些折进去，展开后列成「此前 N 次」。
 *
 * 三条纪律：
 *
 * 1. **只影响渲染，不改数据。** 返回的是「哪一条画卡、哪些下标不用画」，`entries` 一个字节都不碰。
 *    归并不是数据合并：未读计数（`src/runtime/live-view.ts` 的 `countsAsUnread`）、滚动锚点、话题分页
 *    都还按原始 entry 算。真去改数据的话，这些口径全部要跟着改，而且撤不回来——entry 是不可变的。
 *    同一份 entries 传两次得到的映射必须一样，所以这里是纯函数（`test/web-render.test.ts` 直接跑它）。
 *
 * 2. **头是最后一条（最大 `seq`）**：用户关心的是最新那次的结果和状态，旧的只在需要时翻。
 *
 * 3. **断开规则只认角色，不解析正文**（D123：文案会变，结构化字段不会）。中间夹了 `user` / `assistant` /
 *    `bot-message` / `note` / `task-card` 就断开——对话把两次汇报隔开了，说明它们是两件事。
 *    `tool` / `divider` 是背景噪音，穿透（一条工具卡不该把一叠拆成两张）。`process-summary` 也一样：
 *    D281 把一串连续的 `tool` 折成一条摘要，它只是那串工具的替身，不改变「两次汇报之间只有背景」这个
 *    语义；漏掉它，摘要就会把同一计划的汇报拆成多张独立卡。`wake` 计划后面通常跟着
 *    assistant 的跟进回复，所以它天然不会叠上。没有 `scheduleId` 的旧 entry 不归并：没有聚合键时宁可
 *    多画一张卡，也不要把两个计划叠进同一叠。
 */
import type { ThreadEntry } from '../types';

/** 一叠汇报：头 + 被折进去的更早的那些。 */
export interface ScheduledReportStack {
  /** 头在 `entries` 里的下标（画卡的位置） */
  headIndex: number;
  /** 头：状态和正文都由它说话 */
  head: ThreadEntry;
  /** 更早的那些，按时间正序（最早 → 较晚），不含头 */
  older: ThreadEntry[];
  /** 被折叠条目的下标，与 `older` 一一对应 */
  olderIndexes: number[];
}

export interface ScheduledReportStacks {
  /** 头下标 → 这一叠。只有 2 条以上才建叠，单条照旧单卡渲染。 */
  stacks: Map<number, ScheduledReportStack>;
  /** 被折进别的卡、渲染时要跳过的下标 */
  folded: Set<number>;
}

/**
 * 中间这些角色是「背景」，不打断一叠（§2.1 逐字）。
 * `process-summary`（D281）是一串连续 `tool` 折成的一条摘要——它是那串工具的替身，同样是背景噪音。
 */
const TRANSPARENT_ROLES: ReadonlySet<ThreadEntry['role']> = new Set<ThreadEntry['role']>([
  'tool',
  'divider',
  'process-summary',
]);

const seqOf = (entry: ThreadEntry): number => (Number.isFinite(entry.seq) ? entry.seq : 0);

export function stackScheduledReports(entries: ThreadEntry[]): ScheduledReportStacks {
  const stacks = new Map<number, ScheduledReportStack>();
  const folded = new Set<number>();

  let group: { entry: ThreadEntry; index: number }[] = [];
  const flush = (): void => {
    if (group.length < 2) {
      group = [];
      return;
    }
    // 头 = 最大 seq；`>=` 让 seq 相同时取数组里靠后那条（时间线上后出现的算新的）。
    let head = group[0];
    for (const item of group) if (seqOf(item.entry) >= seqOf(head.entry)) head = item;
    const older = group
      .filter((item) => item.index !== head.index)
      .sort((a, b) => seqOf(a.entry) - seqOf(b.entry));
    stacks.set(head.index, {
      headIndex: head.index,
      head: head.entry,
      older: older.map((item) => item.entry),
      olderIndexes: older.map((item) => item.index),
    });
    for (const item of older) folded.add(item.index);
    group = [];
  };

  entries.forEach((entry, index) => {
    if (entry.role !== 'scheduled-report') {
      if (!TRANSPARENT_ROLES.has(entry.role)) flush();
      return;
    }
    // 没有 scheduleId 的旧 entry 不归并，它自己也当隔断。
    if (!entry.scheduleId) {
      flush();
      return;
    }
    if (group.length > 0 && group[0].entry.scheduleId !== entry.scheduleId) flush();
    group.push({ entry, index });
  });
  flush();

  return { stacks, folded };
}
