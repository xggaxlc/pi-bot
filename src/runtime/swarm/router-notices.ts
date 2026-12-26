import type { JsonValue } from '@earendil-works/chord/json';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import { sanitizeSwarmInlineText, type SwarmMemberView, type SwarmMessageView, type SwarmNoticeEntryData } from '../../contracts/swarm.js';
import type { BotDb } from '../../db.js';
import {
  appendSwarmMessageTx,
  getLastSwarmMessageRow,
  getSwarmMemberRow,
  getSwarmRow,
  listSwarmMemberRows,
} from '../../db/swarms.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { createLogger } from '../../log.js';
import { hasUnreadMentionInRange } from './board-delivery.js';
import { fallbackRecipientOf } from './mentions.js';

const log = createLogger('swarm');
const bgCtx: Context = BACKGROUND_CONTEXT;

export function pauseReasonText(reason: string): string {
  switch (reason) {
    case 'auto_wake_limit':
      return '连续自动唤醒次数已达上限，Swarm已自动暂停。';
    case 'board_limit':
      return '消息板 Bot 发言次数已达上限，Swarm已自动暂停。';
    case 'deadline':
      return 'Swarm已到达截止时间，已自动暂停。';
    case 'stop_all':
      return '已随「全部停止」暂停Swarm。';
    case 'topic_reset':
      return '主对话重置前已自动暂停Swarm。';
    case 'coordinator_paused':
      return '协调者已暂停Swarm。';
    case 'user_paused':
    case '':
      return 'Swarm已暂停。';
    default:
      return `Swarm已暂停：${reason}`;
  }
}

export interface SwarmNoticeHost {
  readonly db: BotDb;
  now(): number;
  publishEvent(
    swarmId: string,
    kind: 'updated' | 'member' | 'message',
    extra?: { member?: SwarmMemberView; message?: SwarmMessageView },
  ): void;
  coordinatorDeliveredSeq(swarmId: string): number;
  enqueueWake(swarmId: string, memberName: string, fromSeq: number, toSeq: number, urgent: boolean, at: number): void;
  /** 写 DM app.note 通知所需的 harness（缺省时跳过 DM 通知，仅写板面）。 */
  harness?: () => Harness;
}

const coordinatorFailureNotified = new Set<string>();

/** 重置协调者失败通知去重周期（协调者 wake 结算 done 或 resume 后调用；进程内状态，重启可接受）。 */
export function resetCoordinatorFailureNotice(swarmId: string): void {
  coordinatorFailureNotified.delete(swarmId);
}

/** 截断投递结算后为同一成员/协调者续排覆盖剩余区间的 wake（不额外扣 autoWake 预算）。 */
export function enqueueContinuationWake(
  host: SwarmNoticeHost,
  swarmId: string,
  memberName: string,
  fromSeq: number,
  toSeq: number,
  at: number,
): void {
  const swarm = getSwarmRow(host.db.db, swarmId);
  if (!swarm || swarm.status !== 'active') return;
  if (memberName !== 'coordinator') {
    const member = getSwarmMemberRow(host.db.db, swarmId, memberName);
    if (!member || member.state === 'killed') return;
  }
  if (toSeq < fromSeq) return;
  if (!hasUnreadMentionInRange(host.db.db, swarmId, memberName, fromSeq - 1, toSeq)) return;
  host.enqueueWake(swarmId, memberName, fromSeq, toSeq, false, at);
}

/** 成员/协调者 wake 结算失败或超时时写 system 板面消息并通知上级（不自唤醒循环）。 */
export async function notifyWakeFailure(
  host: SwarmNoticeHost,
  swarmId: string,
  memberName: string,
  rawError: string,
  options?: { dedicatedCoordinator?: boolean },
): Promise<void> {
  const swarm = getSwarmRow(host.db.db, swarmId);
  if (!swarm || swarm.status !== 'active') return;
  const at = host.now();
  const clip = (text: string, max: number): string => {
    const chars = Array.from(text.replace(/\s+/g, ' ').trim());
    return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
  };
  const fallback = '本轮未能完成（可能被中断或模型出错）';
  const summary = clip(sanitizeSwarmInlineText(rawError || fallback, 400), 200);
  let body: string;
  let mentions: string[] = [];
  if (memberName === 'coordinator') {
    body = `协调者本轮唤醒失败：${summary}。板面已记录，下次唤醒时可查看；请稍后重试或向用户说明。`;
    const dedicated =
      options?.dedicatedCoordinator ?? swarm.coordinatorWorkConversationId.trim() !== '';
    const dmConversationId = swarm.coordinatorConversationId.trim();
    // 仅已迁到独立工作会话的协调者才在 DM 写 app.note；同一故障周期最多 1 条，直到 wake done 或 resume 重置。
    if (dedicated && dmConversationId && host.harness && !coordinatorFailureNotified.has(swarmId)) {
      coordinatorFailureNotified.add(swarmId);
      const title = sanitizeSwarmInlineText(swarm.title, 200) || swarmId;
      await writeSwarmUserNote(
        { harness: host.harness },
        dmConversationId,
        `Swarm「${title}」协调者本轮唤醒失败：${summary}（${swarmId}）`,
        at,
        { swarmId, event: 'coordinator_failed', summary, hasWorkSession: Boolean(swarm.coordinatorWorkConversationId.trim()), at },
      );
    }
  } else {
    const members = listSwarmMemberRows(host.db.db, swarmId);
    const member = members.find((m) => m.name === memberName);
    if (!member || member.state === 'killed') return;
    const supervisor = fallbackRecipientOf(members, member);
    const label = rawError.includes('超时') ? '超时' : '失败';
    const mentionText = supervisor === 'coordinator' ? '@coordinator' : `@${supervisor}`;
    body = `成员 ${memberName} 本轮执行${label}：${summary}。下一步：请 ${mentionText} 检查消息板与该成员会话，决定用 @${memberName} 重试或 kill 替换该成员。`;
    mentions = [supervisor];
  }
  const last = getLastSwarmMessageRow(host.db.db, swarmId);
  if (last && last.author === 'system' && last.body === body) return;
  const { message } = appendSwarmMessageTx(host.db.db, {
    swarmId,
    author: 'system',
    kind: 'system',
    mentions,
    body,
    now: at,
  });
  host.publishEvent(swarmId, 'message', { message });
  if (mentions.length > 0) {
    const target = mentions[0]!;
    if (target === 'coordinator') {
      const fromSeq = Math.max(1, host.coordinatorDeliveredSeq(swarmId) + 1);
      host.enqueueWake(swarmId, 'coordinator', Math.min(fromSeq, message.seq), message.seq, false, at);
    } else {
      const targetMember = getSwarmMemberRow(host.db.db, swarmId, target);
      if (targetMember && targetMember.state !== 'killed') {
        const fromSeq = Math.max(1, targetMember.lastDeliveredSeq + 1);
        host.enqueueWake(swarmId, target, Math.min(fromSeq, message.seq), message.seq, false, at);
      }
    }
  }
}

export async function writePauseDecisionCard(
  deps: { db: BotDb; harness: () => Harness },
  swarmId: string,
  conversationId: string,
  reason: string,
  at: number,
  onCreated?: () => void,
): Promise<void> {
  try {
    const harness = deps.harness();
    const conversation = await harness.conversation(conversationIdOf(conversationId), bgCtx);
    if (!conversation) return;
    const workId = `swarm:${swarmId}`;
    const text = `${pauseReasonText(reason)} 请选择下一步：`;
    const resumeLabel =
      reason === 'board_limit'
        ? '继续运行（重置发言计数与唤醒预算）'
        : reason === 'deadline'
          ? '续期并继续运行'
          : '继续运行（重置唤醒预算）';
    const submission = await conversation.submit(
      {
        type: 'write',
        entry: {
          kind: 'app.work-progress',
          data: {
            workId,
            kind: 'decision',
            text,
            options: [
              { id: 'resume_reset', label: resumeLabel, recommended: true },
              { id: 'stay_paused', label: '保持暂停，我去消息板插话' },
              { id: 'close_swarm', label: '收口并结束Swarm' },
            ],
            allowCustom: true,
            at,
          } as unknown as JsonValue,
        },
      },
      bgCtx,
    );
    const settled = (await submission.wait(bgCtx)) as { entry?: unknown };
    const progressId = settled.entry === undefined || settled.entry === null ? '' : String(settled.entry);
    if (progressId && getSwarmRow(deps.db.db, swarmId)?.status === 'paused') {
      deps.db.insertWorkDecision({
        progressId,
        workId,
        parentConversationId: conversationId,
        askerConversationId: conversationId,
        createdAt: at,
      });
      deps.db.supersedeWorkDecisions(workId, progressId);
      onCreated?.();
    }
  } catch (error) {
    log.warn(`writing swarm pause decision card failed for ${swarmId}`, error);
  }
}

/** 往用户主对话写一条仅显示的 `app.note` 通知（收口/暂停/协调者失败等），失败只记录不影响主流程。 */
export async function writeSwarmUserNote(
  deps: { harness: () => Harness },
  conversationId: string,
  text: string,
  at: number,
  notice?: SwarmNoticeEntryData,
): Promise<void> {
  try {
    const conversation = await deps.harness().conversation(conversationIdOf(conversationId), bgCtx);
    if (!conversation) return;
    const swarmNotice = notice ? { ...notice, at: notice.at ?? at } : undefined;
    const level = notice?.event === 'closed' && notice.outcome === 'completed' ? 'info' : 'warn';
    await conversation.submit(
      {
        type: 'write',
        entry: {
          kind: 'app.note',
          data: {
            text,
            level,
            at,
            ...(swarmNotice ? { swarmNotice } : {}),
          },
        },
      },
      bgCtx,
    );
  } catch (error) {
    log.warn(`writing swarm user note for ${conversationId} failed`, error);
  }
}
