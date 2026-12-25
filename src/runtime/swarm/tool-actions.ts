/**
 * Swarm 工具动作共享模块：DM 侧原生插件（`src/plugins/swarm.ts`）与 ACP 平台 bridge 复用同一份
 * execute 逻辑与输出文案。**鉴权不在这里**：调用方（DM 插件 / bridge）先完成会话种类与归属校验，
 * 再把 `actor`（botId + conversationId）交给这里。
 *
 * `runSwarmPostTool` / `runSwarmReadTool` / `runSwarmStatusTool` 会按 `actor.conversationId` 自动判别上下文：
 * - 成员会话（`swarms.getMemberByConversation` 命中）：作者=成员名，`mentionsMe` 指该成员；
 * - DM 会话：走 `getActiveSwarm(conversationId)`，作者=`coordinator`。
 */
import type { SwarmDetailView, SwarmMemberView, SwarmMessageKind, SwarmOverviewGroupStatus, SwarmVerdict } from '../../contracts/swarm.js';
import { DM_RELAY_MARKER, isDmRelayMessage, neutralizeSwarmBoardBody } from './mentions.js';
import type { SwarmService } from './service.js';
import { formatVerdictHeaderTag } from './verdict.js';

export interface SwarmToolActor {
  botId: string;
  conversationId: string;
  /** 调用来自协调者独立工作会话（`swc:`）：禁止 create，错误文案按工作会话口径。 */
  fromCoordinatorSession?: boolean;
}

export interface SwarmToolResult {
  text: string;
  isError?: boolean;
}

export const SWARM_ACTION_DESCRIPTION_DM =
  '操作类型：create / status / models / add / model / overview / pause / resume / kill / close（create 仅在用户明确要求开启 Swarm 时使用）。';
export const SWARM_ACTION_DESCRIPTION_COORDINATOR =
  '操作类型：status / models / add / model / overview / pause / resume / kill / close（工作会话不能 create）。';
export const SWARM_TITLE_DESCRIPTION_MANAGER =
  'create 可选：Swarm 标题（默认取 goal 首行）；add 建议填写：成员负责内容的一句短说明（约 40 字内，如“修回滚和发布的 bug”，随进展快照与成员卡片展示）。';
export const SWARM_TITLE_DESCRIPTION_MEMBER =
  'add 建议填写：下级成员负责内容的一句短说明（约 40 字内，如“修回滚和发布的 bug”，随进展快照与成员卡片展示）。';

const BOARD_KINDS = new Set<SwarmMessageKind>(['brief', 'update', 'question', 'handoff', 'verdict']);
const GROUP_STATUSES = new Set<SwarmOverviewGroupStatus>(['pending', 'in_progress', 'done', 'blocked']);

export function formatSwarmStatusText(detail: SwarmDetailView): string {
  const lines = [
    `Swarm：${detail.title}（\`${detail.id}\`）`,
    `状态：${detail.status}${detail.pauseReason ? `（${detail.pauseReason}）` : ''}`,
    `目标：${detail.goal}`,
    `环境：${detail.envId || 'local'}`,
    ...(detail.workDir ? [`工作目录：${detail.workDir}`] : []),
    `预算：成员 ${detail.memberCounts.total - detail.memberCounts.killed}/${detail.maxMembers} · 并发上限 ${detail.maxConcurrent} · 层级上限 ${detail.maxDepth ?? 2} · 单成员下级上限 ${detail.maxChildrenPerMember ?? 6} · Bot 消息 ${detail.botMessageCount}/${detail.maxBoardMessages} · 连续自动唤醒 ${detail.autoWakeCount}/${detail.maxAutoWakes} · 当前 seq=${detail.boardSeq}`,
  ];
  if (detail.members.length === 0) {
    lines.push('成员：（暂无成员分身）');
  } else {
    lines.push('成员花名册：');
    for (const m of detail.members) {
      const model = m.acpAgentId
        ? `ACP:${m.acpAgentId}${m.modelId ? `/${m.modelId}` : ''}`
        : m.modelId
          ? `${m.modelProvider ? `${m.modelProvider}/` : ''}${m.modelId}`
          : '默认';
      const extra = [
        `L${m.depth ?? 1}`,
        m.parentName ? `父:${m.parentName}` : '',
        m.role,
        m.state,
        `模型:${model}`,
        m.thinkingLevel ? `思考:${m.thinkingLevel}` : '',
        m.forkedFrom ? `fork:${m.forkedFrom}` : '',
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

/** `swarm_read` 单次输出上限（约 48KB）：按整条消息累加，超出整条截断并给出 afterSeq 续读游标。 */
export const MAX_READ_BYTES = 48 * 1024;

export function formatMessagesText(
  messages: ReadonlyArray<{
    seq: number;
    author: string;
    kind: string;
    verdict?: SwarmVerdict;
    reviewed?: string[];
    mentions: string[];
    body: string;
    urgent: boolean;
  }>,
): string {
  if (messages.length === 0) return '没有符合条件的消息板记录。';
  const blocks = messages.map((msg) => {
    const mentionSuffix = msg.mentions.length > 0 ? ` → @${msg.mentions.join(' @')}` : '';
    const urgentTag = msg.urgent ? ' [urgent]' : '';
    const relayTag = isDmRelayMessage(msg) ? ` ${DM_RELAY_MARKER}` : '';
    const safeBody = neutralizeSwarmBoardBody(msg.body);
    const kindTag = formatVerdictHeaderTag(msg);
    return `#${msg.seq} ${msg.author} (${kindTag})${urgentTag}${relayTag}${mentionSuffix}\n${safeBody}`;
  });
  const separator = '\n\n---\n\n';
  const separatorBytes = Buffer.byteLength(separator, 'utf8');
  const kept: string[] = [];
  let bytes = 0;
  let droppedAtSeq: number | undefined;
  for (let idx = 0; idx < blocks.length; idx += 1) {
    const block = blocks[idx]!;
    const blockBytes = Buffer.byteLength(block, 'utf8');
    const extra = kept.length > 0 ? separatorBytes + blockBytes : blockBytes;
    if (kept.length > 0 && bytes + extra > MAX_READ_BYTES) {
      droppedAtSeq = messages[idx]!.seq;
      break;
    }
    kept.push(block);
    bytes += extra;
  }
  const firstKeptSeq = messages[0]!.seq;
  const lastKeptSeq = messages[kept.length - 1]!.seq;
  let text = kept.join(separator);
  const notes = [`本次返回 #${firstKeptSeq}–#${lastKeptSeq}（共 ${kept.length} 条）`];
  if (firstKeptSeq > 1) {
    notes.push(`更早消息用 swarm_read({ beforeSeq: ${firstKeptSeq} })`);
  }
  if (droppedAtSeq !== undefined) {
    notes.push(`输出已达约 48KB 上限，继续读取请调用 swarm_read({ afterSeq: ${lastKeptSeq} })`);
  }
  text += `\n\n（${notes.join('；')}）`;
  return text;
}

export function parseKind(raw: unknown): SwarmMessageKind | undefined {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return BOARD_KINDS.has(s as SwarmMessageKind) ? (s as SwarmMessageKind) : undefined;
}

function postBodyOf(args: Record<string, unknown>) {
  return {
    body: String(args.body ?? ''),
    kind: parseKind(args.kind),
    ...(args.verdict !== undefined ? { verdict: args.verdict } : {}),
    ...(args.reviewed !== undefined ? { reviewed: args.reviewed } : {}),
    mentions: Array.isArray(args.mentions) ? args.mentions.map((m) => String(m)) : undefined,
    replyToSeq: typeof args.replyToSeq === 'number' ? args.replyToSeq : undefined,
    urgent: args.urgent === true,
  };
}

function readOptionsOf(args: Record<string, unknown>, mentionsMember?: string) {
  const afterSeq =
    typeof args.afterSeq === 'number' && Number.isFinite(args.afterSeq) ? Math.max(0, Math.floor(args.afterSeq)) : undefined;
  const beforeSeq =
    typeof args.beforeSeq === 'number' && Number.isFinite(args.beforeSeq) && args.beforeSeq >= 1
      ? Math.floor(args.beforeSeq)
      : undefined;
  const explicitRange = afterSeq !== undefined || beforeSeq !== undefined;
  const tail = args.tail === true || (args.tail !== false && !explicitRange);
  return {
    afterSeq: afterSeq ?? 0,
    ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    ...(tail ? { tail: true } : {}),
    limit: typeof args.limit === 'number' ? Math.max(1, Math.min(100, Math.floor(args.limit))) : 30,
    author: typeof args.author === 'string' && args.author.trim() ? args.author.trim().toLowerCase() : undefined,
    mentionsMember,
  };
}

function errorResult(text: string): SwarmToolResult {
  return { text, isError: true };
}

export type SwarmToolContext =
  | { kind: 'member'; member: SwarmMemberView }
  | { kind: 'coordinator'; swarm: SwarmDetailView }
  | { kind: 'coordinator_closed'; swarm: SwarmDetailView }
  | { kind: 'none' };

/** 按会话反查 Swarm 工具上下文：成员 → 进行中协调者/工作会话 → 已结束协调者工作会话 → none。 */
export function resolveSwarmToolContext(swarms: SwarmService, conversationId: string): SwarmToolContext {
  const member = swarms.getMemberByConversation(conversationId);
  if (member) return { kind: 'member', member };
  const active = swarms.getActiveSwarm(conversationId);
  if (active) return { kind: 'coordinator', swarm: active };
  const closed =
    typeof swarms.getSwarmByWorkConversation === 'function'
      ? swarms.getSwarmByWorkConversation(conversationId)
      : undefined;
  if (closed) return { kind: 'coordinator_closed', swarm: closed };
  return { kind: 'none' };
}

function noActiveSwarmResult(swarms: SwarmService, actor: SwarmToolActor, withCreateHint: boolean): SwarmToolResult {
  const context = resolveSwarmToolContext(swarms, actor.conversationId);
  if (context.kind === 'coordinator_closed' || actor.fromCoordinatorSession) {
    if (context.kind === 'coordinator_closed') {
      const label = context.swarm.status === 'cancelled' ? '取消' : '收口';
      return errorResult(`Swarm「${context.swarm.title}」已${label}，无法再操作。`);
    }
    return errorResult('当前会话所属的 Swarm 未在进行中（可能已收口或取消）。');
  }
  return errorResult(
    withCreateHint
      ? '当前主对话没有进行中的Swarm。如需开启，用 swarm({ action: "create", goal })；用户也可以用 /skill:swarm <任务> 发起。'
      : '当前主对话没有进行中的Swarm。',
  );
}

export async function runSwarmManagementTool(
  swarms: SwarmService,
  actor: SwarmToolActor,
  args: Record<string, unknown>,
): Promise<SwarmToolResult> {
  const { botId, conversationId } = actor;
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
  if (action === 'create') {
    if (actor.fromCoordinatorSession) {
      return errorResult(
        'create 只能在用户主对话中发起；本会话请用 status / add / model / overview / pause / resume / kill / close。',
      );
    }
    const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
    if (!goal) {
      return errorResult('create 需要非空的 goal（Swarm 总目标）。');
    }
    const res = await swarms.createSwarm({
      botId,
      conversationId,
      goal,
      title: typeof args.title === 'string' ? args.title : undefined,
      ...(typeof args.workDir === 'string' ? { workDir: args.workDir } : {}),
      skipKickoff: true,
    });
    if (!res.ok) {
      return errorResult(res.message);
    }
    const { swarm } = res;
    const deadlineMin = swarm.deadlineAt
      ? Math.max(1, Math.round((swarm.deadlineAt - swarm.createdAt) / 60_000))
      : 0;
    const lines = [
      `Swarm 已创建：${swarm.title}（\`${swarm.id}\`）`,
      `目标：${swarm.goal}`,
      `环境：${swarm.envId || 'local'}`,
      ...(swarm.workDir ? [`工作目录：${swarm.workDir}`] : []),
      `预算：成员上限 ${swarm.maxMembers} · 并发上限 ${swarm.maxConcurrent} · 层级上限 ${swarm.maxDepth ?? 2} · 单成员下级上限 ${swarm.maxChildrenPerMember ?? 6} · Bot 消息上限 ${swarm.maxBoardMessages} · 连续自动唤醒上限 ${swarm.maxAutoWakes}${deadlineMin ? ` · 截止 ${deadlineMin} 分钟` : ''}`,
      '已写入主对话 Swarm 锚点卡（尚未启动协调者工作会话，不会自动拆活）。',
      '下一步：请立刻在当前回合拆解任务并调用 swarm({ action: "add", ... }) 添加首批成员（可一次并行多个 add，或用 tasks/n 批量分片；按需调用 overview），派完即回复用户并结束本轮，不要 sleep 或轮询 status 等待。协调者工作会话（swc:）会在首次收到 @coordinator 或全员待命唤醒时懒创建并接管后续板面循环。需要协作编排规范时可 skill_read("swarm")。',
    ];
    return { text: lines.join('\n') };
  }
  if (action === 'models') {
    const res = swarms.listAvailableModels(botId);
    return res.ok ? { text: res.text } : errorResult(res.message);
  }
  const active = swarms.getActiveSwarm(conversationId);
  if (!active) {
    return noActiveSwarmResult(swarms, actor, true);
  }

  if (action === 'status') {
    return { text: formatSwarmStatusText(active) };
  }
  if (action === 'add') {
    const res = await swarms.addMembers({
      swarmId: active.id,
      name: String(args.name ?? ''),
      brief: String(args.brief ?? ''),
      title: typeof args.title === 'string' ? args.title : undefined,
      role: args.role === 'verifier' ? 'verifier' : 'worker',
      model: typeof args.model === 'string' ? args.model : undefined,
      thinkingLevel: typeof args.thinkingLevel === 'string' ? args.thinkingLevel : undefined,
      acpAgentId: typeof args.acpAgentId === 'string' ? args.acpAgentId : undefined,
      fork: typeof args.fork === 'string' ? args.fork : undefined,
      n: typeof args.n === 'number' ? args.n : undefined,
      tasks: Array.isArray(args.tasks) ? args.tasks.map((item) => String(item)) : undefined,
    });
    return res.ok ? { text: res.message } : errorResult(res.message);
  }
  if (action === 'model') {
    const res = await swarms.switchMemberModel({
      swarmId: active.id,
      name: String(args.name ?? '').trim().toLowerCase(),
      model: typeof args.model === 'string' ? args.model : undefined,
      thinkingLevel: typeof args.thinkingLevel === 'string' ? args.thinkingLevel : undefined,
      wake: args.wake === true,
    });
    return res.ok ? { text: res.message } : errorResult(res.message);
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
    return res.ok ? { text: res.message } : errorResult(res.message);
  }
  if (action === 'pause') {
    const rawReason = typeof args.reason === 'string' ? args.reason.replace(/\s+/g, ' ').trim() : '';
    const reasonChars = Array.from(rawReason);
    const pauseReason = reasonChars.length > 300 ? `${reasonChars.slice(0, 300).join('')}…` : rawReason;
    const res = await swarms.pauseSwarm(active.id, pauseReason || 'coordinator_paused', {
      excludeMember: 'coordinator',
    });
    if (!res.ok) return errorResult(res.message);
    if (actor.fromCoordinatorSession && res.changed) {
      const text = `Swarm「${active.title}」已由协调者暂停${pauseReason ? `：${pauseReason}` : ''}。可在 Swarm 面板恢复或收口，或直接在这里告诉我。`;
      await swarms.notifyUserDm(active.id, text, {
        event: 'paused',
        ...(pauseReason ? { pauseReason } : {}),
      });
    }
    return { text: res.message };
  }
  if (action === 'resume') {
    const res = await swarms.resumeSwarm(active.id, { resetBudget: args.resetBudget === true });
    return res.ok ? { text: res.message } : errorResult(res.message);
  }
  if (action === 'kill') {
    const res = await swarms.killMember({
      swarmId: active.id,
      name: String(args.name ?? '').trim().toLowerCase(),
      reason: typeof args.reason === 'string' ? args.reason : undefined,
    });
    return res.ok ? { text: res.message } : errorResult(res.message);
  }
  if (action === 'close') {
    const res = await swarms.closeSwarm({
      swarmId: active.id,
      outcome: args.outcome === 'cancelled' ? 'cancelled' : 'completed',
      summary: typeof args.summary === 'string' ? args.summary : undefined,
      excludeMember: 'coordinator',
      wakeDm: Boolean(actor.fromCoordinatorSession),
    });
    return res.ok ? { text: res.message } : errorResult(res.message);
  }
  return errorResult(`未知 action「${action}」：可选 create / status / models / add / model / overview / pause / resume / kill / close。`);
}

/**
 * Swarm 成员会话（`sw:`）的受控 `swarm` 工具动作：
 * 仅允许 `status` / `models` / `add`（分裂下级，服务端强制写入 parentName=自己）/ `kill`（仅限自己子树）。
 * 全局控制（create / pause / resume / close / overview / model）仍仅归主对话协调者。
 */
export async function runSwarmMemberManagementTool(
  swarms: SwarmService,
  actor: SwarmToolActor,
  args: Record<string, unknown>,
): Promise<SwarmToolResult> {
  const member = swarms.getMemberByConversation(actor.conversationId);
  if (!member) return errorResult('当前会话不是Swarm成员会话。');
  const detail = swarms.getSwarm(member.swarmId);
  if (!detail) return errorResult('所属Swarm不存在。');
  if (member.state === 'killed') return errorResult('当前成员已被终止，不能继续操作Swarm。');

  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
  if (action === 'status') {
    return { text: formatSwarmStatusText(detail) };
  }
  if (action === 'models') {
    const res = swarms.listAvailableModels(actor.botId);
    return res.ok ? { text: res.text } : errorResult(res.message);
  }
  if (action === 'add') {
    const res = await swarms.addMembers({
      swarmId: member.swarmId,
      parentName: member.name,
      name: String(args.name ?? ''),
      brief: String(args.brief ?? ''),
      title: typeof args.title === 'string' ? args.title : undefined,
      role: args.role === 'verifier' ? 'verifier' : 'worker',
      model: typeof args.model === 'string' ? args.model : undefined,
      thinkingLevel: typeof args.thinkingLevel === 'string' ? args.thinkingLevel : undefined,
      acpAgentId: typeof args.acpAgentId === 'string' ? args.acpAgentId : undefined,
      fork: typeof args.fork === 'string' ? args.fork : undefined,
      n: typeof args.n === 'number' ? args.n : undefined,
      tasks: Array.isArray(args.tasks) ? args.tasks.map((item) => String(item)) : undefined,
    });
    return res.ok ? { text: res.message } : errorResult(res.message);
  }
  if (action === 'kill') {
    const res = await swarms.killMember({
      swarmId: member.swarmId,
      name: String(args.name ?? '').trim().toLowerCase(),
      reason: typeof args.reason === 'string' ? args.reason : undefined,
      actorName: member.name,
    });
    return res.ok ? { text: res.message } : errorResult(res.message);
  }
  return errorResult(
    'Swarm 成员仅允许调用 add（分裂下级）/ kill（终止自己下级）/ status / models；create、overview、model、pause、resume、close 仅归主对话协调者。',
  );
}

export async function runSwarmPostTool(
  swarms: SwarmService,
  actor: SwarmToolActor,
  args: Record<string, unknown>,
): Promise<SwarmToolResult> {
  const member = swarms.getMemberByConversation(actor.conversationId);
  if (member) {
    const detail = swarms.getSwarm(member.swarmId);
    if (!detail) return errorResult('所属Swarm不存在。');
    if (member.state === 'killed') return errorResult('当前成员已被终止，不能继续操作Swarm。');
    const res = await swarms.postMessage({ swarmId: member.swarmId, author: member.name, ...postBodyOf(args) });
    return res.ok ? { text: res.message } : errorResult(res.message);
  }
  const active = swarms.getActiveSwarm(actor.conversationId);
  if (!active) return noActiveSwarmResult(swarms, actor, false);
  const isMainDm =
    !actor.fromCoordinatorSession &&
    actor.conversationId === active.coordinatorConversationId &&
    actor.conversationId !== active.coordinatorWorkConversationId;
  const res = await swarms.postMessage({
    swarmId: active.id,
    author: 'coordinator',
    ...(isMainDm ? { allowSelfCoordinatorMention: true } : {}),
    ...postBodyOf(args),
  });
  return res.ok ? { text: res.message } : errorResult(res.message);
}

export async function runSwarmReadTool(
  swarms: SwarmService,
  actor: SwarmToolActor,
  args: Record<string, unknown>,
): Promise<SwarmToolResult> {
  const member = swarms.getMemberByConversation(actor.conversationId);
  if (member) {
    const detail = swarms.getSwarm(member.swarmId);
    if (!detail) return errorResult('所属Swarm不存在。');
    if (member.state === 'killed') return errorResult('当前成员已被终止，不能继续操作Swarm。');
    const mentionsMember = args.mentionsMe === true ? member.name : undefined;
    return { text: formatMessagesText(swarms.listMessages(member.swarmId, readOptionsOf(args, mentionsMember))) };
  }
  const active = swarms.getActiveSwarm(actor.conversationId);
  if (!active) return noActiveSwarmResult(swarms, actor, false);
  const mentionsMember = args.mentionsMe === true ? 'coordinator' : undefined;
  return { text: formatMessagesText(swarms.listMessages(active.id, readOptionsOf(args, mentionsMember))) };
}

export async function runSwarmStatusTool(
  swarms: SwarmService,
  actor: SwarmToolActor,
  _args: Record<string, unknown>,
): Promise<SwarmToolResult> {
  const member = swarms.getMemberByConversation(actor.conversationId);
  if (member) {
    const detail = swarms.getSwarm(member.swarmId);
    if (!detail) return errorResult('所属Swarm不存在。');
    if (member.state === 'killed') return errorResult('当前成员已被终止，不能继续操作Swarm。');
    return { text: formatSwarmStatusText(detail) };
  }
  const active = swarms.getActiveSwarm(actor.conversationId);
  if (!active) return noActiveSwarmResult(swarms, actor, false);
  return { text: formatSwarmStatusText(active) };
}
