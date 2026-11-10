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

/** `RunFailureReason` 里表示撞上工具轮次上限的那一个。 */
export const TURN_LIMIT_REASON = 'turn_limit';

/** 回执正文第一行：这一轮停在工具结果上，模型没有写成文本（规格 §2）。 */
export const TURN_LIMIT_NO_TEXT = '（这一轮没有写成文本，停在工具结果上）';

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
