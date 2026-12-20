import type { JsonValue } from '@earendil-works/chord/json';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { getEnvironment } from '../../domain/environments.js';
import type { BotConfig } from '../../domain/types.js';
import { isLocalEnvId } from '../conversation-env.js';
import { createLogger } from '../../log.js';
import { renderPrompt } from '../../prompts/render.js';
import type { SwarmServiceDeps } from './types.js';

const log = createLogger('swarm');
const bgCtx: Context = BACKGROUND_CONTEXT;

/** 校验远程环境并解析 Swarm 的工作目录锚点（仅本地环境在缺省时回退 Bot 工作区）。 */
export function resolveSwarmEnvAndWorkDir(input: {
  envId: string;
  explicitWorkDir?: string;
  bot: BotConfig;
  store: SwarmServiceDeps['store'];
}): { ok: true; workDir: string } | { ok: false; message: string } {
  const { envId, bot, store } = input;
  if (!isLocalEnvId(envId)) {
    const envCfg = getEnvironment(envId);
    if (!envCfg) return { ok: false, message: `未知远程环境「${envId}」。` };
    if (envCfg.enabled === false) return { ok: false, message: `远程环境「${envCfg.name}」（${envId}）已停用。` };
    if (envCfg.readOnly === true) {
      return { ok: false, message: `远程环境「${envCfg.name}」（${envId}）已标记为只读，不能开启 Swarm。` };
    }
  }
  const explicit = (input.explicitWorkDir ?? '').replace(/[\r\n\0]+/g, ' ').trim();
  const safeExplicit = Array.from(explicit).slice(0, 512).join('').trim();
  const workDir =
    safeExplicit || (isLocalEnvId(envId) && typeof store.resolveCwd === 'function' ? store.resolveCwd(bot).trim() : '');
  return { ok: true, workDir };
}

/** 在主对话写入 Swarm 锚点卡；非工具发起路径再提交 kickoff 输入触发协调者首轮拆解。 */
export async function writeSwarmCardAndKickoff(params: {
  deps: SwarmServiceDeps;
  bot: BotConfig;
  id: string;
  conversationId: string;
  title: string;
  goal: string;
  at: number;
  skipKickoff?: boolean;
  budgets: {
    maxMembers: number;
    maxConcurrent: number;
    maxBoardMessages: number;
    maxAutoWakes: number;
    maxDepth: number;
    maxChildrenPerMember: number;
  };
}): Promise<void> {
  const { deps, bot, id, conversationId, title, goal, at, budgets } = params;
  try {
    try {
      await deps.threads().ensureAgentChange(conversationId);
    } catch (prepError) {
      log.warn(`swarm kickoff ensureAgentChange failed for ${id}`, prepError);
    }
    deps.subscribe?.(conversationId);
    const conversation = await deps.harness().conversation(conversationIdOf(conversationId), bgCtx);
    if (!conversation) return;
    await conversation.submit(
      {
        type: 'write',
        requestId: `swarm:${id}:card`,
        entry: {
          kind: 'app.swarm-card',
          data: { swarmId: id, botId: bot.id, title, goal, at } as unknown as JsonValue,
        },
      },
      bgCtx,
    );
    if (params.skipKickoff) return;
    const kickoff = renderPrompt('events/swarm-kickoff', {
      swarm: {
        id,
        title,
        goal,
        maxMembers: String(budgets.maxMembers),
        maxConcurrent: String(budgets.maxConcurrent),
        maxBoardMessages: String(budgets.maxBoardMessages),
        maxAutoWakes: String(budgets.maxAutoWakes),
        maxDepth: String(budgets.maxDepth),
        maxChildrenPerMember: String(budgets.maxChildrenPerMember),
      },
    });
    await conversation.submit(
      {
        type: 'input',
        content: kickoff,
        whenBusy: 'followUp',
        requestId: `swarm:${id}:kickoff`,
        entry: {
          kind: 'app.swarm-kickoff',
          data: { swarmId: id, wake: true, at } as unknown as JsonValue,
        },
      },
      bgCtx,
    );
  } catch (error) {
    log.warn(`failed to write swarm card/kickoff for ${id}`, error);
  }
}
