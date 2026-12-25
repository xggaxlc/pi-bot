import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { arr, bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import { AppThread } from '../domain/docs.js';
import { conversationKey } from '../domain/conversation-id.js';
import { renderPrompt } from '../prompts/render.js';
import type { PluginServices } from '../runtime/services.js';
import { isSwarmCoordinatorSession, isSwarmMemberSession, parseSwarmTaskId } from '../runtime/session-kind.js';
import {
  SWARM_ACP_AGENT_ID_DESC_MANAGER,
  SWARM_ACP_AGENT_ID_DESC_MEMBER,
  SWARM_MODEL_DESC_MANAGER,
  SWARM_MODEL_DESC_MEMBER,
} from '../runtime/swarm/member-spawn.js';
import {
  SWARM_ACTION_DESCRIPTION_COORDINATOR,
  SWARM_ACTION_DESCRIPTION_DM,
  SWARM_TITLE_DESCRIPTION_MANAGER,
  SWARM_TITLE_DESCRIPTION_MEMBER,
  formatSwarmStatusText,
  parseKind,
  runSwarmManagementTool,
  runSwarmMemberManagementTool,
  runSwarmPostTool,
  runSwarmReadTool,
  type SwarmToolResult,
} from '../runtime/swarm/tool-actions.js';
import { SWARM_COORDINATOR_EXTENSION, SWARM_WORKER_EXTENSION } from '../runtime/threads/extensions.js';

const toToolResult = (res: SwarmToolResult) => ({
  output: [{ type: 'text' as const, text: res.text }],
  isError: res.isError === true,
});

type ToolExecuteArgs = Parameters<NonNullable<Parameters<typeof defineTool>[0]['execute']>>;
type SwarmToolApi = ToolExecuteArgs[1];
type SwarmToolCtx = ToolExecuteArgs[2];

export interface SwarmPluginOptions {
  /** true = 常驻工具（deferred 不设），用于协调者工作会话避免压缩清掉延迟工具。 */
  resident?: boolean;
  /** true = 仅接受 Swarm 协调者工作会话（`swc:`），工具守卫给出专用错误。 */
  onlyCoordinatorSession?: boolean;
}

interface SwarmToolAccess {
  swarms: NonNullable<PluginServices['swarms']>;
  botId: string;
  conversationId: string;
  fromCoordinatorSession: boolean;
}

const COORDINATOR_ONLY_REFUSAL = '这个工具只能在 Swarm 协调者会话里调用。';

/**
 * Swarm 协作扩展：主对话（DM）与协调者工作会话（`swc:`）共用同一套工具与 execute 逻辑。
 * - 默认（主对话插件）：`deferred: true`，普通闲聊零额外请求体开销；
 * - 协调者插件：`resident: true`（swarm 三件套常驻非 deferred）+ `onlyCoordinatorSession: true`；
 * - `create` 仅在用户主对话允许（由 `runSwarmManagementTool` 按 `fromCoordinatorSession` 拒绝）。
 */
export function createSwarmPlugin(services: PluginServices, options: SwarmPluginOptions = {}) {
  const deferred = options.resident !== true;
  const coordinatorOnly = options.onlyCoordinatorSession === true;

  const authorize = async (
    api: SwarmToolApi,
    ctx: SwarmToolCtx,
    deniedMessage: string,
  ): Promise<SwarmToolAccess | { error: string }> => {
    const swarms = services.swarms;
    if (!swarms) return { error: 'Swarm服务未启用。' };
    const conversationId = conversationKey(api.conversationId);
    const thread = await api.snapshot(AppThread, api.conversationId, ctx);
    if (coordinatorOnly) {
      if (!thread || thread.kind !== 'task' || !isSwarmCoordinatorSession(thread)) {
        return { error: COORDINATOR_ONLY_REFUSAL };
      }
      const swarm = swarms.getSwarmByWorkConversation?.(conversationId);
      if (!swarm || swarm.botId !== thread.botId) return { error: COORDINATOR_ONLY_REFUSAL };
      return { swarms, botId: thread.botId, conversationId, fromCoordinatorSession: true };
    }
    const coordinatorWork = Boolean(
      thread &&
        thread.kind === 'task' &&
        isSwarmCoordinatorSession(thread) &&
        swarms.getSwarmByWorkConversation?.(conversationId)?.botId === thread.botId,
    );
    if (thread?.kind === 'dm' && (await services.isBotDm(thread.botId, conversationId))) {
      return { swarms, botId: thread.botId, conversationId, fromCoordinatorSession: false };
    }
    if (coordinatorWork) {
      return { swarms, botId: thread!.botId, conversationId, fromCoordinatorSession: true };
    }
    return { error: deniedMessage };
  };

  const swarmTool = defineTool({
    name: 'swarm',
    ...(deferred ? { deferred: true as const } : {}),
    description: renderPrompt('tools/swarm'),
    // `open: true`：允许遗留参数（envId / repoPath / workspace / force）通过参数校验并被忽略，合法字段仍照常校验类型。
    parameters: obj({
      action: str({
        description: coordinatorOnly
          ? SWARM_ACTION_DESCRIPTION_COORDINATOR
          : SWARM_ACTION_DESCRIPTION_DM,
      }),
      goal: opt(str({ description: 'create 必填：Swarm 总目标，写清要交付的内容与验收方式。' })),
      title: opt(str({ description: SWARM_TITLE_DESCRIPTION_MANAGER })),
      workDir: opt(str({ description: 'create 可选：工作目录锚点（省略时本地环境默认取当前 Bot 工作区）。' })),
      name: opt(str({ description: '成员名（add/model/kill 使用）：小写字母/数字/-/_，1–24 位。' })),
      brief: opt(str({ description: 'add 必填：分身初始任务书，自包含并自动发到消息板 @成员。' })),
      role: opt(str({ description: 'add 可选：worker（默认）或 verifier。' })),
      model: opt(str({ description: SWARM_MODEL_DESC_MANAGER })),
      thinkingLevel: opt(str({ description: 'add/model 可选：off / minimal / low / medium / high / xhigh / max。' })),
      acpAgentId: opt(str({ description: SWARM_ACP_AGENT_ID_DESC_MANAGER })),
      fork: opt(str({ description: 'add 可选：coordinator 或已有成员名，继承其会话上下文。' })),
      n: opt(num({ description: 'add 可选：批量创建同质分身数量（n>1 时生成 <name>-1..n；n=1 时直接用 <name>）。' })),
      tasks: opt(arr(str(), { description: 'add 可选：按分片任务列表创建 <name>-1..k。' })),
      wake: opt(bool({ description: 'model 可选：切换模型后是否立刻唤醒该成员。' })),
      reason: opt(str({ description: 'pause/kill 可选：原因说明。' })),
      outcome: opt(str({ description: 'close 可选：completed（默认）或 cancelled。' })),
      summary: opt(str({ description: 'overview/close 可选：整体摘要或收口结论。' })),
      resetBudget: opt(bool({ description: 'resume 可选：是否重置连续自动唤醒计数（触达 board_limit 时同步重置 Bot 发言计数）。' })),
      groups: opt(
        arr(
          obj({
            id: str({ description: '分组 id。' }),
            title: str({ description: '分组标题。' }),
            status: str({ description: 'pending / in_progress / done / blocked。' }),
            members: opt(arr(str(), { description: '所属成员名列表。' })),
            note: opt(str({ description: '分组说明。' })),
          }),
          { description: 'overview 可选：结构化工作组列表（省略时保留现有分组）。' },
        ),
      ),
    }, { open: true }),
    execute: async (rawArgs, api, ctx) => {
      const access = await authorize(api, ctx, 'swarm 管理工具只能在主对话中使用。');
      if ('error' in access) {
        return { output: [{ type: 'text' as const, text: access.error }], isError: true };
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      return toToolResult(
        await runSwarmManagementTool(
          access.swarms,
          {
            botId: access.botId,
            conversationId: access.conversationId,
            ...(access.fromCoordinatorSession ? { fromCoordinatorSession: true } : {}),
          },
          args,
        ),
      );
    },
  });

  const swarmPost = defineTool({
    name: 'swarm_post',
    ...(deferred ? { deferred: true as const } : {}),
    description: renderPrompt('tools/swarm_post'),
    parameters: obj({
      body: str({ description: '消息正文（最长 8192 字；长日志请落文件只贴路径和摘要）。' }),
      mentions: opt(arr(str(), { description: '额外要唤醒的成员名列表（自动与正文 @ 合并去重）。' })),
      kind: opt(str({ description: '消息类型：brief / update / question / handoff / verdict。' })),
      verdict: opt(str({ description: '检查结论（仅成员可用）：pass 或 fail；填写后 kind 自动归为 verdict。' })),
      reviewed: opt(arr(str(), { description: '被检查的 worker 成员名数组（仅成员可用，须配合 verdict）。' })),
      replyToSeq: opt(num({ description: '回复的消息板序号。' })),
      urgent: opt(bool({ description: 'true 时仅对正在工作的原生成员尝试 steer 插话（协调者与 ACP 成员只排队）。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const access = await authorize(api, ctx, '当前会话不是主对话协调者。');
      if ('error' in access) {
        return { output: [{ type: 'text' as const, text: access.error }], isError: true };
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      return toToolResult(
        await runSwarmPostTool(
          access.swarms,
          {
            botId: access.botId,
            conversationId: access.conversationId,
            ...(access.fromCoordinatorSession ? { fromCoordinatorSession: true } : {}),
          },
          args,
        ),
      );
    },
  });

  const swarmRead = defineTool({
    name: 'swarm_read',
    ...(deferred ? { deferred: true as const } : {}),
    description: renderPrompt('tools/swarm_read'),
    parameters: obj({
      afterSeq: opt(num({ description: '只读取大于该序号的消息；显式传入时从该序号之后增量正序返回。' })),
      beforeSeq: opt(num({ description: '只读取小于该序号的消息（配合 limit 向前翻页）。' })),
      tail: opt(bool({ description: '默认 true：未传 afterSeq/beforeSeq 时返回最近 limit 条（正序）；传 false 则从最早开始正序读取。' })),
      limit: opt(num({ description: '返回条数上限（1–100，默认 30；输出约 48KB 封顶，超出会给出 afterSeq 续读游标）。' })),
      author: opt(str({ description: '按作者名过滤。' })),
      mentionsMe: opt(bool({ description: 'true 时仅看提及 coordinator 的消息。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const access = await authorize(api, ctx, '当前会话不是主对话协调者。');
      if ('error' in access) {
        return { output: [{ type: 'text' as const, text: access.error }], isError: true };
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      return toToolResult(
        await runSwarmReadTool(
          access.swarms,
          {
            botId: access.botId,
            conversationId: access.conversationId,
            ...(access.fromCoordinatorSession ? { fromCoordinatorSession: true } : {}),
          },
          args,
        ),
      );
    },
  });

  return defineExtension({
    name: coordinatorOnly ? SWARM_COORDINATOR_EXTENSION : 'swarm',
    tools: [swarmTool, swarmPost, swarmRead],
  });
}

/** Swarm 协调者独立工作会话（`swc:`）专用扩展：swarm 三件套常驻（非 deferred）。 */
export function createSwarmCoordinatorPlugin(services: PluginServices) {
  return createSwarmPlugin(services, { resident: true, onlyCoordinatorSession: true });
}

/**
 * Swarm 成员会话专用扩展（常驻挂载到 `sw:` 会话，不在 `PLUGIN_META` 中）。
 */
export function createSwarmWorkerPlugin(services: PluginServices) {
  const resolveIdentity = async (
    api: Parameters<NonNullable<Parameters<typeof defineTool>[0]['execute']>>[1],
    ctx: Parameters<NonNullable<Parameters<typeof defineTool>[0]['execute']>>[2],
  ): Promise<{ swarmId: string; memberName: string; botId: string; conversationId: string } | { error: string }> => {
    const thread = await api.snapshot(AppThread, api.conversationId, ctx);
    if (!thread || thread.kind !== 'task' || !isSwarmMemberSession(thread)) {
      return { error: '这个工具只能在Swarm成员会话里调用。' };
    }
    const parsed = parseSwarmTaskId(thread.taskId);
    if (!parsed) return { error: '无法解析当前成员会话所属的Swarm。' };
    const detail = services.swarms?.getSwarm(parsed.swarmId);
    if (!detail) return { error: '所属Swarm不存在。' };
    const member = detail.members.find((m) => m.name === parsed.memberName);
    if (!member || member.state === 'killed') return { error: '当前成员已被终止，不能继续操作Swarm。' };
    return { ...parsed, botId: thread.botId, conversationId: conversationKey(api.conversationId) };
  };

  const swarmScoped = defineTool({
    name: 'swarm',
    description: renderPrompt('tools/swarm'),
    parameters: obj({
      action: str({ description: '操作类型：status / models / add / kill。' }),
      name: opt(str({ description: '成员名（add / kill 使用）：小写字母/数字/-/_，1–24 位。' })),
      role: opt(str({ description: 'add 可选：worker（默认）或 verifier。' })),
      title: opt(str({ description: SWARM_TITLE_DESCRIPTION_MEMBER })),
      brief: opt(str({ description: 'add 必填：下级成员初始任务书，自包含并自动 @下级成员。' })),
      model: opt(str({ description: SWARM_MODEL_DESC_MEMBER })),
      thinkingLevel: opt(str({ description: 'add 可选：off / minimal / low / medium / high / xhigh / max。' })),
      acpAgentId: opt(str({ description: SWARM_ACP_AGENT_ID_DESC_MEMBER })),
      fork: opt(str({ description: 'add 可选：仅可 fork 自己或自己子树内的存活成员（无权 fork coordinator、兄弟或已终止成员）。' })),
      n: opt(num({ description: 'add 可选：批量创建同质分身数量。' })),
      tasks: opt(arr(str(), { description: 'add 可选：按分片任务列表创建 <name>-1..k。' })),
      reason: opt(str({ description: 'kill 可选：终止原因。' })),
    }, { open: true }),
    execute: async (rawArgs, api, ctx) => {
      if (!services.swarms) return { output: [{ type: 'text' as const, text: 'Swarm服务未启用。' }], isError: true };
      const id = await resolveIdentity(api, ctx);
      if ('error' in id) return { output: [{ type: 'text' as const, text: id.error }], isError: true };
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      return toToolResult(
        await runSwarmMemberManagementTool(services.swarms, { botId: id.botId, conversationId: id.conversationId }, args),
      );
    },
  });

  const swarmPost = defineTool({
    name: 'swarm_post',
    description: renderPrompt('tools/swarm_post'),
    parameters: obj({
      body: str({ description: '消息正文（最长 8192 字；长日志请落文件只贴路径和摘要）。' }),
      mentions: opt(arr(str(), { description: '要唤醒的成员名列表（下一步该谁做就 @谁；仅最终结果/卡住/改分工/拍板 @coordinator；禁止 @all）。' })),
      kind: opt(str({ description: '消息类型：brief / update / question / handoff / verdict。' })),
      verdict: opt(str({ description: '检查结论：pass 或 fail；填写后 kind 自动归为 verdict。' })),
      reviewed: opt(arr(str(), { description: '被检查的 worker 成员名数组（须配合 verdict，不能含自己/verifier/coordinator）。' })),
      replyToSeq: opt(num({ description: '回复的消息板序号。' })),
      urgent: opt(bool({ description: 'true 时仅对正在工作的原生成员尝试 steer 插话（协调者与 ACP 成员只排队）。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      if (!services.swarms) return { output: [{ type: 'text' as const, text: 'Swarm服务未启用。' }], isError: true };
      const id = await resolveIdentity(api, ctx);
      if ('error' in id) return { output: [{ type: 'text' as const, text: id.error }], isError: true };
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const res = await services.swarms.postMessage({
        swarmId: id.swarmId,
        author: id.memberName,
        body: String(args.body ?? ''),
        kind: parseKind(args.kind),
        ...(args.verdict !== undefined ? { verdict: args.verdict } : {}),
        ...(args.reviewed !== undefined ? { reviewed: args.reviewed } : {}),
        mentions: Array.isArray(args.mentions) ? args.mentions.map((m) => String(m)) : undefined,
        replyToSeq: typeof args.replyToSeq === 'number' ? args.replyToSeq : undefined,
        urgent: args.urgent === true,
      });
      return { output: [{ type: 'text' as const, text: res.message }], isError: !res.ok };
    },
  });

  const swarmRead = defineTool({
    name: 'swarm_read',
    description: renderPrompt('tools/swarm_read'),
    parameters: obj({
      afterSeq: opt(num({ description: '只读取大于该序号的消息；显式传入时从该序号之后增量正序返回。' })),
      beforeSeq: opt(num({ description: '只读取小于该序号的消息（配合 limit 向前翻页）。' })),
      tail: opt(bool({ description: '默认 true：未传 afterSeq/beforeSeq 时返回最近 limit 条（正序）；传 false 则从最早开始正序读取。' })),
      limit: opt(num({ description: '返回条数上限（1–100，默认 30；输出约 48KB 封顶，超出会给出 afterSeq 续读游标）。' })),
      author: opt(str({ description: '按作者名过滤。' })),
      mentionsMe: opt(bool({ description: 'true 时仅看提及自己的消息。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      if (!services.swarms) return { output: [{ type: 'text' as const, text: 'Swarm服务未启用。' }], isError: true };
      const id = await resolveIdentity(api, ctx);
      if ('error' in id) return { output: [{ type: 'text' as const, text: id.error }], isError: true };
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      return toToolResult(
        await runSwarmReadTool(services.swarms, { botId: id.botId, conversationId: id.conversationId }, args),
      );
    },
  });

  const swarmStatus = defineTool({
    name: 'swarm_status',
    description: renderPrompt('tools/swarm_status'),
    parameters: obj({}),
    execute: async (_rawArgs, api, ctx) => {
      if (!services.swarms) return { output: [{ type: 'text' as const, text: 'Swarm服务未启用。' }], isError: true };
      const id = await resolveIdentity(api, ctx);
      if ('error' in id) return { output: [{ type: 'text' as const, text: id.error }], isError: true };
      const detail = services.swarms.getSwarm(id.swarmId);
      if (!detail) return { output: [{ type: 'text' as const, text: '所属Swarm不存在。' }], isError: true };
      return { output: [{ type: 'text' as const, text: formatSwarmStatusText(detail) }] };
    },
  });

  return defineExtension({
    name: SWARM_WORKER_EXTENSION,
    tools: [swarmScoped, swarmPost, swarmRead, swarmStatus],
  });
}
