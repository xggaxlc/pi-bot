import React, { useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { BotConfig, ThreadAttachment, ThreadEntry } from '../../../types';
import { AttachmentList } from '../AttachmentList';
import { MessageRenderer } from '../MessageRenderer';
import { SPEC_COLLAPSED_MAX_PX, specToggleVisible } from '../../../lib/specCollapse';
import { formatTime } from './handoffDescribe';
import type { OpenAttachmentLightbox, OpenLightboxImage } from '../useAttachmentLightbox';
import { useI18n } from '../../../lib/i18n';

/**
 * 执行控制台里**委派方**说的话：本轮的首条指令（Spec）与后续纠偏，同一种气泡。
 *
 * 为什么不是一张琥珀色的「中途追加 / 纠偏指示」系统卡：那些消息是**人（或上级 Bot）在说话**，方向和主对话里的
 * 用户消息完全一致 —— 画成告警样式等于把沟通内容误标成「系统发现你的行为有问题」。旧版还因此把上一轮的旧指令
 * 摆到当前 Spec 下面、标成「本轮中途追加」，顺序与语义双错（见 `lib/taskExecutionView` 文件头）。
 *
 * 更早一轮的委派方消息也没有特殊身份：它们就是这个会话里的历史委派方消息，正常气泡、不标「本轮」。只有**本轮**
 * 那条（后端按 taskId 认出的 opener）多两样东西：上方一条「本轮开始」分隔线，标题行上一个「执行目标」标记。
 *
 * 长 Spec 仍然折叠（D124）：`line-clamp` 对 markdown 的块级内容无效，这里用真实高度上限 + 量出来的溢出判据
 * （`specCollapse`），只有真的藏了东西才给展开按钮。
 */
export interface HandoffDelegatorMessageProps {
  /** 这条消息对应的原始 entry（附件、时间、身份都从它来）。 */
  entry?: ThreadEntry | null;
  /**
   * 没有 entry 可画时的正文（例如 opener 被挤出窗口、只剩后端单独查回来的那一条 —— 实际调用方仍会传 entry，
   * 这里是给静态渲染与测试留的出口）。
   */
  text?: string;
  /** 覆盖时间戳（缺省读 `entry.ts`）。 */
  ts?: number;
  /** 本轮的首条指令：上方画「本轮开始」分隔线，标题行加「执行目标」标记。 */
  roundStart?: boolean;
  /** 长文本按真实高度上限折叠（Spec 用；中途纠偏通常很短，不折叠）。 */
  collapsible?: boolean;
  /** 委派方显示名：上级 Bot 的名字，人自己发的时候叫「你」。 */
  delegatorName?: string;
  allBots: BotConfig[];
  onOpenBot?: (botId: string) => void;
  /** 弹窗自己的灯箱：附件缩略图与 Markdown 正文图片。 */
  onOpenLightbox?: OpenAttachmentLightbox;
  onOpenImage?: OpenLightboxImage;
}

const attachmentList = (
  attachments: ThreadAttachment[],
  entry: ThreadEntry | null | undefined,
  onOpenLightbox?: OpenAttachmentLightbox,
) =>
  attachments.length > 0 ? (
    <AttachmentList
      attachments={attachments}
      align="end"
      entryId={entry?.id}
      conversationId={entry?.conversationId}
      deletable={false}
      className="max-w-full min-w-0"
      onOpenLightbox={onOpenLightbox}
    />
  ) : null;

export const HandoffDelegatorMessage: React.FC<HandoffDelegatorMessageProps> = ({
  entry = null,
  text,
  ts,
  roundStart = false,
  collapsible = false,
  delegatorName,
  allBots,
  onOpenBot,
  onOpenLightbox,
  onOpenImage,
}) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  /** 折叠态下正文是否真的藏了东西（`scrollHeight` > `clientHeight`）。`null` = 还没量到。 */
  const [overflows, setOverflows] = useState<boolean | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const content = (text ?? entry?.text ?? '').trim();
  const attachments = entry?.attachments ?? [];
  const timestamp = ts ?? entry?.ts ?? 0;
  // 人自己发的叫「你」，上级 Bot 派活的叫「委派方」（拿得到名字时用名字）—— 与主对话的用户侧同一套身份口径。
  const resolvedDelegator = delegatorName ?? t('chat.handoff.delegatorDefault');
  const speaker = entry?.role === 'user' ? t('chat.row.you') : resolvedDelegator;

  // 量折叠态的真实溢出：`line-clamp` 对 markdown 块级内容无效，只能比高度（D124）。
  // 钩子无条件调用 —— 下面有「没有内容就 return null」，钩子不能排在它之后（React #310）。
  useLayoutEffect(() => {
    if (!collapsible || expanded) return;
    const element = bodyRef.current;
    if (!element) return;
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [collapsible, expanded, content]);

  if (!content && attachments.length === 0) return null;

  return (
    <div
      data-handoff-delegator={entry?.id ?? 'opener'}
      data-handoff-round-start={roundStart ? 'true' : undefined}
      className="flex flex-col items-end gap-1.5 min-w-0 max-w-full"
    >
      {roundStart && (
        <div data-handoff-round-divider className="w-full flex items-center gap-2 select-none pt-0.5">
          <span aria-hidden="true" className="h-px flex-1 bg-[var(--border-subtle)]" />
          <span className="text-[10.5px] font-semibold tracking-wide text-[var(--accent-brand)] shrink-0">
            {t('chat.handoff.roundStarted')}
          </span>
          <span aria-hidden="true" className="h-px flex-1 bg-[var(--border-subtle)]" />
        </div>
      )}

      <div className="flex items-center justify-end gap-1.5 pr-1 text-[11px] text-[var(--text-muted)] select-none min-w-0 max-w-full flex-wrap">
        <span className="font-medium text-[var(--text-secondary)] truncate max-w-[45%]">{speaker}</span>
        {roundStart && (
          <span
            data-handoff-spec-badge
            className="inline-flex items-center px-1.5 py-0.5 rounded-full bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border border-[var(--border-subtle)] text-[10px] font-medium shrink-0"
          >
            {t('chat.handoff.specLabel')}
          </span>
        )}
        <span className="text-[10px] shrink-0">·</span>
        <span className="tabular-nums shrink-0">{formatTime(timestamp)}</span>
      </div>

      <div
        data-handoff-bubble-wrap=""
        className="relative flex w-fit max-w-[var(--handoff-bubble-max-w,min(92%,600px))] flex-col items-end min-w-0"
      >
        <div
          data-handoff-bubble=""
          className="relative min-w-0 max-w-full rounded-[var(--pb-user-bubble-radius,var(--radius-xl))] rounded-tr-[var(--pb-user-bubble-tail,var(--radius-xs))] bg-[var(--bg-user-bubble)] text-[var(--text-user-bubble,var(--text-primary))] border border-[var(--border-user-bubble,var(--border-subtle))] shadow-xs overflow-hidden"
        >
          <div className="px-3.5 py-2.5 min-w-0 space-y-2">
            {attachmentList(attachments, entry, onOpenLightbox)}
            {content ? (
              <div
                ref={bodyRef}
                data-handoff-delegator-body
                className="text-[14px] leading-[1.6] min-w-0 break-words overflow-hidden"
                // 真实高度上限：`line-clamp` 夹不住 markdown 的块级内容（D124）。
                style={collapsible && !expanded ? { maxHeight: SPEC_COLLAPSED_MAX_PX } : undefined}
              >
                <MessageRenderer content={content} allBots={allBots} onSelectBot={onOpenBot} onOpenImage={onOpenImage} />
              </div>
            ) : null}
          </div>

          {collapsible && !expanded && overflows && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-[var(--bg-user-bubble)] via-[color-mix(in_srgb,var(--bg-user-bubble)_75%,transparent)] to-transparent"
            />
          )}

          {collapsible && specToggleVisible(overflows) && (
            <div className="flex justify-end px-3.5 pb-1.5">
              <button
                type="button"
                onClick={() => setExpanded((prev) => !prev)}
                aria-expanded={expanded}
                className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer select-none"
              >
                <span>{expanded ? t('chat.handoff.collapseSpec') : t('chat.handoff.expandSpec')}</span>
                <ChevronDown className={`w-3 h-3 transition-transform ${expanded ? 'rotate-180' : ''}`} />
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

/** 只在需要「已完成投递但真条目还没到」的乐观展示里用：与真气泡同一套视觉，标一句「已投递」。 */
export const HandoffPendingDelegatorMessage: React.FC<{
  text: string;
  ts: number;
  delegatorName?: string;
  allBots: BotConfig[];
  onOpenBot?: (botId: string) => void;
  onOpenImage?: OpenLightboxImage;
}> = ({ text, ts, delegatorName, allBots, onOpenBot, onOpenImage }) => {
  const { t } = useI18n();
  return (
  <div data-handoff-delegator="pending" className="flex flex-col items-end gap-1.5 min-w-0 max-w-full animate-in fade-in">
    <div className="flex items-center justify-end gap-1.5 pr-1 text-[11px] text-[var(--text-muted)] select-none">
      <span className="font-medium text-[var(--text-secondary)] truncate max-w-[45%]">{delegatorName ?? t('chat.handoff.delegatorDefault')}</span>
      <span className="shrink-0">{t('chat.handoff.delivered')}</span>
      <span className="text-[10px] shrink-0">·</span>
      <span className="tabular-nums shrink-0">{formatTime(ts)}</span>
    </div>
    <div
      data-handoff-bubble-wrap=""
      className="relative flex w-fit max-w-[var(--handoff-bubble-max-w,min(92%,600px))] flex-col items-end min-w-0"
    >
      <div
        data-handoff-bubble=""
        className="relative min-w-0 max-w-full rounded-[var(--pb-user-bubble-radius,var(--radius-xl))] rounded-tr-[var(--pb-user-bubble-tail,var(--radius-xs))] bg-[var(--bg-user-bubble)] text-[var(--text-user-bubble,var(--text-primary))] border border-[var(--border-user-bubble,var(--border-subtle))] shadow-xs overflow-hidden opacity-90"
      >
        <div className="px-3.5 py-2.5 text-[14px] leading-[1.6] min-w-0 break-words">
          <MessageRenderer content={text} allBots={allBots} onSelectBot={onOpenBot} onOpenImage={onOpenImage} />
        </div>
      </div>
    </div>
  </div>
  );
};
