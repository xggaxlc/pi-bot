import type { AgentChange, Extension, ToolRegistration } from '@earendil-works/pi-durable';
import { DEFAULTS, PATHS } from '../config.js';
import type { AcpConfigFile } from '../contracts/acp.js';
import type { McpConfigFile } from '../contracts/mcp.js';
import type { RemoteEnvironmentConfig } from '../domain/environments.js';
import { resolveSettings } from '../domain/settings.js';
import type { BotConfig, ModelRef, ThinkingLevel, ThreadKind } from '../domain/types.js';
import { renderPrompt } from '../prompts/render.js';
import {
  type CapabilityView,
  capabilityViewForThread,
  removedToolNamesForView,
  renderCapabilityPrompt,
  rigidBehaviorGuidelines,
} from './capabilities.js';
import {
  isRoutineWorkerSession,
  isSubagentSession,
  isSwarmCoordinatorSession,
  isSwarmMemberSession,
} from './session-kind.js';

/**
 * The prompt facts whose **sources change while the process runs** (P-c / T-j, D168): the peer list, configured
 * remote machines, and configured MCP server names. Frozen as rendered blocks, so a re-render is a string copy.
 *
 * MCP 仍保持所有具体工具 `deferred: true`（靠 `tool_search` 按需发现），这里只提供已接入的服务名快照以免模型盲目猜测。
 */
export interface PromptFacts {
  readonly peers: string;
  readonly remote: string;
  readonly mcp?: string;
  readonly acp?: string;
  readonly extensions?: string;
}

/** Thread identity metadata used to select per-thread prompt fragments. */
export interface ThreadInstructionContext {
  kind: ThreadKind;
  title: string;
  depth: number;
  taskId?: string;
  parentName?: string;
}

/** 提示词里描述「本机」时用真实平台，不要写死某个 OS：pi-bot 在 macOS / Linux 上都跑。 */
function platformLabel(): string {
  const map: Record<string, string> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' };
  return map[process.platform] ?? process.platform;
}

/** 远程机器描述在系统提示词中的截断上限（字符）。 */
export const REMOTE_ENV_DESCRIPTION_LIMIT = 60;

/** 启用远程机器超过该数量时自动降级为单行仅列 ID，详情走工具查询。 */
export const REMOTE_ENV_COMPACT_ABOVE = 12;

function sanitizePromptInline(text: string): string {
  return text.replace(/</g, '＜').replace(/>/g, '＞').trim();
}

/**
 * Format enabled remote machine list lines for system prompts (shared by native and ACP prompts).
 * Drops redundant names equal to `id` and default `cwd`, truncates long descriptions, and degrades
 * to a single compact ID line above `REMOTE_ENV_COMPACT_ABOVE`.
 */
export function formatRemoteEnvironmentLines(
  envList: readonly RemoteEnvironmentConfig[],
  options?: { compactHint?: string },
): string {
  if (envList.length === 0) return '';
  if (envList.length > REMOTE_ENV_COMPACT_ABOVE) {
    const ids = envList.map((env) => env.id).join('、');
    const hint = options?.compactHint ?? '仅列 ID，详情请先通过 tool_search 查询远程机器列表';
    return `共 ${envList.length} 台（${hint}）：${ids}`;
  }
  return envList
    .map((env) => {
      const cleanName = sanitizePromptInline(env.name ?? '');
      const namePart = cleanName && cleanName !== env.id ? ` (${cleanName})` : '';
      const rawDesc = sanitizePromptInline((env.description ?? '').replace(/\s+/g, ' '));
      const descChars = Array.from(rawDesc);
      const clippedDesc =
        descChars.length > REMOTE_ENV_DESCRIPTION_LIMIT
          ? `${descChars.slice(0, REMOTE_ENV_DESCRIPTION_LIMIT).join('')}…`
          : rawDesc;
      const descPart = clippedDesc ? `: ${clippedDesc}` : '';
      return renderPrompt('kernel/remote-machine', { env: { id: env.id, namePart, descPart } });
    })
    .join('\n');
}

/** Render the `<remote-environments>` prompt block for enabled remote machines, or `''` if none are enabled. */
export function renderRemoteEnvironmentsPrompt(environments: Record<string, RemoteEnvironmentConfig>): string {
  const envList = Object.values(environments).filter((env) => env.enabled !== false);
  if (envList.length === 0) return '';

  // 机器行由这里拼好再传入：渲染器不二次扫描，所以 env.lines 里的任何正文都是安全的。
  return renderPrompt('kernel/remote-environments', {
    host: { platform: platformLabel() },
    env: { lines: formatRemoteEnvironmentLines(envList) },
  });
}

/**
 * Render configured MCP server names for the frozen system prompt (`''` when none are configured).
 * Only lists server names (stable across reconnects) while keeping individual MCP tool schemas deferred.
 */
export function renderMcpServersPrompt(config: McpConfigFile): string {
  const names = Object.entries(config.mcpServers ?? {})
    .filter(([, cfg]) => Boolean(cfg && typeof cfg === 'object' && cfg.enabled !== false))
    .map(([name]) => name);
  if (names.length === 0) return '';
  return `${renderPrompt('kernel/mcp')}${names.join('、')}`;
}

/**
 * Render configured external ACP agents as a compact single line for the frozen system prompt
 * (`''` when none are enabled). Security rules live in the deferred `acp_run` tool description.
 */
export function renderAcpAgentsPrompt(config: AcpConfigFile): string {
  const entries = Object.entries(config.acpAgents ?? {}).filter(
    ([, cfg]) => Boolean(cfg && typeof cfg === 'object' && cfg.enabled !== false),
  );
  if (entries.length === 0) return '';
  const items = entries.map(([id, cfg]) => {
    const displayName = sanitizePromptInline(cfg.name?.trim() || '');
    return displayName && displayName !== id ? `${id}（${displayName}）` : id;
  });
  return `${renderPrompt('kernel/acp')}${items.join('、')}`;
}

/**
 * Compute the thinking level that actually reaches the model by defaulting to the middle supported level
 * and clamping against the model's supported set.
 */
export function effectiveThinkingLevel(
  bot: BotConfig,
  ref: ModelRef | undefined,
  supportedThinkingLevels: (ref: ModelRef | string | undefined) => ThinkingLevel[],
  clampThinkingLevel: (ref: ModelRef | string | undefined, level: ThinkingLevel) => ThinkingLevel,
  thinkingLevel?: ThinkingLevel,
): ThinkingLevel {
  const levels = supportedThinkingLevels(ref);
  const middle = levels[Math.floor((levels.length - 1) / 2)] ?? 'medium';
  return clampThinkingLevel(ref, thinkingLevel ?? bot.thinkingLevel ?? middle);
}

/**
 * Tool-round cap for a bot: `runtime.maxTurns` from the settings registry (global value with the bot's own
 * override on top), falling back to the built-in default only when the stored value is unusable.
 */
export function maxTurnsForBot(bot: BotConfig): number {
  const resolved = Number(resolveSettings(bot.id).values['runtime.maxTurns']);
  return Number.isFinite(resolved) && resolved > 0 ? Math.floor(resolved) : DEFAULTS.maxTurns;
}

function wrapXml(tag: string, parts: readonly string[]): string {
  return `<${tag}>\n${parts.join('\n')}\n</${tag}>`;
}

function shouldIncludePeers(
  thread: ThreadInstructionContext,
  extensions: readonly Extension[],
  capabilityView: CapabilityView | undefined,
): boolean {
  if (thread.kind === 'task') return false;
  const omitted = capabilityView?.omit;
  return extensions.some((ext) =>
    (ext.tools ?? []).some(
      (tool) => (tool?.name === 'assign_task' || tool?.name === 'send_message') && !omitted?.has(tool.name),
    ),
  );
}

/**
 * Render the system instructions for a thread from its bot identity, frozen prompt facts, extensions, and cwd.
 */
export function buildThreadInstructions(params: {
  bot: BotConfig;
  thread: ThreadInstructionContext;
  extensions: readonly Extension[];
  cwd: string;
  facts: PromptFacts;
}): string {
  const { bot, thread, extensions, cwd, facts } = params;
  const blocks: string[] = [];

  const capabilityView = capabilityViewForThread(thread);
  const removed = new Set(removedToolNamesForView(capabilityView));
  const routineSession = thread.kind === 'task' && isRoutineWorkerSession(thread);
  const swarmMemberSession = thread.kind === 'task' && isSwarmMemberSession(thread);
  const swarmCoordinatorSession = thread.kind === 'task' && isSwarmCoordinatorSession(thread);

  const identityParts = [renderPrompt('kernel/identity', { bot: { name: bot.name, id: bot.id } })];
  if (facts.peers && shouldIncludePeers(thread, extensions, capabilityView)) identityParts.push(facts.peers);
  blocks.push(wrapXml('identity', identityParts));

  const roleParts: string[] = [];
  if (thread.kind === 'task') {
    const threadVars = { thread: { taskId: thread.taskId ?? '?', title: thread.title, depth: thread.depth } };
    if (routineSession) {
      roleParts.push(renderPrompt('thread/routine', threadVars));
    } else if (swarmMemberSession) {
      const parentName = thread.parentName?.trim().toLowerCase() ?? '';
      roleParts.push(
        renderPrompt('thread/swarm-member', {
          thread: {
            ...threadVars.thread,
            parentName,
            isTopLevel: thread.parentName !== undefined && parentName === '',
            unknownParent: thread.parentName === undefined,
          },
        }),
      );
    } else if (swarmCoordinatorSession) {
      roleParts.push(renderPrompt('thread/swarm-coordinator', threadVars));
    } else if (isSubagentSession(thread)) {
      roleParts.push(renderPrompt('thread/subagent', threadVars));
    } else {
      roleParts.push(renderPrompt('thread/task', threadVars));
    }
  } else if (thread.kind === 'dm') {
    roleParts.push(renderPrompt('thread/dm'));
  }
  if (roleParts.length > 0) blocks.push(wrapXml('thread-role', roleParts));

  const capabilityPrompt = renderCapabilityPrompt(extensions, capabilityView);
  const capabilityParts: string[] = [];
  if (capabilityPrompt) capabilityParts.push(capabilityPrompt);
  // Only shown when the tool is actually registered: a bot without `bot-comm` must not be told to use it.
  if (extensions.some((ext) => (ext.tools ?? []).some((tool) => tool?.name === 'send_file'))) {
    capabilityParts.push(renderPrompt('kernel/send-file'));
  }
  if (extensions.some((ext) => (ext.tools ?? []).some((tool) => tool?.name === 'request_secret'))) {
    capabilityParts.push(renderPrompt(removed.has('request_secret') ? 'kernel/secrets-no-request' : 'kernel/secrets'));
  }
  // `share_workspace` 只在主对话写得出来（任务 / 分身 / 定时执行会话里必被拒），所以它的规则也只在这里出现：
  // 在那些会话里加一段用不上的规则，等于每一轮都白付一次预算。
  if (
    thread.kind === 'dm' &&
    extensions.some((ext) => (ext.tools ?? []).some((tool) => tool?.name === 'share_workspace'))
  ) {
    capabilityParts.push(renderPrompt('kernel/workspace-share'));
  }
  if (capabilityParts.length > 0) blocks.push(wrapXml('capabilities', capabilityParts));

  const envParts = [renderPrompt('kernel/cwd', { paths: { cwd } })];
  if (facts.remote) envParts.push(facts.remote);
  if (facts.mcp) envParts.push(facts.mcp);
  if (facts.acp) envParts.push(facts.acp);
  if (facts.extensions) envParts.push(facts.extensions);
  blocks.push(wrapXml('environment', envParts));

  const guidelineParts: string[] = [];
  if (capabilityPrompt) {
    guidelineParts.push(rigidBehaviorGuidelines(PATHS.data));
    // 参数纪律紧跟在「先 `tool_search`」那句后面：同一件事的两半，读规则时按调用顺序看到。只在真的挂了工具
    // （`capabilityPrompt` 非空）时才渲染，没有工具的会话不为它付预算。
    guidelineParts.push(renderPrompt(removed.has('report_to_user') ? 'kernel/tool-args-no-report' : 'kernel/tool-args'));
  }
  guidelineParts.push(renderPrompt('kernel/repo-rules'));
  guidelineParts.push(renderPrompt('kernel/conversation'));
  blocks.push(wrapXml('guidelines', guidelineParts));

  return blocks.join('\n');
}

/**
 * Assemble the complete `AgentChange` payload for a thread so `cwd`, `maxTurns`, `thinkingLevel`,
 * `extensions`, and `instructions` are derived from a single consistent lookup.
 */
export function buildAgentChange(params: {
  bot: BotConfig;
  thread: ThreadInstructionContext;
  extensions: Extension[];
  cwd: string;
  facts: PromptFacts;
  model: ModelRef | undefined;
  thinkingLevel?: ThinkingLevel;
  supportedThinkingLevels: (ref: ModelRef | string | undefined) => ThinkingLevel[];
  clampThinkingLevel: (ref: ModelRef | string | undefined, level: ThinkingLevel) => ThinkingLevel;
}): AgentChange {
  const { bot, thread, extensions, cwd, facts, model, thinkingLevel, supportedThinkingLevels, clampThinkingLevel } =
    params;
  const removeNames = removedToolNamesForView(capabilityViewForThread(thread));
  // `configure` 只取 ToolRegistration.name 存成字符串名单；传对象是因为 AgentChange.tools 的 TS 类型是 ToolRegistration。
  // 未在本会话扩展里注册的延迟工具用同名占位对象即可（filterTools 只按 name 匹配）。
  const byName = new Map<string, ToolRegistration>();
  for (const ext of extensions) {
    for (const tool of ext.tools ?? []) byName.set(tool.name, tool);
  }
  return {
    model,
    // 思考档按**真正要用的那个模型**重钳（G-8）：备用模型的上限比主模型低时（比如只到 `medium`），
    // 写进 `pi.agent` 的必须是钳过的值，不是 `bot.yaml` 里那个主模型才支持的档。
    thinkingLevel: effectiveThinkingLevel(bot, model, supportedThinkingLevels, clampThinkingLevel, thinkingLevel),
    extensions,
    ...(removeNames.length > 0
      ? { tools: { remove: removeNames.map((name) => byName.get(name) ?? ({ name } as ToolRegistration)) } }
      : {}),
    cwd,
    maxTurns: maxTurnsForBot(bot),
    instructions: buildThreadInstructions({ bot, thread, extensions, cwd, facts }),
  };
}
