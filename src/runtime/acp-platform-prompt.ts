import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import { stripEntryMeta, type MemoryStore } from '../memory/store.js';
import type { AcpBridgeSessionKind } from './acp-platform-bridge.js';

export interface AcpPlatformPromptInput {
  bot: BotConfig;
  store: DomainStore;
  memory?: MemoryStore;
  sessionKind: AcpBridgeSessionKind;
  taskId?: string;
  fromBotId?: string;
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

  const commonRules = [
    '- 需要把生成或整理好的本地文件交付给用户时，请调用平台 MCP 工具 `send_file` 发送文件附件，不要只贴文件路径。',
    '- 需要查阅或沉淀跨会话事实、用户偏好或主题笔记时，请使用 `memory`、`memory_files` 与 `memory_search`。',
    '- 向用户回复时直接用自然语言说明即可，不要向用户暴露内部工具名或格式约定。',
  ];

  if (sessionKind === 'dm') {
    commonRules.push(
      '- 当前是你的主对话会话。需要与其他 Bot 简短同步或提问时调用 `send_message`；需要让对方异步独立完成一项有明确验收标准的任务并回收回执时调用 `assign_task`（也可用 `message_task`、`cancel_task`、`list_tasks`、`list_bots`）。',
    );
  } else if (sessionKind === 'assignment') {
    commonRules.push(
      `- 当前是独立任务执行会话（任务 #${taskId || 'unknown'}${fromBotId ? `，由 ${fromBotId} 委派` : ''}）。`,
      '- 专注亲自完成本任务要求，不要再向外转发或给其他 Bot 派单/传话。',
      '- 如遇里程碑进度、阻塞或需要向用户提问拍板，可调用 `report_to_user`；最终请给出清晰、完整的结果答复，系统会自动把结果汇总交回给派单方。',
    );
  } else if (sessionKind === 'subagent') {
    commonRules.push(
      `- 当前是私有分身执行会话（分身 #${taskId || 'unknown'}），专注完成分配给你的子任务，不要再向外派单、开分身或给其他 Bot 传话。`,
      '- 可在关键节点调用 `report_to_user`；完成后请输出清晰的最终结果。',
    );
  }

  sections.push(`<platform-rules>\n${commonRules.join('\n')}\n</platform-rules>`);

  return sections.join('\n\n');
}
