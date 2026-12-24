/**
 * A3：`session/update` 未消费变体的留痕（纯逻辑，不碰 manager 状态）。
 *
 * **新增能力，不是从 `manager/prompt.ts` 搬出来的代码**：以前 listener 的 `if / else if` 链没有 `else`，
 * plan / current_mode_update / available_commands_update 这些变体被静默丢弃，出了怪问题什么都查不到。
 * 判定与投递仍在 `manager/prompt.ts` 的 listener 里，这里只负责「按变体去重 + 留痕 + 摘要」。
 */
import { createLogger } from '../../log.js';
import { redactBase64InString, sanitizeRawOutputValue } from './output-sanitize.js';

/** 与 `manager/shared.ts` 同一个 logger scope；这里直接取，避免 `acp/` 反向依赖它的子目录 `acp/manager/`。 */
const log = createLogger('acp-manager');

/**
 * SDK `SessionUpdate` 联合的**完整**镜像（`@agentclientprotocol/sdk` v1 **unstable** bindings，21 种）。
 * 这**不是**「本层不消费的清单」：已消费的 agent_message_chunk / tool_call / usage_update 也在里面，
 * 只是永远走不到 `noteUnconsumedSessionUpdate`。集合只用来定日志级别：
 * 在清单里 = 「v1 已知但本产品还没渲染」（info），不在 = 「不在 v1 联合里」（warn）。
 *
 * 诚实边界：SDK 的 zod 联合在进站校验时就把不在清单里的变体拒了（-32602，见
 * `test/acp-unconsumed-update.test.ts` 最后一例），所以 unknown 分支现实中只在「SDK 升级后这里没跟上」
 * 时才会亮 —— 它守的是**本清单与 SDK 的漂移**，不是「完全未知的新变体」。协议升级时在这里补新类型。
 */
const KNOWN_SESSION_UPDATE_VARIANTS = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
  'plan_removed',
  'available_commands_update',
  'current_mode_update',
  'config_option_update',
  'session_info_update',
  'usage_update',
  'notice',
  'compaction_update',
  'compaction_summary_chunk',
  'prompt_suggestions_update',
  'cursor_update',
  'subagent_update',
  'session_message',
  'session_message_chunk',
]);

const UNCONSUMED_SUMMARY_MAX_CHARS = 400;

/** 按变体统计的未消费更新（一个轮次一份）。 */
export type UnconsumedUpdateTally = Map<string, { kind: 'known' | 'unknown'; count: number }>;

/** 本层不消费的 `session/update` 变体分类：在 v1 清单里 = known，不在 = unknown（可能是协议漂移）。 */
export function classifySessionUpdateVariant(variant: string): 'known' | 'unknown' {
  return KNOWN_SESSION_UPDATE_VARIANTS.has(variant) ? 'known' : 'unknown';
}

/** 未消费变体的摘要：先递归脱敏（图片 data / base64 折叠），再截断，避免把整段原始负载写进日志。 */
export function summarizeUnconsumedUpdate(update: unknown): string {
  let text: string;
  try {
    const sanitized = sanitizeRawOutputValue(update);
    text = JSON.stringify(sanitized.value) ?? String(sanitized.value);
  } catch {
    text = String(update);
  }
  const redacted = redactBase64InString(text);
  return redacted.length > UNCONSUMED_SUMMARY_MAX_CHARS
    ? `${redacted.slice(0, UNCONSUMED_SUMMARY_MAX_CHARS)}…(共 ${redacted.length} 字符)`
    : redacted;
}

/**
 * A3：记一笔未消费的 `session/update` 变体。每种变体只详打一次日志、只投递一次 notice，其余只计数。
 * 返回 true = 本轮第一次见到该变体（测试靠它断言去重）。
 */
export function noteUnconsumedSessionUpdate(
  tally: UnconsumedUpdateTally,
  agentId: string,
  update: unknown,
  emit: (notice: { type: 'notice'; variant: string; kind: 'known' | 'unknown'; summary: string }) => void,
): boolean {
  const rawVariant = (update as { sessionUpdate?: unknown } | null | undefined)?.sessionUpdate;
  const variant = typeof rawVariant === 'string' && rawVariant ? rawVariant : '(missing sessionUpdate)';
  const seen = tally.get(variant);
  if (seen) {
    seen.count += 1;
    return false;
  }
  const kind = classifySessionUpdateVariant(variant);
  tally.set(variant, { kind, count: 1 });
  const summary = summarizeUnconsumedUpdate(update);
  if (kind === 'known') {
    log.info(
      `ACP agent "${agentId}" sent an unconsumed session/update variant "${variant}" (known v1 type, not rendered yet): ${summary}`,
    );
  } else {
    log.warn(
      `ACP agent "${agentId}" sent an unknown session/update variant "${variant}" (not in the v1 session/update list): ${summary}`,
    );
  }
  emit({ type: 'notice', variant, kind, summary });
  return true;
}
