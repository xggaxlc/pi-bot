import path from 'node:path';
import {
  RequestError,
  type AuthMethod,
  type InitializeResponse,
  type McpServer,
  type NewSessionRequest,
  type PermissionOption,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionConfigSelectGroup,
  type SessionConfigSelectOption,
} from '@agentclientprotocol/sdk';
import type {
  AcpAgentConfig,
  AcpAgentInfoView,
  AcpAuthMethodView,
  AcpOptionChoiceView,
  AcpPermissionMode,
  AcpUsageBucketView,
  AcpUsageGroupView,
  AcpUsageView,
} from '../../contracts/acp.js';
import { ACP_AUTH_REQUIRED_MESSAGE } from '../../domain/acp-config.js';

/** `fetch` used to be here: a URL fetch is an outbound request, not a read, so `read_only` must not allow it. */
const READ_ONLY_TOOL_KINDS = new Set(['read', 'search', 'think']);

export class AcpClientError extends Error {
  readonly code: 'not_found' | 'disabled' | 'auth_required' | 'timeout' | 'cancelled' | 'runtime';

  constructor(
    code: AcpClientError['code'],
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'AcpClientError';
    this.code = code;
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

const THINKING_FALLBACK_ORDER: Record<string, readonly string[]> = {
  max: ['xhigh', 'high', 'medium', 'low'],
  xhigh: ['high', 'medium', 'low'],
  high: ['medium', 'low'],
  medium: ['low', 'high'],
  low: ['minimal', 'medium'],
  minimal: ['low', 'off'],
  off: ['minimal', 'low'],
};

/**
 * `max` / `off` / `minimal` are **platform** thinking levels. An ACP agent speaks its own vocabulary
 * (`low`/`medium`/`high`/`xhigh`) and used to be sent the raw platform word — which either errored or silently did
 * nothing. Map ours to the closest ACP word *before* matching, so the raw word never goes out.
 */
const PLATFORM_ONLY_THINKING: Record<string, string> = {
  max: 'xhigh',
  off: 'low',
  minimal: 'low',
};

/**
 * 将请求的思考等级对齐到当前模型实际支持的选项；若不在支持列表内则按既定降级顺序回退，仍不匹配时返回 `undefined` 以跳过设置。
 */
export function resolveThinkingValue(
  requested: string,
  supported: readonly AcpOptionChoiceView[],
): string | undefined {
  const trimmed = requested.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const normalized = PLATFORM_ONLY_THINKING[lower] ?? lower;
  const find = (value: string): AcpOptionChoiceView | undefined => {
    const wanted = value.toLowerCase();
    return supported.find((opt) => opt.id === value) ?? supported.find((opt) => opt.id.toLowerCase() === wanted);
  };
  // No advertised choices: send the normalized word, never the platform-only one.
  if (supported.length === 0) return normalized;

  const exact = find(normalized);
  if (exact) return exact.id;

  const fallbacks = THINKING_FALLBACK_ORDER[normalized] ?? [];
  for (const candidate of fallbacks) {
    // Fallback candidates are normalized too: a downgrade must not land on `minimal`/`off` either.
    const hit = find(PLATFORM_ONLY_THINKING[candidate] ?? candidate);
    if (hit) return hit.id;
  }
  return undefined;
}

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

function flattenSelectOptions(
  options: Array<SessionConfigSelectOption> | Array<SessionConfigSelectGroup>,
): AcpOptionChoiceView[] {
  const out: AcpOptionChoiceView[] = [];
  for (const item of options) {
    if (!item || typeof item !== 'object') continue;
    if ('options' in item && Array.isArray(item.options)) {
      for (const child of item.options) {
        if (child && typeof child.value === 'string') {
          out.push({ id: child.value, name: child.name || child.value });
        }
      }
    } else if ('value' in item && typeof item.value === 'string') {
      out.push({ id: item.value, name: item.name || item.value });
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

export function selectPermissionOutcome(
  mode: AcpPermissionMode,
  toolKind: string | null | undefined,
  options: PermissionOption[],
): RequestPermissionResponse {
  const pickByKinds = (kinds: string[]): PermissionOption | undefined => {
    for (const kind of kinds) {
      const hit = options.find((opt) => opt.kind === kind);
      if (hit) return hit;
    }
    return undefined;
  };

  if (mode === 'auto_allow') {
    const chosen = pickByKinds(['allow_once', 'allow_always']);
    if (chosen) return { outcome: { outcome: 'selected', optionId: chosen.optionId } };
    return { outcome: { outcome: 'cancelled' } };
  }

  if (mode === 'read_only') {
    const isReadOnly = typeof toolKind === 'string' && READ_ONLY_TOOL_KINDS.has(toolKind);
    const chosen = isReadOnly
      ? pickByKinds(['allow_once', 'allow_always'])
      : pickByKinds(['reject_once', 'reject_always']);
    if (chosen) return { outcome: { outcome: 'selected', optionId: chosen.optionId } };
    return { outcome: { outcome: 'cancelled' } };
  }

  const rejected = pickByKinds(['reject_once', 'reject_always']);
  if (rejected) return { outcome: { outcome: 'selected', optionId: rejected.optionId } };
  return { outcome: { outcome: 'cancelled' } };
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

export function extractToolUpdateOutput(update: {
  rawOutput?: unknown;
  content?: unknown;
}): string | undefined {
  const parts: string[] = [];
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (!item || typeof item !== 'object') continue;
      const typed = item as {
        type?: unknown;
        path?: unknown;
        content?: { type?: unknown; text?: unknown };
      };
      if (
        typed.type === 'content' &&
        typed.content &&
        typeof typed.content.text === 'string' &&
        typed.content.text
      ) {
        parts.push(typed.content.text);
      } else if (typed.type === 'diff' && typeof typed.path === 'string' && typed.path) {
        parts.push(`修改文件: ${typed.path}`);
      }
    }
  }
  if (parts.length > 0) return parts.join('\n');
  if (typeof update.rawOutput === 'string') return update.rawOutput;
  if (update.rawOutput !== undefined && update.rawOutput !== null) {
    try {
      return JSON.stringify(update.rawOutput, null, 2);
    } catch {
      return String(update.rawOutput);
    }
  }
  return undefined;
}

export function buildNewSessionRequest(
  cwd: string,
  mcpServers: McpServer[],
  init: InitializeResponse,
  systemPromptAppend?: string,
): { params: NewSessionRequest; pendingSystemPromptFallback?: string } {
  const params: NewSessionRequest = { cwd, mcpServers };
  let pendingSystemPromptFallback: string | undefined;
  const systemAppend = systemPromptAppend?.trim();
  if (systemAppend) {
    const antigravityMeta = (
      init.agentCapabilities?._meta as Record<string, unknown> | undefined
    )?.antigravity as { systemPrompt?: { append?: unknown } } | undefined;
    if (antigravityMeta?.systemPrompt?.append === true) {
      params._meta = {
        antigravity: { systemPrompt: { append: systemAppend } },
      };
    } else if (init.agentCapabilities?.sessionCapabilities?.systemPrompt) {
      params.systemPrompt = {
        mode: 'append',
        content: [{ type: 'text', text: systemAppend }],
      };
    } else {
      pendingSystemPromptFallback = systemAppend;
    }
  }
  return { params, pendingSystemPromptFallback };
}
