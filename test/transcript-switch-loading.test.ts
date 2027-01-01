import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

// 切换 Bot 的加载状态机与两跳加载流程都是纯函数 / 依赖注入的函数，直接从模块导入（不需要 DOM）。
// 见 `test/web-components-robustness.test.ts` / `test/sidebar-group-unread.test.ts` 的同类写法。
// 路径走 `helpers/web`（W-f PR1）：`web/src` 重排时只改那一处。
const {
  INITIAL_TRANSCRIPT_STATE,
  TRANSCRIPT_LOAD_ERROR,
  TRANSCRIPT_SYNC_ERROR,
  TRANSCRIPT_SYNC_HINT,
  TRANSCRIPT_SYNC_HINT_DELAY_MS,
  beginTranscriptSwitch,
  loadTranscript,
  nextTranscriptState,
  resetStaleTranscriptWindow,
  resolveSyncHint,
  resolveTranscriptPane,
  resolveTranscriptView,
  syncHintVisible,
} = await importWeb('lib/transcriptLoad');

/** 构造期望状态：`TranscriptState` 现在带同步字段，逐字段写一遍太容易漏，只覆盖关心的。 */
const state = (patch: Record<string, unknown> = {}) => ({ ...INITIAL_TRANSCRIPT_STATE, ...patch });

const { TranscriptSyncErrorBanner, TranscriptSyncHeaderHint } = await importWeb<{
  TranscriptSyncErrorBanner: any;
  TranscriptSyncHeaderHint: any;
}>('features/chat/area/TranscriptStates');
const { ChatHeaderBar } = await importWeb<{ ChatHeaderBar: any }>('features/chat/area/ChatHeaderBar');

// ------------------------------------------------------------------ 状态机

test('transcript state machine: 切 Bot / 重试都立刻进入 loading 并清掉上一个 Bot 的错误', () => {
  const failed = nextTranscriptState(INITIAL_TRANSCRIPT_STATE, { type: 'failure', error: 'boom' });
  assert.deepEqual(failed, state({ error: 'boom' }));

  assert.deepEqual(nextTranscriptState(failed, { type: 'switch' }), state({ loading: true, syncGeneration: 1 }));
  assert.deepEqual(nextTranscriptState(failed, { type: 'retry' }), state({ loading: true, syncGeneration: 1 }));
  assert.deepEqual(nextTranscriptState(state({ loading: true }), { type: 'success' }), state({}));
});

test('transcript state machine: 失败必须有可读文案，空文案回落到默认提示', () => {
  assert.deepEqual(nextTranscriptState(INITIAL_TRANSCRIPT_STATE, { type: 'failure' }), {
    ...state({}),
    error: TRANSCRIPT_LOAD_ERROR,
  });
  assert.deepEqual(nextTranscriptState(INITIAL_TRANSCRIPT_STATE, { type: 'failure', error: '   ' }), {
    ...state({}),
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
  let state2 = INITIAL_TRANSCRIPT_STATE;

  const started = new Promise<void>((resolveStarted) => {
    const wrapped = {
      ...deps,
      onStart: () => {
        // 关键断言：清空发生在**任何 await 之前**，也就是切换那一瞬间
        log.push('start');
        entries = [];
        state2 = nextTranscriptState(state2, { type: 'switch' });
      },
      onLoaded: () => resolveStarted(),
    };
    void loadTranscript(wrapped as any);
  });

  // 还没等任何请求回来：旧记录已经清空，且处于 loading
  assert.deepEqual(entries, [], '旧 Bot 的消息必须在等待期就清空');
  assert.deepEqual(state2, state({ loading: true, syncGeneration: 1 }));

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
  // 旧请求（bot A 第一次）在第一跳之后被判为过期：即便 detail 回来了也不能回填。
  // 断言用「各回调被调了几次」而不是「回调里抛异常」—— 后者零个顶层断言，看一眼不知道在测什么。
  let current = true;
  const calls: string[] = [];
  const stale = {
    botId: 'bot-a',
    isCurrent: () => current,
    listThreads: async () => {
      current = false; // 期间用户切走了
      return [{ conversationId: 'c-a', kind: 'dm' }];
    },
    ensureThread: async () => null,
    fetchDetail: async () => ({ entries: [{ id: 'stale' }] }),
    onStart: () => calls.push('start'),
    onLoaded: (result: { conversationId: string }) => calls.push(`loaded:${result.conversationId}`),
    onIdle: () => calls.push('idle'),
    onError: () => calls.push('error'),
  };
  await loadTranscript(stale as any);
  // 同步的 onStart 跑过，但过期请求一次回填/错误/空态都不该触发。
  assert.deepEqual(calls, ['start'], '过期请求不允许回填 entries / 写错误态 / 落空态');

  // 正向对照：同一套依赖，只要 isCurrent 一直为真就必须走到 onLoaded —— 证明上面的「没调用」
  // 是「被丢弃」，而不是「流程根本没跑起来」。
  const fresh = {
    ...stale,
    isCurrent: () => true,
    listThreads: async () => [{ conversationId: 'c-a', kind: 'dm' }],
    onStart: () => calls.push('start'),
  };
  calls.length = 0;
  await loadTranscript(fresh as any);
  assert.deepEqual(calls, ['start', 'loaded:c-a'], '没被切走时同样的依赖会回填');
});

test('竞态：过期请求的失败也不能覆盖新请求的 loading 状态', async () => {
  let current = true;
  const calls: string[] = [];
  const stale = {
    botId: 'bot-a',
    isCurrent: () => current,
    listThreads: async () => {
      current = false;
      throw new Error('boom');
    },
    ensureThread: async () => null,
    fetchDetail: async () => ({ entries: [] }),
    onStart: () => calls.push('start'),
    onLoaded: () => calls.push('loaded'),
    onIdle: () => calls.push('idle'),
    onError: (message: string) => calls.push(`error:${message}`),
  };
  await loadTranscript(stale as any);
  assert.deepEqual(calls, ['start'], '过期的失败不能进错误态（新请求还在 loading）');

  // 正向对照：同样的失败，只要它仍是当前请求就必须进错误态，且文案是给用户看的那句。
  const fresh = {
    ...stale,
    isCurrent: () => true,
    listThreads: async () => {
      throw new Error('boom');
    },
    onStart: () => calls.push('start'),
  };
  calls.length = 0;
  await loadTranscript(fresh as any);
  assert.deepEqual(calls, ['start', `error:${TRANSCRIPT_LOAD_ERROR}`], '当前请求的失败必须报错，不能静默吞掉');
});

test('切 Bot 进入加载态：旧记录 / 截断标记 / 运行指示 / 会话 id 一起清空，并进入 loading', () => {
  // 上一个 Bot 还在界面上：有自己的消息、截断提示、生成中状态，SSE 会话 id 还连着，还留着一个报错。
  // 切换那一刻必须把这些全部作废，否则用户看到的是「别人家的对话」。
  const started = beginTranscriptSwitch(state({ error: '上一个 Bot 加载失败' }));

  assert.deepEqual(started.entries, [], '旧 Bot 的消息必须清空 —— 否则界面上挂着上一个 Bot 的对话');
  assert.equal(started.truncated, false, '上一个 Bot 的截断提示不能留在新窗口');
  assert.equal(started.entriesCursor, null, '上一个 Bot 的「往更早翻」游标不能留在新窗口');
  assert.equal(started.topicSeq, null, '上一个 Bot 的话题标识不能留在新窗口');
  assert.equal(started.live, null, '上一个 Bot 的「正在生成 / 工具轮次 / 队列」不能留在新窗口');
  assert.equal(started.conversationId, null, 'SSE 会话 id 要断掉，否则旧事件写进新窗口');
  assert.deepEqual(started.state, state({ loading: true, syncGeneration: 1 }), '进入 loading，并把上一个 Bot 的报错清掉');

  // 不传旧状态结果一样：`switch` 的迁移是常量（这就证明了上面那句「旧错误被清掉」不是偶然）。
  assert.deepEqual(beginTranscriptSwitch(), started);
});

// ------------------------------------------------------------------ 组件接线（源码级守卫）

test('App.tsx 的切 Bot 加载：清空逻辑只有一处（beginTranscriptSwitch）、有 loading/error 状态、不再静默吞异常', () => {
  const source = readWebSource('app/useConversationLoader.ts');
  const start = source.indexOf('const loadConversation = useCallback');
  assert.ok(start > 0, 'useConversationLoader.ts 里应有可复用的 loadConversation');
  const end = source.indexOf('\n  }, [', start);
  assert.ok(end > start, 'App.tsx 的 loadConversation 应有明确的 useCallback 结尾');
  const body = source.slice(start, end);

  // 行为断在上面 `beginTranscriptSwitch` 的用例里（清空 / 置 loading / 断开 SSE）。这里只断接线，
  // 而且断的是「清空只在一个地方定义」：`onStart` 必须把这件事交给那个函数，不许又手写一遍
  // `setEntries([])`。这正是原用例的假绿来源 —— 4000 字符窗口里 `onIdle` 还有一条同样的清空，
  // 删掉 `onStart` 那一句只有改写后的正则才看得出来。所以下面只看 `onStart` 自己那一段。
  const onStartAt = body.indexOf('onStart: () => {');
  const onLoadedAt = body.indexOf('onLoaded:', onStartAt);
  assert.ok(onStartAt > 0 && onLoadedAt > onStartAt, 'App.tsx 的 onStart / onLoaded 应相邻');
  const onStartBlock = body.slice(onStartAt, onLoadedAt);
  // 只数代码：注释里提到旧的写法不算接线错误。
  const onStartCode = onStartBlock.replace(/\/\/[^\n]*/g, '');
  assert.match(onStartCode, /beginTranscriptSwitch\(/, 'onStart 把「进入加载态」交给那个函数');
  assert.doesNotMatch(onStartCode, /setEntries\(\[\]\)/, '清空不许再手写在 onStart 里');
  // 失败要进错误态（迁移本身的行为由上面的状态机用例断死，这里只断 App 把它接上了）
  assert.match(body, /onError:[\s\S]*?nextTranscriptState\(prev, \{ type: 'failure'/);
  // 旧实现的两处 .catch(() => null) 必须消失，否则失败又被吞成「没有消息」
  assert.doesNotMatch(body, /\.catch\(\(\) => null\)/);
  // 重试入口与 initConversation 共用同一个函数
  assert.match(source, /handleRetryTranscript[\s\S]*?void loadConversation\(botId\)/);
  assert.match(readWebSource('app/App.tsx'), /onRetryTranscript=\{handleRetryTranscript\}/);
});

test('ChatArea.tsx：加载 / 失败 / 有数据三态的渲染由 resolveTranscriptView 决定，不会被写成死代码', () => {
  // 1) 加载中：只渲染加载态（不能落空态，也不能先闪一屏「还没有消息」）
  assert.deepEqual(resolveTranscriptView({ loading: true, error: null, hasEntries: false }), { kind: 'loading' });
  // 加载中即使带着上一个 Bot 的失败文案，也仍然是加载态
  assert.deepEqual(resolveTranscriptView({ loading: true, error: 'boom', hasEntries: true }), { kind: 'loading' });
  // 2) 失败：给出可读文案（重试按钮就挂在这个分支上），一条消息都没有也不能当空态
  assert.deepEqual(resolveTranscriptView({ loading: false, error: 'boom', hasEntries: false }), {
    kind: 'error',
    message: 'boom',
  });
  // 3) 有数据：渲消息列表
  assert.deepEqual(resolveTranscriptView({ loading: false, error: null, hasEntries: true }), { kind: 'chat' });
  // 4) 生成中但还没有条目：仍是消息列表（沿用原来 running 的口径），不是加载态
  assert.equal(resolveTranscriptView({ loading: false, error: null, hasEntries: false, running: true }).kind, 'chat');
  // 5) 真的没内容：交给 ChatMessageList 的空态，这里不分叉
  assert.equal(resolveTranscriptView({ loading: false, error: null, hasEntries: false }).kind, 'chat');
  // 6) `error` 传 undefined 与 null 等价（ChatArea 的 props 可选）
  assert.equal(resolveTranscriptView({ loading: false, error: undefined, hasEntries: true }).kind, 'chat');

  // 接线：两个状态组件必须真的挂在这个函数的结论上，而不是挂在另一份自己算的条件上。
  const source = readWebSource('features/chat/ChatArea.tsx');
  const viewportSource = readWebSource('features/chat/area/ChatViewport.tsx');
  assert.match(source, /const transcriptView = resolveTranscriptView\(\{/);
  assert.match(
    viewportSource,
    /transcriptView\.kind === 'loading' \? \(\s*<TranscriptLoadingState \/>/,
    'loading 分支渲染加载态',
  );
  assert.match(
    viewportSource,
    /transcriptView\.kind === 'error' \? \(\s*<TranscriptErrorState message=\{transcriptView\.message\} onRetry=\{onRetryTranscript\} \/>/,
    'error 分支渲染错误态并带上文案/重试',
  );
  assert.doesNotMatch(source, /resolveTranscriptPane\(/, '「渲染哪一块」只在一个地方决定');
  assert.doesNotMatch(viewportSource, /resolveTranscriptPane\(/, '「渲染哪一块」只在一个地方决定');
});

test('Optimization 1/2/4：knownConversationId 跳过 listThreads、404 自愈回退、命中缓存带 sinceSeq；/topics 懒加载', async () => {
  const { deps, log } = makeDeps({ detail: { entries: [{ id: 'm1', seq: 10 }], truncated: false } });
  const resolved: Array<[string, string]> = [];
  const stale: Array<[string, string]> = [];
  const hydrated: string[] = [];
  const seenSince: Array<number | undefined> = [];

  // 1. 已知 cid + 命中缓存：跳过 listThreads，先水合缓存再带 sinceSeq 请求
  await loadTranscript({
    ...deps,
    knownConversationId: 'c-fast',
    cachedWindow: {
      botId: 'bot-a',
      conversationId: 'c-fast',
      entries: [{ id: 'm0', seq: 9, conversationId: 'c-fast', kind: 'app.chat', role: 'user', text: 'cached', ts: 1 }],
      truncated: true,
      entriesCursor: 'cur-0',
      topicSeq: 0,
      updatedAt: 1000,
    },
    onHydrateCache: (c: { conversationId: string }) => {
      log.push('hydrate');
      hydrated.push(c.conversationId);
    },
    onResolvedConversationId: (b: string, c: string) => resolved.push([b, c]),
    fetchDetail: async (_cid: string, opts?: { sinceSeq?: number }) => {
      log.push('detail');
      seenSince.push(opts?.sinceSeq);
      return { entries: [{ id: 'm1', seq: 10 }], delta: true } as any;
    },
  } as any);

  assert.deepEqual(log, ['start', 'hydrate', 'detail', 'loaded']);
  assert.deepEqual(hydrated, ['c-fast']);
  assert.deepEqual(seenSince, [9]);
  assert.deepEqual(resolved, [['bot-a', 'c-fast']]);

  // 2. 直连 404 时通知过期并自愈回退 listThreads
  log.length = 0;
  let attempts = 0;
  await loadTranscript({
    ...deps,
    knownConversationId: 'c-stale',
    onStaleConversationId: (b: string, c: string) => stale.push([b, c]),
    fetchDetail: async (cid: string) => {
      attempts += 1;
      log.push(`detail:${cid}`);
      if (cid === 'c-stale') {
        const err = new Error('Not Found') as Error & { status?: number };
        err.status = 404;
        throw err;
      }
      return { entries: [{ id: 'm2', seq: 11 }] } as any;
    },
  } as any);
  assert.equal(attempts, 2);
  assert.deepEqual(stale, [['bot-a', 'c-stale']]);
  assert.deepEqual(log, ['start', 'detail:c-stale', 'threads', 'detail:c-a', 'loaded']);

  // 3. transcriptCache LRU 与乐观条目清理
  const cacheMod = await importWeb<any>('lib/transcriptCache');
  cacheMod.clearTranscriptMemoryCache();
  const sanitized = cacheMod.sanitizeEntriesForCache([
    { id: '1', seq: 1 },
    { id: 'temp-1', seq: Number.MAX_SAFE_INTEGER },
  ]);
  assert.deepEqual(sanitized.map((e: { id: string }) => e.id), ['1']);
  cacheMod.putMemoryCachedTranscript({
    botId: 'bot-a',
    conversationId: 'c-1',
    entries: [{ id: '1', seq: 1 }],
    truncated: false,
    entriesCursor: null,
    topicSeq: 0,
    updatedAt: 1,
  });
  assert.ok(cacheMod.getMemoryCachedTranscript('bot-a', 'c-1'));
  assert.equal(cacheMod.getMemoryCachedTranscript('bot-b', 'c-1'), null, '缓存按 botId 隔离');

  // 4. useAppBootstrap 不再在切会话时自动触发 /topics 扫表
  const bootSrc = readWebSource('app/useAppBootstrap.ts');
  assert.equal(/useEffect\(\(\)\s*=>\s*\{\s*void loadTopics\(\);/m.test(bootSrc), false);
  assert.ok(bootSrc.includes('ensureTopicsLoaded'), 'topics 改为展开时由 ensureTopicsLoaded 懒加载');
  assert.ok(bootSrc.includes('topicsLoadingCidRef'), 'ensureTopicsLoaded 必须按 cid 判重，防止切会话时子 effect 抢跑漏载');

  // 5. fast path 返回 200 但 thread 缺失/已归档/换了 bot 时必须自愈回退 listThreads，且不再沿用旧 cid 缓存
  stale.length = 0;
  log.length = 0;
  const freshLoaded: string[] = [];
  await loadTranscript({
    ...deps,
    knownConversationId: 'c-purged',
    cachedWindow: {
      botId: 'bot-a',
      conversationId: 'c-purged',
      entries: [{ id: 'm0', seq: 9, conversationId: 'c-purged', kind: 'app.chat', role: 'user', text: 'old', ts: 1 }],
      truncated: false,
      entriesCursor: null,
      topicSeq: 0,
      updatedAt: 1000,
    },
    validateFastPathDetail: (d, targetBotId) =>
      Boolean(d.thread && d.thread.kind === 'dm' && !d.thread.archived && d.thread.botId === targetBotId),
    onStaleConversationId: (b: string, c: string) => stale.push([b, c]),
    onLoaded: (r) => {
      log.push('loaded');
      freshLoaded.push(r.conversationId);
    },
    fetchDetail: async (cid: string) => {
      log.push(`detail:${cid}`);
      if (cid === 'c-purged') {
        // 真实后端在会话被清理时仍返回 200 + thread: undefined
        return { entries: [], truncated: false } as any;
      }
      return {
        thread: { conversationId: cid, botId: 'bot-a', kind: 'dm' },
        entries: [{ id: 'm2', seq: 11 }],
      } as any;
    },
  } as any);
  assert.deepEqual(stale, [['bot-a', 'c-purged']]);
  assert.deepEqual(freshLoaded, ['c-a']);
  assert.deepEqual(log, ['start', 'detail:c-purged', 'threads', 'detail:c-a', 'loaded']);

  // 6. 已水合缓存时 fetchDetail 失败要通知 hydratedFromCache=true（App 据此保留缓存窗口而非覆盖整屏报错）
  const errorMetas: Array<boolean | undefined> = [];
  await loadTranscript({
    ...deps,
    knownConversationId: 'c-fast',
    cachedWindow: {
      botId: 'bot-a',
      conversationId: 'c-fast',
      entries: [{ id: 'm0', seq: 9, conversationId: 'c-fast', kind: 'app.chat', role: 'user', text: 'cached', ts: 1 }],
      truncated: false,
      entriesCursor: null,
      topicSeq: 0,
      updatedAt: 1000,
    },
    fetchDetail: async () => {
      throw new Error('network timeout');
    },
    onError: (_msg, _cause, meta) => {
      errorMetas.push(meta?.hydratedFromCache);
    },
  } as any);
  assert.deepEqual(errorMetas, [true]);

  // 7. 超出 L1 上限时保留先前一致的窗口快照，绝不从头部截断并保留旧 entriesCursor（防历史断洞）
  cacheMod.clearTranscriptMemoryCache();
  const baseEntries = Array.from({ length: 100 }, (_, i) => ({ id: `e-${i}`, seq: i + 1 }));
  cacheMod.putMemoryCachedTranscript({
    botId: 'bot-a',
    conversationId: 'c-many',
    entries: baseEntries,
    truncated: true,
    entriesCursor: 'cur-before-1',
    topicSeq: 0,
    updatedAt: 100,
  });
  const hugeEntries = Array.from(
    { length: cacheMod.TRANSCRIPT_CACHE_MEMORY_MAX_ENTRIES + 50 },
    (_, i) => ({ id: `e-${i}`, seq: i + 1 }),
  );
  cacheMod.putMemoryCachedTranscript({
    botId: 'bot-a',
    conversationId: 'c-many',
    entries: hugeEntries,
    truncated: false,
    entriesCursor: null,
    topicSeq: 0,
    updatedAt: 200,
  });
  const preserved = cacheMod.getMemoryCachedTranscript('bot-a', 'c-many');
  assert.equal(preserved.entries.length, 100);
  assert.equal(preserved.entriesCursor, 'cur-before-1');
  assert.equal(preserved.truncated, true);

  // 8. 仅保留会话内内存缓存（不写 IndexedDB / localStorage），且锁屏或退出登录时必须清空全部缓存
  assert.equal('schedulePersistTranscript' in cacheMod, false, '不应提供 IndexedDB 落盘写入');
  assert.equal(/\blocalStorage\b\s*\./.test(readWebSource('lib/dmThreadCache.ts')), false, '不应读写 localStorage');
  const dmCacheMod = await importWeb<any>('lib/dmThreadCache');
  const authMod = await importWeb<any>('lib/auth');
  dmCacheMod.setCachedDmConversationId('bot-a', 'c-many');
  assert.equal(dmCacheMod.getCachedDmConversationId('bot-a'), 'c-many');
  assert.ok(cacheMod.getMemoryCachedTranscript('bot-a', 'c-many'));
  authMod.markAuthRequired();
  assert.equal(cacheMod.getMemoryCachedTranscript('bot-a', 'c-many'), null, '锁屏必须清空会话内容缓存');
  assert.equal(dmCacheMod.getCachedDmConversationId('bot-a'), null, '锁屏必须清空 DM cid 缓存');

  dmCacheMod.setCachedDmConversationId('bot-b', 'c-b-1');
  cacheMod.putMemoryCachedTranscript({
    botId: 'bot-b',
    conversationId: 'c-b-1',
    entries: [{ id: 'b1', seq: 1 }],
    truncated: false,
    entriesCursor: null,
    topicSeq: 0,
    updatedAt: 1,
  });
  await authMod.logoutSession(async () => new Response('{}', { status: 200 }));
  assert.equal(cacheMod.getMemoryCachedTranscript('bot-b', 'c-b-1'), null, '登出必须清空会话内容缓存');
  assert.equal(dmCacheMod.getCachedDmConversationId('bot-b'), null, '登出必须清空 DM cid 缓存');

  // 9. loadTranscript 透传 delta: false 三态（不把 delta: false 吞成 undefined）
  let receivedDelta: boolean | undefined = true;
  await loadTranscript({
    ...deps,
    knownConversationId: 'c-fallback',
    fetchDetail: async () => ({
      entries: [{ id: 'f1', seq: 20 }],
      truncated: true,
      delta: false,
      entriesCursor: 'cur-20',
    }),
    onLoaded: (result) => {
      receivedDelta = result.delta;
    },
  });
  assert.equal(receivedDelta, false);
});

// ------------------------------------------------------------------ 有旧消息时的后台补拉提示
//
// 慢网络下点通知进某个 Bot：命中内存缓存时旧消息先上屏，`?sinceSeq=` 增量要等一会儿才回来。
// 这段时间界面必须「有旧消息 + 一条正在同步的提示」，而不是静默等待，也不是整屏骨架。

const cachedWindow = {
  botId: 'bot-a',
  conversationId: 'c-fast',
  entries: [{ id: 'm0', seq: 9, conversationId: 'c-fast', kind: 'app.chat', role: 'user', text: 'cached', ts: 1 }],
  truncated: false,
  entriesCursor: null,
  topicSeq: 0,
  updatedAt: 1000,
};

test('命中缓存水合：旧消息仍在、状态是「同步中」而不是 success；增量 loaded 之后提示收起', async () => {
  const generation = 1;
  let transcript = nextTranscriptState(INITIAL_TRANSCRIPT_STATE, { type: 'switch', generation });
  let hydrated: Array<{ id: string }> = [];
  let release: (value: unknown) => void = () => {};
  const detailGate = new Promise<unknown>((resolve) => {
    release = resolve;
  });

  const running = loadTranscript({
    botId: 'bot-a',
    isCurrent: () => true,
    knownConversationId: 'c-fast',
    cachedWindow,
    listThreads: async () => [],
    ensureThread: async () => null,
    fetchDetail: () => detailGate,
    onStart: () => {
      hydrated = [];
      transcript = nextTranscriptState(transcript, { type: 'switch', generation });
    },
    onHydrateCache: (cached: typeof cachedWindow) => {
      hydrated = cached.entries;
      transcript = nextTranscriptState(transcript, { type: 'hydrate', generation, at: 1_000 });
    },
    onLoaded: () => {
      transcript = nextTranscriptState(transcript, { type: 'success', generation });
    },
    onSyncSettled: ({ ok }: { ok: boolean }) => {
      transcript = nextTranscriptState(transcript, {
        type: 'sync-settle',
        generation,
        error: ok ? null : TRANSCRIPT_SYNC_ERROR,
      });
    },
  } as any);

  // 水合是同步发生的：这一刻旧消息已经在屏幕上，且明确处于「后台同步中」
  assert.deepEqual(hydrated.map((entry) => entry.id), ['m0'], '缓存的旧消息必须留在屏幕上');
  assert.equal(transcript.loading, false, '有旧消息可见时不能退回整屏 loading');
  assert.equal(transcript.syncing, true, '增量还在飞，状态必须是同步中');
  assert.equal(transcript.syncInflight, 1);
  assert.equal(transcript.syncError, null);
  assert.equal(
    resolveTranscriptView({ loading: transcript.loading, error: transcript.error, hasEntries: hydrated.length > 0 }).kind,
    'chat',
    '这一屏仍然是消息列表，不是骨架/错误态',
  );
  // 300ms 只影响显示：刚到 200ms 不显示，过了 300ms 才显示
  assert.deepEqual(resolveSyncHint({ syncing: transcript.syncing, startedAt: 1_000, error: null, now: 1_200 }), {
    kind: 'none',
  });
  assert.deepEqual(resolveSyncHint({ syncing: transcript.syncing, startedAt: 1_000, error: null, now: 1_400 }), {
    kind: 'syncing',
  });

  release({ entries: [{ id: 'm1', seq: 10 }], delta: true });
  await running;

  assert.equal(transcript.syncing, false, '增量回来（有没有新消息都算）必须立刻收起提示');
  assert.equal(transcript.syncInflight, 0);
  assert.equal(transcript.loading, false);
  assert.equal(transcript.syncError, null);
  assert.deepEqual(
    resolveSyncHint({ syncing: transcript.syncing, startedAt: transcript.syncStartedAt, error: transcript.syncError, now: 9_999 }),
    { kind: 'none' },
  );
});

test('水合后的补拉失败：顶部留短句，不把已画出的记录换成整屏错误态，也不清空 entries', async () => {
  const generation = 1;
  let transcript = nextTranscriptState(INITIAL_TRANSCRIPT_STATE, { type: 'switch', generation });
  let hydrated: Array<{ id: string }> = [];
  const metas: Array<boolean | undefined> = [];

  await loadTranscript({
    botId: 'bot-a',
    isCurrent: () => true,
    knownConversationId: 'c-fast',
    cachedWindow,
    listThreads: async () => [],
    ensureThread: async () => null,
    fetchDetail: async () => {
      throw new Error('network timeout');
    },
    onHydrateCache: (cached: typeof cachedWindow) => {
      hydrated = cached.entries;
      transcript = nextTranscriptState(transcript, { type: 'hydrate', generation, at: 1_000 });
    },
    onLoaded: () => {
      transcript = nextTranscriptState(transcript, { type: 'success', generation });
    },
    onError: (message: string, _cause: unknown, meta?: { hydratedFromCache?: boolean }) => {
      metas.push(meta?.hydratedFromCache);
      // App 的接线：水合过缓存就只保留窗口（不再整屏报错），没有缓存的那条路才进失败态。
      if (meta?.hydratedFromCache) return;
      transcript = nextTranscriptState(transcript, { type: 'failure', error: message, generation });
    },
    onSyncSettled: ({ ok }: { ok: boolean }) => {
      transcript = nextTranscriptState(transcript, {
        type: 'sync-settle',
        generation,
        error: ok ? null : TRANSCRIPT_SYNC_ERROR,
      });
    },
  } as any);

  assert.deepEqual(metas, [true], '水合过的失败必须带上 hydratedFromCache');
  assert.deepEqual(hydrated.map((entry) => entry.id), ['m0'], '失败也不能清空已经画出来的旧消息');
  assert.equal(transcript.error, null, '不能进整屏错误态');
  assert.equal(transcript.syncError, TRANSCRIPT_SYNC_ERROR);
  assert.equal(transcript.syncing, false);
  assert.equal(
    resolveTranscriptView({ loading: transcript.loading, error: transcript.error, hasEntries: hydrated.length > 0 }).kind,
    'chat',
  );
  // 失败文案不等 300ms：刚过 1ms 也要显示
  assert.deepEqual(
    resolveSyncHint({ syncing: transcript.syncing, startedAt: 1_000, error: transcript.syncError, now: 1_001 }),
    { kind: 'failed' },
  );
});

test('没有缓存的首次加载：整屏还是「正在加载聊天记录…」，不叠同步提示', () => {
  const loading = nextTranscriptState(INITIAL_TRANSCRIPT_STATE, { type: 'switch' });
  assert.deepEqual(resolveTranscriptView({ loading: loading.loading, error: loading.error, hasEntries: false }), {
    kind: 'loading',
  });
  assert.equal(loading.syncing, false, '整窗加载时不该同时是「后台同步中」');
  assert.deepEqual(
    resolveSyncHint({ syncing: loading.syncing, startedAt: loading.syncStartedAt, error: loading.syncError, now: 10_000 }),
    { kind: 'none' },
  );

  // 接线：同步中进顶栏标题旁（受 `transcriptView.kind === 'chat'` 门控），失败条压在滚动区之上。
  const source = readWebSource('features/chat/ChatArea.tsx');
  const bannersSource = readWebSource('features/chat/area/ChatAreaBanners.tsx');
  assert.match(source, /transcriptSyncing=\{transcriptView\.kind === 'chat' && transcriptSyncing\}/);
  assert.match(source, /transcriptSyncError=\{transcriptView\.kind === 'chat' \? transcriptSyncError : null\}/);
  assert.match(source, /showSyncError=\{transcriptView\.kind === 'chat'\}/);
  assert.match(bannersSource, /showSyncError \? \(\s*<TranscriptSyncErrorBanner/);
  const bannersAt = source.indexOf('<ChatAreaBanners');
  const viewportAt = source.indexOf('<ChatViewport');
  assert.ok(bannersAt > 0 && viewportAt > bannersAt, '失败细条容器要放在滚动视口之前（滚动区之上），不是盖在消息上');

  const headerSource = readWebSource('features/chat/area/ChatHeaderBar.tsx');
  const titleAt = headerSource.indexOf("activeBot?.name || t('chat.header.selectBot')");
  const headerHintAt = headerSource.indexOf('<TranscriptSyncHeaderHint');
  const rightToolbarAt = headerSource.indexOf('sm:gap-1.5 flex-shrink-0');
  assert.ok(titleAt > 0 && headerHintAt > titleAt && rightToolbarAt > headerHintAt, '同步指示放在标题右侧、右侧工具栏之前');
});

test('重叠补拉按计数结算：先结束的那个不能收起提示；切 Bot 之后旧 settle 被丢掉', () => {
  const gen = 1;
  let state1 = nextTranscriptState(INITIAL_TRANSCRIPT_STATE, { type: 'switch', generation: gen });
  state1 = nextTranscriptState(state1, { type: 'sync-start', generation: gen, at: 1_000 });
  state1 = nextTranscriptState(state1, { type: 'sync-start', generation: gen, at: 1_200 });
  assert.equal(state1.syncInflight, 2);
  assert.equal(state1.syncStartedAt, 1_000, '第二个请求开始时不重置起点，否则提示会一直重新等 300ms');

  state1 = nextTranscriptState(state1, { type: 'sync-settle', generation: gen, error: null });
  assert.equal(state1.syncInflight, 1);
  assert.equal(state1.syncing, true, 'A 先结束不能把 B 的提示清掉');

  state1 = nextTranscriptState(state1, { type: 'sync-settle', generation: gen, error: null });
  assert.equal(state1.syncing, false);
  assert.equal(state1.syncStartedAt, null);

  // 切 Bot：在飞请求作废、generation 递增，新 Bot 自己重新开始同步
  let state2 = nextTranscriptState(state1, { type: 'switch', generation: 2 });
  assert.equal(state2.syncGeneration, 2);
  assert.equal(state2.syncInflight, 0);
  assert.equal(state2.syncing, false);
  state2 = nextTranscriptState(state2, { type: 'sync-start', generation: 2, at: 5_000 });
  assert.equal(state2.syncInflight, 1);

  // 旧 Bot 的 settle / success 迟到：必须原地不动，不能把新 Bot 的状态写乱
  assert.deepEqual(nextTranscriptState(state2, { type: 'sync-settle', generation: 1, error: TRANSCRIPT_SYNC_ERROR }), state2);
  assert.deepEqual(nextTranscriptState(state2, { type: 'success', generation: 1 }), state2);
  // 当前 generation 的 settle 照常生效
  assert.equal(nextTranscriptState(state2, { type: 'sync-settle', generation: 2, error: null }).syncing, false);
});

test('过期请求中途 return：finally 仍然结算，不会把 syncing 卡死', async () => {
  let current = true;
  const settled: boolean[] = [];

  await loadTranscript({
    botId: 'bot-a',
    isCurrent: () => current,
    knownConversationId: 'c-fast',
    cachedWindow,
    listThreads: async () => [],
    ensureThread: async () => null,
    fetchDetail: async () => {
      current = false; // 期间用户切走了
      return { entries: [{ id: 'm1', seq: 10 }], delta: true };
    },
    onHydrateCache: () => {},
    onLoaded: () => {
      throw new Error('过期请求不许回填');
    },
    onError: () => {
      throw new Error('过期请求不许报错');
    },
    onSyncSettled: ({ ok }: { ok: boolean }) => {
      settled.push(ok);
    },
  } as any);

  assert.deepEqual(settled, [true], 'setttle 必须在 finally 里跑：中途 return 也要把「同步中」收掉');
});

test('syncHintVisible：未满 300ms 不显示、超过才显示、syncing 一 false 立刻收起', () => {
  const delay = TRANSCRIPT_SYNC_HINT_DELAY_MS;
  assert.equal(delay, 300);
  assert.equal(syncHintVisible(true, 1_000, 1_000 + delay - 1, delay), false);
  assert.equal(syncHintVisible(true, 1_000, 1_000 + delay, delay), true);
  assert.equal(syncHintVisible(false, 1_000, 1_000 + delay * 10, delay), false);
  // 起点缺失时按「已经该显示」处理，避免提示永远不出现
  assert.equal(syncHintVisible(true, null, 0, delay), true);

  // 失败文案不靠这个延迟
  assert.deepEqual(
    resolveSyncHint({ syncing: true, startedAt: 1_000, error: TRANSCRIPT_SYNC_ERROR, now: 1_001 }),
    { kind: 'failed' },
  );
  assert.deepEqual(
    resolveSyncHint({ syncing: false, startedAt: null, error: TRANSCRIPT_SYNC_ERROR, now: 0 }),
    { kind: 'failed' },
  );
  assert.deepEqual(resolveSyncHint({ syncing: false, startedAt: null, error: '   ', now: 0 }), { kind: 'none' });

  // 文案就是这两句，别再多写近义句
  assert.equal(TRANSCRIPT_SYNC_HINT, '正在同步新消息…');
  assert.equal(TRANSCRIPT_SYNC_ERROR, '没能同步到最新消息');
});

test('App.tsx / useAppEvents.ts 接线：水合不算 success，两条后台补拉都在 finally 里结算', () => {
  const app = readWebSource('app/useConversationLoader.ts');
  const start = app.indexOf('const loadConversation = useCallback');
  const end = app.indexOf('\n  }, [', start);
  assert.ok(start > 0 && end > start);
  const body = app.slice(start, end);

  const hydrateAt = body.indexOf('onHydrateCache:');
  const settledAt = body.indexOf('onSyncSettled:');
  assert.ok(hydrateAt > 0 && settledAt > hydrateAt, 'App 应把水合与结算分开接');
  const hydrateBlock = body.slice(hydrateAt, settledAt).replace(/\/\/[^\n]*/g, '');
  assert.match(hydrateBlock, /type: 'hydrate'/, '命中缓存走 hydrate 事件');
  assert.doesNotMatch(hydrateBlock, /type: 'success'/, '水合不是这次加载的结束，不能再写成 success');
  const settleBlock = body.slice(settledAt, body.indexOf('onResolvedConversationId:', settledAt)).replace(/\/\/[^\n]*/g, '');
  assert.match(settleBlock, /type: 'sync-settle'/, '结算走 sync-settle');
  assert.match(settleBlock, /TRANSCRIPT_SYNC_ERROR/, '失败时顶部提示用那句短文案');

  const events = readWebSource('app/events/transcriptSync.ts');
  assert.match(events, /function beginBackgroundSync/, '后台补拉的开始/结算收在两处定义里');
  assert.equal(
    (events.match(/beginBackgroundSync\(cid\)/g) ?? []).length,
    2,
    'catchUpTranscript 与 refreshTranscript 都要打同步提示',
  );
  assert.equal((events.match(/finally \{[^}]*settleBackgroundSync\(sync, syncFailed\);/g) ?? []).length, 2);
  // 没有 cid 时 refreshTranscript 转去整窗加载，不许叠同步提示
  assert.match(events, /if \(!cid\) \{\s*\/\/[^\n]*\n\s*await loadConversation\(botId\);\s*return;/);
  assert.doesNotMatch(events, /loadConversation\(botId\);\s*return;\s*\}\s*const sync = beginBackgroundSync/);
});

test('提示真渲染（SSR）：同步中放在顶栏标题旁（<300ms 不画），失败时换成顶栏下方全宽细条 + 重试', async () => {
  const now = Date.now();

  const visible = await renderUi(
    h(TranscriptSyncHeaderHint, { syncing: true, startedAt: now - 1_000, error: null }),
  );
  assert.match(visible, /role="progressbar"/);
  assert.match(visible, /aria-live="polite"/, '顶栏提示要能被读屏播报（polite，不打断当前朗读）');
  assert.match(visible, /aria-label="正在同步新消息…"/);
  assert.match(visible, /data-transcript-sync-hint="header"/);
  assert.ok(visible.includes(TRANSCRIPT_SYNC_HINT), '同步超过 300ms 必须出现提示文案');
  assert.match(visible, /animate-spin/, '同步中带一个小 spinner');
  assert.match(visible, /hidden sm:inline/, '窄屏只留转圈，文案在 sm 以上显示');
  assert.equal(visible.includes('重试'), false, '同步中不该出现重试');

  // 刚开同步：不画（不是靠文案躲起来，是整个指示不渲染）。起点取渲染前一瞬间，避免被上面的预热耗时带偏。
  const fast = await renderUi(
    h(TranscriptSyncHeaderHint, { syncing: true, startedAt: Date.now(), error: null }),
  );
  assert.equal(fast, '', '快于 300ms 的同步不闪提示');

  // 失败时顶栏不再转圈（交给下方全宽细条提示 + 重试）
  const headerWhenFailed = await renderUi(
    h(TranscriptSyncHeaderHint, { syncing: true, startedAt: now - 1_000, error: TRANSCRIPT_SYNC_ERROR }),
  );
  assert.equal(headerWhenFailed, '', '有同步错误时顶栏不叠转圈');

  // 顶栏集成：同步指示紧跟在 Bot 标题后、右侧按钮之前
  const headerHtml = await renderUi(
    h(ChatHeaderBar, {
      activeBot: { id: 'bot-a', name: '平台维护' } as any,
      unreadTotal: 0,
      turns: 2,
      maxTurns: 400,
      turnBudgetTight: false,
      contextTokens: null,
      contextWindow: null,
      enabledBotSchedulesCount: 0,
      runningBotSchedulesCount: 0,
      stoppableCount: 0,
      rightPanelOpen: false,
      hasRunningTasks: false,
      transcriptSyncing: true,
      transcriptSyncStartedAt: now - 1_000,
      transcriptSyncError: null,
      onOpenCommandPalette: () => {},
      onOpenSchedulesInspector: () => {},
      onOpenStopAll: () => {},
      onOpenConfirmReset: () => {},
      onToggleRightPanel: () => {},
    }),
  );
  const botTitlePos = headerHtml.indexOf('平台维护');
  const syncHintPos = headerHtml.indexOf(TRANSCRIPT_SYNC_HINT);
  const cmdPos = headerHtml.indexOf('aria-label="打开命令面板"');
  assert.ok(botTitlePos > 0 && syncHintPos > botTitlePos && cmdPos > syncHintPos);

  // 无错误时不画失败细条
  assert.equal(await renderUi(h(TranscriptSyncErrorBanner, { error: null })), '');
  assert.equal(await renderUi(h(TranscriptSyncErrorBanner, { error: '   ' })), '');

  // 失败：顶栏下方全宽细条 + 重试，且不再转圈
  const failed = await renderUi(
    h(TranscriptSyncErrorBanner, { error: TRANSCRIPT_SYNC_ERROR, onRetry: () => {} }),
  );
  assert.match(failed, /role="status"/);
  assert.match(failed, /aria-live="polite"/);
  assert.match(failed, /data-transcript-sync-hint="error-banner"/);
  assert.match(failed, /w-full/);
  assert.ok(failed.includes(TRANSCRIPT_SYNC_ERROR));
  assert.match(failed, />重试</);
  assert.doesNotMatch(failed, /animate-spin/);
});

// ------------------------------------------------------------------ fast path 作废后的自愈
//
// 回归（PR #552 引入）：`onStaleConversationId` 里的 reset 没带这次 load 的 generation，
// 状态机把 `syncGeneration` 加了 1，于是同一次 load 后面的 hydrate / success / settle 全被守卫丢掉，
// `loading` 永远停在 true —— 界面卡在整屏「正在加载聊天记录…」，直到用户再切一次 Bot。

test('fast path 水合作废（200 + thread 缺失 / 404）后回退 list：loading 必须被 onLoaded 清掉，不能卡在骨架', async () => {
  const generation = 7;
  let transcript = nextTranscriptState(INITIAL_TRANSCRIPT_STATE, { type: 'switch', generation });
  let entries: Array<{ id: string }> = [];
  const stale: string[] = [];
  const hydrated: string[] = [];

  await loadTranscript({
    botId: 'bot-a',
    isCurrent: () => true,
    knownConversationId: 'c-stale',
    cachedWindow: {
      ...cachedWindow,
      conversationId: 'c-stale',
      entries: [{ id: 'm0', seq: 9, conversationId: 'c-stale', kind: 'app.chat', role: 'user', text: 'old', ts: 1 }],
    },
    listThreads: async () => [{ conversationId: 'c-a', kind: 'dm' }],
    ensureThread: async () => null,
    validateFastPathDetail: (detail: { thread?: { botId?: string; kind?: string; archived?: boolean } }, targetBotId: string) =>
      Boolean(detail.thread && detail.thread.kind === 'dm' && !detail.thread.archived && detail.thread.botId === targetBotId),
    fetchDetail: async (cid: string) =>
      cid === 'c-stale'
        ? // 真实后端在会话被清理时返回 200 + thread: undefined
          { entries: [], truncated: false }
        : { thread: { conversationId: cid, botId: 'bot-a', kind: 'dm' }, entries: [{ id: 'm1', seq: 10 }] },
    onStart: () => {
      entries = [];
      transcript = nextTranscriptState(transcript, { type: 'switch', generation });
    },
    onHydrateCache: (cached: { conversationId: string; entries: Array<{ id: string }> }) => {
      hydrated.push(cached.conversationId);
      entries = cached.entries;
      transcript = nextTranscriptState(transcript, { type: 'hydrate', generation, at: 1_000 });
    },
    onStaleConversationId: (_staleBotId: string, cid: string) => {
      stale.push(cid);
      // 与 App.tsx 走同一个函数（不是本用例自己拼一份 reset）：它一旦丢掉 generation，这条用例就会红
      const reset = resetStaleTranscriptWindow(generation);
      entries = reset.entries;
      transcript = reset.state;
    },
    onLoaded: (result: { entries: Array<{ id: string }> }) => {
      entries = result.entries;
      transcript = nextTranscriptState(transcript, { type: 'success', generation });
    },
    onSyncSettled: ({ ok }: { ok: boolean }) => {
      transcript = nextTranscriptState(transcript, {
        type: 'sync-settle',
        generation,
        error: ok ? null : TRANSCRIPT_SYNC_ERROR,
      });
    },
  } as any);

  assert.deepEqual(stale, ['c-stale'], 'fast path 无效要通知过期');
  assert.deepEqual(hydrated, ['c-stale'], '只有第一次水合（回退拿到的是 c-a，没有对应缓存）');
  assert.deepEqual(entries.map((entry) => entry.id), ['m1'], 'onLoaded 的 entries 不能被 generation 守卫丢掉');
  assert.equal(transcript.error, null);
  assert.equal(transcript.loading, false, 'success 必须生效：否则界面停在整屏「正在加载聊天记录…」');
  assert.equal(transcript.syncing, false);
  assert.equal(transcript.syncInflight, 0);
  assert.equal(
    resolveTranscriptView({ loading: transcript.loading, error: transcript.error, hasEntries: entries.length > 0 }).kind,
    'chat',
  );
});

test('fast path 作废的记账：stale reset 不动 generation，第二次水合再 +1，finally 只结算一次', () => {
  const generation = 7;
  // 第一次水合：inflight=1
  let ledger = nextTranscriptState(INITIAL_TRANSCRIPT_STATE, { type: 'switch', generation });
  ledger = nextTranscriptState(ledger, { type: 'hydrate', generation, at: 1_000 });
  assert.equal(ledger.syncInflight, 1);
  assert.equal(ledger.loading, false);

  // stale reset：作废这次 fast path（清 entries/loading/inflight），但 generation 保持不变
  ledger = nextTranscriptState(ledger, { type: 'switch', generation });
  assert.equal(ledger.syncGeneration, generation, 'stale reset 不许把 generation 弄歪');
  assert.equal(ledger.syncInflight, 0);
  assert.equal(ledger.syncing, false);
  assert.equal(ledger.loading, true, '回退 list 期间仍是加载态');

  // 没有第二次水合：onLoaded 的 success 必须把 loading 清掉
  const noSecondHydrate = nextTranscriptState(ledger, { type: 'success', generation });
  assert.equal(noSecondHydrate.loading, false);
  assert.equal(nextTranscriptState(noSecondHydrate, { type: 'sync-settle', generation, error: null }).syncing, false);

  // 有第二次水合：再 +1，finally 仍然只结算一次，结束时不卡在 syncing / loading
  let second = nextTranscriptState(ledger, { type: 'hydrate', generation, at: 2_000 });
  assert.equal(second.syncInflight, 1);
  assert.equal(second.loading, false);
  second = nextTranscriptState(second, { type: 'success', generation });
  assert.equal(second.loading, false);
  second = nextTranscriptState(second, { type: 'sync-settle', generation, error: null });
  assert.equal(second.syncInflight, 0);
  assert.equal(second.syncing, false);
  assert.equal(second.loading, false);

  // 接线守卫：App 的 stale reset 必须走上面那个带 generation 的函数，不许自己再手写一次
  const app = readWebSource('app/useConversationLoader.ts');
  const staleAt = app.indexOf('onStaleConversationId:');
  const staleBlock = app.slice(staleAt, app.indexOf('onLoaded:', staleAt)).replace(/\/\/[^\n]*/g, '');
  assert.match(staleBlock, /resetStaleTranscriptWindow\(generation\)/);
  assert.doesNotMatch(staleBlock, /beginTranscriptSwitch\(\)/, '不许退回不带 generation 的写法');
});
