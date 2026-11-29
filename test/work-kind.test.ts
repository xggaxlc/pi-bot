/**
 * G2 `work-kind`（`src/runtime/work-kind.ts`）：01 §3.4 的四行策略 + 定时运行的时钟转调。
 *
 * 纯函数，不碰库、不真等。时钟用例与 `scheduledRunClock()` 逐条对比——**转调，不是复制**：
 * 抄一遍算术的后果是 #180 那次「重启又续满一个窗」，而两份实现各自都自洽，只有并排跑才看得出漂移。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | `assignment` | 执行方工单会话 / 派单方回执 / 可续用 / 执行会话里不能再开分身（D260；主对话给该工单开分身仍允许） |
 * | 2 | `subagent` | 分身会话 / 父会话回执 / 可续用 / **不能**再开分身 |
 * | 3 | `routine_run` | 定时会话 / Bot DM 回执（D122 静默只作用在这里）/ 不可续用 / 不能开分身 |
 * | 4 | 未知 kind | 抛错，不返回默认值（不静默） |
 * | 5 | `routineClock()` vs `scheduledRunClock()` | 八种输入（含旧 checkpoint / 过点 / 脏 deadline / 时钟回拨）逐字段相等 |
 * | 6 | 源码 | 只有一条 `return scheduledRunClock(…)`，没有第二份算术 |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// `work-kind.ts` 转调 `scheduler.ts`，后者`import '../config.js'`：数据目录必须在 import 之前就位。
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-kind-'));
process.env.PI_BOT_DATA = scratch;

const { WORK_KINDS, WORK_KIND_POLICIES, routineClock, workKindPolicy } = await import(
  '../src/runtime/work-kind.js'
);
const { scheduledRunClock } = await import('../src/runtime/scheduler.js');

const T0 = 1_700_000_000_000;
const TIMEOUT = 60_000;

test('assignment：执行方的工单会话、回执给派单方、可续用、执行会话里不能再开分身', () => {
  const policy = workKindPolicy('assignment');
  assert.equal(policy.kind, 'assignment');
  assert.equal(policy.session, 'executor-task');
  assert.equal(policy.receipt, 'delegator');
  assert.equal(policy.continuable, true);
  assert.equal(
    policy.canSpawnSubagent,
    false,
    'D260：false 只表示执行会话（任务会话）里不能再开分身，不禁止主对话给该工单开分身',
  );
});

test('subagent：同 Bot 的分身会话、回执给父会话、可续用、不能再开分身', () => {
  const policy = workKindPolicy('subagent');
  assert.equal(policy.kind, 'subagent');
  assert.equal(policy.session, 'self-subagent');
  assert.equal(policy.receipt, 'parent');
  assert.equal(policy.continuable, true, 'D149 的 continueId：新一轮复用原分身会话');
  assert.equal(policy.canSpawnSubagent, false, '分身不许扇出');
});

test('routine_run：同 Bot 的定时会话、回执给 Bot DM、不可续用、不能再开分身', () => {
  const policy = workKindPolicy('routine_run');
  assert.equal(policy.kind, 'routine_run');
  assert.equal(policy.session, 'self-scheduled');
  assert.equal(policy.receipt, 'owner-dm', 'D122 的静默规则只作用在这一行');
  assert.equal(policy.continuable, false);
  assert.equal(policy.canSpawnSubagent, false);
});

test('三种 kind 都有策略；未知 kind 抛错而不是拿别人的默认值', () => {
  assert.deepEqual([...WORK_KINDS], ['assignment', 'subagent', 'routine_run']);
  assert.deepEqual(Object.keys(WORK_KIND_POLICIES).sort(), [...WORK_KINDS].sort());
  for (const kind of WORK_KINDS) {
    assert.equal(WORK_KIND_POLICIES[kind].kind, kind, '每行的 kind 与键一致');
    assert.equal(workKindPolicy(kind), WORK_KIND_POLICIES[kind]);
  }
  assert.throws(() => workKindPolicy('bogus' as never), /未知的 kind bogus/);
});

test('routineClock() 与 scheduledRunClock() 对同一输入逐字段相等（转调，不是复制）', () => {
  const cases: Array<{
    name: string;
    checkpoint: { startedAt?: number; deadlineAt?: number };
    now: number;
    fallbackStartedAt?: number;
  }> = [
    { name: 'checkpoint 两个时间戳都在', checkpoint: { startedAt: T0, deadlineAt: T0 + TIMEOUT }, now: T0 + 15_000 },
    { name: '旧 checkpoint：只有库里的 startedAt（stamped）', checkpoint: {}, now: T0 + 40_000, fallbackStartedAt: T0 },
    { name: '旧 checkpoint 且库行也缺：退到 now（stamped）', checkpoint: {}, now: T0 + 5_000 },
    { name: '已过点：remaining 为 0', checkpoint: { startedAt: T0, deadlineAt: T0 + TIMEOUT }, now: T0 + TIMEOUT + 1 },
    { name: 'deadline 超过硬顶（脏数据）', checkpoint: { startedAt: T0, deadlineAt: T0 + 10 * TIMEOUT }, now: T0 + 1_000 },
    { name: '时钟回拨：startedAt 在未来', checkpoint: { startedAt: T0 + 120_000, deadlineAt: T0 + 180_000 }, now: T0 },
    { name: '只有 deadline 没有 startedAt（stamped）', checkpoint: { deadlineAt: T0 + TIMEOUT }, now: T0 + 59_000, fallbackStartedAt: T0 },
    { name: '只有 startedAt 没有 deadline（stamped）', checkpoint: { startedAt: T0 }, now: T0 + 59_999 },
  ];

  for (const item of cases) {
    assert.deepEqual(
      routineClock(item.checkpoint, TIMEOUT, item.now, item.fallbackStartedAt),
      scheduledRunClock(item.checkpoint, TIMEOUT, item.now, item.fallbackStartedAt),
      `${item.name}：两边必须一致`,
    );
  }

  // 顺带钉住两条语义（两边都自洽地错也要能看出来）：正常剩余 / 过点不补跑。
  const normal = routineClock({ startedAt: T0, deadlineAt: T0 + TIMEOUT }, TIMEOUT, T0 + 15_000);
  assert.deepEqual(normal, { startedAt: T0, deadlineAt: T0 + TIMEOUT, remainingMs: 45_000, stamped: false });
  const late = routineClock({ startedAt: T0, deadlineAt: T0 + TIMEOUT }, TIMEOUT, T0 + TIMEOUT + 1);
  assert.equal(late.remainingMs, 0, '过点不再等：调用方直接按超时收尾');
});

test('work-kind.ts 拥有 scheduledRunClock 且不反向依赖 scheduler.ts，也没有 setTimer / sleepUntil', () => {
  const source = fs.readFileSync(new URL('../src/runtime/work-kind.ts', import.meta.url), 'utf8');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(code.includes('./scheduler.js'), false, 'work-kind.ts 不再反向依赖 scheduler.ts');
  assert.match(code, /export function scheduledRunClock\(/, 'work-kind.ts 拥有 scheduledRunClock');
  assert.match(code, /return scheduledRunClock\(/, 'routineClock 只是转调');
  for (const banned of ['60_000', 'setTimer', 'sleepUntil']) {
    assert.equal(code.includes(banned), false, `work-kind.ts 不该出现 ${banned}`);
  }

  const schedulerSource = fs.readFileSync(new URL('../src/runtime/scheduler.ts', import.meta.url), 'utf8');
  const schedulerCode = schedulerSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.match(
    schedulerCode,
    /import\s*\{[^}]*\bscheduledRunClock\b[^}]*\}\s*from\s*'\.\/work-kind\.js'/,
    'scheduler.ts 从 work-kind.js 导入 scheduledRunClock',
  );
});
