/**
 * 分档（D217）的确定性断言：`npm run prompt:eval` 的退出码**只看 blocking 档**。
 *
 * 为什么这一截必须在 `npm test` 里：真模型那一轮（`docs/ops/prompt-eval.md`）贵、慢、还会被网关抖一下，
 * 验不起「observational 红了、退出码仍是 0」这种规则；而这条规则恰恰是分档的全部意义——观测档 6 条全红
 * （`deepseek-v4.1-flash` 用 `bash cat` 读文件）的时候，门禁必须还是绿的。所以规则剥成纯函数
 * （`scripts/prompt-eval-gate.ts`），这里用假结果直接断言。
 *
 * 两截各管一件事：真模型那一轮管「这 7 条 blocking 用例本身绿不绿」，这一截管「红了算不算数」。
 *
 * 分档表本身也在这里锁着：改它等于改门禁范围，应当是 PR 里显眼的一行，而不是顺手加一条用例时漏写档位。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { gateExitCode, tallyByTier } from '../scripts/prompt-eval-gate.js';
import type { TieredVerdict } from '../scripts/prompt-eval-gate.js';
import { PROMPT_EVAL_CASES, PROMPT_EVAL_TOOL_CASES } from './fixtures/prompt-eval/cases.js';

const ALL_CASES = [...PROMPT_EVAL_CASES, ...PROMPT_EVAL_TOOL_CASES];
const BLOCKING_IDS = [7, 8, 9, 10, 11, 12, 13, 14, 15];
const OBSERVATIONAL_IDS = [1, 2, 3, 4, 5, 6];

/** 假结果：不跑模型，只造 verdict。 */
const rows = (override: Record<number, 'pass' | 'fail'> = {}): TieredVerdict[] =>
  ALL_CASES.map((item) => ({ id: item.id, gate: item.gate, verdict: override[item.id] ?? 'pass' }));

test('分档表：夹具 1–6 是 observational，工具路径 7–15 是 blocking', () => {
  assert.deepEqual(
    ALL_CASES.filter((item) => item.gate === 'observational').map((item) => item.id),
    OBSERVATIONAL_IDS,
    '观测档应该只有夹具那 6 条（判据对模型读文件的习惯敏感）',
  );
  assert.deepEqual(
    ALL_CASES.filter((item) => item.gate === 'blocking').map((item) => item.id),
    BLOCKING_IDS,
    '门禁档应该是 9 条工具路径用例（判据只看工具名与工具自己的回显）',
  );
  for (const item of ALL_CASES) {
    assert.ok(
      item.gate === 'blocking' || item.gate === 'observational',
      `#${item.id} 的档位只有两种取值，拿到 ${String(item.gate)}`,
    );
  }
  assert.equal(new Set(ALL_CASES.map((item) => item.id)).size, ALL_CASES.length, '条目号不能重复（--only 按它选）');
});

test('observational 全红 + blocking 全绿：退出码 0，趋势计数照样看得见', () => {
  const allObservationalRed = rows({ 1: 'fail', 2: 'fail', 3: 'fail', 4: 'fail', 5: 'fail', 6: 'fail' });
  assert.equal(gateExitCode(allObservationalRed), 0, 'observational 红不能卡门禁（D217）');
  assert.deepEqual(tallyByTier(allObservationalRed), [
    { gate: 'blocking', total: 9, passed: 9, failed: [] },
    { gate: 'observational', total: 6, passed: 0, failed: OBSERVATIONAL_IDS },
  ]);
});

test('任一条 blocking 红：退出码 1 —— 逐条试一遍，一个都不许漏', () => {
  assert.equal(gateExitCode(rows()), 0, '全绿时退出码必须是 0');
  for (const id of BLOCKING_IDS) {
    const mutated = rows({ [id]: 'fail' });
    assert.equal(gateExitCode(mutated), 1, `#${id} 红了却没卡门禁：门禁档漏了一条，等于门禁不存在`);
    const tally = tallyByTier(mutated).find((tier) => tier.gate === 'blocking');
    assert.deepEqual(tally?.failed, [id], `#${id} 的红要出现在 blocking 的失败清单里（PR 回执要贴它）`);
  }
});

test('没跑 blocking 档（例如 --only 1,3 看趋势）：退出码 0，但汇总里必须看得出「没有门禁」', () => {
  const trendOnly: TieredVerdict[] = [
    { id: 1, gate: 'observational', verdict: 'pass' },
    { id: 3, gate: 'observational', verdict: 'fail' },
  ];
  assert.equal(gateExitCode(trendOnly), 0, '只跑观测档时没有门禁可判，不该因为观测档红而退出 1');
  const tally = tallyByTier(trendOnly);
  assert.equal(tally.find((tier) => tier.gate === 'blocking')?.total, 0, 'blocking 的 total 要是 0（打印据此提示）');
  assert.deepEqual(tally.find((tier) => tier.gate === 'observational')?.failed, [3]);
});
