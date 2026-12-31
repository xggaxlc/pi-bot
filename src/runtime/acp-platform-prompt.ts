import type { AcpOptionChoiceView } from '../contracts/acp.js';
import { loadEnvironments } from '../domain/environments.js';
import { loadMcpConfig } from '../domain/mcp-config.js';
import { renderSkillIndex } from '../domain/skills-index.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import { externalSourceDisplayName } from '../contracts/external-mcp.js';
import { CAPACITY_REPLACE_ONLY_PCT } from '../contracts/memory.js';
import { renderPrompt } from '../prompts/render.js';
import { parseSwarmCoordinatorTaskId, parseSwarmTaskId } from './session-kind.js';
import { stripEntryMeta, type MemoryStore } from '../memory/store.js';
import type { AcpBridgeSessionKind } from './acp-platform-bridge.js';
import { formatRemoteEnvironmentLines, renderMcpServersPrompt } from './thread-instructions.js';

export interface AcpPlatformPromptInput {
  bot: BotConfig;
  store: DomainStore;
  memory?: MemoryStore;
  sessionKind: AcpBridgeSessionKind;
  taskId?: string;
  fromBotId?: string;
  /**
   * 旧数据中的 Swarm 成员是否在独立 git worktree 里工作（线程 `cwd` 指向 worktree）；
   * 默认 inherit 成员不设置独立工作目录，不能声称「你的工作目录是独立的 git worktree」。不传按 inherit 处理。
   */
  isWorktree?: boolean;
  /**
   * Swarm 成员的直属上级名：非空 = 具体父成员；`''` = 顶层成员直属 coordinator；`undefined` = 未知（提示先查 swarm_status）。
   */
  parentName?: string;
  /** 会话标题（协调者工作会话用于带上可得的 Swarm 名称）。 */
  threadTitle?: string;
  /** 当前 ACP 智能体探测到的可用模型列表（仅 `dm` 用于提示分身可选模型）。 */
  acpModels?: readonly AcpOptionChoiceView[];
  /** 动态注册的 ACP 插件提示词段（tag 会再次校验/清洗，空正文跳过）。 */
  extraSections?: ReadonlyArray<{ tag: string; text: string }>;
}

const SAFE_EXTRA_SECTION_TAG_RE = /^[a-z][a-z0-9-]{0,63}$/;

function sanitizePromptSectionTag(rawTag: string): string | undefined {
  if (typeof rawTag !== 'string') return undefined;
  const trimmed = rawTag.trim().toLowerCase();
  if (SAFE_EXTRA_SECTION_TAG_RE.test(trimmed)) return trimmed;
  const cleaned = trimmed
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return SAFE_EXTRA_SECTION_TAG_RE.test(cleaned) ? cleaned : undefined;
}

export function buildAcpPlatformSystemPrompt(input: AcpPlatformPromptInput): string {
  const { bot, store, memory, sessionKind, taskId, fromBotId } = input;
  const sections: string[] = [];

  const titleSuffix = bot.title?.trim() ? `（定位：${bot.title.trim()}）` : '';
  sections.push(
    `<platform-identity>\n你是 pi-bot 平台中的智能体「${bot.name}」（id: ${bot.id}）${titleSuffix}。当前会话运行在外部 ACP 引擎上，并通过本地 MCP 服务接入平台能力。\n</platform-identity>`,
  );

  const soul = store.readSoul(bot.id).trim();
  if (soul) {
    sections.push(`<persona>\n${soul}\n</persona>`);
  }

  if (input.extraSections && input.extraSections.length > 0) {
    for (const extra of input.extraSections) {
      const tag = sanitizePromptSectionTag(extra.tag);
      const body = typeof extra.text === 'string' ? extra.text.trim() : '';
      if (!tag || !body) continue;
      sections.push(`<${tag}>\n${body}\n</${tag}>`);
    }
  }

  const memoryGuide = renderPrompt('memory/guide', {
    memory: { replaceOnlyPct: CAPACITY_REPLACE_ONLY_PCT },
  }).trim();
  if (memoryGuide) {
    sections.push(`<memory-guide>\n${memoryGuide}\n</memory-guide>`);
  }

  if (memory) {
    const userMem = memory.read('user', bot);
    const userBody = stripEntryMeta(userMem.text).trim();
    if (userBody) {
      sections.push(
        `<user-profile>\n以下是平台共享的用户资料（${userMem.used}/${userMem.limit} 字符）：\n${userBody}\n</user-profile>`,
      );
    }
    const botMem = memory.read('bot', bot);
    const botBody = stripEntryMeta(botMem.text).trim();
    if (botBody) {
      sections.push(
        `<bot-memory>\n以下是你的长期记忆（${botMem.used}/${botMem.limit} 字符）：\n${botBody}\n</bot-memory>`,
      );
    }
  }

  if (sessionKind === 'dm') {
    const peers = store.listBots().filter((member) => member.id !== bot.id);
    if (peers.length > 0) {
      const peerLines = peers.map((peer) => {
        const peerTitle = peer.title?.trim() ? `：${peer.title.trim()}` : '';
        const acpTag = peer.acpAgentId ? ` [ACP:${peer.acpAgentId}]` : '';
        return `- ${peer.id}（${peer.name}${peerTitle}）${acpTag}`;
      });
      sections.push(
        `<peer-bots>\n以下是同平台可协作的其他 Bot（传话/派单请使用括号前的 Bot id）：\n${peerLines.join('\n')}\n</peer-bots>`,
      );
    }
  }

  const remoteEnvs = Object.values(loadEnvironments()).filter((env) => env.enabled !== false);
  if (remoteEnvs.length > 0) {
    const envLines = formatRemoteEnvironmentLines(remoteEnvs, {
      compactHint: '仅列 ID，详情请用 env_list 查询',
    });
    sections.push(
      `<remote-environments>\n以下是平台已登记的可用远程机器（执行远程命令请显式传 machine id）：\n${envLines}\n</remote-environments>`,
    );
  }

  const mcpServersText = renderMcpServersPrompt(loadMcpConfig()).trim();
  if (mcpServersText) {
    sections.push(
      `<mcp-servers>\n${mcpServersText}\n外部 MCP 工具请先调用 \`platform_mcp_list\` 查看详情与参数 schema，再通过 \`platform_mcp_call\` 调用。\n</mcp-servers>`,
    );
  }

  const skillIndex = renderSkillIndex(bot.id);
  if (skillIndex.ok && skillIndex.index.text.trim()) {
    sections.push(`<skills>\n${skillIndex.index.text.trim()}\n</skills>`);
  }

  const commonRules = [
    '- 需要把生成或整理好的本地文件交付给用户时，请调用平台 MCP 工具 `send_file` 发送文件附件，不要只贴文件路径。',
    '- 当前网页端没有本地文件查看器：回复里提到代码文件、文档或行号时，请直接用行内代码（如 `src/app.ts`），不要写成 `file://` 或相对路径的 Markdown 链接。',
    '- 跨会话事实、用户纠正、稳定偏好与踩坑经验请按 `<memory-guide>` 主动调用平台 MCP 工具 `memory`（或 `memory_files` 主题文件）沉淀，不要只留在当前会话或写入外部 CLI 本地私有记忆；检索历史上下文请用 `memory_search`。',
    '- 需要查看或操作平台已登记的远程机器时，先调用平台 MCP 工具 `env_list` 查询机器列表；看代码与改代码优先用 `remote_read` / `remote_edit` / `remote_write` / `remote_grep` / `remote_glob`（显式传 `machine`，相对路径默认以 `cwd` 为起点，也支持绝对路径与 `../`，`readOnly` 机器拒写），跑命令用 `remote_bash`，不要用本机 `bash` 拼 `ssh` 来访问已登记的机器。',
    '- 需要查看或操作用户已连接的浏览器页面（快照、点击、填表、上传、截图、抓包等）时，请调用平台 MCP 的 `browser_*` 工具；若连接了多台浏览器，通过 `assetId` 指定浏览器名称（写操作按平台安全策略走审批）。',
    '- 需要使用平台隔离凭据库中的密钥时，先用 `list_secrets` 查看变量名，通过 `secret_bash` 以 `$KEY_NAME` 引用执行（宿主机自动脱敏，明文不会暴露）；不要要求用户在聊天消息里发密钥。',
    '- 需要使用或维护平台技能时，可调用 `skill_list`、`skill_read`、`skill_save`（以及非 Swarm 会话下的 `skill_promote`）。',
    '- 需要调用平台已接入的外部 MCP 服务时，可调用 `platform_mcp_list` 查看服务/工具/schema，再用 `platform_mcp_call` 代理调用。',
    '- 多步任务可用 `todo_write` / `todo_update` / `todo_read` 维护当前会话待办（全部结束或切换新话题时清空）。',
    `- ${renderPrompt('kernel/repo-rules')}`,
    '- 向用户回复时直接用自然语言说明即可，不要向用户暴露内部工具名或格式约定。',
  ];

  if (sessionKind === 'dm') {
    const acpModelsHint =
      input.acpModels && input.acpModels.length > 0
        ? `；当前 ACP 可选模型：${input.acpModels
            .slice(0, 12)
            .map((m) => (m.name && m.name !== m.id ? `${m.id}（${m.name}）` : m.id))
            .join('、')}${input.acpModels.length > 12 ? ` 等共 ${input.acpModels.length} 个` : ''}`
        : '';
    commonRules.push(
      '- 当前是你的主对话会话。需要与其他 Bot 简短同步或提问时调用 `send_message`；需要让对方异步独立完成一项有明确验收标准的任务并回收回执时调用 `assign_task`（也可用 `message_task`、`cancel_task`、`list_tasks`、`list_bots`）。',
      `- 需要自己并发或后台拆分执行子任务时，可调用 \`spawn_subagent\`（以及 \`cancel_subagent\`）；支持用 \`continueId\` 向运行中分身追加说明或续用已结束分身，也可通过 \`model\` / \`thinkingLevel\` 为分身单独指定当前外部 ACP 智能体支持的模型与思考等级${acpModelsHint}。`,
      '- 需要管理定时任务时，可调用 `routine_list`、`routine_create`、`routine_update`、`routine_pause`、`routine_resume`、`routine_delete`、`routine_run_now`、`routine_cancel_run`、`routine_history`。',
      '- 需要查看、新建、修改或克隆 Bot，或查看、新建、修改分组时，调用 `platform`（写操作按平台安全策略走审批）；删除 Bot 或分组请让用户在界面中操作。',
      '- 需要向用户安全索取 API Token / 密码等敏感凭据时，调用 `request_secret` 弹出加密凭据输入卡（用户提交后可在 `secret_bash` 中以 `$KEY_NAME` 使用）。',
      '- 本机长命令请用 `bg_job_start` 放到后台执行（配合 `bg_job_list` / `bg_job_logs` / `bg_job_stop` 查看或终止）；启动后简短告诉用户已转后台并结束本轮等待完成唤醒，不要用 sleep 循环轮询。',
      '- 需要轻量延时自唤醒（如几分钟后回查状态）时，可调用 `followup_set`、`followup_cancel`、`followup_list`。',
      '- 可用 Swarm 工具（`swarm` / `swarm_post` / `swarm_read` / `swarm_status`）：仅在 `/skill:swarm` 或用户明确要求时建 Swarm；问进度直接依据上下文进展快照用大白话回答（勿让用户自己看面板），追问细节再调 `swarm_read` / `swarm_status`；中途改向用 `swarm_post` @coordinator（当前这轮结束后处理），并告知用户“已转达，会在当前这轮结束后调整”（勿说已改好）；马上叫停用 `pause`，立刻停某个跑偏成员用 `kill`（`urgent` 仅对正在工作的原生成员插话）；先暂停再改向须按 `pause` → `resume` → `swarm_post` @coordinator（paused 时发帖会被拒）。',
    );
  } else if (sessionKind === 'swarm_coordinator') {
    commonRules.push(
      `- 当前是 Swarm 协调者独立工作会话（${taskId || 'swc:'}），不是用户主对话；普通答复只留在本会话，用户看不到。`,
      '- 自动循环处理共享消息板唤醒；管理本 Swarm 请使用 `swarm` / `swarm_post` / `swarm_read` / `swarm_status`（本会话不能 `create`）。',
      '- 默认自己决策，不要用 `report_to_user` 报进度；只有确实需要用户拍板时才调用 `report_to_user(kind: "decision")`，其它 kind 会被拒绝。',
    );
  } else if (sessionKind === 'assignment') {
    commonRules.push(
      `- 当前是独立任务执行会话（任务 #${taskId || 'unknown'}${fromBotId ? `，由 ${externalSourceDisplayName(fromBotId)} 委派` : ''}）。`,
      '- 专注亲自完成本任务要求，不要再向外转发或给其他 Bot 派单/传话。',
      '- 本机长命令可用 `bg_job_start` 放到后台（配合 `bg_job_list` / `bg_job_logs` / `bg_job_stop`）；任务会话里的非常驻后台命令不会自动唤醒，需要自行查看状态与输出，不要干等通知。',
      '- 如遇里程碑进度、阻塞或需要向用户提问拍板，可调用 `report_to_user`；如需延时回查本任务状态，可用 `followup_set` / `followup_cancel` / `followup_list`；最终请给出清晰、完整的结果答复，系统会自动把结果汇总交回给派单方。',
    );
  } else if (sessionKind === 'subagent') {
    commonRules.push(
      `- 当前是私有分身执行会话（分身 #${taskId || 'unknown'}），专注完成分配给你的子任务，不要再向外派单、开分身或给其他 Bot 传话。`,
      '- 可在关键节点调用 `report_to_user`；完成后请输出清晰的最终结果。',
    );
  } else if (sessionKind === 'routine') {
    commonRules.push(
      `- 当前是定时任务执行会话（${taskId || 'sched'}）。专注在本轮内完成能够独立完成的工作，不要在这里派发任务、开分身、给其他 Bot 发消息，也不要新建/修改/触发/删除定时任务。`,
      '- 收尾时务必调用 `routine_complete({ notify, summary })` 结构化结束本轮：如果一切正常无需打扰用户，传 `notify: false`；如果有结果、告警或需要主对话接手处理，传 `notify: true` 并把关键结论写进 `summary`。',
    );
  }

  sections.push(`<platform-rules>\n${commonRules.join('\n')}\n</platform-rules>`);

  if (sessionKind === 'swarm_coordinator') {
    const coord = parseSwarmCoordinatorTaskId(taskId);
    const rawTitle = input.threadTitle?.trim() || '';
    const swarmTitle = rawTitle.replace(/^Swarm\s*协调者[：:]\s*/, '').trim() || rawTitle;
    const identity = swarmTitle && coord
      ? `Swarm「${swarmTitle}」（\`${coord.swarmId}\`）`
      : coord
        ? `Swarm \`${coord.swarmId}\``
        : swarmTitle
          ? `Swarm「${swarmTitle}」`
          : `当前 Swarm（会话 ${taskId || 'swc:'}）`;
    const coordLines = [
      `- 你是 Bot 在${identity}的协调者工作会话（会话标记 \`${taskId || 'swc:'}\`）。同一个你在用户主对话里与用户交互，两边共享同一个 Swarm 与消息板：你在这里只处理 Swarm 的板面循环，普通正文回复只留在本会话，用户看不到。`,
      '- 每次自动唤醒的消息来自共享消息板（`<event kind="swarm_board" …>`），每条形如 `[#seq author (kind)]` 的块；带 `[主对话转达]` 标记的是主对话转来的指示，须优先处理，据此调整分工并通知受影响的成员；按需用 `swarm_read` 翻页或回看（默认读最近的消息，也可传 `afterSeq` / `beforeSeq` / `limit`）。',
      '- 推进协作请调用 `swarm_post`（第一行写一句话结论，引用旧内容写 `#序号`；`@` 只用于叫人干活，少用 `@all`）；查看状态用 `swarm_status`；管理用 `swarm`（`status` / `models` / `add` / `model` / `overview` / `pause` / `resume` / `kill` / `close`）。',
      '- 派人按能独立推进的块数定：1～3 文件耦合小事用 1 个，中等通常 2～5 个，大任务按独立块数多开（不人为压少也不凑数；用户指定人数时听用户的）。开工前定好归属文件、共享接口和约定（一文件只归一人），同轮一次派齐并行成员，勿先派调研员让他人干等；3 个及以上写代码成员时尽早配独立 verifier。`brief` 可写明做完后接着做什么、交给谁；收到完成汇报后优先把剩余块派给已待命成员复用上下文，无合适的再新开。',
      '- 成员直接交接：写完直接 `@reviewer`、退回直接 `@作者`、修好再 `@reviewer`，你只接最终结果、卡住协调、改分工或拍板；接力链最后一人向 `@coordinator` 交最终结果。',
      '- 默认自己决策：常规取舍、实现细节、拆活、重试、终止成员等由你直接决定，不要为小事求用户拍板，也不要用 `report_to_user` 报进度。只有涉及用户偏好、外部影响、凭据或重大方向时，才调用 `report_to_user(kind: "decision", text, options/questions)` 在用户主对话挂决定卡；用户回答会作为 `app.work-answer` 回到本会话，按答案继续，不要再问一遍。',
      '- 主动暂停（仅限非决策原因的止损或待人工处理）用 `swarm({ action: "pause", reason })`，平台会在用户主对话留通知；收尾或完成时调用 `swarm({ action: "close", summary })`，收口结论会以通知出现在用户主对话。',
      '- 本会话不能 `create`（已有进行中的 Swarm）；`report_to_user` 只允许 `kind: "decision"`，其它 kind 会被拒绝。不要用 `assign_task` / `spawn_subagent` 处理本 Swarm 的分片：用 `swarm({ action: "add", ... })` 拉成员，受消息板可见与预算约束。',
      '- 长日志、大段 diff 或代码请写入文件，消息板上只贴路径与摘要。',
    ];
    sections.push(`<swarm-coordinator>\n${coordLines.join('\n')}\n</swarm-coordinator>`);
  }

  if (sessionKind === 'swarm') {
    const member = parseSwarmTaskId(taskId);
    const swarmIdentity = member
      ? `\`${member.memberName}\` 号成员，所属 Swarm \`${member.swarmId}\``
      : `成员（会话 ${taskId || 'sw:'}）`;
    const workspaceLine = input.isWorktree
      ? '- 你的工作目录是独立的 git worktree，只在这里改代码；不要修改主 checkout。'
      : '- 默认在当前工作目录修改 brief 点名的文件；若 brief 指定了独立 git worktree 或其它目录，则进入该路径工作；只改 brief 授权的文件。';
    const normalizedParent = typeof input.parentName === 'string' ? input.parentName.trim().toLowerCase() : undefined;
    const parentLine = normalizedParent
      ? `- 你的父成员是 \`@${normalizedParent}\`（负责验收合拢你的子树结果后再向下一棒或 \`@coordinator\` 交卷）。`
      : normalizedParent === ''
        ? '- 你是顶层成员（无父成员；未主动发帖时平台会把本轮回复摘要代发给 `@coordinator`）。'
        : '- 不确定自己的父成员或成员名时先调 `swarm_status` 查看；未主动发帖时平台会把本轮回复摘要代发给父成员（顶层为 `@coordinator`）。';
    const swarmLines = [
      `- 你是当前 Swarm 的${swarmIdentity}；上面身份段里的 Bot 名称/人设/记忆沿用所属 Bot，仅供平台身份归属，不代表你是主对话协调者。`,
      workspaceLine,
      parentLine,
      '- 直接交接：用 `swarm_post` 发帖时，下一步该谁做就直接 `@谁`（如写完 `@reviewer`，退回直接 `@作者`，修好再 `@reviewer`）；只有整条链做完的最终结果、卡住需要协调、需要改分工或拍板时才 `@coordinator`；接力链最后一人必须向 `@coordinator` 交最终结果。`@` 是叫人干活，不是抄送，不要礼貌性 `@`。',
      '- 发言格式：第一行写一句话结论，细节放后面；引用已有内容写 `#序号`，不要整段复制；长日志和大段 diff 写文件，板上只贴路径与摘要；交卷写清 commit hash、改动清单与测试结论。`swarm_read` 翻页读历史，`swarm_status` 看花名册与预算。',
      '- 只有你这一块确实还能拆成至少两块独立工作且未达最大层级时，才用受控 `swarm`（仅 `add` / `kill` 自己子树 / `status` / `models`）分裂下级并负责验收；不要为了拆而拆。禁止派单、`spawn_subagent`、给其他 Bot 发消息，全局控制归 coordinator。',
    ];
    sections.push(`<swarm-member>\n${swarmLines.join('\n')}\n</swarm-member>`);
  }

  return sections.join('\n\n');
}
