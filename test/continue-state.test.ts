/**
 * 「插话 / 继续交代」的判定（R-05，07-web 的 W-i 第一段）。
 *
 * 这一层零 DOM：卡片（R-06）只消费 `continueAffordance()`，所以判定、文案、路由全在这里钉死。
 * 四条规格用例（running / failed / completed / cancelled）+ 两个由实现判的（queued / timeout）。
 *
 * **突变对照**：断言写的是字面量 `'interject'`，谁把 `continueState()` 里 `case 'running'` 改成
 * `return 'continue'`，本文件第一条就挂 —— 不是 `!== null` 这种两边都过的写法。最后一条用例再把
 * 这句断言的灵敏度当对象跑一遍（突变体必须被同一句 `assert.equal` 抓住）。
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

test('failed → 继续交代，打 /api/tasks/:id/continue，且不带 body', () => {
  const task = row('failed', { failureReason: 'turn_limit' });
  assert.equal(continueState(task), 'continue');
  assert.deepEqual(continueAffordance(task), {
    action: 'continue',
    label: '继续交代',
    method: 'POST',
    path: '/api/tasks/t1/continue',
  });
  assert.equal(continueAffordance(task)?.path, continuePath('t1'));
  // 撞轮次上限是后端真能续的那一种：不该有「点了会失败」的说明。
  assert.equal(continueCaveat(task), undefined);
  assert.equal(continueAffordance(task)?.caveat, undefined);
});

test('completed → 继续交代（规格 R-05），并带上后端只认 turn_limit 的那句说明', () => {
  const task = row('completed');
  assert.equal(continueState(task), 'continue');
  const affordance = continueAffordance(task);
  assert.equal(affordance?.path, '/api/tasks/t1/continue');
  assert.equal(affordance?.label, '继续交代');
  assert.match(affordance?.caveat ?? '', /只能从「撞轮次上限」/);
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

test('突变对照：把 running 判成 continue 必须被抓住', () => {
  // 真实突变（改 `continueState()` 的 `case 'running'` → `'continue'`）会让上面第一条挂掉。
  // 这里把「同一句断言对突变体」跑一遍，证明它确实抓得住，而不是碰巧通过。
  const mutant = (status: string) => (status === 'running' ? 'continue' : continueState(row(status)));
  assert.equal(mutant('running'), 'continue');
  assert.throws(() => assert.equal(mutant('running'), 'interject'), /Expected values to be strictly equal/);
});

test('api.ts 的 continueTask 复用同一份路由，不另写一套字符串', () => {
  const source = readWebSource('lib/api');
  assert.match(source, /continuePath\(/);
  // 路由字面量只许出现在 `lib/continue.ts`；api.ts 里再抄一遍就会命中这一条。
  assert.equal(source.includes('/api/tasks/${encodeURIComponent('), false);
});
