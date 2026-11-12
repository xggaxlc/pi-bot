/**
 * C1-f 前半：`work_items` 行映射纯函数（`src/runtime/work-items-map.ts`）。
 *
 * 规格 §2 / 步骤 5，路线 B 见 `docs/archive/refactor/c1f-duplicate-conversations.md`。这里一条都不碰真库：
 * 源行是手写的 `tasks` 形状，`runtime.db` / `bot.db` 的路径只作为字符串传给 `validateInputs`。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 正常行 | 执行会话原样；DM / 来源会话 / 时间列照抄；`parent_work_id` 留空 |
 * | 2 | 执行会话 == 执行者 DM | `session_conversation_id = NULL`，`executor_dm_id` 仍是 DM |
 * | 3 | 执行会话在重复集合里 | 映射后 NULL；DM 回填行不进重复统计 |
 * | 4 | 父唯一且可信 | 挂上父，`reason='unique'` |
 * | 5 | 父候选多个 | `parent_work_id=NULL`，`reason='ambiguous'`（不挑最新的一条） |
 * | 6 | `depth>1` 父断链 / 环 | NULL + `broken-chain` / `cycle`，不按时间窗口认回 |
 * | 7 | 缺字段、库打不开 | `validateInputs` 收进 `errors[]` 且不抛；映射这一步抛 `WorkItemMapError` |
 * | 8 | 时间列 | 源码里没有 `Date.now()`；缺 `created_at` 就抛，不写「现在」 |
 * | 9 | 分身行 | `NULLIF(subagent_conversation_id,'')`；owner = executor = `bot_id`；没有「等于 DM」那条等式 |
 * | 10 | 定时运行行 | `created_at` 抄 `started_at`、`updated_at` 取 `COALESCE(completed_at,started_at)`、`meta` 只留 `trigger` |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  WorkItemMapError,
  duplicateConversations,
  mapScheduledRunToWorkItem,
  mapSubagentRunToWorkItem,
  mapTaskToWorkItem,
  resolveParent,
  validateInputs,
  type TaskSourceRow,
} from '../src/runtime/work-items-map.js';

const sourceText = fs.readFileSync(new URL('../src/runtime/work-items-map.ts', import.meta.url), 'utf8');
/** 去掉块注释与行注释：源码扫描看的是代码，不是注释里提到的 `Date.now()`。 */
const sourceCode = sourceText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** 一条形状与生产 `tasks` 行一致的源行；每条用例只覆盖它关心的列。 */
function row(overrides: Partial<TaskSourceRow> = {}): TaskSourceRow {
  return {
    id: 'tmw1',
    from_bot_id: 'pi-bot-pm',
    to_bot_id: 'pi-bot-2',
    conversation_id: 2725, // 执行者 DM
    from_conversation_id: 2697, // PM 的 DM
    task_conversation_id: 3001, // 专属工单会话
    runtime_task_id: 'rt-1',
    status: 'completed',
    title: '一张工单',
    spec: '按规格做',
    progress: '',
    result: '完成',
    error: '',
    turns: 3,
    cost: 0.5,
    priority: 'normal',
    pending_change_id: '',
    created_at: 1_700_000_000_000,
    updated_at: 1_700_000_060_000,
    completed_at: 1_700_000_060_000,
    depth: 1,
    ...overrides,
  };
}

test('① 正常行：执行会话原样，时间与 id 列照抄，父链留空', () => {
  const item = mapTaskToWorkItem(row(), { botDmConversationId: 2725 });
  assert.equal(item.id, 'tmw1');
  assert.equal(item.kind, 'assignment');
  assert.equal(item.owner_bot_id, 'pi-bot-pm');
  assert.equal(item.executor_bot_id, 'pi-bot-2');
  assert.equal(item.session_conversation_id, '3001');
  assert.equal(item.executor_dm_id, '2725');
  assert.equal(item.origin_conversation_id, '2697');
  assert.equal(item.runtime_task_id, 'rt-1');
  assert.equal(item.status, 'completed');
  assert.equal(item.created_at, 1_700_000_000_000, 'created_at 抄源行');
  assert.equal(item.updated_at, 1_700_000_060_000, 'updated_at 抄源行');
  assert.equal(item.completed_at, 1_700_000_060_000);
  // §2：assignment 的 started_at 不用 created_at 冒充。
  assert.equal(item.started_at, null);
  assert.equal(item.deadline_at, null);
  assert.equal(item.delivered_at, null);
  assert.equal(item.schedule_id, null);
  assert.equal(item.pending_change_id, null, 'NULLIF(col,\'\')');
  assert.equal(item.meta, '{}');
  assert.equal(item.parent_work_id, null, '父链由 resolveParent 后填');
});

test('② 执行会话 == 执行者 DM：写 NULL，DM 另存 executor_dm_id（路线 B）', () => {
  const own = mapTaskToWorkItem(row({ task_conversation_id: 2725 }), { botDmConversationId: 2725 });
  assert.equal(own.session_conversation_id, null);
  assert.equal(own.executor_dm_id, '2725');

  // 不传 ctx 也一样：行自己的 conversation_id 就是那个等式（db.ts migrateCollaborationV2 的回填）。
  const noCtx = mapTaskToWorkItem(row({ task_conversation_id: 2725 }), {});
  assert.equal(noCtx.session_conversation_id, null);

  // 空列 / 0 也当 NULL，不写 '0'。
  assert.equal(mapTaskToWorkItem(row({ task_conversation_id: null }), {}).session_conversation_id, null);
  assert.equal(mapTaskToWorkItem(row({ task_conversation_id: 0 }), {}).session_conversation_id, null);
});

test('③ 执行会话在重复集合里：映射后 NULL；DM 回填行不参与重复统计', () => {
  const shared = [row({ id: 'a', task_conversation_id: 3001 }), row({ id: 'b', task_conversation_id: 3001 })];
  const duplicates = duplicateConversations(shared, { botDmConversationId: 2725 });
  assert.deepEqual([...duplicates], [3001]);

  const item = mapTaskToWorkItem(shared[0], { botDmConversationId: 2725, duplicateConversationIds: duplicates });
  assert.equal(item.session_conversation_id, null);
  assert.equal(item.executor_dm_id, '2725', '执行者 DM 仍在');

  // 唯一但等于 DM 的行：不进重复集合，只在映射时置空。只处理 HAVING>1 的组会漏掉它。
  const dmBackfilled = [row({ id: 'c', task_conversation_id: 2725 }), row({ id: 'd', task_conversation_id: 2725 })];
  assert.equal(duplicateConversations(dmBackfilled, { botDmConversationId: 2725 }).size, 0);
  // 3065 只出现一次，但等于本行 DM 时同样置空。
  assert.equal(mapTaskToWorkItem(row({ task_conversation_id: 3065, conversation_id: 3065 }), {}).session_conversation_id, null);
});

test('④ 父唯一且可信：挂上父', () => {
  const parent = mapTaskToWorkItem(row({ id: 'tp', task_conversation_id: 3001 }), {});
  const child = mapTaskToWorkItem(
    row({ id: 'tc', from_conversation_id: 3001, task_conversation_id: 3002, depth: 2 }),
    {},
  );
  const resolved = resolveParent({ id: 'tc', from_conversation_id: 3001, depth: 2 }, { workItems: [parent, child] });
  assert.deepEqual(resolved, { parentWorkItemId: 'tp', reason: 'unique', candidateCount: 1 });
});

test('⑤ 父候选多个：NULL + ambiguous，不挑最新的一条', () => {
  const first = mapTaskToWorkItem(row({ id: 'tp1', task_conversation_id: 3001 }), {});
  const second = mapTaskToWorkItem(row({ id: 'tp2', task_conversation_id: 3001 }), {});
  const resolved = resolveParent({ id: 'tc', from_conversation_id: 3001, depth: 1 }, { workItems: [first, second] });
  assert.deepEqual(resolved, { parentWorkItemId: null, reason: 'ambiguous', candidateCount: 2 });
  // 来源会话等于自己时不算候选（自环单个）。
  const selfOnly = resolveParent({ id: 'tp1', from_conversation_id: 3001, depth: 1 }, { workItems: [first] });
  assert.deepEqual(selfOnly, { parentWorkItemId: null, reason: 'missing', candidateCount: 0 });
});

test('⑥ depth>1 父断链 / 环：NULL + reason，不按时间窗口认回', () => {
  const items = [mapTaskToWorkItem(row({ id: 'tp', task_conversation_id: 3001 }), {})];

  // 父会话已不在三表里：depth=2 → broken-chain（§8.2 只报告，不中止）。
  assert.deepEqual(
    resolveParent({ id: 'tc', from_conversation_id: 4040, depth: 2 }, { workItems: items }),
    { parentWorkItemId: null, reason: 'broken-chain', candidateCount: 0 },
  );
  // depth=1 对不上就是没有父，不是断链。
  assert.deepEqual(
    resolveParent({ id: 'tc', from_conversation_id: 4040, depth: 1 }, { workItems: items }),
    { parentWorkItemId: null, reason: 'missing', candidateCount: 0 },
  );
  // 来源会话为空：本来就没有父。
  assert.deepEqual(
    resolveParent({ id: 'tc', from_conversation_id: null, depth: 1 }, { workItems: items }),
    { parentWorkItemId: null, reason: 'no-origin', candidateCount: 0 },
  );

  // 环：a 的来源是 b 的会话、b 的来源是 a 的会话。
  const a = mapTaskToWorkItem(row({ id: 'ta', task_conversation_id: 3001, from_conversation_id: 3002 }), {});
  const b = mapTaskToWorkItem(row({ id: 'tb', task_conversation_id: 3002, from_conversation_id: 3001 }), {});
  assert.deepEqual(
    resolveParent({ id: 'ta', from_conversation_id: 3002, depth: 2 }, { workItems: [a, b] }),
    { parentWorkItemId: null, reason: 'cycle', candidateCount: 1 },
  );
});

test('⑦ 缺字段 / 库打不开：validateInputs 收进 errors 且不抛；映射抛 WorkItemMapError', () => {
  let result;
  assert.doesNotThrow(() => {
    result = validateInputs({ dataDir: null, botDbPath: '', runtimeDbPath: undefined });
  });
  assert.equal(result!.ok, false);
  const codes = result!.ok ? [] : result!.errors.map((error) => error.code);
  assert.deepEqual(codes, ['missing-data-dir', 'missing-bot-db', 'missing-runtime-db']);

  const unreadable = validateInputs({
    dataDir: '/tmp/x',
    botDbPath: '/tmp/x/bot.db',
    runtimeDbPath: '/tmp/x/runtime.db',
    botDbError: 'file is not a database',
    runtimeDbError: 'SQLITE_CANTOPEN',
    taskRows: [row({ created_at: undefined, status: 'weird', priority: 'urgent' }), row({ id: 'ok' })],
    knownTaskIds: new Set(['ok']),
  });
  assert.equal(unreadable.ok, false);
  const errorCodes = unreadable.ok ? [] : unreadable.errors.map((error) => error.code);
  assert.deepEqual(errorCodes, [
    'bot-db-unreadable',
    'runtime-db-unreadable',
    'row-invalid-status',
    'row-invalid-timestamp',
    'row-invalid-priority',
  ]);
  const tsError = unreadable.ok ? [] : unreadable.errors.find((error) => error.code === 'row-invalid-timestamp');
  assert.equal(tsError?.field, 'created_at');
  assert.equal(tsError?.rowId, 'tmw1', '行级错误带 id，CLI 能直接指出哪一行');

  assert.equal(validateInputs({ dataDir: '/tmp/x', botDbPath: '/tmp/x/bot.db', runtimeDbPath: '/tmp/x/runtime.db' }).ok, true);

  // 映射这一步不静默：缺必需字段直接抛，带字段名。
  assert.throws(
    () => mapTaskToWorkItem(row({ created_at: undefined }), {}),
    (error: unknown) => error instanceof WorkItemMapError && error.field === 'created_at',
  );
  assert.throws(
    () => mapTaskToWorkItem(row({ conversation_id: null }), {}),
    (error: unknown) => error instanceof WorkItemMapError && error.field === 'conversation_id',
  );

  // continue_of 悬空（规格步骤 5 #8：中止）。
  const dangling = validateInputs({
    dataDir: '/tmp/x',
    botDbPath: '/tmp/x/bot.db',
    runtimeDbPath: '/tmp/x/runtime.db',
    taskRows: [row({ continue_of: 'tmissing' })],
    knownTaskIds: new Set(['tmw1']),
  });
  assert.equal(dangling.ok ? '' : dangling.errors[0].code, 'row-dangling-continue-of');
});

test('⑧ 时间列不吃时钟：源码（去注释）没有 Date.now() / new Date()，缺列就报错', () => {
  assert.equal(/Date\.now\s*\(/.test(sourceCode), false, '映射里不许有 Date.now() 兜底');
  assert.equal(/new\s+Date\s*\(/.test(sourceCode), false, '也不许用 new Date() 编时间');
  assert.equal(/Math\.random\s*\(/.test(sourceCode), false, '纯函数不该有随机源');
  // 只 import 类型 / 纯代码：没有 fs / sqlite / 环境变量。
  assert.equal(/node:(fs|sqlite|child_process)/.test(sourceCode), false);
  assert.equal(/process\.env/.test(sourceCode), false);

  // 行为面：缺时间不会变成「现在」，而是抛；源行给 0 就照抄 0。
  assert.throws(() => mapTaskToWorkItem(row({ updated_at: undefined }), {}), WorkItemMapError);
  assert.equal(mapTaskToWorkItem(row({ created_at: 0, updated_at: 0 }), {}).created_at, 0);
});

test('⑨ 分身行：会话列 NULLIF、owner=executor=bot_id、没有「等于 DM」那条等式', () => {
  const item = mapSubagentRunToWorkItem({
    id: 'samw1',
    bot_id: 'pi-bot-2',
    parent_conversation_id: '2697', // 源表是 TEXT
    subagent_conversation_id: '3101',
    runtime_task_id: 'rt-sa-1',
    status: 'completed',
    title: '一个分身',
    spec: '查一下',
    progress: '跑完了',
    result: '好',
    error: '',
    turns: 2,
    cost: 0.25,
    continue_of: 'samw0',
    round: 2,
    created_at: 1_700_000_000_000,
    updated_at: 1_700_000_030_000,
    completed_at: 1_700_000_030_000,
  });
  assert.equal(item.kind, 'subagent');
  assert.equal(item.owner_bot_id, 'pi-bot-2', '§2：分身的 owner 也是 bot_id');
  assert.equal(item.executor_bot_id, 'pi-bot-2');
  assert.equal(item.origin_conversation_id, '2697');
  assert.equal(item.session_conversation_id, '3101');
  assert.equal(item.executor_dm_id, null, '§2：分身没有执行者 DM');
  assert.equal(item.priority, null);
  assert.equal(item.pending_change_id, null);
  assert.equal(item.schedule_id, null);
  assert.equal(item.started_at, null);
  assert.equal(item.continue_of, 'samw0', 'D149 的两列在就抄');
  assert.equal(item.round, 2);
  assert.equal(item.meta, '{}');
  assert.equal(item.parent_work_id, null);

  // 分身没有「等于 DM」这条等式：会话列原样留着（只有 tasks 的那列会被置空）。
  const same = mapSubagentRunToWorkItem({
    id: 'samw2',
    bot_id: 'pi-bot-2',
    parent_conversation_id: '3101',
    subagent_conversation_id: '3101',
    status: 'running',
    title: 't',
    created_at: 1,
    updated_at: 2,
  });
  assert.equal(same.session_conversation_id, '3101');
  // 空串 / 0 / 缺列都是 NULL，不写 ''。
  const empty = mapSubagentRunToWorkItem({
    id: 'samw3',
    bot_id: 'b',
    parent_conversation_id: '1',
    subagent_conversation_id: '',
    status: 'failed',
    title: 't',
    created_at: 1,
    updated_at: 2,
  });
  assert.equal(empty.session_conversation_id, null);
  assert.equal(empty.round, null, '缺 round 列（老库）就是 NULL，不补 1');

  // 坏数据不静默：缺时间戳就抛，带字段名。
  assert.throws(
    () => mapSubagentRunToWorkItem({ id: 'x', bot_id: 'b', parent_conversation_id: '1', status: 'done', title: 't' }),
    (error: unknown) => error instanceof WorkItemMapError && error.field === 'status',
  );
  assert.throws(
    () => mapSubagentRunToWorkItem({ id: 'x', bot_id: 'b', parent_conversation_id: '1', status: 'failed', title: 't' }),
    (error: unknown) => error instanceof WorkItemMapError && error.field === 'created_at',
  );

  // 工单源行给 TEXT（SQLite 里就是这样）也能映射，不靠 Number() 适配层。
  const textTask = mapTaskToWorkItem(
    row({ conversation_id: '2725', task_conversation_id: '3001', from_conversation_id: '2697' }),
    { botDmConversationId: 2725 },
  );
  assert.equal(textTask.session_conversation_id, '3001');
  assert.equal(textTask.executor_dm_id, '2725');
  assert.equal(textTask.origin_conversation_id, '2697');
});

test('⑩ 定时运行行：created_at 抄 started_at、updated_at COALESCE、meta 只留 trigger', () => {
  const item = mapScheduledRunToWorkItem({
    id: 'sr_abc',
    schedule_id: 'sc1',
    bot_id: 'pi-bot-2',
    trigger: 'scheduled',
    status: 'completed',
    worker_conversation_id: '3201',
    runtime_task_id: 'rt-sr-1',
    title: '日报', // 来自 LEFT JOIN scheduled_tasks
    started_at: 1_700_000_000_000,
    completed_at: 1_700_000_100_000,
    turns: 1,
    cost: 0.1,
    result: 'ok',
    error: '',
    notified_at: 1_700_000_120_000,
  });
  assert.equal(item.kind, 'routine_run');
  assert.equal(item.owner_bot_id, 'pi-bot-2');
  assert.equal(item.executor_bot_id, 'pi-bot-2');
  assert.equal(item.session_conversation_id, '3201');
  assert.equal(item.schedule_id, 'sc1');
  assert.equal(item.parent_work_id, null, '定时运行没有父链');
  assert.equal(item.origin_conversation_id, null);
  assert.equal(item.executor_dm_id, null);
  assert.equal(item.title, '日报');
  assert.equal(item.spec, '', 'prompt 在计划上，不抄');
  assert.equal(item.progress, '');
  assert.equal(item.created_at, 1_700_000_000_000);
  assert.equal(item.updated_at, 1_700_000_100_000);
  assert.equal(item.completed_at, 1_700_000_100_000);
  assert.equal(item.delivered_at, 1_700_000_120_000, 'notified_at');
  assert.equal(item.started_at, 1_700_000_000_000);
  assert.equal(item.deadline_at, null);
  assert.equal(item.continue_of, null);
  assert.equal(item.round, null);
  assert.deepEqual(JSON.parse(item.meta), { trigger: 'scheduled' });

  // 没跑完的行：updated_at 退回 started_at，不写「现在」；计划已删 → title ''。
  const running = mapScheduledRunToWorkItem({
    id: 'sr_run',
    schedule_id: 'sc1',
    bot_id: 'b',
    trigger: 'manual',
    status: 'running',
    worker_conversation_id: '',
    started_at: 1_700_000_000_000,
  });
  assert.equal(running.updated_at, 1_700_000_000_000);
  assert.equal(running.completed_at, null);
  assert.equal(running.title, '');
  assert.equal(running.session_conversation_id, null);
  assert.deepEqual(JSON.parse(running.meta), { trigger: 'manual' });

  assert.throws(
    () => mapScheduledRunToWorkItem({ id: 'x', schedule_id: 's', bot_id: 'b', status: 'failed' }),
    (error: unknown) => error instanceof WorkItemMapError && error.field === 'started_at',
  );
});
