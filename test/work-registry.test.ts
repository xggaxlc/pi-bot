/**
 * G4 的第三件：`app.work` **追加**进 durable 任务注册表，四个旧定义原样留着（C1-g）。
 *
 * 准绳：[方案 §1.6 的「G4 范围裁定」](../../docs/refactor/c1g-h-i-plan.md)——本刀**不换任何 `createTask`**，
 * 换的动作叫 G4b（工单三处等 G3 补完 `open→run→drain→report`；`scheduler.ts:818` 等 `report` 在 `apply`
 * 之后有独立 settle 口）。所以这里钉两件事：
 *
 * 1. `app.work` 的定义仍是 `name='app.work'` / `version=1` / **没有 `migrate()`**（v1 没有旧定义要迁）。
 * 2. 注册表是**追加**：四个旧定义还在 `tasks` 数组里、`app.work` 在最后；四个 `createTask` 调用点一个都没
 *    被换到新定义上。
 *
 * 第 2 条是源码断言，不是行为断言：装配注册表要 `Platform.start()`（锁、启动闸门、harness），单测里跑不动。
 * 仓库里同类判据（`work-status.test.ts` 的「不发通知」）也是读源码。它挡的是「有人顺手把 createTask 换掉
 * 却没做 G4b 的两道门」——换的时候这几条会一起红，逼着改的人把话说明白。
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

/** 只有 `apply` 有真实现，其余一律抛错（和 `Platform.buildWorkTask()` 同一个形状：本刀不接线）。 */
function definition() {
  const notWired = (port: string): never => {
    throw new Error(`app.work 的 ${port} 还没接线（G4b）`);
  };
  return defineWorkTask({
    apply: () => ({ applied: false, eventReplayed: false }),
    stampOpenColumns: () => notWired('stampOpenColumns'),
    createWorker: async () => notWired('createWorker'),
    abortWorker: async () => notWired('abortWorker'),
    transcript: async () => notWired('transcript'),
    delivery: {
      terminal: async () => notWired('delivery.terminal'),
      cancel: async () => notWired('delivery.cancel'),
      routine: async () => notWired('delivery.routine'),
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

test('注册表：四个旧定义仍在 tasks 数组里，app.work 是追加在最后', () => {
  const platform = source('src/runtime/platform.ts');
  const block = /const assignmentExtension = \{[\s\S]*?as unknown as Extension;/.exec(platform);
  assert.ok(block != null, 'platform.ts 里找不到 assignmentExtension 的装配块');

  const tasks = /tasks: \[([\s\S]*?)\]/.exec(block[0]);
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
    ],
    '旧定义一个都不许拿掉；app.work 只能是数组最后一个（追加）',
  );
});

test('本刀不换 createTask：四处调用点仍指向旧定义，且没有任何一处指向 app.work', () => {
  const work = source('src/runtime/work.ts');
  const scheduler = source('src/runtime/scheduler.ts');

  for (const old of ['this.deps.assignmentTask()', 'this.deps.assignmentResumeTask()', 'this.deps.subagentTask()']) {
    assert.ok(work.includes(old), `work.ts 里的 createTask 不再指向 ${old}：那就是 G4b 的活，本刀不许做`);
  }
  assert.ok(scheduler.includes('tx.createTask(this.runTask'), 'scheduler.ts 的 createTask 不再指向 app.scheduled_run');

  for (const [name, text] of [
    ['work.ts', work],
    ['scheduler.ts', scheduler],
  ] as const) {
    assert.equal(text.includes('workTask'), false, `${name} 不该出现 workTask：本刀零接线`);
    assert.equal(text.includes("'app.work'"), false, `${name} 不该直接写 app.work`);
  }
});

test('平台把定义建出来并追加进注册表（不是只在字段里声明）', () => {
  const platform = source('src/runtime/platform.ts');
  assert.match(platform, /this\.workTask = this\.buildWorkTask\(\);/, 'start() 里没有构造 workTask');
  assert.match(platform, /private buildWorkTask\(\): WorkTask \{/, '没有 buildWorkTask()');
  // 只有 `apply` 是真实现（G1 的写口）：别的口若悄悄绑上真实现，就是接线混进来了。
  const builder = /private buildWorkTask\(\): WorkTask \{[\s\S]*?\n  \}/.exec(platform);
  assert.ok(builder != null, '找不到 buildWorkTask() 的函数体');
  assert.equal(
    (builder[0].match(/notWired\('/g) ?? []).length,
    7,
    'G4b 的七个口（markStarted / createWorker / abortWorker / transcript / delivery 三件套）必须全是显式抛错',
  );
});
