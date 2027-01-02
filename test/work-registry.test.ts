/**
 * 注册表与换口的**源码级**判据（G4 立、G4b-wire 改）。
 *
 * 准绳：c1g-g4b-plan §3.3（G4b-wire 换哪五处、四个旧定义留到 0.5.0 之后
 * 才删）、§1.5（四处换口的 input）。G4 时这个文件钉的是「一处 `createTask` 都不许换」；G4b-wire 正是那一次换，
 * 所以断言跟着反过来——**换的是哪五处、没换的是哪两处**都要点名：
 *
 * 1. `app.work` 的定义仍是 `name='app.work'` / `version=1` / **没有 `migrate()`**（v1 没有旧定义要迁）。
 * 2. 注册表是**追加**：四个旧定义还在 `tasks` 数组里、`app.work` 在最后。它们只服务在途旧任务（在途走完之前
 *    不许从注册表拿掉——harness 会把认不出的 kind 标成 orphaned）。
 * 3. 五个 `createTask` 指向 `app.work`：`src/runtime/work/` 三处（工单首轮 / 续跑 / 分身；
 *    `work.ts` 只剩 barrel）、`scheduler.ts` 一处（定时），加上这些文件里不再出现旧的三个 task getter。
 * 4. `defineRunTask` 的函数体里**没有** `app.work`：旧的 `app.scheduled_run` 仍按原样收尾在途任务。
 *
 * 第 3、4 条是源码断言，不是行为断言：装配注册表要 `Platform.start()`（锁、启动闸门、harness），单测里跑不动。
 * 行为断言在 `test/work-wire.test.ts`（三种 kind 各跑一遍 + 取消）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-registry-'));
process.env.PI_BOT_DATA = scratch;

const { defineWorkTask } = await import('../src/runtime/work-task.js');

function source(relative: string): string {
  return fs.readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');
}

/** `work.ts` 拆成 barrel 后，三处 `createTask` 在 `src/runtime/work/`。和 barrel 拼起来仍是原来那一份。 */
function workModuleSource(): string {
  const dir = new URL('../src/runtime/work/', import.meta.url);
  const parts = [source('src/runtime/work.ts')];
  for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.ts')).sort()) {
    parts.push(fs.readFileSync(new URL(name, dir), 'utf8'));
  }
  return parts.join('\n');
}

/** 只有 `apply` 有真实现，其余是记录式空口（这里只测定义的形状，不跑相位）。 */
function definition() {
  const noop = async (): Promise<undefined> => undefined;
  return defineWorkTask({
    apply: () => ({ applied: false, eventReplayed: false }),
    stampOpenColumns: () => true,
    createWorker: async () => ({ conversationId: 'c1' }),
    abortWorker: noop,
    transcript: async () => [],
    delivery: {
      terminal: noop,
      cancel: noop,
      routine: noop,
    },
  });
}

test('app.work 定义：name / version 1 / 没有 migrate()', () => {
  const task = definition();
  assert.equal(task.definition.name, 'app.work');
  assert.equal(task.definition.version, 1);
  assert.equal(
    (task.definition as { migrate?: unknown }).migrate,
    undefined,
    'v1 没有旧定义可迁：写 migrate() 会把在途的旧任务搬错',
  );
});

test('注册表：4 个旧任务定义已退休，只保留蒸馏任务、app.work、app.routine 与 app.card_hold', () => {
  // 启动流程随 platform 拆分搬进 `platform-lifecycle.ts`（步骤原样，`this.` 改为 `p.`）。
  const platform = source('src/runtime/platform-lifecycle.ts');
  // 装配块（`installTaskDefinitions`，实现在 `platform-boot.ts`）的入参数组仍写在 `start()` 里。
  const block = /installTaskDefinitions\(p\.registry, \[[\s\S]*?\]\);/.exec(platform);
  assert.ok(block != null, 'platform-lifecycle.ts 里找不到 installTaskDefinitions 的装配块');

  const tasks = /\[([\s\S]*?)\]/.exec(block[0]);
  assert.ok(tasks != null, '装配块里找不到 tasks 数组');
  const entries = tasks[1]
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  assert.deepEqual(
    entries,
    [
      'p.memoryDistillTask',
      'p.dmDistillTask',
      'p.memoryConsolidateTask',
      'p.workTask',
      'p.scheduler.routineTask',
      'p.cardHold.task',
    ],
    '4 个旧定义已退休；D259 增加 app.card_hold，与蒸馏任务、app.work、app.routine 一起注册',
  );
  for (const retired of ['assignmentTask', 'assignmentResumeTask', 'subagentTask', 'defineRunTask', 'runTask']) {
    assert.equal(platform.includes(retired), false, `platform.ts 不应再保留已退休的 ${retired}`);
  }
});

test('G4b-wire 换的四处：work.ts 三处 + routine-service.ts 一处都指向 app.work，scheduler.ts 无 defineRunTask', () => {
  const work = workModuleSource();
  const scheduler = source('src/runtime/scheduler.ts');
  const routineService = source('src/runtime/routines/service.ts');

  assert.equal(
    (work.match(/tx\.createTask\(state\.deps\.workTask\(\),/g) ?? []).length,
    3,
    'work 模块的三处 createTask（工单首轮 / 续跑 / 分身）都要指向 state.deps.workTask()',
  );
  for (const old of ['assignmentTask', 'assignmentResumeTask', 'subagentTask']) {
    assert.equal(work.includes(old), false, `work.ts 不应再包含已退休的 ${old}`);
  }
  assert.equal(
    (routineService.match(/tx\.createTask\(this\.deps\.workTask\(\),/g) ?? []).length,
    1,
    'routine-service.ts 的定时运行要走 app.work',
  );
  assert.equal(
    scheduler.includes('defineRunTask'),
    false,
    'scheduler.ts 中的旧定义 defineRunTask 应已退休移除',
  );
});

test('平台把每个口都接上（没有一处 leave-throwing 的占位）', () => {
  const platform = source('src/runtime/platform-lifecycle.ts');
  assert.match(platform, /p\.workTask = p\.workRuntime\.buildWorkTask\(\)/, 'start() 里没有构造 workTask');
  // `buildWorkTask()` 随接线一起搬进 `work-runtime.ts`（platform 拆分，方法体原样）。
  const runtime = source('src/runtime/work-runtime.ts');
  const builder = /\n  buildWorkTask\(\): WorkTask \{[\s\S]*?\n  \}\n/.exec(runtime);
  assert.ok(builder != null, '找不到 buildWorkTask() 的函数体');
  assert.equal(builder[0].includes('notWired'), false, 'G4b-wire 之后不该还有没接线的口');
  for (const port of [
    'apply:',
    'stampOpenColumns:',
    'createWorker:',
    'ensureDm:',
    'abortWorker:',
    'transcript:',
    'liveFailure:',
    'runStartedAt:',
    'session:',
    'maxTurnsOf:',
    'driver:',
    'delivery,',
  ]) {
    assert.ok(builder[0].includes(port), `buildWorkTask() 少了 ${port}`);
  }
  // 定时运行的 settle 只能有一处：`settleWorkRun` 包着 `settleRoutine`，适配器转调它（不在别处再包一次事务）。
  const scheduler = source('src/runtime/scheduler.ts');
  assert.equal(
    (scheduler.match(/settleRoutine\(info/g) ?? []).length,
    1,
    'settleRoutine 只该在 settleWorkRun 里被调一次（适配器与 finalizeRun 都转调那个薄口）',
  );
  const bindings = source('src/runtime/work-delivery.ts');
  assert.equal(
    bindings.includes('settleRoutine('),
    false,
    'delivery 适配器不许自己 settle：它只转调平台注入的 routine 口',
  );
});

test('S-h 第一刀之后：投递方法整块在 routine-delivery.ts，修饰符与 409 条件不变（H4 的正文没被改）', () => {
  // H4 当初锁的是「这三条还在 `scheduler.ts` 里、修饰符没动」。S-h 按规格 §4 第 1 步把投递半边整块搬去
  // `routine-delivery.ts`，所以锁的对象跟着文件走，锁的内容不变：`writeReportCard` 仍 private；
  // `notifyOwningBot` / `submitWake` 由网关（`launchRun` / `followScheduledRun`）调用，必须 public。
  const delivery = source('src/runtime/routines/delivery.ts');
  assert.match(delivery, /private async writeReportCard\(/, 'writeReportCard 的修饰符被改了（H4 的文件）');
  assert.match(delivery, /async submitWake\(/, 'submitWake 被网关的 followScheduledRun 调用，必须是 public');
  assert.match(delivery, /async notifyOwningBot\(/, 'notifyOwningBot 仍在（launchRun 与 deliverRunResult 都走它）');
  // 409 的判定列仍是 `notifiedAt`：本单不碰「让它跟进」。
  const scheduler = source('src/runtime/scheduler.ts');
  assert.match(scheduler, /if \(run\.notifiedAt === null\) return \{ ok: false, status: 409/, 'followScheduledRun 的 409 条件被改了');
});
