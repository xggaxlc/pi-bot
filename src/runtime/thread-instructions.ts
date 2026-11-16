import type { AgentChange, Extension } from '@earendil-works/pi-durable';
import { DEFAULTS, PATHS } from '../config.js';
import type { McpConfigFile } from '../contracts/mcp.js';
import type { RemoteEnvironmentConfig } from '../domain/environments.js';
import { resolveSettings } from '../domain/settings.js';
import type { BotConfig, ModelRef, ThinkingLevel, ThreadKind } from '../domain/types.js';
import { renderPrompt } from '../prompts/render.js';
import { ROUTINE_SESSION_CAPABILITY_VIEW, renderCapabilityPrompt, rigidBehaviorGuidelines } from './capabilities.js';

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
}

/** Thread identity metadata used to select per-thread prompt fragments. */
export interface ThreadInstructionContext {
  kind: ThreadKind;
  title: string;
  depth: number;
  taskId?: string;
}

/** 提示词里描述「本机」时用真实平台，不要写死某个 OS：pi-bot 在 macOS / Linux 上都跑。 */
function platformLabel(): string {
  const map: Record<string, string> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' };
  return map[process.platform] ?? process.platform;
}

/** Render the `<remote-environments>` prompt block for enabled remote machines, or `''` if none are enabled. */
export function renderRemoteEnvironmentsPrompt(environments: Record<string, RemoteEnvironmentConfig>): string {
  const envList = Object.values(environments).filter((env) => env.enabled !== false);
  if (envList.length === 0) return '';

  const machineLines = envList.map((env) => {
    // `desc` 的尾部空格仍由这里决定：有描述就是「描述 + 空格」，没有就是空串（md 里紧接 `(默认工作目录:`）。
    const desc = env.description?.trim() ? `${env.description.trim()} ` : '';
    return renderPrompt('kernel/remote-machine', { env: { id: env.id, name: env.name, desc, cwd: env.cwd } });
  });

  // 机器行由这里拼好再传入：渲染器不二次扫描，所以 env.lines 里的任何正文都是安全的。
  return renderPrompt('kernel/remote-environments', {
    host: { platform: platformLabel() },
    env: { lines: machineLines.join('\n') },
  });
}

/**
 * Render configured MCP server names for the frozen system prompt (`''` when none are configured).
 * Only lists server names (stable across reconnects) while keeping individual MCP tool schemas deferred.
 */
export function renderMcpServersPrompt(config: McpConfigFile): string {
  const names = Object.entries(config.mcpServers ?? {})
    .filter(([, cfg]) => Boolean(cfg && typeof cfg === 'object'))
    .map(([name]) => name);
  if (names.length === 0) return '';
  return `${renderPrompt('kernel/mcp')}${names.join('、')}`;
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
  const lines = [
    renderPrompt('kernel/identity', { bot: { name: bot.name, id: bot.id } }),
  ];
  if (facts.peers) lines.push(facts.peers);
  lines.push(renderPrompt('kernel/cwd', { paths: { cwd } }));
  if (thread.kind === 'task') {
    // 三种会话的固定句各一份 md（T-d §1.1 #11–#13）；分支留在这里，不搬进模板的 `{{#if}}`。
    // `thread.taskId` 缺省仍在这里写成 `'?'` 再传入（md 里不靠缺变量变空）。
    const threadVars = { thread: { taskId: thread.taskId ?? '?', title: thread.title, depth: thread.depth } };
    if (thread.taskId?.startsWith('sched:')) {
      // 汇报约定（D220 / D227）在 md 里：巡检类只汇报、执行类当轮做完，都用 `routine_complete` 结构化收尾。
      lines.push(renderPrompt('thread/routine', threadVars));
    } else if (thread.taskId?.startsWith('sa')) {
      lines.push(renderPrompt('thread/subagent', threadVars));
    } else {
      lines.push(renderPrompt('thread/task', threadVars));
    }
  } else if (thread.kind === 'dm') {
    // 固定句在 prompts/thread/dm.md（T-d）：改措辞只动 md，这里的结构是「哪些段会出现」。
    // 近期工单摘要不再拼进这里（D134 / D168）：它随工单状态变，每轮重算就把整段 system 改写一遍，前缀缓存失效。
    // 模型问「最近干了什么」时自己调 list_tasks / get_task —— dm.md 里那句就是这条按需路径的入口。
    lines.push(renderPrompt('thread/dm'));
  }
  // 定时执行会话：会被拒的工具不进清单，`routine_list` 换成只读口径（D227）。
  const routineSession = thread.kind === 'task' && thread.taskId?.startsWith('sched:') === true;
  const capabilityPrompt = renderCapabilityPrompt(
    extensions,
    routineSession ? ROUTINE_SESSION_CAPABILITY_VIEW : undefined,
  );
  if (capabilityPrompt) {
    lines.push(capabilityPrompt);
    lines.push(rigidBehaviorGuidelines(PATHS.data));
  }
  // Only shown when the tool is actually registered: a bot without `bot-comm` must not be told to use it.
  if (extensions.some((ext) => (ext.tools ?? []).some((tool) => tool?.name === 'send_file'))) {
    lines.push(renderPrompt('kernel/send-file'));
  }
  if (extensions.some((ext) => (ext.tools ?? []).some((tool) => tool?.name === 'request_secret'))) {
    lines.push(renderPrompt('kernel/secrets'));
  }

  if (facts.remote) {
    lines.push(facts.remote);
  }

  if (facts.mcp) {
    lines.push(facts.mcp);
  }

  // 沟通风格：默认建议，写在这里而不是每个前台文案里，Bot 才能自己说出「收到了什么任务、在做什么」。
  lines.push(renderPrompt('kernel/conversation'));
  return lines.join('\n');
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
  return {
    model,
    // 思考档按**真正要用的那个模型**重钳（G-8）：备用模型的上限比主模型低时（比如只到 `medium`），
    // 写进 `pi.agent` 的必须是钳过的值，不是 `bot.yaml` 里那个主模型才支持的档。
    thinkingLevel: effectiveThinkingLevel(bot, model, supportedThinkingLevels, clampThinkingLevel, thinkingLevel),
    extensions,
    cwd,
    maxTurns: maxTurnsForBot(bot),
    instructions: buildThreadInstructions({ bot, thread, extensions, cwd, facts }),
  };
}
