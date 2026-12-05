import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb, readWebSource } from './helpers/web.js';
import { findCalls, findEventListenerHandler, findFirst, parseWebSource } from './helpers/web-ast.js';

const EVENTS = 'app/useAppEvents.ts';

test('useAppEvents 必须注册 es.addEventListener("subagent", ...) 且收到后调用 upsertSubagent', () => {
  const listener = findEventListenerHandler(EVENTS, 'subagent');
  assert.ok(listener !== undefined, `${EVENTS} 必须注册 es.addEventListener('subagent', ...) 监听器`);
  assert.equal(listener.receiver, 'es', '事件监听器接收者应为 es');

  assert.equal(findCalls(listener.handler, 'handleSubagent').length, 1, 'subagent 监听必须交给 handleSubagent');

  const handlerFile = 'app/events/boardHandlers.ts';
  const fn = findFirst(
    parseWebSource(handlerFile),
    'FunctionDeclaration',
    (node) => node.id?.name === 'handleSubagent',
  );
  assert.ok(fn, 'boardHandlers 里找不到 handleSubagent');
  const upsertCalls = findCalls(fn, 'upsertSubagent');
  assert.ok(upsertCalls.length >= 1, 'handleSubagent 必须调用 upsertSubagent 落库');

  const source = readWebSource(EVENTS);
  assert.match(
    source,
    /es\.addEventListener\(\s*['"]subagent['"]/,
    `${EVENTS} 源码中必须监听字面量 'subagent' 事件`,
  );
  assert.match(
    readWebSource(handlerFile),
    /upsertSubagent\(next\)/,
    'handleSubagent 源码中必须调用 upsertSubagent(next)',
  );
});

test('useAppEvents 的 refreshActiveSubagents 不以 runsByBotId[botId] === undefined 早退，允许折叠态重连重试', () => {
  const source = readWebSource(EVENTS);
  assert.ok(
    !source.includes('runsByBotId[botId] === undefined'),
    'refreshActiveSubagents 不应因 runsByBotId 为 undefined 阻断重连刷新，以保障首拉失败后自愈重试',
  );
  assert.match(
    source,
    /refreshActiveSubagents[\s\S]*?if\s*\(!botId\)\s*return;/,
    'refreshActiveSubagents 应仅在无 activeBotId 时早退',
  );
});

test('syncSubagentRuns: 在 runsByBotId 尚为 undefined（首拉失败态）时重连能正确写入 store', async () => {
  const { resetStore, store, syncSubagentRuns } = await importWeb<{
    resetStore: () => void;
    store: any;
    syncSubagentRuns: (botId: string, fetched: any[], startedAt?: number) => void;
  }>('store/state');

  resetStore();
  const testBotId = 'bot-retry-test';
  assert.equal(
    store.get().subagents.runsByBotId[testBotId],
    undefined,
    '初始状态未成功拉取时 runsByBotId 应为 undefined',
  );

  const sampleRun = {
    id: 'sa_retry_1',
    botId: testBotId,
    parentConversationId: 'c1',
    subagentConversationId: null,
    runtimeTaskId: null,
    continueOf: null,
    round: 1,
    title: '重连同步重试分身',
    spec: 'spec',
    status: 'running',
    progress: '重试成功',
    result: '',
    error: '',
    createdAt: 100,
    updatedAt: 100,
  };

  syncSubagentRuns(testBotId, [sampleRun], 50);

  const runs = store.get().subagents.runsByBotId[testBotId];
  assert.ok(Array.isArray(runs), '重连刷新后 runsByBotId 应已成功填充数组');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, 'sa_retry_1');
  assert.equal(runs[0].status, 'running');
});
