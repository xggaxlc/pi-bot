/**
 * `sessionProviderError` 的**轮次边界**（PR #543 评审 P1-2，D263）。
 *
 * 事故形状（不设边界时的真实现场）：
 * 1. 第 0 轮撞供应商限流 → 会话里留下一条 `pi.assistant`（`stopReason: 'error'`，`errorMessage` 是 429 原文）；
 * 2. 用户点「重试」→ 第 1 轮是 `type:'continue'`，**不写 user 消息**，所以光看消息分不出轮次；
 * 3. 第 1 轮因别的原因（不是 `model_error`、不是 `turn_limit`）结算 → `settleCarryOf` 回退来读会话，
 *    倒序扫全史的旧实现会把第 0 轮那条 429 翻出来，把第 1 轮误判成 `provider_error`，还把上一条错误展示给用户。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 无边界（旧行为）| 捞出第 0 轮的原文：证明夹具里真的有一条「旧错误」可被误领 |
 * | 2 | `after` = 第 0 轮最后一条 entry | `''`：第 1 轮不再认领上一轮的错误 |
 * | 3 | `after` 落在第 0 轮内部（错误之后还有条目）| 仍然取得到本周轮的错误（边界不过切） |
 * | 4 | 本轮自己也有错误（比下界新）| 取本轮那条，不取更旧的 |
 * | 5 | 没有 `after`（读不到下界）：更后面已有非 `error` 的助手消息 | `''`：倒序遇第一条非 error 助手即停 |
 * | 6 | 同上，但本轮没有新助手消息 | 仍取得到错误（第二道闸不误杀） |
 * | 7 | 分页 | 跨页也按 id 递减，边界在第二页才命中也不漏 |
 * | 8 | `readSessionProviderError` 包装层 | `after` 透传（包装层是生产调用点） |
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

const { readSessionProviderError, sessionProviderError } = await import('../src/runtime/session-probe.js');
type EntryId = import('@earendil-works/pi-durable').EntryId;
type EntryRecord = import('@earendil-works/pi-durable').EntryRecord;
type ReadEntries = import('../src/runtime/session-probe.js').ReadEntries;

const ctx = BACKGROUND_CONTEXT;
/** entry id 是底座的品牌数字；测试里按它的真实形状（单调递增的数）造。 */
const eid = (value: number): EntryId => value as unknown as EntryId;

const user = (id: number, text: string): EntryRecord =>
  ({ id: eid(id), conversationId: 1, kind: 'app.chat', model: [{ role: 'user', content: text }] }) as unknown as EntryRecord;

const assistant = (id: number, stopReason: string, text = ''): EntryRecord =>
  ({
    id: eid(id),
    conversationId: 1,
    kind: 'pi.assistant',
    // `errorMessage` 只有 error 那支有；别的 stopReason 带上它也没用（判据只看 stopReason）。
    model: [{ role: 'assistant', content: text, stopReason, ...(stopReason === 'error' ? { errorMessage: text } : {}) }],
  }) as unknown as EntryRecord;

const toolResult = (id: number): EntryRecord =>
  ({ id: eid(id), conversationId: 1, kind: 'pi.tool', model: [{ role: 'tool', content: '{}' }] }) as unknown as EntryRecord;

/**
 * 一个按 `order: 'descending'` 分页的假读者：每页 `pageSize` 条，`next` 是下一页的游标（已回显的那条之后）。
 * 与底座同形，所以「跨页」这条用例测的是真分页路径，不是一个数组切片。
 */
function readerOf(entries: readonly EntryRecord[], pageSize = 2): ReadEntries {
  const descending = [...entries].sort((a, b) => b.id - a.id);
  return async (query, cursor) => {
    assert.equal(query.order, 'descending', '本函数的判据建立在倒序扫描上');
    const from = typeof cursor === 'number' ? cursor : 0;
    const items = descending.slice(from, from + pageSize);
    const nextIndex = from + pageSize;
    return { items, ...(nextIndex < descending.length ? { next: nextIndex as never } : {}) };
  };
}

test('1. 无边界（旧行为）：捞出第 0 轮留在会话里的 429 原文', async () => {
  const read = readerOf([user(1, '把这一轮做完'), assistant(2, 'error', '1308 已达到 5 小时的使用上限')]);
  assert.equal(await sessionProviderError(read), '1308 已达到 5 小时的使用上限');
});

test('2. after = 第 1 轮起点：第 1 轮不再认领上一轮的错误', async () => {
  const entries = [
    user(1, '把这一轮做完'),
    assistant(2, 'error', '1308 已达到 5 小时的使用上限'),
    // 第 1 轮（type:'continue'）自己什么 assistant 都没写出来就结算了：会话最新一条仍是第 0 轮的错误。
    assistant(3, 'aborted'),
  ];
  assert.equal(await sessionProviderError(readerOf(entries), eid(3)), '', '第 1 轮的边界是 3：比它旧的一律不看');
  assert.equal(await sessionProviderError(readerOf(entries), eid(2)), '', '边界就是那条错误本身：也不看');
});

test('3. 边界落在错误之前：本轮自己的错误仍取得到（不过切）', async () => {
  const entries = [user(1, '开始'), assistant(2, 'error', '第 0 轮：quota')];
  const read = readerOf(entries);
  assert.equal(await sessionProviderError(read, eid(1)), '第 0 轮：quota', '边界是 user：错误在它之后，属于本轮');
  assert.equal(await sessionProviderError(read, eid(2)), '', '边界是错误本身：它属于上一轮');
});

test('4. 本轮自己也有错误：取本轮那条，不取更旧的', async () => {
  const entries = [assistant(2, 'error', '第 0 轮：quota'), user(10, '第二轮'), assistant(11, 'error', '第 1 轮：鉴权失败')];
  assert.equal(await sessionProviderError(readerOf(entries), eid(10)), '第 1 轮：鉴权失败');
});

test('4. 本轮自己也有错误：取本轮那条，不取更旧的', async () => {
  const entries = [assistant(2, 'error', '第 0 轮：quota'), user(10, '第二轮'), assistant(11, 'error', '第 1 轮：鉴权失败')];
  assert.equal(await sessionProviderError(readerOf(entries), eid(10)), '第 1 轮：鉴权失败');
});

test('5. 没有下界时：倒序遇到第一条非 error 助手就停（第二道闸）', async () => {
  const entries = [
    assistant(2, 'error', '第 0 轮：quota'),
    user(10, '第二轮'),
    // 第 1 轮跑了一步工具 —— 说明会话已经越过第 0 轮，那条 429 不是这一轮的原因。
    assistant(11, 'toolUse', '我先把文件读一下'),
    toolResult(12),
    assistant(13, 'aborted'),
  ];
  assert.equal(await sessionProviderError(readerOf(entries)), '', 'after 读不到时也不能把上一轮的错误认成本轮');
});

test('6. 第二道闸不误杀：本轮没有更新的助手消息时仍取到错误', async () => {
  const entries = [user(1, '开始'), assistant(2, 'toolUse'), toolResult(3), assistant(4, 'error', '429 原文')];
  assert.equal(await sessionProviderError(readerOf(entries)), '429 原文');
});

test('7. 分页：边界落在第二页也照样命中（先倒序，再逐条比）', async () => {
  const entries = [assistant(2, 'error', '旧：quota'), toolResult(4), assistant(5, 'error', '本轮：rate limit')];
  const read = readerOf(entries, 1);
  assert.equal(await sessionProviderError(read, eid(4)), '本轮：rate limit', '每页一条、跳页后仍在本轮内');
  assert.equal(await sessionProviderError(read, eid(5)), '', '边界是那条错误本身：一条都不看');
  // 错误在第二页：要真的翻页才能找到（证明边界不影响逐页继续扫）。
  const crossPage = readerOf([assistant(2, 'error', '本轮：rate limit'), toolResult(4)], 1);
  assert.equal(await sessionProviderError(crossPage, eid(1)), '本轮：rate limit', '第一页是工具结果，第二页才是错误');
});

test('8. readSessionProviderError：after 透传到 Conversation.entries', async () => {
  const entries = [assistant(2, 'error', '旧：quota'), user(3, '下一轮')];
  const seen: Array<{ order?: string }> = [];
  const conversation = {
    entries: async (query: { order?: string }, _limit: number, cursor: unknown) => {
      seen.push(query);
      return await readerOf(entries)(query as never, cursor as never);
    },
  };
  const conversationById = async () => conversation as never;
  assert.equal(await readSessionProviderError(conversationById, 'c-1', ctx, eid(2)), '', '边界设在错误上：不认领');
  assert.equal(await readSessionProviderError(conversationById, 'c-1', ctx, eid(1)), '旧：quota', '边界在错误之前：仍取到');
  assert.ok(seen.length >= 2, '两次都真的读了会话');
  // 会话读不到时仍是 `''`（不让一个附加信息把命名失败变成故障）。
  assert.equal(await readSessionProviderError(async () => undefined, 'c-2', ctx, eid(1)), '');
});
