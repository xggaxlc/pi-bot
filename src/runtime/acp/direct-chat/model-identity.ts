import { buildAcpModelPin, pinnedAcpModelName, type AcpModelPin } from '../../../contracts/acp-model-identity.js';
import type { DomainStore } from '../../../domain/store.js';
import type { AcpModelFallback } from '../manager/types.js';
import { ctx, log } from './shared.js';
import type { ActiveDirectConversation } from './types.js';

const MAX_TRACKED_NOTICES = 500;
const noticeByConversation = new Map<string, string>();

/** 旧 `bot.yaml` 只有模型 id：第一次执行时按已知列表补上名字，用户不用逐个重选。返回当前有效的绑定。 */
export function backfillAcpModelPin(
  store: DomainStore,
  botId: string,
  agentId: string,
  models: ReadonlyArray<{ id: string; name: string }> | undefined,
): AcpModelPin | undefined {
  const bot = store.getBot(botId);
  if (!bot || bot.acpAgentId !== agentId) return undefined;
  if (pinnedAcpModelName(bot)) return bot.acpModelPin;
  const acpModelPin = buildAcpModelPin(agentId, bot.acpModel, models);
  if (!acpModelPin) return undefined;
  try {
    store.saveBot({ ...bot, acpModelPin });
  } catch (error) {
    log.warn(`saving ACP model name for ${botId} failed:`, error);
  }
  return acpModelPin;
}

/** 用户选的模型没用上时在对话里说明；同一情况只提示一次，恢复后再出现会重新提示。 */
export async function writeModelFallbackNote(
  conversationId: string,
  run: ActiveDirectConversation,
  fallback: AcpModelFallback | undefined,
): Promise<void> {
  if (!fallback) {
    noticeByConversation.delete(conversationId);
    return;
  }
  const signature = `${fallback.requested}\u0000${fallback.actual}`;
  if (noticeByConversation.get(conversationId) === signature) return;
  if (noticeByConversation.size >= MAX_TRACKED_NOTICES) {
    const oldest = noticeByConversation.keys().next().value;
    if (oldest !== undefined) noticeByConversation.delete(oldest);
  }
  noticeByConversation.set(conversationId, signature);
  const text = `所选模型「${fallback.requested}」当前不可用，已改用「${fallback.actual}」。恢复可用后会自动切回。`;
  try {
    await run.conversation.submit(
      { type: 'write', entry: { kind: 'app.note', data: { text, level: 'warn', at: Date.now() } } },
      ctx,
    );
  } catch (error) {
    noticeByConversation.delete(conversationId);
    log.warn(`writing model fallback notice for ${conversationId} failed:`, error);
  }
}
