/**
 * D221（PR #301 跟进）：`#inspector-scheduled-tasks` 锚点滚动要**等懒加载面板挂上**。
 *
 * 现场：首次点「查看当前 Bot 的定时任务」时，`RightTaskPanel` 的 chunk 还在路上，`#inspector-scheduled-tasks`
 * 根本不在 DOM 里。旧实现是「60ms 后 `getElementById` 一把」→ 静默不滚（面板开了，但没停在他点的地方）。
 * 现在：有元素就滚，没有就按固定间隔重试，**有上限**；用尽仍没有就安静放弃（chunk 真挂了由挂载点那层
 * `ErrorBoundary` 兜底，这里不抢戏）。
 *
 * 本仓库没有 jsdom：滚动目标用假元素（只实现 `scrollIntoView`），`getElement` 由测试注入 —— `document` 一次都
 * 不需要存在。判据全部落在「查了几次 / 滚没滚 / 有没有在上限处停下」上，不 assert 绝对墙钟时间（并行跑测试时
 * 定时器会抖，钉死毫秒数就是给自己埋假红）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';

interface ScrollTargetLike {
  scrollIntoView?: (options?: ScrollIntoViewOptions) => void;
}

interface InspectorScroller {
  promise: Promise<boolean>;
  cancel: () => void;
}

const inspectorPanel = await importWeb<{
  INSPECTOR_SCHEDULES_SECTION_ID: string;
  scrollToInspectorSection: (options?: {
    targetId?: string;
    initialDelayMs?: number;
    retryDelayMs?: number;
    maxAttempts?: number;
    getElement?: (id: string) => ScrollTargetLike | null;
  }) => InspectorScroller;
}>('features/chat/area/useInspectorPanel');

const { INSPECTOR_SCHEDULES_SECTION_ID, scrollToInspectorSection } = inspectorPanel;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 卡死也是失败：上限 / 取消逻辑失效时 `promise` 永远不结算，这里当场判红而不是挂住整个 suite。 */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}：${ms}ms 内没有结果（重试没有上限？）`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 记账用的假滚动目标：元素第 `appearsAtLookup` 次查询才「挂上」。 */
function fakeTarget(appearsAtLookup: number): {
  getElement: (id: string) => ScrollTargetLike | null;
  scrolled: Array<ScrollIntoViewOptions | undefined>;
  lookups: () => number;
  ids: string[];
} {
  let lookups = 0;
  const ids: string[] = [];
  const scrolled: Array<ScrollIntoViewOptions | undefined> = [];
  const element: ScrollTargetLike = {
    scrollIntoView: (options) => {
      scrolled.push(options);
    },
  };
  return {
    getElement: (id: string) => {
      lookups += 1;
      ids.push(id);
      return lookups >= appearsAtLookup ? element : null;
    },
    scrolled,
    lookups: () => lookups,
    ids,
  };
}

test('D221 面板 chunk 晚到（第 5 次查询才挂上 ≈ 60ms × 5 ≈ 300ms）→ 仍能滚到定时任务区块', async () => {
  const target = fakeTarget(5);
  const started = Date.now();
  const scroller = scrollToInspectorSection({ getElement: target.getElement });
  const found = await withTimeout(scroller.promise, 3000, '等目标元素重试');
  const elapsed = Date.now() - started;

  assert.equal(found, true, `等了 ${elapsed}ms、查了 ${target.lookups()} 次，最后必须滚上（不是「找不到就静默放弃」）`);
  assert.equal(target.lookups(), 5, '查到就停：第 5 次命中之后不许再查');
  assert.equal(target.scrolled.length, 1, '只滚一次');
  assert.deepEqual(
    target.scrolled[0],
    { behavior: 'smooth', block: 'nearest' },
    '滚动参数保持原样（smooth + nearest）',
  );
  assert.deepEqual([...new Set(target.ids)], [INSPECTOR_SCHEDULES_SECTION_ID], '查的就是定时任务那一段的 id');
});

test('D221 目标永远不存在：默认上限处放弃 —— 不抛错、不卡死、也不继续轮询', async () => {
  const target = fakeTarget(Number.POSITIVE_INFINITY);
  // 不传 `maxAttempts`：这里要验的正是**默认**那个上限是有限的（改成 Infinity 就当场超时红）。
  const scroller = scrollToInspectorSection({ getElement: target.getElement, initialDelayMs: 5, retryDelayMs: 5 });

  const found = await withTimeout(scroller.promise, 1000, '上限处结算');
  const attempts = target.lookups();

  assert.equal(found, false, '找不到就是 false（调用方不关心，但别 reject）');
  assert.ok(attempts >= 2, `至少重试过一次（实际 ${attempts} 次）`);
  assert.ok(attempts <= 100, `上限必须是有限次数（实际查了 ${attempts} 次）`);
  assert.equal(target.scrolled.length, 0, '没元素不许假装滚过');

  // 结算之后不许还有定时器在跑（无限轮询的另一种形态）。
  await sleep(80);
  assert.equal(target.lookups(), attempts, '结算后又查了：说明还在轮询');
});

test('D221 面板卸载时取消：一次都不查、立刻结算 false', async () => {
  const target = fakeTarget(1);
  const scroller = scrollToInspectorSection({ getElement: target.getElement });
  scroller.cancel();

  const found = await withTimeout(scroller.promise, 500, '取消后结算');
  await sleep(120);

  assert.equal(found, false);
  assert.equal(target.lookups(), 0, '取消了就不许再去查 DOM');
  assert.equal(target.scrolled.length, 0);
});

test('D221 接线：hook 用的是这套重试（不是又一次「60ms 一把」），并且卸载会取消', () => {
  const source = readWebSource('features/chat/area/useInspectorPanel.ts');

  assert.match(source, /scrollerRef\.current = scrollToInspectorSection\(\)/, 'openSchedulesInspector 必须走 scrollToInspectorSection');
  assert.match(source, /const SCROLL_MAX_ATTEMPTS = \d+/, '重试上限要写死成常量（别无限轮询）');
  assert.match(source, /const SCROLL_RETRY_DELAY_MS = \d+/, '重试间隔要写死成常量');
  assert.match(source, /scrollerRef\.current\?\.cancel\(\)/, '卸载 / 再次打开时要取消上一轮重试');
  assert.doesNotMatch(
    source,
    /document\.getElementById\('inspector-scheduled-tasks'\)\?\.scrollIntoView/,
    '旧的一次性写法不许回来（chunk 没到就静默不滚）',
  );
});

test('D221 锚点 id 只有一处事实来源：常量与 RightTaskPanel 里那个分组一致', () => {
  const panel = readWebSource('features/board/RightTaskPanel.tsx');
  assert.ok(
    panel.includes(`id="${INSPECTOR_SCHEDULES_SECTION_ID}"`),
    `RightTaskPanel 里的锚点不再是 ${INSPECTOR_SCHEDULES_SECTION_ID}（改一边就滚不到了）`,
  );
  assert.equal(INSPECTOR_SCHEDULES_SECTION_ID, 'inspector-scheduled-tasks');
});
