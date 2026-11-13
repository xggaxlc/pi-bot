/**
 * 注册表与换口的**源码级**判据（G4 立、G4b-wire 改）。
 *
 * 准绳：[c1g-g4b-plan.md](../../docs/archive/refactor/c1g-g4b-plan.md) §3.3（G4b-wire 换哪五处、四个旧定义留到 0.5.0 之后
 * 才删）、§1.5（四处换口的 input）。G4 时这个文件钉的是「一处 `createTask` 都不许换」；G4b-wire 正是那一次换，
 * 所以断言跟着反过来——**换的是哪五处、没换的是哪两处**都要点名：
 *
 * 1. `app.work` 的定义仍是 `name='app.work'` / `version=1` / **没有 `migrate()`**（v1 没有旧定义要迁）。
 * 2. 注册表是**追加**：四个旧定义还在 `tasks` 数组里、`app.work` 在最后。它们只服务在途旧任务（在途走完之前
 *    不许从注册表拿掉——harness 会把认不出的 kind 标成 orphaned）。
 * 3. 五个 `createTask` 指向 `app.work`：`work.ts` 三处（工单首轮 / 续跑 / 分身）、`scheduler.ts` 一处（定时），
 *    加上 `work.ts` 里不再出现旧的三个 task getter。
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

test('注册表：四个旧定义仍在 tasks 数组里，app.work 与 app.routine 是追加在尾部', () => {
  const platform = source('src/runtime/platform.ts');
  // 装配块（`installTaskDefinitions`，实现在 `platform-boot.ts`）的入参数组仍写在 `start()` 里。
  const block = /installTaskDefinitions\(this\.registry, \[[\s\S]*?\]\);/.exec(platform);
  assert.ok(block != null, 'platform.ts 里找不到 installTaskDefinitions 的装配块');

  const tasks = /\[([\s\S]*?)\]/.exec(block[0]);
  assert.ok(tasks != null, '装配块里找不到 tasks 数组');
  const entries = tasks[1]
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  assert.deepEqual(
    entries,
    [
      'this.assignmentTask',
      'this.assignmentResumeTask',
      'this.subagentTask',
      'this.memoryDistillTask',
      'this.dmDistillTask',
      'this.scheduler.runTask',
      'this.workTask',
      // S-d：`app.routine`（每只启用计划一只的闹钟）也是追加，排在最后。
      'this.scheduler.routineTask',
    ],
    '旧定义一个都不许拿掉（在途任务要收尾）；app.work 与 app.routine 只能是数组末尾的追加',
  );
});

test('G4b-wire 换的四处：work.ts 三处 + scheduler.ts 一处都指向 app.work', () => {
  const work = source('src/runtime/work.ts');
  const scheduler = source('src/runtime/scheduler.ts');
  // S-h 第二刀（规格 §4）：定时运行那处 `createTask` 在 `launchRun` 里，它整块搬去了 `routine-service.ts`。
  // 锁的对象跟着文件走，断言本身不变。
  const routineService = source('src/runtime/routine-service.ts');

  assert.equal(
    (work.match(/tx\.createTask\(this\.deps\.workTask\(\),/g) ?? []).length,
    3,
    'work.ts 的三处 createTask（工单首轮 / 续跑 / 分身）都要换成 this.deps.workTask()',
  );
  for (const old of ['this.deps.assignmentTask()', 'this.deps.assignmentResumeTask()', 'this.deps.subagentTask()']) {
    assert.equal(work.includes(`tx.createTask(${old}`), false, `${old} 还在被 createTask 用：换口没换完`);
  }
  assert.equal(
    (routineService.match(/tx\.createTask\(this\.deps\.workTask\(\),/g) ?? []).length,
    1,
    'scheduler.ts 的定时运行要走 app.work',
  );
  assert.equal(
    scheduler.includes('tx.createTask(this.runTask'),
    false,
    'app.scheduled_run 不再接新运行：旧定义只留在注册表里给在途任务',
  );
});

test('defineRunTask 仍是旧定义（函数体里没有 app.work）', () => {
  const scheduler = source('src/runtime/scheduler.ts');
  const body = /private defineRunTask\(\): ScheduledRunTask \{[\s\S]*?\n  \}\n/.exec(scheduler);
  assert.ok(body != null, '找不到 defineRunTask 的函数体');
  assert.equal(body[0].includes('app.work'), false, 'defineRunTask 只调 finalizeRun，不许碰 app.work');
  assert.equal(body[0].includes('workTask'), false, 'defineRunTask 里不该出现 workTask');
});

test('平台把每个口都接上（没有一处 leave-throwing 的占位）', () => {
  const platform = source('src/runtime/platform.ts');
  assert.match(platform, /this\.workTask = this\.workRuntime\.buildWorkTask\(\);/, 'start() 里没有构造 workTask');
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
  const delivery = source('src/runtime/routine-delivery.ts');
  assert.match(delivery, /private async writeReportCard\(/, 'writeReportCard 的修饰符被改了（H4 的文件）');
  assert.match(delivery, /async submitWake\(/, 'submitWake 被网关的 followScheduledRun 调用，必须是 public');
  assert.match(delivery, /async notifyOwningBot\(/, 'notifyOwningBot 仍在（launchRun 与 deliverRunResult 都走它）');
  // 409 的判定列仍是 `notifiedAt`：本单不碰「让它跟进」。
  const scheduler = source('src/runtime/scheduler.ts');
  assert.match(scheduler, /if \(run\.notifiedAt === null\) return \{ ok: false, status: 409/, 'followScheduledRun 的 409 条件被改了');
});
