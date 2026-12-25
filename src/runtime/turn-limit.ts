/**
 * 「撞工具轮次上限」这一支的判定与文案（Phase 1 turn-limit，D146）。
 *
 * 判定**只看底座给的字段**，不数 `pi.generation` 条数：
 * - `settled.reason === 'turn_limit'` —— pi-durable 1.5.0 的 `RunFailureReason`
 *   （`node_modules/@earendil-works/pi-durable/dist/harness/live.d.ts:93`）；
 * - 分子来自 `settled.detail`：`"1 turn"` / `"3 turns"`（同文件 `:104`）；
 * - 分母是会话的 `pi.agent.maxTurns`（`harness/types.d.ts:423` 的 `AgentState.maxTurns`）。
 *
 * 为什么不用 `pi.generation` 条数：条数不是 `pi.live.run.turns`（一轮工具才 +1，实现在 `turns >= maxTurns`），
 * 相等会把别的停法误标成可继续，少一条又会漏掉真上限。误开「继续」比漏看更贵（规格 §1）。
 *
 * 三句文案（撞上限 / 真超时 / 真未知）各自只有一处：撞上限的在 `markSettled` 与回执标题里用这里的函数，
 * 超时与未知失败保持 `work.ts` 现有的兜底字符串，一个字不改（D136 只属于 `bash` / `remote_bash`）。
 */
import { FAILURE_REASONS, PROVIDER_ERROR_REASON, TURN_LIMIT_REASON } from '../contracts/work.js';

/** `RunFailureReason` 里表示撞上工具轮次上限的那一个。**字面量在 `contracts/work.ts`**（D263 的共享 allowlist）。 */
export { TURN_LIMIT_REASON };

/** `RunFailureReason` 里表示供应商/模型这一轮出错（它的 `detail` 就是错误原文，见 `generation.js:334`）。 */
export const MODEL_ERROR_REASON = 'model_error';

/**
 * `tasks.failure_reason` 的取值（D146）：只有这三类，另加空串（已完成 / 超时 / 取消）。
 *
 * 从 `contracts/work.ts` 的 `FAILURE_REASONS` 派生（D263）：那是列约束的唯一来源，这里不再手写第二份四值。
 */
export type FailureReason = (typeof FAILURE_REASONS)[number];

/** 供应商限流 / 配额 / 配置错归类到这里：可读；额度 / 凭据恢复后可在同一任务会话里重试（D263）。 */
export { PROVIDER_ERROR_REASON };

/** 结算了一个失败但底座与正文都给不出真因。 */
export const UNKNOWN_REASON = 'unknown';

/** `tasks.error` 里保留的供应商原文上限：够看清「哪个配额用完了」，又不把卡片撞成一面墙。 */
export const FAILURE_TEXT_LIMIT = 300;

/** 回执正文第一行：这一轮停在工具结果上，模型没有写成文本（规格 §2）。 */
export const TURN_LIMIT_NO_TEXT = '（这一轮没有写成文本，停在工具结果上）';

/** 空收尾自动续一次后仍无正文与工具调用时的失败文案。 */
export const EMPTY_FINAL_ERROR = '模型没有给出最终答复';

/** `settled.detail` → 轮数。`"1 turn"` → 1，`"3 turns"` → 3；解析不出来 → `undefined`。 */
export function parseTurnLimitTurns(detail: string | undefined): number | undefined {
  const match = /^\s*(\d+)\s+turns?\s*$/i.exec(detail ?? '');
  if (!match) return undefined;
  const turns = Number(match[1]);
  return Number.isFinite(turns) && turns > 0 ? turns : undefined;
}

export interface TurnLimitCopy {
  /** `tasks.error`：徽标悬停的那句完整原因。 */
  error: string;
  /** `tasks.progress`：卡片上的一行进展。 */
  progress: string;
  /** 回执标题的后半段：`[任务 #<id> 未完成：已达轮次上限] <title>`。 */
  header: string;
}

/**
 * 撞上限的两句（`error` / `progress`）+ 回执标题。
 *
 * 分子可以大于分母（底座是 `turns >= maxTurns`），所以照实写 `3/2` 而不是截断成 `2/2`。
 * 分子解析不出来时只写分母（规格 §1）。
 */
/**
 * 撞上限的两句（`error` / `progress`）+ 回执标题。
 *
 * 分子可以大于分母（底座是 `turns >= maxTurns`），所以照实写 `3/2` 而不是截断成 `2/2`。
 * 分子解析不出来时只写分母（规格 §1）。
 */
export function turnLimitCopy(turns: number | undefined, maxTurns: number | undefined): TurnLimitCopy {
  const ratio =
    turns !== undefined && maxTurns !== undefined
      ? `${turns}/${maxTurns}`
      : maxTurns !== undefined
        ? `上限 ${maxTurns} 轮`
        : turns !== undefined
          ? `${turns} 轮`
          : undefined;
  const suffix = ratio === undefined ? '' : `（${ratio}）`;
  return {
    error: `已达工具轮次上限${suffix}。上下文还在，可以继续，不要重派。`,
    progress: `已达轮次上限${suffix}`,
    header: '未完成：已达轮次上限',
  };
}

/** 把供应商原文截到 `FAILURE_TEXT_LIMIT`，折叠空白（错误文本里常有换行）。 */
export function truncateFailureText(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= FAILURE_TEXT_LIMIT ? clean : `${clean.slice(0, FAILURE_TEXT_LIMIT)}…`;
}

export const PROVIDER_ERROR_PREFIX = '模型服务出错：';
export const PROVIDER_ERROR_EMPTY = '模型服务出错（供应商没有给出原因）';

/**
 * `failure_reason` → 两句文案（D146）。空串 / 不认识的取值返回 `undefined`，调用方保留原有兑底。
 *
 * 优先级：`turn_limit` → 供应商原文（前缀「模型服务出错：」）→ `unknown`（兑底「运行未产出结果」）。
 * 用户看到的不再是一律「运行未产出结果」：配额用尽 / 限流 / 配置错都把供应商原句露出来。
 */
export function failureCopy(input: {
  failureReason?: string;
  turns?: number;
  maxTurns?: number;
  errorText?: string;
}): { error: string; progress: string; header?: string } | undefined {
  if (input.failureReason === TURN_LIMIT_REASON) return turnLimitCopy(input.turns, input.maxTurns);
  if (input.failureReason === PROVIDER_ERROR_REASON) {
    const text = (input.errorText ?? '').trim();
    return {
      error: text ? `${PROVIDER_ERROR_PREFIX}${truncateFailureText(text)}` : PROVIDER_ERROR_EMPTY,
      progress: '模型服务出错',
    };
  }
  return undefined;
}
