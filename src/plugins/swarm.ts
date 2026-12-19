import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { arr, bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import { AppThread } from '../domain/docs.js';
import { conversationKey } from '../domain/conversation-id.js';
import { renderPrompt } from '../prompts/render.js';
import type { PluginServices } from '../runtime/services.js';
import { isSwarmMemberSession, parseSwarmTaskId } from '../runtime/session-kind.js';
import { SWARM_WORKER_EXTENSION } from '../runtime/threads/extensions.js';
import type { SwarmMessageKind, SwarmOverviewGroupStatus } from '../contracts/swarm.js';

const BOARD_KINDS = new Set<SwarmMessageKind>(['brief', 'update', 'question', 'handoff', 'verdict']);
const GROUP_STATUSES = new Set<SwarmOverviewGroupStatus>(['pending', 'in_progress', 'done', 'blocked']);

function formatSwarmStatusText(detail: NonNullable<ReturnType<NonNullable<PluginServices['swarms']>['getSwarm']>>): string {
  const lines = [
    `Swarm：${detail.title}（\`${detail.id}\`）`,
    `状态：${detail.status}${detail.pauseReason ? `（${detail.pauseReason}）` : ''}`,
    `目标：${detail.goal}`,
    ...(detail.repoPath ? [`工作区：env=${detail.envId || 'local'} · repo=${detail.repoPath}`] : []),
    `预算：成员 ${detail.memberCounts.total - detail.memberCounts.killed}/${detail.maxMembers} · 并发上限 ${detail.maxConcurrent} · Bot 消息 ${detail.botMessageCount}/${detail.maxBoardMessages} · 连续自动唤醒 ${detail.autoWakeCount}/${detail.maxAutoWakes} · 当前 seq=${detail.boardSeq}`,
  ];
  if (detail.members.length === 0) {
    lines.push('成员：（暂无成员分身）');
  } else {
    lines.push('成员花名册：');
    for (const m of detail.members) {
      const model = m.modelId ? `${m.modelProvider ? `${m.modelProvider}/` : ''}${m.modelId}` : '默认';
      const extra = [
        m.role,
        m.state,
        `模型:${model}`,
        m.thinkingLevel ? `思考:${m.thinkingLevel}` : '',
        m.forkedFrom ? `fork:${m.forkedFrom}` : '',
        m.workspaceMode === 'worktree' ? `worktree:${m.workspaceBranch || m.workspacePath}` : '',
        `已读#${m.lastReadSeq}`,
        `唤醒${m.wakeCount}次`,
      ]
        .filter(Boolean)
        .join(' · ');
      lines.push(`- ${m.name} [${extra}]${m.error ? `（错误：${m.error}）` : ''}`);
    }
  }
  return lines.join('\n');
}

function formatMessagesText(
  messages: ReadonlyArray<{ seq: number; author: string; kind: string; mentions: string[]; body: string; urgent: boolean }>,
): string {
  if (messages.length === 0) return '没有符合条件的消息板记录。';
  return messages
    .map((msg) => {
      const mentionSuffix = msg.mentions.length > 0 ? ` → @${msg.mentions.join(' @')}` : '';
      const urgentTag = msg.urgent ? ' [urgent]' : '';
      return `#${msg.seq} ${msg.author} (${msg.kind})${urgentTag}${mentionSuffix}\n${msg.body}`;
    })
    .join('\n\n---\n\n');
}

function parseKind(raw: unknown): SwarmMessageKind | undefined {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return BOARD_KINDS.has(s as SwarmMessageKind) ? (s as SwarmMessageKind) : undefined;
}

/**
 * 主对话（DM）侧 Swarm 协作管理扩展（所有工具 `deferred: true`，普通闲聊零额外请求体开销）。
 * 仅主对话协调者可用；`create` 仅在用户明确要求开启 Swarm（如 `/skill:swarm <任务>`）时调用。
 */
export function createSwarmPlugin(services: PluginServices) {
  const swarmTool = defineTool({
    name: 'swarm',
    deferred: true,
    description: renderPrompt('tools/swarm'),
    parameters: obj({
      action: str({
        description:
          '操作类型：create / status / models / add / model / overview / pause / resume / kill / close（create 仅在用户明确要求开启 Swarm 时使用）。',
      }),
      goal: opt(str({ description: 'create 必填：Swarm 总目标，写清要交付的内容与验收方式。' })),
      title: opt(str({ description: 'create 可选：Swarm 标题，默认取 goal 首行。' })),
      repoPath: opt(str({ description: 'create 可选：绑定仓库的绝对路径（成员 worktree 隔离用）；省略则不绑仓库。' })),
      envId: opt(str({ description: 'create 可选：运行环境 id（local 或远程环境）；省略则用 Bot 默认环境。' })),
      name: opt(str({ description: '成员名（add/model/kill 使用）：小写字母/数字/-/_，1–24 位。' })),
      brief: opt(str({ description: 'add 必填：分身初始任务书，自包含并自动发到消息板 @成员。' })),
      role: opt(str({ description: 'add 可选：worker（默认）或 verifier。' })),
      model: opt(str({ description: 'add/model 可选：模型引用 provider/modelId 或唯一模型 id。' })),
      thinkingLevel: opt(str({ description: 'add/model 可选：off / minimal / low / medium / high / xhigh / max。' })),
      fork: opt(str({ description: 'add 可选：coordinator 或已有成员名，继承其会话上下文。' })),
      workspace: opt(str({ description: 'add 可选：inherit（默认）或 worktree（独立 git worktree 隔离，需启动时配置仓库路径）。' })),
      n: opt(num({ description: 'add 可选：批量创建同质分身数量（n>1 时生成 <name>-1..n；n=1 时直接用 <name>）。' })),
      tasks: opt(arr(str(), { description: 'add 可选：按分片任务列表创建 <name>-1..k。' })),
      wake: opt(bool({ description: 'model 可选：切换模型后是否立刻唤醒该成员。' })),
      reason: opt(str({ description: 'pause/kill 可选：原因说明。' })),
      force: opt(bool({ description: 'kill 可选：若成员 worktree 存在未提交改动或未合并提交，是否强制终止并移除目录（默认 false）。' })),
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
    }),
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
      const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
      if (action === 'create') {
        const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
        if (!goal) {
          return { output: [{ type: 'text' as const, text: 'create 需要非空的 goal（Swarm 总目标）。' }], isError: true };
        }
        const res = await swarms.createSwarm({
          botId: thread.botId,
          conversationId,
          goal,
          title: typeof args.title === 'string' ? args.title : undefined,
          repoPath: typeof args.repoPath === 'string' ? args.repoPath : undefined,
          envId: typeof args.envId === 'string' ? args.envId : undefined,
          skipKickoff: true,
        });
        if (!res.ok) {
          return { output: [{ type: 'text' as const, text: res.message }], isError: true };
        }
        const { swarm } = res;
        const deadlineMin = swarm.deadlineAt
          ? Math.max(1, Math.round((swarm.deadlineAt - swarm.createdAt) / 60_000))
          : 0;
        const lines = [
          `Swarm 已创建：${swarm.title}（\`${swarm.id}\`）`,
          `目标：${swarm.goal}`,
          `环境：${swarm.envId || 'local'}${swarm.repoPath ? ` · 仓库：${swarm.repoPath}` : ''}`,
          `预算：成员上限 ${swarm.maxMembers} · 并发上限 ${swarm.maxConcurrent} · Bot 消息上限 ${swarm.maxBoardMessages} · 连续自动唤醒上限 ${swarm.maxAutoWakes}${deadlineMin ? ` · 截止 ${deadlineMin} 分钟` : ''}`,
          '已写入主对话 Swarm 锚点卡；请继续按 swarm 技能流程拆解任务、添加成员。',
        ];
        return { output: [{ type: 'text' as const, text: lines.join('\n') }] };
      }
      if (action === 'models') {
        const res = swarms.listAvailableModels(thread.botId);
        return { output: [{ type: 'text' as const, text: res.ok ? res.text : res.message }], isError: !res.ok };
      }
      const active = swarms.getActiveSwarm(conversationId);
      if (!active) {
        return {
          output: [{ type: 'text' as const, text: '当前主对话没有进行中的Swarm。如需开启，用 swarm({ action: "create", goal })；用户也可以用 /skill:swarm <任务> 发起。' }],
          isError: true,
        };
      }

      if (action === 'status') {
        return { output: [{ type: 'text' as const, text: formatSwarmStatusText(active) }] };
      }
      if (action === 'add') {
        const res = await swarms.addMembers({
          swarmId: active.id,
          name: String(args.name ?? ''),
          brief: String(args.brief ?? ''),
          role: args.role === 'verifier' ? 'verifier' : 'worker',
          model: typeof args.model === 'string' ? args.model : undefined,
          thinkingLevel: typeof args.thinkingLevel === 'string' ? args.thinkingLevel : undefined,
          fork: typeof args.fork === 'string' ? args.fork : undefined,
          workspace: args.workspace === 'worktree' ? 'worktree' : 'inherit',
          n: typeof args.n === 'number' ? args.n : undefined,
          tasks: Array.isArray(args.tasks) ? args.tasks.map((item) => String(item)) : undefined,
        });
        return { output: [{ type: 'text' as const, text: res.message }], isError: !res.ok };
      }
      if (action === 'model') {
        const res = await swarms.switchMemberModel({
          swarmId: active.id,
          name: String(args.name ?? '').trim().toLowerCase(),
          model: typeof args.model === 'string' ? args.model : undefined,
          thinkingLevel: typeof args.thinkingLevel === 'string' ? args.thinkingLevel : undefined,
          wake: args.wake === true,
        });
        return { output: [{ type: 'text' as const, text: res.message }], isError: !res.ok };
      }
      if (action === 'overview') {
        const clip = (raw: unknown, max: number): string => Array.from(String(raw ?? '').trim()).slice(0, max).join('');
        const groups = Array.isArray(args.groups)
          ? args.groups.slice(0, 12).map((g) => {
              const rec = (g ?? {}) as Record<string, unknown>;
              const status = typeof rec.status === 'string' && GROUP_STATUSES.has(rec.status as SwarmOverviewGroupStatus)
                ? (rec.status as SwarmOverviewGroupStatus)
                : 'pending';
              const note = typeof rec.note === 'string' ? clip(rec.note, 500) : '';
              return {
                id: clip(rec.id, 64) || 'group',
                title: clip(rec.title, 120) || '未命名分组',
                status,
                ...(Array.isArray(rec.members)
                  ? { members: rec.members.slice(0, 32).map((m) => clip(m, 24)).filter(Boolean) }
                  : {}),
                ...(note ? { note } : {}),
              };
            })
          : undefined;
        const res = swarms.updateOverview({
          swarmId: active.id,
          summary: typeof args.summary === 'string' ? clip(args.summary, 1000) : undefined,
          ...(groups !== undefined ? { groups } : {}),
        });
        return { output: [{ type: 'text' as const, text: res.message }], isError: !res.ok };
      }
      if (action === 'pause') {
        const res = await swarms.pauseSwarm(
          active.id,
          typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'coordinator_paused',
          { excludeMember: 'coordinator' },
        );
        return { output: [{ type: 'text' as const, text: res.message }], isError: !res.ok };
      }
      if (action === 'resume') {
        const res = await swarms.resumeSwarm(active.id, { resetBudget: args.resetBudget === true });
        return { output: [{ type: 'text' as const, text: res.message }], isError: !res.ok };
      }
      if (action === 'kill') {
        const res = await swarms.killMember({
          swarmId: active.id,
          name: String(args.name ?? '').trim().toLowerCase(),
          reason: typeof args.reason === 'string' ? args.reason : undefined,
          force: args.force === true,
        });
        return { output: [{ type: 'text' as const, text: res.message }], isError: !res.ok };
      }
      if (action === 'close') {
        const res = await swarms.closeSwarm({
          swarmId: active.id,
          outcome: args.outcome === 'cancelled' ? 'cancelled' : 'completed',
          summary: typeof args.summary === 'string' ? args.summary : undefined,
          excludeMember: 'coordinator',
        });
        return { output: [{ type: 'text' as const, text: res.message }], isError: !res.ok };
      }
      return {
        output: [{ type: 'text' as const, text: `未知 action「${action}」：可选 create / status / models / add / model / overview / pause / resume / kill / close。` }],
        isError: true,
      };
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
      const active = swarms.getActiveSwarm(conversationId);
      if (!active) {
        return { output: [{ type: 'text' as const, text: '当前主对话没有进行中的Swarm。' }], isError: true };
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const res = await swarms.postMessage({
        swarmId: active.id,
        author: 'coordinator',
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
    deferred: true,
    description: renderPrompt('tools/swarm_read'),
    parameters: obj({
      afterSeq: opt(num({ description: '只读取大于该序号的消息，默认 0。' })),
      limit: opt(num({ description: '返回条数上限（1–100，默认 30）。' })),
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
      const active = swarms.getActiveSwarm(conversationId);
      if (!active) {
        return { output: [{ type: 'text' as const, text: '当前主对话没有进行中的Swarm。' }], isError: true };
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const messages = swarms.listMessages(active.id, {
        afterSeq: typeof args.afterSeq === 'number' ? args.afterSeq : 0,
        limit: typeof args.limit === 'number' ? Math.max(1, Math.min(100, Math.floor(args.limit))) : 30,
        author: typeof args.author === 'string' && args.author.trim() ? args.author.trim().toLowerCase() : undefined,
        mentionsMember: args.mentionsMe === true ? 'coordinator' : undefined,
      });
      return { output: [{ type: 'text' as const, text: formatMessagesText(messages) }] };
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
  ): Promise<{ swarmId: string; memberName: string } | { error: string }> => {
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
    return parsed;
  };

  const swarmPost = defineTool({
    name: 'swarm_post',
    description: renderPrompt('tools/swarm_post'),
    parameters: obj({
      body: str({ description: '消息正文（最长 8192 字；长日志请落文件只贴路径和摘要）。' }),
      mentions: opt(arr(str(), { description: '要唤醒的成员名列表（如 coordinator 或其他成员名，禁止 @all）。' })),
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
      afterSeq: opt(num({ description: '只读取大于该序号的消息，默认 0。' })),
      limit: opt(num({ description: '返回条数上限（1–100，默认 30）。' })),
      author: opt(str({ description: '按作者名过滤。' })),
      mentionsMe: opt(bool({ description: 'true 时仅看提及自己的消息。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      if (!services.swarms) return { output: [{ type: 'text' as const, text: 'Swarm服务未启用。' }], isError: true };
      const id = await resolveIdentity(api, ctx);
      if ('error' in id) return { output: [{ type: 'text' as const, text: id.error }], isError: true };
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const messages = services.swarms.listMessages(id.swarmId, {
        afterSeq: typeof args.afterSeq === 'number' ? args.afterSeq : 0,
        limit: typeof args.limit === 'number' ? Math.max(1, Math.min(100, Math.floor(args.limit))) : 30,
        author: typeof args.author === 'string' && args.author.trim() ? args.author.trim().toLowerCase() : undefined,
        mentionsMember: args.mentionsMe === true ? id.memberName : undefined,
      });
      return { output: [{ type: 'text' as const, text: formatMessagesText(messages) }] };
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
    tools: [swarmPost, swarmRead, swarmStatus],
  });
}
