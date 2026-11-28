import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';

// 切换 Bot 的加载状态机与两跳加载流程都是纯函数 / 依赖注入的函数，直接从模块导入（不需要 DOM）。
// 见 `test/web-components-robustness.test.ts` / `test/sidebar-group-unread.test.ts` 的同类写法。
// 路径走 `helpers/web`（W-f PR1）：`web/src` 重排时只改那一处。
const {
  INITIAL_TRANSCRIPT_STATE,
  TRANSCRIPT_LOAD_ERROR,
  beginTranscriptSwitch,
  loadTranscript,
  nextTranscriptState,
  resolveTranscriptPane,
  resolveTranscriptView,
} = await importWeb('lib/transcriptLoad');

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
  const started = beginTranscriptSwitch({ loading: false, error: '上一个 Bot 加载失败' });

  assert.deepEqual(started.entries, [], '旧 Bot 的消息必须清空 —— 否则界面上挂着上一个 Bot 的对话');
  assert.equal(started.truncated, false, '上一个 Bot 的截断提示不能留在新窗口');
  assert.equal(started.entriesCursor, null, '上一个 Bot 的「往更早翻」游标不能留在新窗口');
  assert.equal(started.topicSeq, null, '上一个 Bot 的话题标识不能留在新窗口');
  assert.equal(started.live, null, '上一个 Bot 的「正在生成 / 工具轮次 / 队列」不能留在新窗口');
  assert.equal(started.conversationId, null, 'SSE 会话 id 要断掉，否则旧事件写进新窗口');
  assert.deepEqual(started.state, { loading: true, error: null }, '进入 loading，并把上一个 Bot 的报错清掉');

  // 不传旧状态结果一样：`switch` 的迁移是常量（这就证明了上面那句「旧错误被清掉」不是偶然）。
  assert.deepEqual(beginTranscriptSwitch(), started);
});

// ------------------------------------------------------------------ 组件接线（源码级守卫）

test('App.tsx 的切 Bot 加载：清空逻辑只有一处（beginTranscriptSwitch）、有 loading/error 状态、不再静默吞异常', () => {
  const source = readWebSource('app/App.tsx');
  const start = source.indexOf('const loadConversation = useCallback');
  assert.ok(start > 0, 'App.tsx 里应有可复用的 loadConversation');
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
  assert.match(source, /onRetryTranscript=\{handleRetryTranscript\}/);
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
  assert.match(source, /const transcriptView = resolveTranscriptView\(\{/);
  assert.match(
    source,
    /transcriptView\.kind === 'loading' \? \(\s*<TranscriptLoadingState \/>/,
    'loading 分支渲染加载态',
  );
  assert.match(
    source,
    /transcriptView\.kind === 'error' \? \(\s*<TranscriptErrorState message=\{transcriptView\.message\} onRetry=\{retryTranscriptView\} \/>/,
    'error 分支渲染错误态并带上文案/重试',
  );
  assert.doesNotMatch(source, /resolveTranscriptPane\(/, '「渲染哪一块」只在一个地方决定');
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
