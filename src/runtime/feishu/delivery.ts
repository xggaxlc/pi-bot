/** Sending: the parts of a finished reply, and the one notice a waiting message may get. */
import { getFeishuMessage, updateFeishuMessage, type FeishuMessageRecord } from '../../db/feishu.js';
import { feishuDisplayName } from '../../domain/feishu-prompt.js';
import { createLogger } from '../../log.js';
import { errorMessage } from '../errors.js';
import type { FeishuGroupLost } from './binding.js';
import type { FeishuHookContext } from './hooks.js';
import type { FeishuLimits } from './limits.js';
import { rememberSent } from './quote.js';
import { feishuUuid, renderFeishuReply } from './reply.js';
import { within } from './retry.js';
import { FeishuSendRejected, type FeishuTransport } from './transport.js';

const log = createLogger('feishu');

export interface FeishuDeliveryDeps extends FeishuHookContext {
  limits: FeishuLimits;
  onGroupLost: (botId: string, chatId: string, reason: FeishuGroupLost) => void;
}

export class FeishuDelivery {
  constructor(private readonly deps: FeishuDeliveryDeps) {}

  /** At most one notice per message, one attempt: a lost notice is not worth a retry. */
  async notice(row: FeishuMessageRecord, text: string): Promise<void> {
    const binding = this.deps.bindingFor(row);
    const transport = this.deps.transport();
    if (!binding || !transport) return;
    if (!updateFeishuMessage(this.deps.db, row, { status: row.status, gen: row.gen }, { noticeAt: this.deps.now() })) return;
    const uuid = feishuUuid(row.botId, row.messageId, 'w');
    const content = { kind: 'markdown' as const, markdown: text };
    await within(transport.send({ appId: binding.appId, chatId: row.chatId, replyTo: row.messageId, uuid, content }), this.deps.limits.sendMs)
      .then(({ messageId }) => this.remember(row, messageId, text))
      .catch((error) => log.warn('feishu notice not sent', errorMessage(error)));
  }

  /** Only for quotes later on: a failure here must never look like a failed send, which would be repeated. */
  private remember(row: FeishuMessageRecord, messageId: string, text: string): void {
    const binding = this.deps.bindingFor(row);
    if (!binding || !messageId) return;
    try {
      rememberSent(this.deps, binding, { messageId, text });
    } catch (error) {
      log.warn('feishu reply could not be remembered for quotes', errorMessage(error));
    }
  }

  /** Parts of one reply go out back to back. Returns the row as it is afterwards. */
  async sendReady(ready: FeishuMessageRecord): Promise<FeishuMessageRecord> {
    let row = ready;
    for (;;) {
      const transport = this.deps.transport();
      if (!transport || row.status !== 'ready' || row.nextAttemptAt > this.deps.now() || this.deps.stopping()) return row;
      const before = `${row.partsSent}:${row.asNewMessage}:${row.attempts}:${row.status}`;
      await this.sendPart(row, transport);
      const next = getFeishuMessage(this.deps.db, row.botId, row.messageId);
      if (!next || `${next.partsSent}:${next.asNewMessage}:${next.attempts}:${next.status}` === before) return row;
      row = next;
    }
  }

  private async sendPart(claimedFrom: FeishuMessageRecord, transport: FeishuTransport): Promise<void> {
    const db = this.deps.db;
    const windowClosed = claimedFrom.firstSentAt > 0 && this.deps.now() - claimedFrom.firstSentAt >= this.deps.limits.uuidWindowMs;
    if (claimedFrom.ambiguous && windowClosed) {
      updateFeishuMessage(db, claimedFrom, { status: 'ready' }, { status: 'unknown' });
      return;
    }
    const claimed = updateFeishuMessage(db, claimedFrom, { status: 'ready' }, {
      status: 'sending',
      attempts: claimedFrom.attempts + 1,
      firstSentAt: claimedFrom.firstSentAt || this.deps.now(),
    });
    if (!claimed) return;
    const row = getFeishuMessage(db, claimedFrom.botId, claimedFrom.messageId)!;
    const binding = this.deps.bindingFor(row);
    if (!binding) {
      updateFeishuMessage(db, row, { status: 'sending' }, { status: 'dropped' });
      return;
    }
    const parts = renderFeishuReply(row, { openId: binding.ownerOpenId, name: binding.ownerName }, this.deps.limits);
    const index = Math.min(row.partsSent, parts.length - 1);
    const asNew = row.asNewMessage;
    const markdown = asNew
      ? `回复 ${feishuDisplayName(row.senderName, '群成员')} 的消息（原消息已撤回）：\n${parts[index]}`
      : parts[index]!;
    try {
      const { messageId } = await within(transport.send({
        appId: binding.appId,
        chatId: row.chatId,
        ...(asNew ? {} : { replyTo: row.messageId }),
        uuid: feishuUuid(row.botId, row.messageId, `${index}${asNew ? ':n' : ''}`),
        content: { kind: 'markdown', markdown },
      }), this.deps.limits.sendMs);
      this.remember(row, messageId, markdown);
      if (index + 1 < parts.length) {
        updateFeishuMessage(db, row, { status: 'sending' }, {
          status: 'ready', partsSent: index + 1, attempts: 0, ambiguous: false, firstSentAt: 0, nextAttemptAt: 0,
        });
      } else {
        updateFeishuMessage(db, row, { status: 'sending' }, { status: 'sent', partsSent: parts.length });
      }
    } catch (error) {
      const message = errorMessage(error);
      const rejected = error instanceof FeishuSendRejected ? error : undefined;
      if (rejected?.kind === 'withdrawn' && !asNew) {
        // The original message is gone: the rest goes out as ordinary messages that say whom they answer.
        updateFeishuMessage(db, row, { status: 'sending' }, {
          status: 'ready', asNewMessage: true, attempts: 0, ambiguous: false, firstSentAt: 0, nextAttemptAt: 0,
        });
        return;
      }
      const ambiguous = row.ambiguous || !rejected;
      const wait = this.deps.limits.backoffMs[row.attempts - 1];
      if ((rejected && rejected.kind !== 'retry') || wait === undefined) {
        updateFeishuMessage(db, row, { status: 'sending' }, { status: ambiguous ? 'unknown' : 'failed', error: message });
        if (rejected && rejected.kind !== 'retry') await this.checkGroupStillThere(row, binding.appId, transport);
        return;
      }
      updateFeishuMessage(db, row, { status: 'sending' }, { status: 'ready', ambiguous, nextAttemptAt: this.deps.now() + wait, error: message });
    }
  }

  /** Feishu refused for good: ask once whether the group was disbanded, in case that event was missed. */
  private async checkGroupStillThere(row: FeishuMessageRecord, appId: string, transport: FeishuTransport): Promise<void> {
    const chat = await within(transport.chatInfo(appId, row.chatId), this.deps.limits.sendMs).catch(() => undefined);
    if (chat?.chatStatus?.startsWith('dissolved') && this.deps.bindingFor(row)) this.deps.onGroupLost(row.botId, row.chatId, 'chat_disbanded');
  }
}
