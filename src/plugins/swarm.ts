import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { arr, bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import { AppThread } from '../domain/docs.js';
import { conversationKey } from '../domain/conversation-id.js';
import { renderPrompt } from '../prompts/render.js';
import type { PluginServices } from '../runtime/services.js';
import { isSwarmMemberSession, parseSwarmTaskId } from '../runtime/session-kind.js';
import {
  formatSwarmStatusText,
  parseKind,
  runSwarmManagementTool,
  runSwarmMemberManagementTool,
  runSwarmPostTool,
  runSwarmReadTool,
  type SwarmToolResult,
} from '../runtime/swarm/tool-actions.js';
import { SWARM_WORKER_EXTENSION } from '../runtime/threads/extensions.js';

const toToolResult = (res: SwarmToolResult) => ({
  output: [{ type: 'text' as const, text: res.text }],
  isError: res.isError === true,
});

/**
 * 主对话（DM）侧 Swarm 协作管理扩展（所有工具 `deferred: true`，普通闲聊零额外请求体开销）。
 * 仅主对话协调者可用；`create` 仅在用户明确要求开启 Swarm（如 `/skill:swarm <任务>`）时调用。
 */
export function createSwarmPlugin(services: PluginServices) {
  const swarmTool = defineTool({
    name: 'swarm',
    deferred: true,
    description: renderPrompt('tools/swarm'),
    // `open: true`：允许遗留参数（envId / repoPath / workspace / force）通过参数校验并被忽略，合法字段仍照常校验类型。
    parameters: obj({
      action: str({
        description:
          '操作类型：create / status / models / add / model / overview / pause / resume / kill / close（create 仅在用户明确要求开启 Swarm 时使用）。',
      }),
      goal: opt(str({ description: 'create 必填：Swarm 总目标，写清要交付的内容与验收方式。' })),
      title: opt(str({ description: 'create 可选：Swarm 标题，默认取 goal 首行。' })),
      name: opt(str({ description: '成员名（add/model/kill 使用）：小写字母/数字/-/_，1–24 位。' })),
      brief: opt(str({ description: 'add 必填：分身初始任务书，自包含并自动发到消息板 @成员。' })),
      role: opt(str({ description: 'add 可选：worker（默认）或 verifier。' })),
      model: opt(str({ description: 'add/model 可选：模型引用 provider/modelId 或唯一模型 id。' })),
      thinkingLevel: opt(str({ description: 'add/model 可选：off / minimal / low / medium / high / xhigh / max。' })),
      acpAgentId: opt(str({ description: 'add 可选：外部 ACP 智能体 id，如 antigravity/codex/codebuddy；与 model/thinkingLevel 互斥，v1 不支持 fork。' })),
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
      const swarms = services.swarms;
      if (!swarms) return { output: [{ type: 'text' as const, text: 'Swarm服务未启用。' }], isError: true };
      const conversationId = conversationKey(api.conversationId);
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (thread?.kind !== 'dm') {
        return { output: [{ type: 'text' as const, text: 'swarm 管理工具只能在主对话中使用。' }], isError: true };
      }
      // D260：会话文档 kind 之外再向平台确认这是该 Bot 真正的主对话（非工单 / 分身 / sw: / 定时会话）。
      if (!(await services.isBotDm(thread.botId, conversationId))) {
        return { output: [{ type: 'text' as const, text: 'swarm 管理工具只能在主对话中使用。' }], isError: true };
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      return toToolResult(await runSwarmManagementTool(swarms, { botId: thread.botId, conversationId }, args));
    },
  });

  const swarmPost = defineTool({
    name: 'swarm_post',
    deferred: true,
    description: renderPrompt('tools/swarm_post'),
    parameters: obj({
      body: str({ description: '消息正文（最长 8192 字；长日志请落文件只贴路径和摘要）。' }),
      mentions: opt(arr(str(), { description: '额外要唤醒的成员名列表（自动与正文 @ 合并去重）。' })),
      kind: opt(str({ description: '消息类型：brief / update / question / handoff / verdict。' })),
      replyToSeq: opt(num({ description: '回复的消息板序号。' })),
      urgent: opt(bool({ description: 'true 时对正在执行的成员尝试 steer 插话。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const swarms = services.swarms;
      if (!swarms) return { output: [{ type: 'text' as const, text: 'Swarm服务未启用。' }], isError: true };
      const conversationId = conversationKey(api.conversationId);
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (thread?.kind !== 'dm') {
        return { output: [{ type: 'text' as const, text: '当前会话不是主对话协调者。' }], isError: true };
      }
      if (!(await services.isBotDm(thread.botId, conversationId))) {
        return { output: [{ type: 'text' as const, text: '当前会话不是主对话协调者。' }], isError: true };
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      return toToolResult(await runSwarmPostTool(swarms, { botId: thread.botId, conversationId }, args));
    },
  });

  const swarmRead = defineTool({
    name: 'swarm_read',
    deferred: true,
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
      const swarms = services.swarms;
      if (!swarms) return { output: [{ type: 'text' as const, text: 'Swarm服务未启用。' }], isError: true };
      const conversationId = conversationKey(api.conversationId);
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (thread?.kind !== 'dm') {
        return { output: [{ type: 'text' as const, text: '当前会话不是主对话协调者。' }], isError: true };
      }
      if (!(await services.isBotDm(thread.botId, conversationId))) {
        return { output: [{ type: 'text' as const, text: '当前会话不是主对话协调者。' }], isError: true };
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      return toToolResult(await runSwarmReadTool(swarms, { botId: thread.botId, conversationId }, args));
    },
  });

  return defineExtension({
    name: 'swarm',
    tools: [swarmTool, swarmPost, swarmRead],
  });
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
      brief: opt(str({ description: 'add 必填：下级成员初始任务书，自包含并自动 @下级成员。' })),
      model: opt(str({ description: 'add 可选：原生模型 provider/modelId 或唯一模型 id。' })),
      thinkingLevel: opt(str({ description: 'add 可选：off / minimal / low / medium / high / xhigh / max。' })),
      acpAgentId: opt(str({ description: 'add 可选：外部 ACP 智能体 id（与 model / thinkingLevel 互斥）。' })),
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
      mentions: opt(arr(str(), { description: '要唤醒的成员名列表（成员向直属上级/顶层 coordinator 汇报，禁止 @all）。' })),
      kind: opt(str({ description: '消息类型：brief / update / question / handoff / verdict。' })),
      replyToSeq: opt(num({ description: '回复的消息板序号。' })),
      urgent: opt(bool({ description: 'true 时对正在执行的成员尝试 steer 插话。' })),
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
