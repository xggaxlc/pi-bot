import type { JsonValue } from '@earendil-works/chord/json';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import { sanitizeSwarmInlineText, type SwarmNoticeEntryData } from '../../contracts/swarm.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import type { DomainStore } from '../../domain/store.js';
import { createLogger } from '../../log.js';
import { neutralizeProtocolTags } from '../../security/external-content.js';
import type { SwarmServiceDeps } from './types.js';

const log = createLogger('swarm');
const bgCtx: Context = BACKGROUND_CONTEXT;

export interface DeliverSwarmDmNoticeInput {
  deps: {
    harness(): Harness;
    store?: DomainStore;
    deliverAcpReceipt?: SwarmServiceDeps['deliverAcpReceipt'];
  };
  botId?: string;
  dmConversationId: string;
  text: string;
  at: number;
  swarmNotice: SwarmNoticeEntryData;
  requestId?: string;
  /** 若提供，则在写下 app.note 通知条的同时向主对话投递一次性回执唤醒主 Bot（排队 followUp，不打断用户当前发言）。 */
  wakePrompt?: string;
}

/**
 * 向用户主对话写入结构化 Swarm 通知（`app.note` + `data.swarmNotice`）。
 * 传 `wakePrompt` 时：
 * - 原生 Bot：优先 `type: 'input'`（`whenBusy: 'followUp'`）唤醒主 Bot；若测试/极简 harness 无模型导致失败，降级为只写 `app.note`。
 * - ACP Bot：按 `requestId` 幂等先写 `app.note`，仅首次写入时调 `deliverAcpReceipt` 投递回执唤醒。
 */
export async function deliverSwarmDmNotice(input: DeliverSwarmDmNoticeInput): Promise<void> {
  const { deps, botId, dmConversationId, text, at, swarmNotice, requestId, wakePrompt } = input;
  const trimmedDm = dmConversationId.trim();
  if (!trimmedDm) return;
  try {
    const harness = deps.harness();
    const convId = conversationIdOf(trimmedDm);
    const conversation = await harness.conversation(convId, bgCtx);
    if (!conversation) return;
    const level = swarmNotice.event === 'closed' && swarmNotice.outcome === 'completed' ? 'info' : 'warn';
    const entry = {
      kind: 'app.note' as const,
      // 带 `wakePrompt` 的这条 note 就是新一轮的输入：ACP 会话没有 `model`，`roundUsage`（send_file 单轮配额）
      // 靠 `wake: true` 认出轮次边界；不叫醒的纯展示 note 不标它，免得把一轮中间截断。
      data: { text, level, at, swarmNotice, ...(wakePrompt ? { wake: true } : {}) } as unknown as JsonValue,
    };
    const writeOnly = async () => {
      await conversation.submit(
        {
          type: 'write',
          ...(requestId ? { requestId } : {}),
          entry,
        },
        bgCtx,
      );
    };

    if (!wakePrompt) {
      await writeOnly();
      return;
    }

    const bot = botId && deps.store ? deps.store.getBot(botId) : undefined;
    if (bot?.acpAgentId?.trim()) {
      let alreadyWritten = false;
      if (requestId && typeof harness.commit === 'function') {
        try {
          const existing = await harness.commit(
            async (tx) => await tx.submissionByRequest(convId, requestId),
            bgCtx,
          );
          alreadyWritten = Boolean(existing?.entry);
        } catch {
          alreadyWritten = false;
        }
      }
      await writeOnly();
      if (!alreadyWritten && deps.deliverAcpReceipt) {
        await deps.deliverAcpReceipt({
          conversation,
          conversationId: trimmedDm,
          bot,
          modelPrompt: wakePrompt,
          displayText: text,
        });
      }
      return;
    }

    try {
      await conversation.submit(
        {
          type: 'input',
          whenBusy: 'followUp',
          ...(requestId ? { requestId } : {}),
          content: wakePrompt,
          entry,
        },
        bgCtx,
      );
    } catch (wakeError) {
      log.warn(`waking main chat for swarm ${swarmNotice.swarmId} (${swarmNotice.event}) failed; falling back to write-only note`, wakeError);
      await writeOnly();
    }
  } catch (error) {
    log.warn(`delivering swarm ${swarmNotice.event} notice to main chat ${trimmedDm} failed`, error);
  }
}

/** 二级停滞升级：向用户主对话写入 stalled 告警条并投递回执唤醒主 Bot。 */
export async function escalateSwarmStallToDm(params: {
  deps: DeliverSwarmDmNoticeInput['deps'];
  swarm: { id: string; botId: string; title: string; coordinatorConversationId: string; coordinatorWorkConversationId: string };
  summary: string;
  activityAt: number;
  episodeKey?: string;
  at: number;
}): Promise<void> {
  const { deps, swarm, summary, activityAt, episodeKey, at } = params;
  const safeTitle = sanitizeSwarmInlineText(swarm.title, 200) || swarm.id;
  const safeSummary = sanitizeSwarmInlineText(summary, 500);
  const promptTitle = neutralizeProtocolTags(safeTitle);
  const promptSummary = neutralizeProtocolTags(safeSummary);
  const dedupeKey = episodeKey?.trim() || String(activityAt);
  await deliverSwarmDmNotice({
    deps,
    botId: swarm.botId,
    dmConversationId: swarm.coordinatorConversationId,
    text: `Swarm「${safeTitle}」疑似停滞：${safeSummary}`,
    at,
    requestId: `swarm:${swarm.id}:stall-escalated:${dedupeKey}`,
    wakePrompt: [
      `<event kind="swarm_stalled" swarm="${swarm.id}">`,
      `Swarm「${promptTitle}」长时间无真实进展，已升级提醒：${promptSummary}`,
      '请向用户简要说明当前停滞原因，并提示可通过卡片/面板点击「重试唤醒」恢复协调者、处理待审批或暂停/取消。',
      '</event>',
    ].join('\n'),
    swarmNotice: {
      swarmId: swarm.id,
      event: 'stalled',
      summary: safeSummary,
      hasWorkSession: Boolean(swarm.coordinatorWorkConversationId.trim()),
      at,
    },
  });
}
