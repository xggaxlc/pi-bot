import type { JsonValue } from '@earendil-works/chord/json';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { conversationIdOf } from '../../domain/conversation-id.js';
import type { BotConfig } from '../../domain/types.js';
import { createLogger } from '../../log.js';
import { renderPrompt } from '../../prompts/render.js';
import type { SwarmServiceDeps } from './types.js';

const log = createLogger('swarm');
const bgCtx: Context = BACKGROUND_CONTEXT;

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
