import path from 'node:path';
import {
  RequestError,
  type AuthMethod,
  type InitializeResponse,
  type LoadSessionRequest,
  type McpServer,
  type NewSessionRequest,
  type PermissionOption,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionConfigSelectGroup,
  type SessionConfigSelectOption,
} from '@agentclientprotocol/sdk/unstable';
import {
  resolveThinkingValue,
  type AcpAgentConfig,
  AcpAgentInfoView,
  AcpAuthMethodView,
  AcpOptionChoiceView,
  AcpPermissionMode,
  AcpUsageBucketView,
  AcpUsageGroupView,
  AcpUsageView,
} from '../../contracts/acp.js';
import { THINKING_LEVELS, type ModelRef, type ThinkingLevel } from '../../domain/types.js';
import { ACP_AUTH_REQUIRED_MESSAGE } from '../../domain/acp-config.js';
import { PIBOT_PLATFORM_MCP_SERVER_NAME } from '../acp-platform-bridge/types.js';
import type { AcpTurnTokenUsage } from './manager/types.js';

/** `fetch` used to be here: a URL fetch is an outbound request, not a read, so `read_only` must not allow it. */
const READ_ONLY_TOOL_KINDS = new Set(['read', 'search', 'think']);

export interface AcpTimeoutPartialProgress {
  sessionId: string;
  reason: 'idle' | 'wall_clock' | 'cancelled' | 'auth_required' | 'runtime';
  resumable: boolean;
  text: string;
  toolCalls: string[];
}

export class AcpClientError extends Error {
  readonly code: 'not_found' | 'disabled' | 'auth_required' | 'timeout' | 'cancelled' | 'runtime';
  readonly partial?: AcpTimeoutPartialProgress;

  constructor(
    code: AcpClientError['code'],
    message: string,
    options?: ErrorOptions & { partial?: AcpTimeoutPartialProgress },
  ) {
    super(message, options);
    this.name = 'AcpClientError';
    this.code = code;
    if (options?.partial) this.partial = options.partial;
  }
}

export type AcpPromptStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'usage'; used: number; size: number }
  | {
      type: 'tool_call';
      callId: string;
      title: string;
      name?: string;
      kind?: string;
      status?: string;
      rawInput?: unknown;
    }
  | {
      type: 'tool_call_update';
      callId: string;
      title?: string;
      name?: string;
      kind?: string;
      status?: string;
      rawInput?: unknown;
      output?: string;
      isError?: boolean;
    };

export interface ParsedConfigChoices {
  models: AcpOptionChoiceView[];
  thinkingLevels: AcpOptionChoiceView[];
  modelConfigId?: string;
  thinkingConfigId?: string;
  currentModel?: string;
  currentThinkingLevel?: string;
}

export { resolveThinkingValue };

export function isAuthRequiredError(error: unknown): boolean {
  if (error instanceof RequestError && error.code === -32000) return true;
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === -32000
  ) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /authentication required|auth_required|unauthenticated|not logged in|please sign in/i.test(
    msg,
  );
}

export function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function isAuthLikeText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('auth') ||
    lower.includes('login') ||
    lower.includes('unauthenticated') ||
    lower.includes('unauthorized') ||
    lower.includes('-32000')
  );
}

export function mapAuthMethods(raw?: AuthMethod[]): {
  views: AcpAuthMethodView[];
  terminalEnvByMethod: Record<string, Record<string, string>>;
} {
  if (!Array.isArray(raw)) return { views: [], terminalEnvByMethod: {} };
  const views: AcpAuthMethodView[] = [];
  const terminalEnvByMethod: Record<string, Record<string, string>> = {};
  for (const method of raw) {
    if (!method || typeof method !== 'object' || typeof method.id !== 'string') continue;
    const isTerminal = 'type' in method && method.type === 'terminal';
    views.push({
      id: method.id,
      name: typeof method.name === 'string' && method.name ? method.name : method.id,
      ...(typeof method.description === 'string' && method.description
        ? { description: method.description }
        : {}),
      type: isTerminal ? 'terminal' : 'agent',
      ...(isTerminal && Array.isArray(method.args) ? { args: [...method.args] } : {}),
    });
    if (isTerminal && method.env && typeof method.env === 'object') {
      terminalEnvByMethod[method.id] = { ...method.env };
    }
  }
  return { views, terminalEnvByMethod };
}

function extractChoiceDescription(item: {
  description?: unknown;
  _meta?: unknown;
}): string | undefined {
  if (typeof item.description === 'string' && item.description.trim()) {
    return item.description.trim();
  }
  const meta =
    item._meta && typeof item._meta === 'object' && !Array.isArray(item._meta)
      ? (item._meta as Record<string, unknown>)
      : undefined;
  if (typeof meta?.credits === 'string' && meta.credits.trim()) {
    return meta.credits.trim();
  }
  return undefined;
}

function flattenSelectOptions(
  options: Array<SessionConfigSelectOption> | Array<SessionConfigSelectGroup>,
): AcpOptionChoiceView[] {
  const out: AcpOptionChoiceView[] = [];
  for (const item of options) {
    if (!item || typeof item !== 'object') continue;
    if ('options' in item && Array.isArray(item.options)) {
      for (const child of item.options) {
        if (child && typeof child.value === 'string') {
          const description = extractChoiceDescription(child);
          out.push({
            id: child.value,
            name: child.name || child.value,
            ...(description ? { description } : {}),
          });
        }
      }
    } else if ('value' in item && typeof item.value === 'string') {
      const description = extractChoiceDescription(item);
      out.push({
        id: item.value,
        name: item.name || item.value,
        ...(description ? { description } : {}),
      });
    }
  }
  return out;
}

export function parseConfigOptions(configOptions?: Array<SessionConfigOption> | null): ParsedConfigChoices {
  const result: ParsedConfigChoices = { models: [], thinkingLevels: [] };
  if (!Array.isArray(configOptions)) return result;

  for (const opt of configOptions) {
    if (!opt || typeof opt !== 'object' || opt.type !== 'select') continue;
    const idLower = opt.id.toLowerCase();
    const cat = typeof opt.category === 'string' ? opt.category.toLowerCase() : '';
    const choices = flattenSelectOptions(opt.options);
    const currentValue =
      typeof opt.currentValue === 'string' && opt.currentValue ? opt.currentValue : undefined;
    if (cat === 'model' || (!result.modelConfigId && idLower.includes('model'))) {
      result.modelConfigId = opt.id;
      result.models = choices;
      result.currentModel = currentValue;
    } else if (
      cat === 'thought_level' ||
      (!result.thinkingConfigId && /thought|think|effort/.test(idLower))
    ) {
      result.thinkingConfigId = opt.id;
      result.thinkingLevels = choices;
      result.currentThinkingLevel = currentValue;
    }
  }
  return result;
}

function pickPermissionOptionByKinds(
  options: readonly PermissionOption[],
  kinds: readonly string[],
): PermissionOption | undefined {
  for (const kind of kinds) {
    const hit = options.find((opt) => opt.kind === kind);
    if (hit) return hit;
  }
  return undefined;
}

export function selectAllowPermissionOutcome(
  options: readonly PermissionOption[],
  preferAlways = false,
): RequestPermissionResponse {
  const kinds = preferAlways ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always'];
  const chosen = pickPermissionOptionByKinds(options, kinds);
  if (chosen) return { outcome: { outcome: 'selected', optionId: chosen.optionId } };
  return { outcome: { outcome: 'cancelled' } };
}

export function selectRejectPermissionOutcome(
  options: readonly PermissionOption[],
): RequestPermissionResponse {
  const rejected = pickPermissionOptionByKinds(options, ['reject_once', 'reject_always']);
  if (rejected) return { outcome: { outcome: 'selected', optionId: rejected.optionId } };
  return { outcome: { outcome: 'cancelled' } };
}

export function selectPermissionOutcome(
  mode: AcpPermissionMode,
  toolKind: string | null | undefined,
  options: PermissionOption[],
): RequestPermissionResponse {
  if (mode === 'auto_allow') {
    return selectAllowPermissionOutcome(options, false);
  }

  if (mode === 'read_only') {
    const isReadOnly = typeof toolKind === 'string' && READ_ONLY_TOOL_KINDS.has(toolKind);
    return isReadOnly
      ? selectAllowPermissionOutcome(options, false)
      : selectRejectPermissionOutcome(options);
  }

  // `deny_all`, and interactive modes (`ask` / `follow_policy`) without an attached interactive handler fail closed.
  return selectRejectPermissionOutcome(options);
}

function resolveWindowOrder(win?: string): number {
  const lower = (win || '').trim().toLowerCase();
  if (lower === '5h' || lower === '5_hour') return 0;
  if (lower === 'weekly' || lower === 'week' || lower === '7d') return 1;
  return 2;
}

export function supportsAcpUsageCli(
  config: Pick<AcpAgentConfig, 'command'>,
  agentInfo?: AcpAgentInfoView,
): boolean {
  const cmdBase = path
    .basename(config.command.trim())
    .replace(/\.(exe|cmd|bat)$/i, '')
    .toLowerCase();
  if (cmdBase === 'agy') return true;
  const infoText = `${agentInfo?.name ?? ''} ${agentInfo?.title ?? ''}`;
  return /antigravity/i.test(infoText);
}

export function buildUsageCommandArgs(agentArgs: readonly string[]): string[] {
  const filtered: string[] = [];
  for (let i = 0; i < agentArgs.length; i += 1) {
    const arg = agentArgs[i]!;
    if (i === 0 && arg === 'acp') continue;
    if (arg === '--stdio' || arg === '--worker' || arg === '--process-per-session') continue;
    filtered.push(arg);
  }
  return [...filtered, '--print', '/usage', '--output-format', 'json'];
}

export function tryParseUsageObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line || !line.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // continue scanning
      }
    }
  }
  return undefined;
}

export function parseAcpUsageJson(
  agentId: string,
  stdout: string,
  checkedAt: number,
): AcpUsageView {
  const root = tryParseUsageObject(stdout);
  if (!root) {
    throw new AcpClientError('runtime', '无法解析 CLI 额度输出（非有效 JSON）');
  }
  if (typeof root.status === 'string' && root.status !== 'SUCCESS') {
    const errText =
      typeof root.error === 'string' && root.error.trim()
        ? root.error.trim()
        : typeof root.response === 'string' && root.response.trim()
          ? root.response.trim()
          : `状态 ${root.status}`;
    if (isAuthLikeText(errText)) {
      throw new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE);
    }
    throw new AcpClientError('runtime', `查询额度失败：${errText}`);
  }
  const cmd = root.command && typeof root.command === 'object' ? (root.command as Record<string, unknown>) : undefined;
  const data = cmd?.data && typeof cmd.data === 'object' ? (cmd.data as Record<string, unknown>) : undefined;
  if (!data || !Array.isArray(data.groups)) {
    throw new AcpClientError('runtime', 'CLI 输出缺少订阅额度数据');
  }

  const groups: AcpUsageGroupView[] = [];
  for (const rawGroup of data.groups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue;
    const g = rawGroup as Record<string, unknown>;
    const groupName = typeof g.name === 'string' && g.name.trim() ? g.name.trim() : '默认配额';
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const indexedBuckets: Array<{ order: number; bucket: AcpUsageBucketView }> = [];

    for (let idx = 0; idx < rawBuckets.length; idx += 1) {
      const rawBucket = rawBuckets[idx];
      if (!rawBucket || typeof rawBucket !== 'object') continue;
      const b = rawBucket as Record<string, unknown>;
      const rawFraction =
        typeof b.remaining_fraction === 'number'
          ? b.remaining_fraction
          : typeof b.remainingFraction === 'number'
            ? b.remainingFraction
            : NaN;
      if (!Number.isFinite(rawFraction)) continue;
      const clamped = Math.min(1, Math.max(0, rawFraction));
      const win = typeof b.window === 'string' && b.window.trim() ? b.window.trim() : undefined;
      const resetTime =
        typeof b.reset_time === 'string' && b.reset_time.trim()
          ? b.reset_time.trim()
          : typeof b.resetTime === 'string' && b.resetTime.trim()
            ? b.resetTime.trim()
            : undefined;
      indexedBuckets.push({
        order: idx,
        bucket: {
          id: typeof b.id === 'string' && b.id.trim() ? b.id.trim() : `${groupName}-${idx}`,
          name: typeof b.name === 'string' && b.name.trim() ? b.name.trim() : win ?? `bucket-${idx}`,
          ...(typeof b.description === 'string' && b.description.trim()
            ? { description: b.description.trim() }
            : {}),
          ...(win ? { window: win } : {}),
          remainingFraction: clamped,
          ...(resetTime ? { resetTime } : {}),
        },
      });
    }

    indexedBuckets.sort((a, b) => {
      const diff = resolveWindowOrder(a.bucket.window) - resolveWindowOrder(b.bucket.window);
      return diff !== 0 ? diff : a.order - b.order;
    });

    groups.push({
      name: groupName,
      ...(typeof g.description === 'string' && g.description.trim()
        ? { description: g.description.trim() }
        : {}),
      buckets: indexedBuckets.map((entry) => entry.bucket),
    });
  }

  return {
    agentId,
    ...(typeof data.description === 'string' && data.description.trim()
      ? { description: data.description.trim() }
      : {}),
    groups,
    checkedAt,
  };
}

export function extractAcpToolMetaName(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const rec = meta as Record<string, unknown>;
  for (const key of ['codebuddy.ai/toolName', 'toolName']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  const cc = asPlainObject(rec.claudeCode);
  if (typeof cc?.toolName === 'string' && cc.toolName.trim()) {
    return cc.toolName.trim();
  }
  return undefined;
}

/** Resolve display model ref and valid thinking level for an ACP bot using probe status fallback. */
export function resolveAcpBotModelAndThinking(
  bot: { acpAgentId?: string; acpModel?: string; acpThinkingLevel?: string },
  acpStatus?: { defaultModel?: string; initialModel?: string; defaultThinkingLevel?: string },
): { model: ModelRef; thinkingLevel?: ThinkingLevel } {
  const agentId = bot.acpAgentId?.trim() || 'default';
  const modelId =
    bot.acpModel?.trim() || acpStatus?.defaultModel?.trim() || acpStatus?.initialModel?.trim() || 'default';
  const rawThinking = (bot.acpThinkingLevel?.trim() || acpStatus?.defaultThinkingLevel?.trim() || '').toLowerCase();
  const thinkingLevel = (THINKING_LEVELS as readonly string[]).includes(rawThinking)
    ? (rawThinking as ThinkingLevel)
    : undefined;
  return {
    model: { provider: `acp:${agentId}`, modelId },
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

function nonNegTokenInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * 从 ACP `usage_update` 的 `_meta.usage` 提取本轮 LLM 调用的 token 用量（如 CodeBuddy Code CLI 不在
 * `PromptResponse` 上返回 `usage`，而是每次模型响应通过 `usage_update._meta.usage` 逐次上报）。
 */
export function extractAcpUsageUpdateTokenUsage(update: {
  _meta?: unknown;
}): { messageId?: string; usage: AcpTurnTokenUsage } | undefined {
  const meta = asPlainObject(update._meta);
  if (!meta) return undefined;
  const raw = asPlainObject(meta.usage);
  if (!raw) return undefined;

  const hasTokenField = [
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
    'inputTokens',
    'outputTokens',
  ].some((key) => typeof raw[key] === 'number' && Number.isFinite(raw[key]));
  if (!hasTokenField) return undefined;

  const promptDetails = asPlainObject(raw.prompt_tokens_details);
  const completionDetails = asPlainObject(raw.completion_tokens_details);

  const cachedRead =
    nonNegTokenInt(raw.cache_read_input_tokens) ||
    nonNegTokenInt(raw.prompt_cache_hit_tokens) ||
    nonNegTokenInt(promptDetails?.cached_tokens) ||
    nonNegTokenInt(raw.cachedReadTokens ?? raw.cachedInputTokens);
  const cachedWrite =
    nonNegTokenInt(raw.cache_creation_input_tokens) ||
    nonNegTokenInt(raw.prompt_cache_write_tokens) ||
    nonNegTokenInt(raw.cachedWriteTokens ?? raw.cacheWriteInputTokens);

  const rawPrompt = nonNegTokenInt(raw.prompt_tokens ?? raw.inputTokens);
  const rawMiss =
    typeof raw.prompt_cache_miss_tokens === 'number' &&
    Number.isFinite(raw.prompt_cache_miss_tokens) &&
    raw.prompt_cache_miss_tokens >= 0
      ? Math.round(raw.prompt_cache_miss_tokens)
      : undefined;

  const inputTokens =
    rawMiss !== undefined && rawMiss + cachedRead === rawPrompt
      ? rawMiss
      : raw.prompt_tokens !== undefined
        ? Math.max(0, rawPrompt - cachedRead - cachedWrite)
        : nonNegTokenInt(raw.inputTokens);

  const outputTokens = nonNegTokenInt(raw.completion_tokens ?? raw.outputTokens);
  const thought =
    nonNegTokenInt(raw.completion_thinking_tokens) ||
    nonNegTokenInt(completionDetails?.reasoning_tokens) ||
    nonNegTokenInt(raw.thoughtTokens ?? raw.reasoningOutputTokens);
  const reportedTotal = nonNegTokenInt(raw.total_tokens ?? raw.totalTokens);
  const totalTokens = Math.max(
    reportedTotal,
    inputTokens + outputTokens + cachedRead + cachedWrite,
  );

  const rawMessageId = meta['codebuddy.ai/messageId'];
  const messageId =
    typeof rawMessageId === 'string' && rawMessageId.trim() ? rawMessageId.trim() : undefined;

  return {
    ...(messageId ? { messageId } : {}),
    usage: {
      inputTokens,
      outputTokens,
      cachedReadTokens: cachedRead,
      cachedWriteTokens: cachedWrite,
      ...(thought > 0 ? { thoughtTokens: thought } : {}),
      totalTokens,
    },
  };
}

function formatImageBlockPlaceholder(mimeType: unknown): string {
  const mime = typeof mimeType === 'string' && mimeType.trim() ? mimeType.trim() : '';
  return `[图片${mime ? ` (${mime})` : ''}]`;
}

function extractContentBlocksSummary(blocks: unknown[]): string | undefined {
  if (blocks.length === 0) return undefined;
  const parts: string[] = [];
  for (const item of blocks) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const rec = item as { type?: unknown; text?: unknown; mimeType?: unknown };
    if (rec.type === 'text' && typeof rec.text === 'string') {
      if (rec.text) parts.push(rec.text);
    } else if (rec.type === 'image') {
      parts.push(formatImageBlockPlaceholder(rec.mimeType));
    } else {
      return undefined;
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

export function extractToolUpdateOutput(update: {
  rawOutput?: unknown;
  content?: unknown;
  status?: unknown;
  rawInput?: unknown;
}): string | undefined {
  // 参数流式分片阶段（尚未执行完成）：部分 CLI（如 CodeBuddy）会在 `content` 放半截 JSON 参数，不能当工具输出。
  if (
    update.rawOutput === undefined &&
    update.status === undefined &&
    update.rawInput !== undefined
  ) {
    return undefined;
  }
  const parts: string[] = [];
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (!item || typeof item !== 'object') continue;
      const typed = item as {
        type?: unknown;
        path?: unknown;
        content?: { type?: unknown; text?: unknown; mimeType?: unknown };
      };
      if (
        typed.type === 'content' &&
        typed.content &&
        typeof typed.content.text === 'string' &&
        typed.content.text
      ) {
        parts.push(typed.content.text);
      } else if (typed.type === 'content' && typed.content?.type === 'image') {
        parts.push(formatImageBlockPlaceholder(typed.content.mimeType));
      } else if (typed.type === 'diff' && typeof typed.path === 'string' && typed.path) {
        parts.push(`修改文件: ${typed.path}`);
      }
    }
  }
  if (parts.length > 0) return parts.join('\n');
  if (typeof update.rawOutput === 'string') return update.rawOutput;
  if (update.rawOutput !== undefined && update.rawOutput !== null) {
    if (Array.isArray(update.rawOutput)) {
      const summary = extractContentBlocksSummary(update.rawOutput);
      if (summary !== undefined) return summary;
    } else if (typeof update.rawOutput === 'object') {
      const rec = update.rawOutput as { type?: unknown; text?: unknown; mimeType?: unknown; content?: unknown };
      if (rec.type === 'text' && typeof rec.text === 'string') {
        return rec.text;
      }
      if (rec.type === 'image') {
        return formatImageBlockPlaceholder(rec.mimeType);
      }
      if (Array.isArray(rec.content)) {
        const summary = extractContentBlocksSummary(rec.content);
        if (summary !== undefined) return summary;
      }
    }
    try {
      return JSON.stringify(update.rawOutput, null, 2);
    } catch {
      return String(update.rawOutput);
    }
  }
  return undefined;
}

export const ACP_STEERING_METHOD = '_session/steering';

export function supportsHttpMcp(init: InitializeResponse): boolean {
  return Boolean(init.agentCapabilities?.mcpCapabilities?.http);
}

/** Detect pre-standard `_session/steering` support advertised by agents such as `claude-agent-acp` / `cc-remote`. */
export function supportsSteering(init: InitializeResponse): boolean {
  const rootMeta = asPlainObject(init._meta);
  if (asPlainObject(rootMeta?.steering)?.supported === true) return true;
  const capMeta = asPlainObject(init.agentCapabilities?._meta);
  return asPlainObject(capMeta?.steering)?.supported === true;
}

/** `claude-agent-acp` / `cc-remote` report per-turn (not session-cumulative) usage in `PromptResponse.usage`. */
export function isPerTurnPromptUsageInit(init: InitializeResponse): boolean {
  return /claude-agent-acp/i.test(init.agentInfo?.name ?? '');
}

export function isAntigravityInit(init: InitializeResponse): boolean {
  const meta = asPlainObject(init.agentCapabilities?._meta);
  if (meta && asPlainObject(meta.antigravity)) return true;
  const infoText = `${init.agentInfo?.name ?? ''} ${init.agentInfo?.title ?? ''}`;
  return /antigravity/i.test(infoText);
}

function extractEagerPlatformMcpNames(mcpServers: readonly McpServer[]): string[] {
  const names: string[] = [];
  for (const server of mcpServers) {
    if (server?.name === PIBOT_PLATFORM_MCP_SERVER_NAME && !names.includes(server.name)) {
      names.push(server.name);
    }
  }
  return names;
}

export function buildNewSessionRequest(
  cwd: string,
  mcpServers: McpServer[],
  init: InitializeResponse,
  systemPromptAppend?: string,
): { params: NewSessionRequest; pendingSystemPromptFallback?: string } {
  const params: NewSessionRequest = { cwd, mcpServers };
  let pendingSystemPromptFallback: string | undefined;
  const antigravityPayload: Record<string, unknown> = {};
  const systemAppend = systemPromptAppend?.trim();
  if (systemAppend) {
    const antigravityMeta = (
      init.agentCapabilities?._meta as Record<string, unknown> | undefined
    )?.antigravity as { systemPrompt?: { append?: unknown } } | undefined;
    if (antigravityMeta?.systemPrompt?.append === true) {
      antigravityPayload.systemPrompt = { append: systemAppend };
    } else if (init.agentCapabilities?.sessionCapabilities?.systemPrompt) {
      params.systemPrompt = {
        mode: 'append',
        content: [{ type: 'text', text: systemAppend }],
      };
    } else {
      pendingSystemPromptFallback = systemAppend;
    }
  }
  if (isAntigravityInit(init)) {
    const eagerNames = extractEagerPlatformMcpNames(mcpServers);
    if (eagerNames.length > 0) {
      antigravityPayload.eagerMcpServers = eagerNames;
    }
  }
  if (Object.keys(antigravityPayload).length > 0) {
    params._meta = { antigravity: antigravityPayload };
  }
  return { params, pendingSystemPromptFallback };
}

export function buildLoadSessionRequest(
  sessionId: string,
  cwd: string,
  mcpServers: McpServer[],
  init: InitializeResponse,
): LoadSessionRequest {
  const params: LoadSessionRequest = { sessionId, cwd, mcpServers };
  if (isAntigravityInit(init)) {
    const eagerNames = extractEagerPlatformMcpNames(mcpServers);
    if (eagerNames.length > 0) {
      params._meta = { antigravity: { eagerMcpServers: eagerNames } };
    }
  }
  return params;
}
