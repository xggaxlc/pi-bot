import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import type { BackgroundJobView } from '../src/contracts/background-jobs.js';
import { h, importWeb, installSsrDialogPortal, renderUi, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
// react-test-renderer 与 web/src 共用同一份 React；这里要跑真实 effect（SSR 静态渲染不跑 effect）。
const { act, create } = requireFromWeb('react-test-renderer') as { act: any; create: any };
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

installSsrDialogPortal();

const {
  BackgroundJobsPanel,
  formatBgJobElapsed,
  formatBgJobBytes,
  formatBgJobClock,
  bgJobKind,
  bgJobPrimaryLabel,
  bgJobLogTitle,
  bgJobAcpSessionId,
} = await importWeb<{
  BackgroundJobsPanel: any;
  formatBgJobElapsed: (ms: number, options?: { minuteGranularity?: boolean }) => string;
  formatBgJobBytes: (bytes: number) => string;
  formatBgJobClock: (at: number, nowMs?: number) => string;
  bgJobKind: (job: BackgroundJobView) => string;
  bgJobPrimaryLabel: (job: BackgroundJobView) => string;
  bgJobLogTitle: (job: BackgroundJobView) => string;
  bgJobAcpSessionId: (job: BackgroundJobView) => string;
}>('features/chat/area/BackgroundJobsPanel');

const { BackgroundJobLogModal } = await importWeb<{ BackgroundJobLogModal: any }>(
  'features/chat/area/BackgroundJobLogModal',
);

const { BackgroundJobsSection } = await importWeb<{ BackgroundJobsSection: any }>(
  'features/inspector/BackgroundJobsSection',
);

const { handleBgJob } = await importWeb<{
  handleBgJob: (e: { data: string }, ctx: any, scope: { es: unknown }) => void;
}>('app/events/transcriptHandlers');

const { store } = await importWeb<{
  store: { get: () => { threads: { live: { backgroundJobs?: BackgroundJobView[] } | null } } };
}>('store/state');

const { mergeLiveState } = await importWeb<{
  mergeLiveState: (prev: any, data: any) => any;
}>('app/appEventHelpers');

const { handleLive } = await importWeb<{
  handleLive: (e: { data: string }, ctx: any, scope: { es: unknown }) => void;
}>('app/events/transcriptHandlers');

const { setLiveState } = await importWeb<{
  setLiveState: (next: unknown) => void;
}>('app/appStore');

const NOW = Date.UTC(2026, 11, 8, 22, 30, 0);

const RUNNING_JOB: BackgroundJobView = {
  id: 'bg_1111aaaa',
  botId: 'bot-1',
  conversationId: '101',
  kind: 'shell',
  acpAgent: '',
  acpSessionId: '',
  label: '全量回归测试',
  command: 'npm test',
  envId: 'local',
  daemon: false,
  status: 'running',
  exitCode: null,
  outputBytes: 4096,
  tailPreview: 'running 142 tests...\nPASS test/foo.test.ts',
  error: '',
  createdAt: NOW - 125_000,
  startedAt: NOW - 125_000,
  finishedAt: null,
};

const FINISHED_JOB: BackgroundJobView = {
  id: 'bg_2222bbbb',
  botId: 'bot-1',
  conversationId: '101',
  kind: 'shell',
  acpAgent: '',
  acpSessionId: '',
  label: '远端构建',
  command: 'cargo build --release',
  envId: 'dev-vps',
  daemon: false,
  status: 'failed',
  exitCode: 1,
  outputBytes: 1280,
  tailPreview: 'error[E0308]: mismatched types',
  error: '退出码 1',
  createdAt: NOW - 300_000,
  startedAt: NOW - 300_000,
  finishedAt: NOW - 240_000,
};

/** 外部智能体（ACP）后台任务：`command` 是 `acp:<agent> <prompt 首行>` 的展示摘要。 */
const ACP_JOB: BackgroundJobView = {
  id: 'bg_3333cccc',
  botId: 'bot-1',
  conversationId: '101',
  kind: 'acp',
  acpAgent: 'mcode',
  acpSessionId: 'sess_9f8e7d6c',
  label: 'mcode · 建模',
  command: 'acp:mcode 把门板加厚到 3mm',
  envId: 'local',
  daemon: false,
  status: 'running',
  exitCode: null,
  outputBytes: 2048,
  tailPreview: '[acp] agent=mcode cwd=/mnt/www',
  error: '',
  createdAt: NOW - 65_000,
  startedAt: NOW - 65_000,
  finishedAt: null,
};

/** 取 SSR HTML 中带某个完整属性字面量（如 `data-bg-jobs-clock=""`）的节点文本。 */
function textInAttr(html: string, attrLiteral: string): string {
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, '');
  const escaped = attrLiteral.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matched = cleaned.match(new RegExp(`${escaped}[^>]*>([^<]*)<`));
  assert.ok(matched, `找不到节点 ${attrLiteral}`);
  return matched![1]!.trim();
}

test('formatBgJobElapsed 与 formatBgJobBytes 格式化', () => {
  assert.equal(formatBgJobElapsed(12_000), '12 秒');
  assert.equal(formatBgJobElapsed(12_000, { minuteGranularity: true }), '<1 分钟');
  assert.equal(formatBgJobElapsed(125_000), '2 分 5 秒');
  assert.equal(formatBgJobElapsed(125_000, { minuteGranularity: true }), '2 分钟');
  assert.equal(formatBgJobElapsed(3_600_000), '1 小时');
  assert.equal(formatBgJobBytes(512), '512 B');
  assert.equal(formatBgJobBytes(4096), '4.0 KB');
  assert.equal(formatBgJobBytes(2 * 1024 * 1024), '2.0 MB');
});

test('种类判定与主文案同源：shell 用 label，ACP 用「外部智能体 · <agent>」', () => {
  assert.equal(bgJobKind(RUNNING_JOB), 'shell');
  assert.equal(bgJobKind(ACP_JOB), 'acp');
  assert.equal(bgJobAcpSessionId(RUNNING_JOB), '', 'shell 任务不暴露 sessionId');
  assert.equal(bgJobAcpSessionId(ACP_JOB), 'sess_9f8e7d6c');

  assert.equal(bgJobPrimaryLabel(RUNNING_JOB), '全量回归测试');
  assert.equal(bgJobPrimaryLabel(ACP_JOB), '外部智能体 · mcode');
  assert.equal(bgJobLogTitle(ACP_JOB), '外部智能体日志 · mcode');

  // agent 缺失（例如后端只落了 kind）时不能渲染出「 · 」这类空拼配
  const noAgent: BackgroundJobView = { ...ACP_JOB, acpAgent: '' };
  assert.equal(bgJobPrimaryLabel(noAgent), '外部智能体');
  assert.equal(bgJobLogTitle(noAgent), '外部智能体日志');
});

test('formatBgJobClock 当天只给时分，跨天带上日期', () => {
  const at = NOW - 60_000;
  const local = new Date(at);
  const hhmm = `${local.getHours().toString().padStart(2, '0')}:${local.getMinutes().toString().padStart(2, '0')}`;
  assert.equal(formatBgJobClock(at, NOW), hhmm);
  const yesterday = NOW - 26 * 60 * 60 * 1000;
  const older = formatBgJobClock(yesterday, NOW);
  assert.notEqual(older, hhmm, '跨天必须带上日期');
  assert.ok(older.length > hhmm.length);
});

test('BackgroundJobsPanel：无运行中命令时不渲染 DOM；仅运行中时展示计时与快捷按钮', async () => {
  assert.equal(await renderUi(h(BackgroundJobsPanel, { jobs: [], nowMs: NOW })), '');
  assert.equal(await renderUi(h(BackgroundJobsPanel, { jobs: [FINISHED_JOB], nowMs: NOW })), '');

  const noop = async () => {};
  const html = await renderUi(
    h(BackgroundJobsPanel, {
      jobs: [RUNNING_JOB, FINISHED_JOB],
      nowMs: NOW,
      onStopJob: noop,
      onOpenLogs: () => {},
    }),
  );

  assert.ok(html.includes('data-bg-jobs-panel'));
  assert.ok(html.includes('后台运行'));
  assert.ok(html.includes('已运行 2 分钟'));
  const panelClock = textInAttr(html, 'data-bg-jobs-clock=""').replace(/^·\s*/, '');
  assert.equal(
    panelClock,
    `开始 ${formatBgJobClock(RUNNING_JOB.startedAt, NOW)}`,
    '顶部条必须展示 startedAt 的精确时间',
  );
  assert.ok(html.includes('全量回归测试'));
  assert.ok(html.includes('data-bg-jobs-quick-logs'));
  assert.ok(html.includes('data-bg-jobs-quick-stop'));
  assert.equal(html.includes('远端构建'), false, '顶部栏只展示运行中命令');
});

test('BackgroundJobsPanel：外部智能体任务展示 ACP 徽标、agent 主文案与命令摘要', async () => {
  const html = await renderUi(
    h(BackgroundJobsPanel, {
      jobs: [ACP_JOB],
      nowMs: NOW,
      defaultExpanded: true,
      onStopJob: async () => {},
      onOpenLogs: () => {},
    }),
  );

  assert.ok(html.includes('data-bg-job-acp-badge'), 'ACP 行必须有类型徽标');
  assert.ok(html.includes('外部智能体 · mcode'), '主文案用「外部智能体 · agent」');
  assert.ok(html.includes('acp:mcode 把门板加厚到 3mm'), '次行展示 command 摘要');
  assert.equal(html.includes('mcode · 建模'), false, '主文案不再露出底层 label');
  assert.ok(html.includes('data-bg-jobs-quick-stop'), '停止按钮与 shell 任务复用');
  assert.ok(html.includes('终止后台任务：外部智能体 · mcode'), '停止按钮 aria 用主文案');
});

test('BackgroundJobsPanel：shell 任务不出现 ACP 徽标', async () => {
  const html = await renderUi(
    h(BackgroundJobsPanel, {
      jobs: [RUNNING_JOB],
      nowMs: NOW,
      defaultExpanded: true,
      onStopJob: async () => {},
    }),
  );
  assert.ok(html.includes('全量回归测试'));
  assert.equal(html.includes('data-bg-job-acp-badge'), false);
  assert.equal(html.includes('外部智能体'), false);
});

test('BackgroundJobsPanel 展开态：展示输出尾部与操作按钮', async () => {
  const html = await renderUi(
    h(BackgroundJobsPanel, {
      jobs: [RUNNING_JOB],
      nowMs: NOW,
      defaultExpanded: true,
      onStopJob: async () => {},
      onOpenLogs: () => {},
    }),
  );

  assert.ok(html.includes('data-bg-jobs-list'));
  assert.ok(html.includes('PASS test/foo.test.ts'));
  assert.ok(html.includes('4.0 KB'));
  const secondaryTag = /<p[^>]*data-bg-job-secondary="bg_1111aaaa"[^>]*>/.exec(html)?.[0] ?? '';
  assert.ok(secondaryTag, '展开行次行必须标记，便于断言全文入口');
  assert.ok(secondaryTag.includes('title="PASS test/foo.test.ts"'), '次行被截断时悬停要能看到全文');
});

test('BackgroundJobsSection：工作台同时展示运行中与近期已结束记录', async () => {
  assert.equal(await renderUi(h(BackgroundJobsSection, { jobs: [], nowMs: NOW })), '');

  const html = await renderUi(
    h(BackgroundJobsSection, {
      jobs: [RUNNING_JOB, FINISHED_JOB],
      nowMs: NOW,
      onStopJob: async () => {},
      onOpenLogs: () => {},
    }),
  );

  assert.ok(html.includes('后台任务'), '命令与外部智能体任务共用同一个「后台任务」区块标题');
  assert.ok(html.includes('1 运行中'));
  assert.ok(html.includes('全量回归测试'));
  assert.ok(html.includes('远端构建'));
  assert.ok(html.includes('ssh:dev-vps'));
  assert.ok(html.includes('执行失败'));
  assert.equal(html.includes('data-bg-job-acp-badge'), false, '纯 shell 列表里没有 ACP 徽标');
  // 每条记录都带时间点：运行中取 startedAt、已结束取 finishedAt。
  // fixture 的 createdAt 与 finishedAt 差 60 秒，用错字段或把标签互换都会让下面的精确断言变红。
  assert.equal(
    textInAttr(html, `data-bg-job-clock="${RUNNING_JOB.id}"`),
    `开始 ${formatBgJobClock(RUNNING_JOB.startedAt, NOW)}`,
    '运行中记录必须用 startedAt，标签为「开始」',
  );
  assert.equal(
    textInAttr(html, `data-bg-job-clock="${FINISHED_JOB.id}"`),
    `结束 ${formatBgJobClock(FINISHED_JOB.finishedAt!, NOW)}`,
    '已结束记录必须用 finishedAt，标签为「结束」',
  );
});

test('BackgroundJobsSection：命令与外部智能体任务混排时各自区分类型', async () => {
  const html = await renderUi(
    h(BackgroundJobsSection, {
      jobs: [RUNNING_JOB, ACP_JOB],
      nowMs: NOW,
      onStopJob: async () => {},
      onOpenLogs: () => {},
    }),
  );

  assert.ok(html.includes('data-bg-job-acp-badge'), 'ACP 行带类型徽标');
  assert.ok(html.includes('外部智能体 · mcode'));
  assert.ok(html.includes('acp:mcode 把门板加厚到 3mm'));
  assert.ok(html.includes('全量回归测试'), 'shell 行照旧展示任务标签');
  assert.ok(html.includes('2 运行中'));
});

test('BackgroundJobsSection：已结束记录跨本地午夜后补上日期（订阅 timestamp 刻度）', async () => {
  // 以本地午夜为锚，避免依赖跑测机时区。
  const localMidnight = new Date(2026, 11, 9, 0, 0, 0, 0).getTime();
  const finishedBeforeMidnight: BackgroundJobView = {
    ...FINISHED_JOB,
    createdAt: localMidnight - 10 * 60_000,
    startedAt: localMidnight - 10 * 60_000,
    finishedAt: localMidnight - 5 * 60_000, // 23:55，当天
  };

  const longTimers: { delay: number; fire: () => void }[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realNow = Date.now;
  let fakeNow = localMidnight - 60_000; // 23:59：仍是当天

  // liveClock 的过渡定时器 delay 均 ≥ 1s；更短的（React 调度等）交给真实定时器。
  (globalThis as unknown as Record<string, unknown>).setTimeout = (cb: any, delay?: number, ...rest: any[]) => {
    if (Number(delay ?? 0) < 1000) return realSetTimeout(cb as any, delay as any, ...rest);
    longTimers.push({ delay: Number(delay ?? 0), fire: () => (cb as any)(...rest) });
    return longTimers.length;
  };
  (globalThis as unknown as Record<string, unknown>).clearTimeout = (id: any) => {
    realClearTimeout(id);
  };
  Date.now = () => fakeNow;

  const clockTextOf = (tree: any, jobId: string): string => {
    const node = tree.root.findAll((n: any) => n.props && n.props['data-bg-job-clock'] === jobId)[0];
    assert.ok(node, `找不到 data-bg-job-clock="${jobId}"`);
    return node.children.filter((c: any) => typeof c === 'string').join('');
  };

  try {
    let tree: any;
    await act(async () => {
      tree = create(
        h(BackgroundJobsSection, {
          jobs: [finishedBeforeMidnight],
          onStopJob: async () => {},
          onOpenLogs: () => {},
        }),
      );
    });

    // 23:59 仍是当天：只显示时分。
    assert.equal(
      clockTextOf(tree, finishedBeforeMidnight.id),
      `结束 ${formatBgJobClock(finishedBeforeMidnight.finishedAt!, fakeNow)}`,
    );
    assert.doesNotMatch(clockTextOf(tree, finishedBeforeMidnight.id), /月|日/);

    // 已结束记录也应排一个跨午夜刻度（timestamp 过渡，delay 接近下一次本地零点）。
    assert.equal(longTimers.length, 1, '已结束记录也应订阅跨午夜刻度');
    assert.ok(
      longTimers[0]!.delay > 59_000 && longTimers[0]!.delay <= 60_200,
      `应排到下一次午夜，实际 ${longTimers[0]!.delay}`,
    );

    // 跨过午夜后定时器到点：文本必须补上日期。
    fakeNow = localMidnight + 5 * 60_000; // 00:05 次日
    await act(async () => {
      longTimers[0]!.fire();
    });
    const after = clockTextOf(tree, finishedBeforeMidnight.id);
    assert.equal(after, `结束 ${formatBgJobClock(finishedBeforeMidnight.finishedAt!, fakeNow)}`);
    assert.match(after, /月|日/, '跨午夜后必须带上日期');

    await act(async () => {
      tree.unmount();
    });
  } finally {
    Date.now = realNow;
    (globalThis as unknown as Record<string, unknown>).setTimeout = realSetTimeout;
    (globalThis as unknown as Record<string, unknown>).clearTimeout = realClearTimeout;
  }
});

test('BackgroundJobLogModal SSR 渲染与 handleBgJob SSE 状态更新', async () => {
  const modalHtml = await renderUi(
    h(BackgroundJobLogModal, {
      open: true,
      onOpenChange: () => {},
      conversationId: '101',
      job: RUNNING_JOB,
      onStopJob: async () => {},
    }),
  );
  assert.ok(modalHtml.includes('全量回归测试'));
  assert.ok(modalHtml.includes('运行中'));
  assert.ok(modalHtml.includes('npm test'));
  const modalCommandTag = /<code[^>]*data-bg-job-command[^>]*>/.exec(modalHtml)?.[0] ?? '';
  assert.ok(modalCommandTag, '日志弹窗必须标记命令条');
  assert.ok(modalCommandTag.includes('whitespace-pre-wrap'), '完整命令必须换行展示，不能单行省略');
  assert.ok(modalCommandTag.includes('[overflow-wrap:anywhere]'), '超长无空格命令也要能断行');
  assert.equal(modalCommandTag.includes('truncate'), false, '命令条不再用 truncate 截断');
  assert.ok(modalHtml.includes('PASS test/foo.test.ts'));
  assert.ok(modalHtml.includes('终止'));
  assert.equal(modalHtml.includes('data-bg-job-session-row'), false, 'shell 任务没有 sessionId 行');
  assert.equal(modalHtml.includes('data-bg-job-acp-badge'), false);

  setLiveState(null);
  const es = {};
  const sseCtx = {
    conversationId: '101',
    live: { disposed: false, currentEs: es },
    sseLiveRef: { current: null as string | null },
    touchActivity: () => {},
  };
  handleBgJob(
    {
      data: JSON.stringify({
        botId: 'bot-1',
        conversationId: '101',
        jobs: [RUNNING_JOB],
      }),
    },
    sseCtx,
    { es },
  );
  assert.equal(store.get().threads.live?.backgroundJobs?.length, 1);
  assert.equal(store.get().threads.live?.backgroundJobs?.[0]?.id, RUNNING_JOB.id);

  // Event from another conversation must not overwrite current conversation live state
  handleBgJob(
    {
      data: JSON.stringify({
        botId: 'bot-2',
        conversationId: '999',
        jobs: [FINISHED_JOB],
      }),
    },
    sseCtx,
    { es },
  );
  assert.equal(store.get().threads.live?.backgroundJobs?.[0]?.id, RUNNING_JOB.id);
  setLiveState(null);
});

test('mergeLiveState 与 handleLive 在 live 缺少 backgroundJobs 时保留当前对话的后台任务条与日志窗状态', () => {
  setLiveState(null);
  const es = {};
  const sseCtx = {
    conversationId: '101',
    live: { disposed: false, currentEs: es },
    sseLiveRef: { current: null as string | null },
    touchActivity: () => {},
  };
  handleBgJob(
    {
      data: JSON.stringify({
        botId: 'bot-1',
        conversationId: '101',
        jobs: [RUNNING_JOB],
      }),
    },
    sseCtx,
    { es },
  );
  assert.equal(store.get().threads.live?.backgroundJobs?.length, 1);

  // Incoming live update without backgroundJobs field (e.g. ACP or partial live) keeps existing backgroundJobs
  handleLive(
    {
      data: JSON.stringify({
        conversationId: '101',
        running: true,
        partial: 'working',
        tools: [],
      }),
    },
    sseCtx,
    { es },
  );
  assert.equal(store.get().threads.live?.backgroundJobs?.length, 1);
  assert.equal(store.get().threads.live?.backgroundJobs?.[0]?.id, RUNNING_JOB.id);

  // Switching to another conversation without backgroundJobs must not carry over old conversation jobs
  const switched = mergeLiveState(store.get().threads.live, {
    conversationId: '202',
    running: false,
    partial: '',
    tools: [],
  });
  assert.equal(switched.backgroundJobs, undefined);

  // Explicit empty bg_job SSE event still clears backgroundJobs
  handleBgJob(
    {
      data: JSON.stringify({
        botId: 'bot-1',
        conversationId: '101',
        jobs: [],
      }),
    },
    sseCtx,
    { es },
  );
  assert.equal(store.get().threads.live?.backgroundJobs, undefined);
  setLiveState(null);
});

test('BackgroundJobLogModal：ACP 任务标题写明外部智能体，并给出可复制的 sessionId', async () => {
  const html = await renderUi(
    h(BackgroundJobLogModal, {
      open: true,
      onOpenChange: () => {},
      conversationId: '101',
      job: ACP_JOB,
      onStopJob: async () => {},
    }),
  );

  assert.ok(html.includes('外部智能体日志 · mcode'), 'ACP 标题');
  assert.equal(html.includes('mcode · 建模'), false, '标题不再显示底层 label');
  assert.ok(html.includes('acp:mcode 把门板加厚到 3mm'), '副标题保留 command 摘要');
  assert.ok(html.includes('data-bg-job-session-row'), 'ACP 有 sessionId 行');
  assert.ok(html.includes('会话 ID'));
  assert.ok(html.includes('sess_9f8e7d6c'));
  assert.ok(html.includes('data-bg-job-copy-session'), '有复制按钮');
  assert.ok(html.includes('复制会话 ID'), '复制按钮有 aria-label');
  assert.ok(html.includes('终止'), '停止按钮与 shell 任务复用');
});

test('BackgroundJobLogModal：sessionId 尚未回填时不渲染空复制控件', async () => {
  const html = await renderUi(
    h(BackgroundJobLogModal, {
      open: true,
      onOpenChange: () => {},
      conversationId: '101',
      job: { ...ACP_JOB, acpSessionId: '' },
      onStopJob: async () => {},
    }),
  );
  assert.ok(html.includes('外部智能体日志 · mcode'));
  assert.equal(html.includes('data-bg-job-session-row'), false);
  assert.equal(html.includes('data-bg-job-copy-session'), false);
});

test('BackgroundJobLogModal 在 ChatArea 顶部接线与 BackgroundJobsSection 中按项目惯例懒加载', async () => {
  const fsNode = await import('node:fs');
  const pathNode = await import('node:path');
  const chatAreaSrc = fsNode.readFileSync(pathNode.resolve('web/src/features/chat/ChatArea.tsx'), 'utf8');
  const chatJobsSrc = fsNode.readFileSync(
    pathNode.resolve('web/src/features/chat/area/useChatBackgroundJobs.tsx'),
    'utf8',
  );
  const sectionSrc = fsNode.readFileSync(pathNode.resolve('web/src/features/inspector/BackgroundJobsSection.tsx'), 'utf8');

  // #779 的接线搬进了 useChatBackgroundJobs（ChatArea 行数棘轮），两个槽位仍由 ChatArea 挂载。
  assert.match(chatAreaSrc, /const chatBgJobs = useChatBackgroundJobs\(/, 'ChatArea 必须通过 useChatBackgroundJobs 接后台命令');
  assert.match(chatAreaSrc, /chatBgJobs\.panel/, 'ChatArea 必须挂载后台命令面板槽位');
  assert.match(chatAreaSrc, /chatBgJobs\.modal/, 'ChatArea 必须挂载后台命令日志弹窗槽位');
  assert.equal(chatAreaSrc.includes('BackgroundJobsPanel'), false, 'ChatArea 不应再直接引用 BackgroundJobsPanel');
  assert.equal(chatAreaSrc.includes('BackgroundJobLogModal'), false, 'ChatArea 不应再直接引用 BackgroundJobLogModal');

  // 两处挂载点都直接声明 lazy 组件，并用 Suspense 骨架兜底（与 StopAllDialog / RightTaskPanel 等一致）。
  for (const [name, src] of [
    ['ChatArea 顶部接线（useChatBackgroundJobs）', chatJobsSrc],
    ['BackgroundJobsSection', sectionSrc],
  ] as const) {
    assert.match(
      src,
      /const BackgroundJobLogModal = lazy\(\(\) =>\s*import\(['"][^'"]*BackgroundJobLogModal['"]\)\.then\(/,
      `${name} 必须直接 lazy 加载 BackgroundJobLogModal`,
    );
    assert.match(src, /<Suspense fallback=\{<ModalSkeleton/, `${name} 的懒挂载点必须有 ModalSkeleton 兜底`);
    assert.match(src, /<BackgroundJobLogModal\b/, `${name} 必须在条件分支里挂载 BackgroundJobLogModal`);
    assert.equal(
      /from ['"][^'"]*BackgroundJobLogModal['"]/.test(src),
      false,
      `${name} 不许静态 import BackgroundJobLogModal（会把 chunk 拖回入口）`,
    );
    assert.equal(src.includes('LazyBackgroundJobLogModal'), false, `${name} 不应再引用独立 wrapper`);
  }
  assert.equal(
    fsNode.existsSync(pathNode.resolve('web/src/features/chat/area/LazyBackgroundJobLogModal.tsx')),
    false,
    '不再需要独立 wrapper：项目惯例是在挂载点直接 lazy',
  );
  // 状态徽标与种类判定同源：区块不许自带第二套判定/文案，一律从面板模块拿。
  assert.match(sectionSrc, /import\s*\{[^}]*\bbgJobStatusMeta\b[^}]*\}\s*from ['"]\.\.\/chat\/area\/BackgroundJobsPanel['"]/);
});
