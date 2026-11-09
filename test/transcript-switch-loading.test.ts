import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// 切换 Bot 的加载状态机与两跳加载流程都是纯函数 / 依赖注入的函数，直接从模块导入（不需要 DOM）。
// 见 `test/web-components-robustness.test.ts` / `test/sidebar-group-unread.test.ts` 的同类写法。
const {
  INITIAL_TRANSCRIPT_STATE,
  TRANSCRIPT_LOAD_ERROR,
  loadTranscript,
  nextTranscriptState,
  resolveTranscriptPane,
} = await import('../web/src/lib/transcriptLoad.js');

const ROOT = path.resolve(import.meta.dirname, '..');

// ------------------------------------------------------------------ 状态机

test('transcript state machine: 切 Bot / 重试都立刻进入 loading 并清掉上一个 Bot 的错误', () => {
  const failed = nextTranscriptState(INITIAL_TRANSCRIPT_STATE, { type: 'failure', error: 'boom' });
  assert.deepEqual(failed, { loading: false, error: 'boom' });

  assert.deepEqual(nextTranscriptState(failed, { type: 'switch' }), { loading: true, error: null });
  assert.deepEqual(nextTranscriptState(failed, { type: 'retry' }), { loading: true, error: null });
  assert.deepEqual(nextTranscriptState({ loading: true, error: null }, { type: 'success' }), {
    loading: false,
    error: null,
  });
});

test('transcript state machine: 失败必须有可读文案，空文案回落到默认提示', () => {
  assert.deepEqual(nextTranscriptState(INITIAL_TRANSCRIPT_STATE, { type: 'failure' }), {
    loading: false,
    error: TRANSCRIPT_LOAD_ERROR,
  });
  assert.deepEqual(nextTranscriptState(INITIAL_TRANSCRIPT_STATE, { type: 'failure', error: '   ' }), {
    loading: false,
    error: TRANSCRIPT_LOAD_ERROR,
  });
  assert.ok(TRANSCRIPT_LOAD_ERROR.length > 0);
});

test('transcript pane: 加载中 / 失败都不落「空态」', () => {
  // 加载中即使还没有 entries 也是 loading，不是 empty（加载中 ≠ 空）
  assert.equal(resolveTranscriptPane({ loading: true, error: null, hasEntries: false }), 'loading');
  // 失败即使还没有 entries 也是 error，不是 empty
  assert.equal(resolveTranscriptPane({ loading: false, error: 'x', hasEntries: false }), 'error');
  // 两者都不在时才可能是空态
  assert.equal(resolveTranscriptPane({ loading: false, error: null, hasEntries: false }), 'empty');
  assert.equal(resolveTranscriptPane({ loading: false, error: null, hasEntries: false, running: true }), 'chat');
  assert.equal(resolveTranscriptPane({ loading: false, error: null, hasEntries: true }), 'chat');
});

// ------------------------------------------------------------------ 加载流程

type Log = string[];

/** 一个可控的两跳后端：默认 threads 里有一个 DM，detail 里有一条消息。 */
function makeDeps(overrides: {
  threads?: Array<{ conversationId: string; kind: string; archived?: boolean }>;
  ensure?: { conversationId: string } | null;
  detail?: { entries: Array<{ id: string }>; truncated?: boolean; live?: unknown } | null;
  botId?: string;
}) {
  const log: Log = [];
  const loaded: Array<{ conversationId: string; entries: unknown[]; truncated: boolean }> = [];
  const errors: string[] = [];
  let idled = 0;

  const detail = overrides.detail === undefined ? { entries: [{ id: 'm1' }], truncated: false } : overrides.detail;

  const deps = {
    botId: overrides.botId ?? 'bot-a',
    isCurrent: () => true,
    listThreads: async () => {
      log.push('threads');
      return overrides.threads ?? [{ conversationId: 'c-a', kind: 'dm' }];
    },
    ensureThread: async () => {
      log.push('ensure');
      return overrides.ensure === undefined ? { conversationId: 'c-ensured' } : overrides.ensure;
    },
    fetchDetail: async () => {
      log.push('detail');
      return detail as any;
    },
    onStart: () => log.push('start'),
    onLoaded: (result: any) => {
      log.push('loaded');
      loaded.push(result);
    },
    onIdle: () => {
      log.push('idle');
      idled += 1;
    },
    onError: (message: string) => {
      log.push('error');
      errors.push(message);
    },
  };

  return { deps, log, loaded, errors, idled: () => idled };
}

test('切换 Bot 后、新数据到达前 entries 为空（onStart 先于任何请求同步执行）', async () => {
  const { deps, log } = makeDeps({});

  // 上一个 Bot 的记录还在界面上
  let entries: Array<{ id: string }> = [{ id: 'old-bot-message' }];
  let state = { loading: false, error: null as string | null };

  const started = new Promise<void>((resolveStarted) => {
    const wrapped = {
      ...deps,
      onStart: () => {
        // 关键断言：清空发生在**任何 await 之前**，也就是切换那一瞬间
        log.push('start');
        entries = [];
        state = nextTranscriptState(state, { type: 'switch' });
      },
      onLoaded: () => resolveStarted(),
    };
    void loadTranscript(wrapped as any);
  });

  // 还没等任何请求回来：旧记录已经清空，且处于 loading
  assert.deepEqual(entries, [], '旧 Bot 的消息必须在等待期就清空');
  assert.deepEqual(state, { loading: true, error: null });

  await started;
  assert.ok(log.includes('start'));
  assert.equal(log[0], 'start', 'onStart 必须是第一步');
});

test('两跳：没有 DM 线程时先 ensure 再拉 detail，成功后回填 conversationId/entries/truncated/live', async () => {
  const { deps, log, loaded } = makeDeps({
    threads: [],
    ensure: { conversationId: 'c-new' },
    detail: { entries: [{ id: 'm1' }, { id: 'm2' }], truncated: true, live: { running: false } },
  });

  await loadTranscript(deps as any);

  assert.deepEqual(log, ['start', 'threads', 'ensure', 'detail', 'loaded']);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].conversationId, 'c-new');
  assert.equal((loaded[0].entries as Array<{ id: string }>).length, 2);
  assert.equal(loaded[0].truncated, true);
});

test('已有 DM 线程时不多打一次 ensure', async () => {
  const { deps, log, loaded } = makeDeps({});
  await loadTranscript(deps as any);
  assert.deepEqual(log, ['start', 'threads', 'detail', 'loaded']);
  assert.equal(loaded[0].conversationId, 'c-a');
});

test('任务线程（kind=task）与已归档线程不能当聊天窗口用', async () => {
  const { deps, log } = makeDeps({
    threads: [
      { conversationId: 'c-task', kind: 'task' },
      { conversationId: 'c-archived', kind: 'dm', archived: true },
    ],
    ensure: { conversationId: 'c-dm' },
  });
  await loadTranscript(deps as any);
  assert.deepEqual(log, ['start', 'threads', 'ensure', 'detail', 'loaded']);
});

test('加载失败：走 onError（可读文案），绝不当作「没有消息」静默成功', async () => {
  const { deps, log, loaded, errors } = makeDeps({});
  const failing = {
    ...deps,
    fetchDetail: async () => {
      throw new Error('HTTP 500');
    },
  };

  await loadTranscript(failing as any);

  assert.deepEqual(log, ['start', 'threads', 'error']);
  assert.deepEqual(errors, [TRANSCRIPT_LOAD_ERROR]);
  assert.equal(loaded.length, 0, '失败时不能回填 entries');
});

test('第一跳（threads）网络错误同样进错误态', async () => {
  const { deps, errors } = makeDeps({});
  const failing = {
    ...deps,
    listThreads: async () => {
      throw new Error('network down');
    },
  };
  await loadTranscript(failing as any);
  assert.deepEqual(errors, [TRANSCRIPT_LOAD_ERROR]);
});

test('detail 空响应（解析失败）也按失败处理', async () => {
  const { deps, errors, loaded } = makeDeps({ detail: null });
  await loadTranscript(deps as any);
  assert.deepEqual(errors, [TRANSCRIPT_LOAD_ERROR]);
  assert.equal(loaded.length, 0);
});

test('这个 Bot 连 DM 线程都建不出来：算「没有内容」，不是错误（不弹错误态）', async () => {
  const { deps, log, errors, idled } = makeDeps({ threads: [], ensure: null });
  await loadTranscript(deps as any);
  assert.deepEqual(log, ['start', 'threads', 'ensure', 'idle']);
  assert.deepEqual(errors, []);
  assert.equal(idled(), 1);
});

test('竞态：A→B→A 快速切换时，旧请求返回必须被丢弃', async () => {
  // 旧请求（bot A 第一次）在第一跳之后被判为过期，即便 detail 回来了也不能回填。
  let current = true;
  const stale = {
    botId: 'bot-a',
    isCurrent: () => current,
    listThreads: async () => {
      current = false; // 期间用户切走了
      return [{ conversationId: 'c-a', kind: 'dm' }];
    },
    ensureThread: async () => null,
    fetchDetail: async () => ({ entries: [{ id: 'stale' }] }),
    onStart: () => {},
    onLoaded: () => {
      throw new Error('过期请求不允许回填 entries');
    },
    onIdle: () => {
      throw new Error('过期请求不允许更新状态');
    },
    onError: () => {
      throw new Error('过期请求不允许写错误态');
    },
  };
  await loadTranscript(stale as any);
});

test('竞态：过期请求的失败也不能覆盖新请求的 loading 状态', async () => {
  let current = true;
  const stale = {
    botId: 'bot-a',
    isCurrent: () => current,
    listThreads: async () => {
      current = false;
      throw new Error('boom');
    },
    ensureThread: async () => null,
    fetchDetail: async () => ({ entries: [] }),
    onStart: () => {},
    onLoaded: () => {
      throw new Error('过期请求不允许回填');
    },
    onIdle: () => {},
    onError: () => {
      throw new Error('过期请求不允许写错误态');
    },
  };
  await loadTranscript(stale as any);
});

// ------------------------------------------------------------------ 组件接线（源码级守卫）

test('App.tsx 的切 Bot 加载：先清空、有 loading/error 状态、不再静默吞异常', () => {
  const source = readFileSync(path.join(ROOT, 'web/src/App.tsx'), 'utf8');
  const start = source.indexOf('const loadConversation = useCallback');
  assert.ok(start > 0, 'App.tsx 里应有可复用的 loadConversation');
  const body = source.slice(start, start + 4000);

  // 清空发生在 onStart 里，且 onStart 一定在首个 await 之前被调用（由 transcriptLoad 保证顺序）
  assert.match(body, /onStart: \(\) => \{[\s\S]*?setEntries\(\[\]\)/);
  assert.match(body, /nextTranscriptState\(prev, \{ type: 'switch' \}\)/);
  // 失败要进错误态
  assert.match(body, /onError:[\s\S]*?nextTranscriptState\(prev, \{ type: 'failure'/);
  // 旧实现的两处 .catch(() => null) 必须消失，否则失败又被吞成「没有消息」
  assert.doesNotMatch(body, /\.catch\(\(\) => null\)/);
  // 重试入口与 initConversation 共用同一个函数
  assert.match(source, /handleRetryTranscript[\s\S]*?void loadConversation\(botId\)/);
  assert.match(source, /onRetryTranscript=\{handleRetryTranscript\}/);
});

test('ChatArea.tsx：加载态/失败态渲染，且加载与失败都不会落到空态分支', () => {
  const source = readFileSync(path.join(ROOT, 'web/src/components/ChatArea.tsx'), 'utf8');
  assert.match(source, /transcriptLoading\?: boolean/);
  assert.match(source, /transcriptError\?: string \| null/);
  assert.match(source, /onRetryTranscript\?: \(\) => void/);
  assert.match(source, /resolveTranscriptPane\(/);
  assert.match(source, /transcriptPane === 'loading'/);
  assert.match(source, /transcriptPane === 'error'/);
  assert.match(source, /正在加载聊天记录…/);
  assert.match(source, /onClick=\{onRetry\}/);
  // 空态只由 ChatMessageList 在「加载完成且无消息」时给出
  assert.match(source, /transcriptPane === 'error' \? \([\s\S]*?\) : \(\s*<ChatMessageList/);
});
