/**
 * 「插话 / 继续交代 / 重试」的判定（R-05，07-web 的 W-i 第一段；D190 收窄，D259 放宽成两种原因）。
 *
 * 这一层零 DOM：卡片（R-06）只消费 `continueAffordance()`，所以判定、文案、路由全在这里钉死。
 *
 * **口径（D259）**：`failed` 的入口只发给可续跑的失败原因（`src/contracts/work.ts` 的
 * `isResumableFailureReason`，即 `turn_limit` / `provider_error`）：前者叫「继续交代」(`'continue'`)，
 * 后者叫「重试」(`'retry'`)。同一路由、同一个任务会话；`unknown` / 空串仍然 `null`。
 * `completed` 从 R-05 原来的 `'continue'` 改成 `null`——后端没有「给已经结束的工单再收一句话」的入口
 * （07-web-ux §3.3 的 `continueId` / D133 是另一单），UI 不能给一个后端必拒的按钮。
 *
 * **突变对照**：断言写的是字面量（`'interject'` / `'continue'` / `'retry'` / `null`），不是 `!== null`
 * 这种两边都过的写法。把 `continueState()` 里 `failed` 那支的 allowlist 去掉（凡是 `failed` 都给
 * `'continue'`）→「failed 的其它失败原因」那条必红；把 `provider_error` 也映射成 `'continue'` →
 * 「provider_error → 重试」那条必红；还原必绿（PR 里附两次实际输出）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';

interface Affordance {
  action: 'interject' | 'continue' | 'retry';
  label: string;
  method: 'POST';
  path: string;
  body?: { mode: 'steer'; threadId?: string };
  caveat?: string;
}

const { CONTINUE_LABELS, continueAffordance, continueCaveat, continuePath, continueState, interjectPath } =
  await importWeb<{
    CONTINUE_LABELS: Record<'interject' | 'continue' | 'retry', string>;
    continueAffordance: (task: any) => Affordance | null;
    continueCaveat: (task: any) => string | undefined;
    continuePath: (taskId: string) => string;
    continueState: (task: any) => 'interject' | 'continue' | 'retry' | null;
    interjectPath: (botId: string) => string;
  }>('lib/continue');

/** `turn_limit` 的「继续交代」旁边那句话（`continueCaveat()` 的一支），断言里只写这一份。 */
const CONTINUE_NOTE = '从原任务会话接着跑，不是重派。';
/** `provider_error` 的「重试」旁边那句话：能再接上，但额度 / 鉴权没恢复的话会再失败一次。 */
const RETRY_NOTE = '会从原任务会话接着跑；额度或鉴权还没恢复时会再失败一次。';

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
  // 同一路由的两种动作不能串文案：turn_limit 不许说成「重试」（D259）。
  assert.notEqual(continueState(task), 'retry');
});

test('failed + provider_error → 重试：同一路由、同一会话、无 body（D259 新增的那一半）', () => {
  const task = row('failed', { failureReason: 'provider_error' });
  assert.equal(continueState(task), 'retry', 'provider_error 是可续跑集合里的第二个，不再回 null');
  assert.deepEqual(continueAffordance(task), {
    action: 'retry',
    label: '重试',
    method: 'POST',
    // 同一路由：不新开 `/retry`，也不会重派（继续 D140 不做的是自动重试，不是用户点的这个）。
    path: '/api/tasks/t1/continue',
    // 能再接上，但额度 / 鉴权没恢复的话还得再失败一次：这句话比 turn_limit 那句多一层前提。
    caveat: RETRY_NOTE,
  });
  assert.equal(continueAffordance(task)?.path, continuePath('t1'));
  assert.equal(continueAffordance(task)?.label, CONTINUE_LABELS.retry);
  assert.equal(CONTINUE_LABELS.retry, '重试');
  assert.equal(continueCaveat(task), RETRY_NOTE);
  // 无 body：那条路由不收指令，重试也不另带一个 `{ retry: true }` 之类的开关。
  assert.equal('body' in (continueAffordance(task) as object), false, 'retry 没有 body');
  // 两种可续跑原因不能共用一个动作：动作不同才会渲染出不同按钮与不同 pending 文案。
  assert.notEqual(continueState(row('failed', { failureReason: 'turn_limit' })), continueState(task));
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

test('failed 的其它失败原因 → null（D259：只有可续跑集合里的两种是正控）', () => {
  // 后端 `continueTask()` 的抢占是 `applyWorkStatus({from:'failed', to:'running'})`，它的 CAS 是
  // `failure_reason IN (可续跑集合)`；集合外的值一律回 400「不是可继续的失败」。所以这些组合连按钮都不该出现。
  // 尾随空格的两个是「unjring 不 trim」的哨兵：把 allowlist 写成 `startsWith` / `includes` 一类的模糊判断，
  // 或者把 `'provider_error '` 当成正值，都会在这里红。
  for (const reason of ['unknown', '', undefined, 'turn_limit ', 'provider_error ']) {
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

test('突变对照：把 allowlist 拿掉（凡是 failed 都 continue），unknown 那条反控必须红', () => {
  // 真实突变（`case 'failed': return 'continue';`，或 allowlist 恒 true）会让「failed 的其它失败原因」那条挂掉。
  // 同一个断言对突变体跑一遍：它给 'continue'，而期望是 null —— 必须抛。
  const mutant = (task: any) => (task.status === 'failed' ? 'continue' : continueState(task));
  const other = row('failed', { failureReason: 'unknown' });
  assert.equal(mutant(other), 'continue');
  assert.throws(() => assert.equal(mutant(other), null), /Expected values to be strictly equal/);
  // 真身对同一行是 null：突变体不是「碰巧也对」。
  assert.equal(continueState(other), null);
});

test('突变对照：provider_error 必须是 retry，不是 continue（否则文案会说成「继续交代」）', () => {
  // D259 把 provider_error 放进 allowlist 时最容易顺手的错法：让它跟 turn_limit 一起返回 `'continue'`。
  // 那样按钮会写「继续交代」、pending 写「继续中…」、caveat 讲「从工具结果接着跑」——全是错的。
  const provider = row('failed', { failureReason: 'provider_error' });
  assert.equal(continueState(provider), 'retry');
  const mutant = (task: any) => (task.status === 'failed' ? 'continue' : continueState(task));
  assert.equal(mutant(provider), 'continue');
  assert.throws(() => assert.equal(mutant(provider), 'retry'), /Expected values to be strictly equal/);
  // 文案也跟着动作走：真身给 RETRY_NOTE，合并成一个动作的突变体给的是 CONTINUE_NOTE。
  assert.equal(continueCaveat(provider), RETRY_NOTE);
  assert.notEqual(continueCaveat(provider), CONTINUE_NOTE);
});

test('api.ts 的 continueTask 复用同一份路由，不另写一套字符串', () => {
  const source = readWebSource('lib/api/client');
  assert.match(source, /continuePath\(/);
  // 路由字面量只许出现在 `lib/continue.ts`；api.ts 里再抄一遍就会命中这一条。
  assert.equal(source.includes('/api/tasks/${encodeURIComponent('), false);
});
