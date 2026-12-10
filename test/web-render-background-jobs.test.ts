import assert from 'node:assert/strict';
import test from 'node:test';

import type { BackgroundJobView } from '../src/contracts/background-jobs.js';
import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { BackgroundJobsPanel, formatBgJobElapsed, formatBgJobBytes, formatBgJobClock } = await importWeb<{
  BackgroundJobsPanel: any;
  formatBgJobElapsed: (ms: number, options?: { minuteGranularity?: boolean }) => string;
  formatBgJobBytes: (bytes: number) => string;
  formatBgJobClock: (at: number, nowMs?: number) => string;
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
  assert.ok(html.includes('data-bg-jobs-clock'), '顶部条展示开始时间');
  assert.ok(html.includes('开始 '));
  assert.ok(html.includes('全量回归测试'));
  assert.ok(html.includes('data-bg-jobs-quick-logs'));
  assert.ok(html.includes('data-bg-jobs-quick-stop'));
  assert.equal(html.includes('远端构建'), false, '顶部栏只展示运行中命令');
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

  assert.ok(html.includes('后台命令'));
  assert.ok(html.includes('1 运行中'));
  assert.ok(html.includes('全量回归测试'));
  assert.ok(html.includes('远端构建'));
  assert.ok(html.includes('ssh:dev-vps'));
  assert.ok(html.includes('执行失败'));
  // 每条记录都带时间点：运行中给开始时间、已结束给结束时间。
  assert.ok(html.includes(`data-bg-job-clock="${RUNNING_JOB.id}"`));
  assert.ok(html.includes(`data-bg-job-clock="${FINISHED_JOB.id}"`));
  assert.ok(html.includes('开始 '));
  assert.ok(html.includes('结束 '));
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
  assert.ok(modalHtml.includes('PASS test/foo.test.ts'));
  assert.ok(modalHtml.includes('终止'));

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
  assert.match(sectionSrc, /bgJobStatusMeta.*from ['"]\.\.\/chat\/area\/BackgroundJobsPanel/);
});
