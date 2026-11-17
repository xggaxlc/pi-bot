import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { store, resetStore } = await importWeb<{
  store: { get(): any; set(recipe: (state: any) => any): void };
  resetStore: (initial?: any) => void;
}>('store/state');

const { setBots, writeTasksError } = await importWeb<{
  setBots: (next: any[]) => void;
  writeTasksError: (next: string | null) => void;
}>('app/appStore');

const { refreshTasksAndApprovals } = await importWeb<{
  refreshTasksAndApprovals: () => Promise<void>;
}>('app/useAppBootstrap');

const { CollaborationsSection } = await importWeb<{
  CollaborationsSection: any;
}>('features/inspector/CollaborationsSection');

const { executeDeleteBot } = await importWeb<{
  executeDeleteBot: (
    botId: string,
    options: { purgeConversations?: boolean } | undefined,
    context: { bots: any[]; activeBotId: string | null; loadBootstrap: () => Promise<void> },
  ) => Promise<void>;
}>('app/useBotActions');

const BOT_A = { id: 'bot-a', name: 'Bot A' };
const BOT_B = { id: 'bot-b', name: 'Bot B' };

function stubFetch(handler: (url: string) => { status: number; body: unknown }): () => void {
  const original = globalThis.fetch;
  (globalThis as Record<string, unknown>).fetch = async (url: unknown) => {
    const reply = handler(String(url));
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => reply.body,
      text: async () => JSON.stringify(reply.body),
    };
  };
  return () => {
    globalThis.fetch = original;
  };
}

test('refreshTasksAndApprovals: /api/tasks 失败时记录 tasksError 且不破坏 /api/approvals，恢复后清空 tasksError（G-16）', async () => {
  resetStore();
  setBots([BOT_A]);

  const restoreFail = stubFetch((url) => {
    if (url.endsWith('/api/tasks')) {
      return { status: 500, body: { error: '看板暂时不可用', code: 'board_unavailable' } };
    }
    if (url.endsWith('/api/approvals')) {
      return { status: 200, body: [{ id: 'app-1', status: 'pending' }] };
    }
    return { status: 404, body: { error: 'not found' } };
  });

  try {
    await refreshTasksAndApprovals();
    assert.equal(store.get().board.tasksError, '看板暂时不可用');
    assert.deepEqual(store.get().board.tasks, []);
    assert.equal(store.get().approvals.rows.length, 1);
    assert.equal(store.get().approvals.rows[0].id, 'app-1');
  } finally {
    restoreFail();
  }

  const restoreOk = stubFetch((url) => {
    if (url.endsWith('/api/tasks')) {
      return {
        status: 200,
        body: [
          {
            id: 'task-1',
            fromBotId: 'bot-a',
            toBotId: 'bot-b',
            title: '协作任务',
            status: 'running',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      };
    }
    if (url.endsWith('/api/approvals')) {
      return { status: 200, body: [] };
    }
    return { status: 404, body: { error: 'not found' } };
  });

  try {
    await refreshTasksAndApprovals();
    assert.equal(store.get().board.tasksError, null);
    assert.equal(store.get().board.tasks.length, 1);
    assert.equal(store.get().board.tasks[0].id, 'task-1');
  } finally {
    restoreOk();
  }
});

test('CollaborationsSection: tasksError 存在时渲染读取失败提示，不伪装成空列表（G-16）', async () => {
  resetStore();
  writeTasksError('看板暂时不可用');

  const collapsedHtml = await renderUi(
    h(CollaborationsSection, {
      tasks: [],
      allBots: [BOT_A, BOT_B],
      activeBot: BOT_A,
      onSelectTask: () => {},
    }),
  );
  assert.match(collapsedHtml, /aria-expanded="false"/, '智能体协作默认折叠');
  assert.match(collapsedHtml, /读取失败：看板暂时不可用/, '折叠时摘要也要保留读取失败提示');

  const html = await renderUi(
    h(CollaborationsSection, {
      tasks: [],
      allBots: [BOT_A, BOT_B],
      activeBot: BOT_A,
      defaultOpen: true,
      onSelectTask: () => {},
    }),
  );

  assert.match(html, /data-testid="collaborations-load-error"/);
  assert.match(html, /协作任务读取失败/);
  assert.match(html, /看板暂时不可用/);
  assert.doesNotMatch(html, /当前没有进行中的协作任务/);
});

test('CollaborationsSection: tasksError 为 null 且无任务时正常显示空态（G-16）', async () => {
  resetStore();
  writeTasksError(null);

  const html = await renderUi(
    h(CollaborationsSection, {
      tasks: [],
      allBots: [BOT_A, BOT_B],
      activeBot: BOT_A,
      defaultOpen: true,
      onSelectTask: () => {},
    }),
  );

  assert.doesNotMatch(html, /data-testid="collaborations-load-error"/);
  assert.match(html, /当前没有进行中的协作任务/);
});

test('executeDeleteBot: 删光最后一个 Bot 时清空 tasksError（G-16）', async () => {
  resetStore();
  setBots([BOT_A]);
  writeTasksError('看板暂时不可用');

  const restoreDelete = stubFetch((url) => {
    if (url.includes('/api/bots/bot-a')) {
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not found' } };
  });

  try {
    await executeDeleteBot('bot-a', undefined, {
      bots: [BOT_A],
      activeBotId: 'bot-a',
      loadBootstrap: async () => {},
    });
    assert.equal(store.get().board.tasksError, null);
    assert.deepEqual(store.get().board.tasks, []);
  } finally {
    restoreDelete();
  }
});

test('CollaborationsSection: 进行中卡片不重复展示「执行中」或兜底占位块，仅保留具体 progress', async () => {
  resetStore();
  writeTasksError(null);

  const mkTask = (over: Record<string, unknown>): any => ({
    id: 'task-run-1',
    title: '协作排查日志',
    spec: '',
    priority: 'normal',
    status: 'running',
    fromBotId: BOT_A.id,
    fromConversationId: '1',
    toBotId: BOT_B.id,
    conversationId: '2',
    runtimeTaskId: null,
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    completedAt: null,
    ...over,
  });

  const genericHtml = await renderUi(
    h(CollaborationsSection, {
      tasks: [
        mkTask({ id: 'task-g1', progress: '执行中' }),
        mkTask({ id: 'task-g2', progress: '后台执行中' }),
        mkTask({ id: 'task-g3', progress: '' }),
      ],
      allBots: [BOT_A, BOT_B],
      activeBot: BOT_A,
      defaultOpen: true,
      onSelectTask: () => {},
    }),
  );

  assert.match(genericHtml, /进行中/);
  assert.equal(genericHtml.includes('执行中'), false);
  assert.equal(genericHtml.includes('后台执行中'), false);
  assert.equal(genericHtml.includes('正在协作处理中'), false);
  assert.equal(genericHtml.includes('lucide-activity'), false);

  const specificHtml = await renderUi(
    h(CollaborationsSection, {
      tasks: [mkTask({ id: 'task-s1', progress: '正在跑集成测试' })],
      allBots: [BOT_A, BOT_B],
      activeBot: BOT_A,
      defaultOpen: true,
      onSelectTask: () => {},
    }),
  );

  assert.ok(specificHtml.includes('正在跑集成测试'));
  assert.ok(specificHtml.includes('lucide-activity'));
});
