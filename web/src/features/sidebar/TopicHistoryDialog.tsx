import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  CalendarClock,
  ChevronDown,
  ListChecks,
  MessageSquareText,
  RefreshCw,
  StickyNote,
  Wrench,
  X,
} from 'lucide-react';
import { api } from '../../lib/api';
import { t, useI18n } from '../../lib/i18n';
import { DIALOG_EXIT_MS, usePresence } from '../../lib/usePresence';
import { cn } from '../../lib/utils';
import { alignSendFileEntries, buildFoldedProcessLayout, getToolLabel } from '../../lib/processGroup';
import { cutTopicEntries } from '../../lib/topicBoundary';
import { getToolInputSummary } from '../../lib/toolDisplay';
import type { BotConfig, HistoryPage, ThreadEntry, Topic } from '../../types';
import { Button } from '../../ui/Button';
import { MessageBubbleRow } from '../chat/entry/MessageBubbleRow';
import { formatEntryTimestamp, isTopicHistoryVisible } from '../chat/entry/rowModel';
import { ProcessStepGroup } from '../chat/ProcessStepGroup';
import { useToolLabelsVersion } from '../../plugins';

interface TopicHistoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversationId: string | null;
  activeBot?: BotConfig | null;
  /** 打开哪一段。切换话题时换这个对象即可，组件内部会重新拉第一页。 */
  topic: Topic | null;
  anchorEntryId?: string;
  onHighlightEntry?: (el: HTMLElement) => void;
  /** 下一段的段首 id：读到它就说明已经跨出本段，停。`undefined` = 这是最新一段。 */
  nextTopicId?: string | null;
  allBots: BotConfig[];
  showTools?: boolean;
  showThinking?: boolean;
  onSelectBot?: (botId: string) => void;
}

const PAGE_SIZE = 50;
const NOOP_SELECT_BOT = () => {};

/** `MM-DD HH:mm`；`ts <= 0` 表示没有时间（老数据），返回 null，调用方整块不渲染，别编 1970。 */
const stampOf = (ts: number | null | undefined): string | null => {
  if (!ts || ts <= 0) return null;
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/**
 * 只读历史查看器。渲染是**简化版**，不复用 ChatArea：那边带审批、任务轮询、折叠、滚动管理，
 * 拉进来会把一个"看看旧话题"的弹窗变成第二个聊天窗口。这里只有气泡（user / assistant）与
 * 单行摘要（note / tool / bot-message / task-card），dividers 按主窗口规格跳过。
 */
export const TopicHistoryDialog: React.FC<TopicHistoryDialogProps> = ({
  open,
  onOpenChange,
  conversationId,
  activeBot = null,
  topic,
  anchorEntryId,
  onHighlightEntry,
  nextTopicId = null,
  allBots,
  showTools = false,
  showThinking = true,
  onSelectBot,
}) => {
  const [replyAnchor, setReplyAnchor] = useState<string>();
  const anchor = replyAnchor ?? anchorEntryId;
  const contentRef = useRef<HTMLDivElement>(null);
  const { t: translate, locale } = useI18n();
  const toolLabelsVersion = useToolLabelsVersion();
  const [entries, setEntries] = useState<ThreadEntry[]>([]);
  const [prevCursor, setPrevCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  /** 每次重置请求 +1：切话题/快速关开时，慢回来的旧响应不能覆盖新列表。 */
  const requestSeq = useRef(0);
  /** 连点「加载更多」时 setState 还没生效，用 ref 同步挡住第二次请求。 */
  const pagingRef = useRef(false);

  /** 读到下一段的第一条（或后续内容后的 `pi.reset`）就截断：那些条目属于更新的话题。 */
  const cutAtNextTopic = useCallback(
    (list: ThreadEntry[], alreadyHasContent: boolean): { entries: ThreadEntry[]; stopped: boolean } =>
      cutTopicEntries(list, nextTopicId, alreadyHasContent),
    [nextTopicId],
  );

  const loadFirstPage = useCallback(async () => {
    const start = anchor ?? topic?.id;
    if (!open || !conversationId || !start) return;
    const seq = ++requestSeq.current;
    setLoading(true);
    setError('');
    setEntries([]);
    setPrevCursor(null);
    setDone(false);
    try {
      // `around`: 从段首 entry 起向**新**取一页（服务端语义），所以分页靠 `prevCursor`。
      const page = await api<HistoryPage>(
        `/api/threads/${encodeURIComponent(conversationId)}/entries?around=${encodeURIComponent(start)}&limit=${anchor ? 1 : PAGE_SIZE}`,
      );
      if (seq !== requestSeq.current) return;
      const cut = anchor ? { entries: page.entries, stopped: true } : cutAtNextTopic(page.entries, false);
      setEntries(cut.entries);
      setPrevCursor(cut.stopped ? null : page.prevCursor);
      setDone(Boolean(anchor) || cut.stopped || !page.prevCursor || cut.entries.length >= (topic?.entryCount ?? 0));
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setError(err instanceof Error ? err.message : translate('sidebar.topicDialog.loadFailed'));
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [open, conversationId, topic, anchor, cutAtNextTopic]);

  useEffect(() => {
    setReplyAnchor(undefined);
  }, [anchorEntryId, topic]);

  useEffect(() => {
    if (!anchor || loading || !entries.some((entry) => entry.id === anchor)) return;
    const el = contentRef.current?.querySelector<HTMLElement>(`[data-chat-entry="${CSS.escape(anchor)}"]`);
    if (el) onHighlightEntry?.(el);
  }, [anchor, entries, loading, onHighlightEntry]);

  useEffect(() => {
    if (!open) {
      requestSeq.current += 1; // 关掉就算丢弃在途请求
      return;
    }
    void loadFirstPage();
  }, [open, loadFirstPage]);

  const loadMore = async () => {
    if (anchor || !conversationId || !topic || !prevCursor || pagingRef.current) return;
    pagingRef.current = true;
    const seq = ++requestSeq.current;
    setLoadingMore(true);
    setError('');
    try {
      // 向新读：`prevCursor`。别用 `nextCursor`（那是往旧，会读到上一段去）。
      const page = await api<HistoryPage>(
        `/api/threads/${encodeURIComponent(conversationId)}/entries?cursor=${encodeURIComponent(prevCursor)}&limit=${PAGE_SIZE}`,
      );
      if (seq !== requestSeq.current) return;
      const alreadyHasContent = entries.some((entry) => entry.kind !== 'pi.reset');
      const cut = cutAtNextTopic(page.entries, alreadyHasContent);
      // 按 id 去重：翻页边界上偶尔会重复给同一条，宁可少一条也不能重复渲染。
      const seen = new Set(entries.map((entry) => entry.id));
      const merged = [...entries, ...cut.entries.filter((entry) => !seen.has(entry.id))];
      setEntries(merged);
      setPrevCursor(cut.stopped ? null : page.prevCursor);
      setDone(cut.stopped || !page.prevCursor || merged.length >= topic.entryCount);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setError(err instanceof Error ? err.message : translate('sidebar.topicDialog.loadMoreFailed'));
    } finally {
      pagingRef.current = false;
      if (seq === requestSeq.current) setLoadingMore(false);
    }
  };

  // 判据统一在 `isTopicHistoryVisible`（= 主窗口那份 `shouldRenderChatEntry` + 本弹窗的两条差异）：
  // 独立斜杠指令（`entry.text` 为空、只有 `slashCommand`）在历史里同样要出徽章（#638）。
  const visible = useMemo(
    () => alignSendFileEntries(entries.filter((entry) => isTopicHistoryVisible(entry, { showThinking, showTools }))),
    [entries, showTools, showThinking],
  );
  const startedAt = stampOf(topic?.startedAt);
  const processLayout = useMemo(
    () => buildFoldedProcessLayout(visible, { showThinking, showTools }),
    [visible, showThinking, showTools, locale, toolLabelsVersion],
  );
  const { present, visible: dialogVisible } = usePresence(open, DIALOG_EXIT_MS);
  const handleSelectBot = onSelectBot ?? NOOP_SELECT_BOT;

  if (!present) return null;

  return (
    <Dialog.Root open={dialogVisible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        {/* 移动端整屏覆盖（100dvh），桌面居中卡片 */}
        <Dialog.Content
          forceMount
          data-mobile-fullscreen="true"
          className={cn(
            'fixed inset-0 z-50 flex h-[100dvh] w-full flex-col bg-[var(--bg-elevated)] text-[var(--text-primary)] outline-none',
            'sm:inset-auto sm:top-1/2 sm:left-1/2 sm:h-auto sm:max-h-[85dvh] sm:w-[92vw] sm:max-w-3xl',
            'sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[var(--radius-xl)] sm:border sm:border-[var(--border-subtle)] sm:shadow-lg',
            'data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none',
            'max-sm:data-[state=open]:animate-sheet-bottom max-sm:data-[state=closed]:animate-sheet-bottom-out',
          )}
        >
          <div className="flex items-start justify-between gap-3 px-4 pt-[calc(0.75rem_+_env(safe-area-inset-top,0px))] pb-3 sm:px-5 sm:pt-4 border-b border-[var(--border-subtle)]">
            <div className="min-w-0">
              <Dialog.Title className="text-[15px] font-semibold text-[var(--text-primary)] tracking-tight">
                {anchor ? translate('sidebar.topicDialog.quoted') : translate('sidebar.topicDialog.title', { index: topic?.index ?? '' })}
              </Dialog.Title>
              <Dialog.Description className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--text-muted)]">
                {startedAt && <span className="tabular-nums">{startedAt}</span>}
                {!anchor && <span>{translate('sidebar.topicDialog.msgCount', { count: topic?.entryCount ?? 0 })}</span>}
                <span className="rounded-full bg-[var(--bg-surface-2)] px-1.5 py-px text-[10px] text-[var(--text-secondary)]">
                  {translate('sidebar.topicDialog.readonly')}
                </span>
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label={translate('common.close')}
                className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </Dialog.Close>
          </div>

          <div ref={contentRef} className="chat-stream min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-3 py-3 sm:px-5 sm:py-4">
            {loading || (!done && entries.length === 0 && !error) ? (
              // 首帧 effect 还没跑：`loading` 尚未置 true，别在这一帧闪一下「没有内容」。
              <div className="space-y-3">
                <div className="ml-auto h-14 w-3/5 animate-pulse rounded-[var(--radius-lg)] bg-[var(--bg-surface-2)]" />
                <div className="h-20 w-4/5 animate-pulse rounded-[var(--radius-lg)] bg-[var(--bg-surface)]" />
                <div className="ml-auto h-10 w-1/2 animate-pulse rounded-[var(--radius-lg)] bg-[var(--bg-surface-2)]" />
              </div>
            ) : error && entries.length === 0 ? (
              <div className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-center">
                <AlertCircle className="h-4 w-4 text-rose-500" />
                <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p>
                <Button variant="outline" size="xs" onClick={() => void loadFirstPage()}>
                  <RefreshCw className="h-3 w-3" />
                  <span>{translate('common.retry')}</span>
                </Button>
              </div>
            ) : visible.length === 0 ? (
              <p className="py-12 text-center text-xs text-[var(--text-muted)]">{translate('sidebar.topicDialog.empty')}</p>
            ) : (
              (() => {
                let inAssistantTurn = false;
                return visible.map((entry, index) => {
                  if (processLayout.hidden.has(index)) return null;
                  const processGroup = processLayout.anchors.get(index);
                  if (processGroup) {
                    const showTurnHeader = !inAssistantTurn;
                    inAssistantTurn = true;
                    const ts = entry.ts ?? 0;
                    const formattedTs = ts > 0 ? formatEntryTimestamp(ts) : translate('sidebar.topicDialog.justNow');
                    return (
                      <ProcessStepGroup
                        key={processGroup.id}
                        group={processGroup}
                        turnHeader={
                          showTurnHeader
                            ? {
                                activeBot,
                                timestamp: ts,
                                timestampFallback: translate('sidebar.topicDialog.justNow'),
                                timestampLabel: formattedTs,
                              }
                            : undefined
                        }
                      />
                    );
                  }
                  if (
                    entry.role === 'user' ||
                    entry.role === 'assistant' ||
                    entry.role === 'bot-file'
                  ) {
                    const isBotSide = entry.role === 'assistant' || entry.role === 'bot-file';
                    const hideHeader = isBotSide && inAssistantTurn;
                    inAssistantTurn = isBotSide;
                    return (
                      <MessageBubbleRow
                        key={entry.id || entry.seq}
                        entry={entry}
                        displayTs={entry.ts ?? 0}
                        activeBot={activeBot}
                        allBots={allBots}
                        showThinking={showThinking && !processLayout.thinkingFolded.has(index)}
                        hideHeader={hideHeader}
                        onSelectBot={handleSelectBot}
                        onLocateReply={setReplyAnchor}
                      />
                    );
                  }
                  if (entry.role !== 'tool') {
                    inAssistantTurn = false;
                  }
                  return <HistoryEntry key={entry.id || entry.seq} entry={entry} />;
                });
              })()
            )}
          </div>

          <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 pb-[calc(0.625rem_+_env(safe-area-inset-bottom,0px))] sm:px-5 sm:rounded-b-[var(--radius-xl)] flex items-center justify-center gap-2 text-[11px] text-[var(--text-muted)]">
            {done ? (
              <span>{translate('sidebar.topicDialog.end')}</span>
            ) : loading || loadingMore ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="h-3 w-3 animate-spin rounded-full border-2 border-[var(--border-strong)] border-t-transparent" />
                {translate('common.loading')}
              </span>
            ) : (
              <Button
                variant="outline"
                size="xs"
                onClick={() => void loadMore()}
                disabled={!prevCursor}
              >
                <ChevronDown className="h-3 w-3" />
                <span>{translate('sidebar.topicDialog.loadMore')}</span>
              </Button>
            )}
            {error && entries.length > 0 && <span className="text-rose-600 dark:text-rose-400">{error}</span>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

const summaryOf = (entry: ThreadEntry): { icon: React.ComponentType<{ className?: string }>; text: string } => {
  if (entry.role === 'tool') {
    const summaryArgs = entry.toolArgs ?? entry.toolArgsPreview;
    const label = getToolLabel(entry.toolName, summaryArgs);
    const argPreview = getToolInputSummary(entry.toolName, summaryArgs);
    const parts = [label, argPreview, entry.text].filter((part): part is string => Boolean(part));
    return { icon: Wrench, text: parts.join(' · ') };
  }
  if (entry.role === 'bot-message') {
    const head = entry.direction === 'reply' ? t('sidebar.topicDialog.reply') : t('sidebar.topicDialog.sentTo', { to: entry.to ?? '' }).trim();
    return { icon: MessageSquareText, text: `${head}：${entry.text}` };
  }
  if (entry.role === 'task-card') {
    return { icon: ListChecks, text: entry.text || entry.taskId || t('sidebar.topicDialog.task') };
  }
  if (entry.role === 'scheduled-report') {
    return { icon: CalendarClock, text: `${entry.title ? t('sidebar.topicDialog.scheduleNamed', { title: entry.title }) : t('sidebar.topicDialog.scheduleFallback')} · ${entry.text}` };
  }
  return { icon: StickyNote, text: entry.text };
};

/** 其余角色（note / bot-message / task-card / scheduled-report / 派单 tool）一行只读摘要，不接轮询。 */
const HistoryEntry: React.FC<{ entry: ThreadEntry }> = ({ entry }) => {
  const stamp = stampOf(entry.ts);
  const { icon: Icon, text } = summaryOf(entry);
  return (
    <div className="flex min-w-0 items-center gap-1.5 rounded-[var(--radius-sm)] bg-[color-mix(in_srgb,var(--bg-surface-2)_70%,transparent)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
      <Icon className="h-3 w-3 flex-shrink-0 text-[var(--text-muted)]" />
      <span className="min-w-0 flex-1 truncate">{text}</span>
      {stamp && <span className="flex-shrink-0 text-[10px] text-[var(--text-muted)] tabular-nums">{stamp}</span>}
    </div>
  );
};
