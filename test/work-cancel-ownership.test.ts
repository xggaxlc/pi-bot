/**
 * `cancel_task` 的归属校验（P2）：只有派单方或执行方能停一个工单。
 *
 * 以前 `cancelBoardTask` 拿到 taskId 就停——任何 Bot 只要知道 id（`list_tasks` 一条就够）就能中止别人的工单
 * 和它的下游。这里只测那道闸：闸在 `getTask` 之后、任何写之前，用最小依赖就能验。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const { cancelBoardTask } = await import('../src/runtime/work-stop-all.js');

function depsFor(task: Record<string, unknown>) {
  return {
    db: {
      getTask: (id: string) => (id === task.id ? task : undefined),
      upsertTask: () => {
        throw new Error('不该走到写：闸门之后才有写');
      },
      db: {
        prepare: () => {
          throw new Error('不该走到写：闸门之后才有 SQL');
        },
      },
    },
    events: {
      publish: () => {
        throw new Error('不该走到发布：闸门之后才有事件');
      },
    },
  } as never;
}

const handlers = {} as never;

test('外人拿 taskId 也停不了别人的工单（回「没有任务」，不泄露存在性）', async () => {
  const task = { id: 't-1', fromBotId: 'bot-a', toBotId: 'bot-b', status: 'running', runtimeTaskId: null };
  const result = await cancelBoardTask(
    depsFor(task),
    handlers,
    { taskId: 't-1', reason: '捣乱', fromBotId: 'bot-c' },
    new Set(),
  );
  assert.equal(result.ok, false);
  assert.equal(result.message, '没有任务 t-1');
});

test('派单方与执行方都能过闸（这里用已结束的任务证明闸没有拦错人）', async () => {
  for (const caller of ['bot-a', 'bot-b']) {
    const task = { id: 't-2', fromBotId: 'bot-a', toBotId: 'bot-b', status: 'cancelled', runtimeTaskId: null };
    const result = await cancelBoardTask(
      depsFor(task),
      handlers,
      { taskId: 't-2', reason: '', fromBotId: caller },
      new Set(),
    );
    assert.equal(result.ok, false);
    assert.match(result.message, /已结束（cancelled）/, `${caller} 应该过了归属闸`);
  }
});
