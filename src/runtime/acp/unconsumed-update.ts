/**
 * A3：`session/update` 未消费变体的留痕（纯逻辑，不碰 manager 状态）。
 *
 * **新增能力，不是从 `manager/prompt.ts` 搬出来的代码**：以前 listener 的 `if / else if` 链没有 `else`，
 * plan / current_mode_update / available_commands_update 这些变体被静默丢弃，出了怪问题什么都查不到。
 * 判定与投递仍在 `manager/prompt.ts` 的 listener 里，这里只负责「按变体去重 + 留痕 + 摘要」。
 */
import { createLogger } from '../../log.js';
import {
  REDACT_TRUNCATION_MARGIN_CHARS,
  formatImageBlockPlaceholder,
  redactSecretsInText,
  sliceRedactedHead,
} from './output-sanitize.js';

/** 与 `manager/shared.ts` 同一个 logger scope；这里直接取，避免 `acp/` 反向依赖它的子目录 `acp/manager/`。 */
const log = createLogger('acp-manager');

/**
 * SDK `SessionUpdate` 联合的**完整**镜像（`@agentclientprotocol/sdk` v1 **unstable** bindings，21 种）。
 * 这**不是**「本层不消费的清单」：已消费的 agent_message_chunk / agent_thought_chunk / tool_call / usage_update 也在里面；
 * 其中前两者的非 text `ContentBlock` 在 `manager/prompt.ts` 里单独走 `noteIgnoredChunkContent`，不误报为未消费变体。集合只用来定日志级别：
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
const PREVIEW_REDACT_WINDOW = UNCONSUMED_SUMMARY_MAX_CHARS + REDACT_TRUNCATION_MARGIN_CHARS;
const MAX_PREVIEW_DEPTH = 16;
const MAX_PREVIEW_NODES = 120;
const DATA_FIELD_KEYS = new Set(['data', 'dataBase64', 'imageBase64', 'base64']);
const PURE_BASE64_HEAD_RE = /^[A-Za-z0-9+/=\r\n_-]+$/;

interface PreviewState {
  nodes: number;
  out: string;
  truncated: boolean;
  seen: WeakSet<object>;
}

function cleanLogToken(raw: string, max = 120): string {
  // oxlint-disable-next-line eslint/no-control-regex -- 日志字段清洗控制字符防止日志注入
  const flat = redactSecretsInText(raw).replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  return flat.length > max ? sliceRedactedHead(flat, max) : flat;
}

function appendPreview(state: PreviewState, piece: string): void {
  if (state.out.length >= PREVIEW_REDACT_WINDOW) {
    state.truncated = true;
    return;
  }
  const room = PREVIEW_REDACT_WINDOW - state.out.length;
  if (piece.length <= room) {
    state.out += piece;
    return;
  }
  state.out += piece.slice(0, room);
  state.truncated = true;
}

function writeBoundedPreview(value: unknown, state: PreviewState, depth: number, key?: string): void {
  if (state.out.length >= PREVIEW_REDACT_WINDOW) {
    state.truncated = true;
    return;
  }
  if (typeof value === 'string') {
    if (key && DATA_FIELD_KEYS.has(key) && value.length >= 128 && PURE_BASE64_HEAD_RE.test(value.slice(0, 256))) {
      appendPreview(state, JSON.stringify(`[已省略 base64 数据 (${value.length} 字符)]`));
      return;
    }
    const slice = value.length > PREVIEW_REDACT_WINDOW ? value.slice(0, PREVIEW_REDACT_WINDOW) : value;
    if (slice.length < value.length) state.truncated = true;
    appendPreview(state, JSON.stringify(slice));
    return;
  }
  if (value === null || typeof value === 'boolean') {
    appendPreview(state, String(value));
    return;
  }
  if (typeof value === 'number') {
    appendPreview(state, Number.isFinite(value) ? String(value) : 'null');
    return;
  }
  if (value === undefined) {
    appendPreview(state, 'null');
    return;
  }
  if (typeof value !== 'object') {
    appendPreview(state, JSON.stringify(String(value)));
    return;
  }
  if (depth > MAX_PREVIEW_DEPTH) {
    appendPreview(state, JSON.stringify('[内容层级过深，已省略]'));
    return;
  }
  if (state.nodes >= MAX_PREVIEW_NODES) {
    state.truncated = true;
    appendPreview(state, JSON.stringify('[已省略]'));
    return;
  }
  if (state.seen.has(value)) {
    appendPreview(state, JSON.stringify('[循环引用]'));
    return;
  }
  state.nodes += 1;
  state.seen.add(value);
  try {
    if (Array.isArray(value)) {
      appendPreview(state, '[');
      for (let i = 0; i < value.length; i += 1) {
        if (state.out.length >= PREVIEW_REDACT_WINDOW || state.nodes >= MAX_PREVIEW_NODES) {
          state.truncated = true;
          break;
        }
        if (i > 0) appendPreview(state, ',');
        writeBoundedPreview(value[i], state, depth + 1);
      }
      appendPreview(state, ']');
      return;
    }
    const rec = value as Record<string, unknown>;
    if (rec.type === 'image') {
      appendPreview(state, JSON.stringify(formatImageBlockPlaceholder(rec.mimeType)));
      return;
    }
    appendPreview(state, '{');
    let first = true;
    for (const k in rec) {
      if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
      const v = rec[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (state.out.length >= PREVIEW_REDACT_WINDOW || state.nodes >= MAX_PREVIEW_NODES) {
        state.truncated = true;
        break;
      }
      if (!first) appendPreview(state, ',');
      first = false;
      appendPreview(state, `${JSON.stringify(k)}:`);
      writeBoundedPreview(v, state, depth + 1, k);
    }
    appendPreview(state, '}');
  } finally {
    state.seen.delete(value);
  }
}

/** 单轮 `UnconsumedUpdateTally` 的最大条目上限（防恶意 agent 制造无限变体名撑爆内存与日志）。 */
export const MAX_TALLY_ENTRIES = 64;

/** 按变体统计的未消费更新（一个轮次一份）。 */
export type UnconsumedUpdateTally = Map<string, { kind: 'known' | 'unknown'; count: number }>;

const tallyOverflowState = new WeakMap<UnconsumedUpdateTally, { count: number; warned: boolean }>();

/** 返回该轮 tally 超出 {@link MAX_TALLY_ENTRIES} 后被折叠计数的条目数。 */
export function getUnconsumedTallyOverflowCount(tally: UnconsumedUpdateTally): number {
  return tallyOverflowState.get(tally)?.count ?? 0;
}

function claimTallySlot(
  tally: UnconsumedUpdateTally,
  agentId: string,
  key: string,
  kind: 'known' | 'unknown',
): boolean {
  const seen = tally.get(key);
  if (seen) {
    seen.count += 1;
    return false;
  }
  if (tally.size >= MAX_TALLY_ENTRIES) {
    let state = tallyOverflowState.get(tally);
    if (!state) {
      state = { count: 0, warned: false };
      tallyOverflowState.set(tally, state);
    }
    state.count += 1;
    if (!state.warned) {
      state.warned = true;
      log.warn(
        `ACP agent "${cleanLogToken(agentId, 64)}" exceeded unconsumed update tally cap (${MAX_TALLY_ENTRIES}); suppressing further distinct entries this turn`,
      );
    }
    return false;
  }
  tally.set(key, { kind, count: 1 });
  return true;
}

/** 本层不消费的 `session/update` 变体分类：在 v1 清单里 = known，不在 = unknown（可能是协议漂移）。 */
export function classifySessionUpdateVariant(variant: string): 'known' | 'unknown' {
  return KNOWN_SESSION_UPDATE_VARIANTS.has(variant) ? 'known' : 'unknown';
}

/** 未消费变体的摘要：先有界预览（避免大对象深拷贝/全量 stringify 阻塞事件循环），再脱敏（密钥 + base64），最后截断。 */
export function summarizeUnconsumedUpdate(update: unknown): string {
  const state: PreviewState = { nodes: 0, out: '', truncated: false, seen: new WeakSet() };
  try {
    writeBoundedPreview(update, state, 0);
  } catch {
    try {
      const raw = String(update);
      state.out = raw.length > PREVIEW_REDACT_WINDOW ? raw.slice(0, PREVIEW_REDACT_WINDOW) : raw;
      if (raw.length > PREVIEW_REDACT_WINDOW) state.truncated = true;
    } catch {
      state.out = '[unstringifiable]';
    }
  }
  // oxlint-disable-next-line eslint/no-control-regex -- 日志摘要清洗控制字符防止伪造日志行
  const redacted = redactSecretsInText(state.out).replace(/[\u0000-\u001f\u007f\r\n]+/g, ' ');
  if (redacted.length > UNCONSUMED_SUMMARY_MAX_CHARS) {
    return `${sliceRedactedHead(redacted, UNCONSUMED_SUMMARY_MAX_CHARS)}…(共 ${redacted.length} 字符)`;
  }
  return state.truncated ? `${redacted}…(已截断)` : redacted;
}

/**
 * 已消费变体（`agent_message_chunk` / `agent_thought_chunk`）收到非 text `ContentBlock` 时的去重留痕：
 * 避免落入 `noteUnconsumedSessionUpdate` 误报为「未消费变体」。
 */
export function noteIgnoredChunkContent(
  tally: UnconsumedUpdateTally,
  agentId: string,
  variant: 'agent_message_chunk' | 'agent_thought_chunk',
  contentType: unknown,
): boolean {
  const safeType = cleanLogToken(typeof contentType === 'string' && contentType ? contentType : String(contentType), 64);
  const key = `chunk:${variant}:${safeType}`;
  if (!claimTallySlot(tally, agentId, key, 'known')) return false;
  log.info(
    `ACP agent "${cleanLogToken(agentId, 64)}" sent non-text content block "${safeType}" in "${variant}" (not rendered)`,
  );
  return true;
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
  const variant =
    typeof rawVariant === 'string' && rawVariant
      ? cleanLogToken(rawVariant, 120) || '(missing sessionUpdate)'
      : '(missing sessionUpdate)';
  const kind = classifySessionUpdateVariant(variant);
  if (!claimTallySlot(tally, agentId, variant, kind)) return false;
  const summary = summarizeUnconsumedUpdate(update);
  const safeAgent = cleanLogToken(agentId, 64);
  if (kind === 'known') {
    log.info(
      `ACP agent "${safeAgent}" sent an unconsumed session/update variant "${variant}" (known v1 type, not rendered yet): ${summary}`,
    );
  } else {
    log.warn(
      `ACP agent "${safeAgent}" sent an unknown session/update variant "${variant}" (not in the v1 session/update list): ${summary}`,
    );
  }
  emit({ type: 'notice', variant, kind, summary });
  return true;
}
