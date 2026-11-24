/**
 * H1 `delivery-ids`：送达账本用的 requestId 前缀 + 确认函数（`src/runtime/work-ids.ts`、
 * `src/runtime/delivery-confirm.ts`）。
 *
 * 方案：`docs/archive/refactor/c1g-h-i-plan.md` §2.3；规格：`docs/archive/refactor/01-spec-workitems-ledger.md` §3.1 / §6 的 C1-h
 * 第 1–3 条。**纯函数**：没有临时目录、没有 sqlite、没有假时钟之外的注入——`now` 是参数，读它的次数就是把
 * 「不该读时钟」变成一条可执行的断言。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | `(workId, kind, bucket)` 同一输入两次 | 两次完全相同（幂等键不许漂） |
 * | 2 | 同 workId、不同 bucket / round / 动作 | 互不相同；`report-batch` 的 openedAt 变一位就换 key |
 * | 3 | 各前缀 | 两两不同、互不为前缀；同一 workId 的四条回执 id 也互不相同 |
 * | 4 | `isReceiptRetryRequest` | 原 id / round id 为假；`:re` 为真；`:re` 之上不许再来一层 |
 * | 5 | 记录不存在 | 用**原 id** 再交（不是 `:re`） |
 * | 6 | `queued` | 只观察：不提交、不盖章（停止还会撤） |
 * | 7 | `done`（进了转录） | 盖章，时间是参数里的 `now`（不是真时钟） |
 * | 8 | `placed`（已进转录、父 Bot 还在答） | 盖章：撤不回来（`abort()` 返回 `already_placed`） |
 * | 9 | `unanswered` 但有 `entry` | 盖章：底座撤的只是 queued，已 placed 的 input 保留 entry |
 * | 10 | `unanswered` 且无 `entry`（被撤 / write stale） | 换一次 `:re` |
 * | 11 | `:re` 也死了 | `exhausted`：不再换 key（不许 `:re2`） |
 * | 12 | write 的两种终态 | `done` 盖章、`unanswered` 走 `:re`（卡片 / note 没有 placed 态） |
 * | 13 | 同一输入调两次 | 深比较相同；换 `now` 只改 `deliveredAt` |
 * | 13b | 同一条回执的副本（`copies`，队列恢复重投的那条） | 任何一条进转录就算送达（放弃过的行也一样）；任何一条还排队就只观察；副本都死了才回到原规则（#502） |
 * | 13c | `receipt-copy:` 副本 id | 与回执 id 同源（`receipt-copy:<workId>:<token>`）；解析回 workId；既不是 `:re` 也不是回执 id |
 * | 14 | 源码 | 不读时钟、不连库、不碰 harness / `platform.ts`，只 import `work-ids` |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const { confirmReceipt } = await import('../src/runtime/delivery-confirm.js');
type ReceiptRecord = import('../src/runtime/delivery-confirm.js').ReceiptRecord;
const {
  isReceiptCopyRequest,
  isReceiptRetryRequest,
  receiptCopyRequestId,
  receiptCopyWorkIdOf,
  receiptRetryRequestId,
  reportBatchRequestId,
  reportCancelRequestId,
  reportCopyRequestId,
  reportExhaustedRequestId,
  reportRequestId,
} = await import('../src/runtime/work-ids.js');

const T0 = 1_700_000_000_000;
const CID = '42';
const WORK = 'tmw9dbs0sf91';

/** 一条进了转录的 `input`。 */
const placed: ReceiptRecord = { type: 'input', status: 'placed', entry: 101 };
/** 父 Bot 答过的那条。 */
const done: ReceiptRecord = { type: 'input', status: 'done', entry: 101 };
/** 被放在时间线里之后父 Bot 被停掉：`unanswered`，但 entry 还在。 */
const answeredThenAborted: ReceiptRecord = { type: 'input', status: 'unanswered', reason: 'aborted', entry: 101 };
/** 还在 inbox 里排队。 */
const queued: ReceiptRecord = { type: 'input', status: 'queued' };
/** 排队时被停止撤掉：`unanswered` + `aborted`，从来没有 entry。 */
const withdrawn: ReceiptRecord = { type: 'input', status: 'unanswered', reason: 'aborted' };

test('1. 同一 (workId, kind, bucket) 两次调用完全相同', () => {
  assert.equal(reportRequestId(WORK), reportRequestId(WORK));
  assert.equal(reportRequestId(WORK, 2), reportRequestId(WORK, 2));
  assert.equal(reportCancelRequestId(WORK), reportCancelRequestId(WORK));
  assert.equal(reportExhaustedRequestId(WORK), reportExhaustedRequestId(WORK));
  assert.equal(reportBatchRequestId(CID, T0), reportBatchRequestId(CID, T0));
  assert.equal(reportCopyRequestId(WORK), reportCopyRequestId(WORK));
  assert.equal(receiptRetryRequestId(reportRequestId(WORK)), receiptRetryRequestId(reportRequestId(WORK)));
  assert.equal(reportBatchRequestId(CID, T0), `report-batch:${CID}:${T0}`, '批 id 的桶就是 openedAt，不是随机数');
});

test('2. 不同 bucket / round / 动作换 key', () => {
  assert.notEqual(reportBatchRequestId(CID, T0), reportBatchRequestId(CID, T0 + 1));
  assert.notEqual(reportBatchRequestId(CID, T0), reportBatchRequestId('43', T0));
  assert.notEqual(reportRequestId(WORK), reportRequestId(WORK, 1));
  assert.notEqual(reportRequestId(WORK, 1), reportRequestId(WORK, 2));
  assert.notEqual(reportCopyRequestId(WORK), reportCopyRequestId(WORK, 1));
  assert.notEqual(receiptRetryRequestId(reportBatchRequestId(CID, T0)), reportBatchRequestId(CID, T0));
});

test('3. 前缀互不冲突：同一 workId 的四条回执 id 两两不同', () => {
  const ids = [
    reportRequestId(WORK),
    reportCopyRequestId(WORK),
    reportCancelRequestId(WORK),
    reportExhaustedRequestId(WORK),
    reportBatchRequestId(CID, T0),
  ];
  assert.equal(new Set(ids).size, ids.length, `撞 id 就是两条回执共用一条记录：${ids.join(' / ')}`);
  // 前缀之间也不许互为前缀：否则 `startsWith` 判定（`isHandoffRequest` 那种）会误伤。
  const prefixes = [
    'assign:',
    'report:',
    'report-copy:',
    'report-cancel:',
    'report-batch:',
    'report-exhausted:',
    'receipt-copy:',
  ];
  for (const a of prefixes) {
    for (const b of prefixes) {
      if (a === b) continue;
      assert.equal(b.startsWith(a), false, `${b} 以 ${a} 开头`);
    }
  }
});

test('4. isReceiptRetryRequest：只认一次 `:re`', () => {
  assert.equal(isReceiptRetryRequest(reportRequestId(WORK)), false);
  assert.equal(isReceiptRetryRequest(reportRequestId(WORK, 1)), false, 'round 不是 `:re`');
  assert.equal(isReceiptRetryRequest(receiptRetryRequestId(reportRequestId(WORK))), true);
  assert.equal(isReceiptRetryRequest(receiptRetryRequestId(reportBatchRequestId(CID, T0))), true);
  assert.equal(receiptRetryRequestId(receiptRetryRequestId(reportRequestId(WORK))), `${reportRequestId(WORK)}:re:re`);
  // 上面那个字符串永远不该被用：判定层见到 `:re` 就放弃，不会产出 `:re:re`。
});

test('5. 没有记录：用原 id 再交一次', () => {
  const requestId = reportRequestId(WORK);
  assert.deepEqual(confirmReceipt({ requestId, record: undefined, now: T0 }), { action: 'submit', requestId });
  assert.deepEqual(confirmReceipt({ requestId, record: undefined, now: T0 + 1 }), { action: 'submit', requestId });
});

test('6. queued：只观察，不提交也不盖章', () => {
  assert.deepEqual(confirmReceipt({ requestId: reportRequestId(WORK), record: queued, now: T0 }), {
    action: 'observe',
  });
});

test('7. done：盖章，时间取参数', () => {
  for (const now of [T0, T0 + 59_000]) {
    assert.deepEqual(confirmReceipt({ requestId: reportRequestId(WORK), record: done, now }), {
      action: 'stamp',
      deliveredAt: now,
    });
  }
});

test('8. placed：撤不回来，算送达', () => {
  assert.deepEqual(confirmReceipt({ requestId: reportRequestId(WORK), record: placed, now: T0 }), {
    action: 'stamp',
    deliveredAt: T0,
  });
});

test('9. unanswered 但有 entry：也盖章（底座只撤 queued）', () => {
  assert.deepEqual(confirmReceipt({ requestId: reportRequestId(WORK), record: answeredThenAborted, now: T0 }), {
    action: 'stamp',
    deliveredAt: T0,
  });
});

test('10. unanswered 且无 entry：换一次 `:re`', () => {
  const requestId = reportRequestId(WORK);
  assert.deepEqual(confirmReceipt({ requestId, record: withdrawn, now: T0 }), {
    action: 'retry',
    requestId: `${requestId}:re`,
  });
  // 批 id 与取消 note 一样走这条：换 key 的形状不随来源变。
  const batch = reportBatchRequestId(CID, T0);
  assert.deepEqual(confirmReceipt({ requestId: batch, record: withdrawn, now: T0 }), {
    action: 'retry',
    requestId: `${batch}:re`,
  });
});

test('11. `:re` 也死了：放弃，不再换 key', () => {
  const retried = receiptRetryRequestId(reportRequestId(WORK));
  assert.deepEqual(confirmReceipt({ requestId: retried, record: withdrawn, now: T0 }), { action: 'exhausted' });
  // 死因是 stale / model_error 也一样：死就是死，判定不看 reason。
  assert.deepEqual(
    confirmReceipt({ requestId: retried, record: { type: 'input', status: 'unanswered', reason: 'model_error' }, now: T0 }),
    { action: 'exhausted' },
  );
});

test('12. write：done 盖章、unanswered 走 `:re`（没有 placed 态）', () => {
  const requestId = reportCancelRequestId(WORK);
  assert.deepEqual(confirmReceipt({ requestId, record: { type: 'write', status: 'done', entry: 7 }, now: T0 }), {
    action: 'stamp',
    deliveredAt: T0,
  });
  assert.deepEqual(confirmReceipt({ requestId, record: { type: 'write', status: 'queued' }, now: T0 }), {
    action: 'observe',
  });
  assert.deepEqual(
    confirmReceipt({ requestId, record: { type: 'write', status: 'unanswered', reason: 'stale' }, now: T0 }),
    { action: 'retry', requestId: `${requestId}:re` },
  );
});

test('13. 同一输入调两次结果相同；换 now 只动 deliveredAt', () => {
  const input = { requestId: reportRequestId(WORK), record: answeredThenAborted, now: T0 } as const;
  assert.deepEqual(confirmReceipt(input), confirmReceipt(input));
  const later = confirmReceipt({ ...input, now: T0 + 60_000 });
  assert.deepEqual(later, { action: 'stamp', deliveredAt: T0 + 60_000 });
  // 非盖章的动作与 now 无关：巡检早一秒晚一秒都不会改变「还要不要再交」的判断。
  for (const record of [undefined, queued, withdrawn]) {
    assert.deepEqual(
      confirmReceipt({ requestId: reportRequestId(WORK), record, now: T0 }),
      confirmReceipt({ requestId: reportRequestId(WORK), record, now: T0 + 3_600_000 }),
    );
  }
});

test('13b. 副本：任何一条进转录就算送达；任何一条还排队就只观察（#502）', () => {
  const requestId = reportRequestId(WORK);
  const copyQueued: ReceiptRecord = { type: 'input', status: 'queued' };
  const copyPlaced: ReceiptRecord = { type: 'input', status: 'placed', entry: 202 };
  // 原 id 被停止撤掉（死），副本还在队列里：这不是「死」而是「还没轮到」，不许换 `:re`、更不许放弃。
  assert.deepEqual(confirmReceipt({ requestId, record: withdrawn, copies: [copyQueued], now: T0 }), {
    action: 'observe',
  });
  // 副本进了转录：用户已经看见了，盖章。
  assert.deepEqual(confirmReceipt({ requestId, record: withdrawn, copies: [undefined, copyPlaced], now: T0 }), {
    action: 'stamp',
    deliveredAt: T0,
  });
  // 副本死了、原 id 也死了：回到原规则（换一次 `:re`）。
  assert.deepEqual(confirmReceipt({ requestId, record: withdrawn, copies: [withdrawn], now: T0 }), {
    action: 'retry',
    requestId: `${requestId}:re`,
  });
  // 副本甚至不存在（提交前崩了）：原 id 幂等重交，不换 key。
  assert.deepEqual(confirmReceipt({ requestId, record: undefined, copies: [undefined], now: T0 }), {
    action: 'submit',
    requestId,
  });
  // `:re` 也死了、副本也死了：放弃。
  const retried = receiptRetryRequestId(requestId);
  assert.deepEqual(confirmReceipt({ requestId: retried, record: withdrawn, copies: [withdrawn], now: T0 }), {
    action: 'exhausted',
  });
  // 没有副本时与单记录完全同值（#499 的四条规则一个字不改）。
  for (const record of [undefined, queued, placed, withdrawn] as const) {
    assert.deepEqual(
      confirmReceipt({ requestId, record, copies: [], now: T0 }),
      confirmReceipt({ requestId, record, now: T0 }),
    );
  }
});

test('13c. `receipt-copy:` 副本 id：与回执同源，解析回 workId，不是 `:re`', () => {
  const copy = receiptCopyRequestId(WORK, '12');
  assert.equal(copy, `receipt-copy:${WORK}:12`);
  assert.equal(receiptCopyWorkIdOf(copy), WORK);
  assert.equal(isReceiptCopyRequest(copy), true);
  assert.equal(isReceiptCopyRequest(reportRequestId(WORK)), false);
  assert.equal(receiptCopyWorkIdOf(reportRequestId(WORK)), undefined);
  assert.equal(isReceiptRetryRequest(copy), false, '副本不是 `:re`，不会被当最后一次机会');
  // 每一次撤回都是一个新的 submission id ⇒ 副本 id 不会互相吃掉（D42）。
  assert.notEqual(receiptCopyRequestId(WORK, '12'), receiptCopyRequestId(WORK, '13'));
});

test('14. 源码：不读时钟、不连库、不碰 harness / platform.ts', () => {
  // 只扫代码，不扫注释：注释里本来就要解释「为什么不能连 harness」。
  const code = (path: string): string =>
    fs
      .readFileSync(new URL(path, import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
  const source = code('../src/runtime/delivery-confirm.ts');
  for (const banned of ['Date.now', 'performance.now', 'new Date(', 'node:sqlite', 'platform', 'harness', 'setTimeout']) {
    assert.equal(source.includes(banned), false, `delivery-confirm.ts 不该出现 ${banned}`);
  }
  const imports = [...source.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1]);
  assert.deepEqual(imports, ['./work-ids.js'], '确认函数只依赖 request id 的前缀层');
  // 前缀层本身也不许读时钟 / 连库：它是一堆模板串，M1 起就是这个约定（D42 的 id 不许漂）。
  const ids = code('../src/runtime/work-ids.ts');
  for (const banned of ['Date.now', 'performance.now', 'node:sqlite']) {
    assert.equal(ids.includes(banned), false, `work-ids.ts 不该出现 ${banned}`);
  }
});
