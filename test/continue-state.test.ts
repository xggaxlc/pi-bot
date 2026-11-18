/**
 * 「插话 / 继续交代」的判定（R-05，07-web 的 W-i 第一段；D190 把口径收窄了）。
 *
 * 这一层零 DOM：卡片（R-06）只消费 `continueAffordance()`，所以判定、文案、路由全在这里钉死。
 *
 * **口径（D190）**：`'continue'` 只发给 `failed && failureReason === 'turn_limit'`。
 * `completed` 从 R-05 原来的 `'continue'` 改成 `null`——后端没有「给已经结束的工单再收一句话」的入口
 * （07-web-ux §3.3 的 `continueId` / D133 是另一单），UI 不能给一个后端必拒的按钮。
 *
 * **突变对照**：断言写的是字面量（`'interject'` / `'continue'` / `null`），不是 `!== null` 这种两边都
 * 过的写法。把 `continueState()` 里 `failed` 那支的 `failureReason === 'turn_limit'` 去掉（凡是
 * `failed` 都给 `'continue'`）→「failed + 其它失败原因」那条必红；还原必绿（PR 里附两次实际输出）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';

interface Affordance {
  action: 'interject' | 'continue';
  label: string;
  method: 'POST';
  path: string;
  body?: { mode: 'steer'; threadId?: string };
  caveat?: string;
}

const { CONTINUE_LABELS, continueAffordance, continueCaveat, continuePath, continueState, interjectPath } =
  await importWeb<{
    CONTINUE_LABELS: Record<'interject' | 'continue', string>;
    continueAffordance: (task: any) => Affordance | null;
    continueCaveat: (task: any) => string | undefined;
    continuePath: (taskId: string) => string;
    continueState: (task: any) => 'interject' | 'continue' | null;
    interjectPath: (botId: string) => string;
  }>('lib/continue');

/** 「继续交代」旁边那句话（`continueCaveat()` 的唯一输出），断言里只写这一份。 */
const CONTINUE_NOTE = '只有轮次上限停住的任务能接着跑。';

/** 一行工单：只给判定读的五个字段，其余留空（`continueAffordance` 只读这五个）。 */
function row(status: string, extra: Record<string, unknown> = {}): any {
  return { id: 't1', status, toBotId: 'bot-x', taskConversationId: 'conv-1', failureReason: '', ...extra };
}

test('running → 插话：文案、目标、请求体三者同源', () => {
  const task = row('running');
  assert.equal(continueState(task), 'interject');
  assert.deepEqual(continueAffordance(task), {
    action: 'interject',
    label: '插话',
    method: 'POST',
    path: '/api/bots/bot-x/messages',
    body: { mode: 'steer', threadId: 'conv-1' },
  });
  // 文案只有一份：按钮上那句就是 `CONTINUE_LABELS` 里那句。
  assert.equal(continueAffordance(task)?.label, CONTINUE_LABELS.interject);
  // 路由也只有一份：判定给的目标就是 `interjectPath()`。
  assert.equal(continueAffordance(task)?.path, interjectPath('bot-x'));
});

test('failed + turn_limit → 继续交代，打 /api/tasks/:id/continue，且不带 body', () => {
  const task = row('failed', { failureReason: 'turn_limit' });
  assert.equal(continueState(task), 'continue');
  assert.deepEqual(continueAffordance(task), {
    action: 'continue',
    label: '继续交代',
    method: 'POST',
    path: '/api/tasks/t1/continue',
    // 撞轮次上限是后端真能续的那一种：这里不是免责说明，只是一句正向口径（D190）。
    caveat: CONTINUE_NOTE,
  });
  assert.equal(continueAffordance(task)?.path, continuePath('t1'));
  assert.equal(continueAffordance(task)?.label, CONTINUE_LABELS.continue);
  assert.equal(continueCaveat(task), CONTINUE_NOTE);
});

test('completed → null（D190 改了 R-05 的口径：后端没有「给已结束的工单再收一句话」的入口）', () => {
  // 原来这里断言 `'continue'`（配一句「后端只认 turn_limit」的免责说明）。收窄后不摆必被拒的按钮：
  // 要「再交代一句」得等 07-web-ux §3.3 的 `continueId` / D133 那条路由，另一单。
  const task = row('completed');
  assert.equal(continueState(task), null);
  assert.equal(continueAffordance(task), null);
  assert.equal(continueCaveat(task), undefined);
});

test('cancelled → null：按钮、文案、目标都不给', () => {
  assert.equal(continueState(row('cancelled')), null);
  assert.equal(continueAffordance(row('cancelled')), null);
});

test('queued / timeout → null：插话没有可投的会话，续跑那条 CAS 只认 failed', () => {
  // queued：工单会话要等 `open` 才建，且这一行要改的是派单本身。
  // timeout：墙钟到点的结算，与 cancelled 同类；后端的续跑 CAS 只认 `from:'failed'`。
  for (const status of ['queued', 'timeout']) {
    assert.equal(continueState(row(status)), null, `${status} 不该有手势`);
    assert.equal(continueAffordance(row(status)), null, `${status} 不该有入口`);
  }
});

test('failed 的其它失败原因 → null（D190 新增：只有 turn_limit 是正控）', () => {
  // 后端 `continueTask()` 的抢占是 `applyWorkStatus({from:'failed', to:'running'})`
  // （`src/runtime/work.ts:542`），非 turn_limit 一律回 400「不是轮次上限停住的」；`WorkCard.tsx` 的
  // D146 按钮也早就要求 `failureReason === 'turn_limit'`。所以这些组合连按钮都不该出现。
  for (const reason of ['provider_error', 'unknown', '', undefined, 'turn_limit ']) {
    const task = row('failed', { failureReason: reason });
    const label = `failed + ${JSON.stringify(reason)}`;
    assert.equal(continueState(task), null, `${label} 不该有手势`);
    assert.equal(continueAffordance(task), null, `${label} 不该有入口`);
    assert.equal(continueCaveat(task), undefined, `${label} 不该有口径说明`);
  }
});

test('突变对照：把 running 判成 continue 必须被抓住', () => {
  // 真实突变（改 `continueState()` 的 `case 'running'` → `'continue'`）会让上面第一条挂掉。
  // 这里把「同一句断言对突变体」跑一遍，证明它确实抓得住，而不是碰巧通过。
  const mutant = (status: string) => (status === 'running' ? 'continue' : continueState(row(status)));
  assert.equal(mutant('running'), 'continue');
  assert.throws(() => assert.equal(mutant('running'), 'interject'), /Expected values to be strictly equal/);
});

test('突变对照：把 turn_limit 判定去掉（凡是 failed 都 continue），上面那条反控必须红', () => {
  // 真实突变（`case 'failed': return 'continue';`）会让「failed 的其它失败原因」那条挂掉。
  // 同一个断言对突变体跑一遍：它给 'continue'，而期望是 null —— 必须抛。
  const mutant = (task: any) => (task.status === 'failed' ? 'continue' : continueState(task));
  const other = row('failed', { failureReason: 'provider_error' });
  assert.equal(mutant(other), 'continue');
  assert.throws(() => assert.equal(mutant(other), null), /Expected values to be strictly equal/);
  // 真身对同一行是 null：突变体不是「碰巧也对」。
  assert.equal(continueState(other), null);
});

test('api.ts 的 continueTask 复用同一份路由，不另写一套字符串', () => {
  const source = readWebSource('lib/api/client');
  assert.match(source, /continuePath\(/);
  // 路由字面量只许出现在 `lib/continue.ts`；api.ts 里再抄一遍就会命中这一条。
  assert.equal(source.includes('/api/tasks/${encodeURIComponent('), false);
});
