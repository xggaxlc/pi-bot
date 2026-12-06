/**
 * 分档（D217）的**纯函数**部分：哪些红算门禁、哪些红只记趋势。
 *
 * 为什么单独一个文件：判退出码的规则要是只活在 `prompt-eval.ts` 里，就只能靠真模型跑一轮才验得出来
 * （贵、慢、还可能被网关抖一下）。剥出来之后 `test/prompt-eval-gate.test.ts` 用假结果直接断言：
 * observational 全红 → 退出码 0，任一条 blocking 红 → 退出码 1。真模型那一轮验证的是「这档用例本身绿不绿」，
 * 不再兼职验规则。
 *
 * 规则一句话：**退出码只看 `blocking`**。`observational` 红是趋势，不是门禁（档位定义见 `test/fixtures/prompt-eval/cases.ts`）。
 */
import type { PromptEvalGate } from '../test/fixtures/prompt-eval/cases.js';

/** 档位顺序固定：打印与落盘都按这个顺序，两次跑的结果文件可以直接 diff。 */
export const PROMPT_EVAL_TIERS: PromptEvalGate[] = ['blocking', 'observational'];

/** 判退出码只需要两样东西，所以这里不依赖 `CaseResult`（那还带着 attempts / reply 一大坨）。 */
export interface TieredVerdict {
  id: number;
  gate: PromptEvalGate;
  verdict: 'pass' | 'fail';
}

export interface TierTally {
  gate: PromptEvalGate;
  total: number;
  passed: number;
  /** 红了的条目号（升序）：打印和结果文件里的 summary 都用它，省得再翻 cases[]。 */
  failed: number[];
}

/** 按档汇总。没跑到的档也会出现（`total: 0`），这样 `--gate-only` 的结果文件里也有一行 observational 的 0。 */
export function tallyByTier(results: TieredVerdict[]): TierTally[] {
  return PROMPT_EVAL_TIERS.map((gate) => {
    const rows = results.filter((result) => result.gate === gate);
    const failed = rows
      .filter((result) => result.verdict === 'fail')
      .map((result) => result.id)
      .sort((left, right) => left - right);
    return { gate, total: rows.length, passed: rows.length - failed.length, failed };
  });
}

/**
 * 退出码：`1` = blocking 档有红（提示词 / 工具描述真被改坏了），`0` = 其它一切。
 *
 * 「一条 blocking 都没跑」也返回 `0`：那时没有门禁可判（典型是 `--only 1` 只看趋势），
 * 硬给非 0 会让「只跑一条观测用例」变得不可用。调用方要在汇总里把这件事说明白（`printSummary` 会打）。
 */
export function gateExitCode(results: TieredVerdict[]): 0 | 1 {
  const blocking = tallyByTier(results).find((tally) => tally.gate === 'blocking');
  return blocking !== undefined && blocking.failed.length > 0 ? 1 : 0;
}
