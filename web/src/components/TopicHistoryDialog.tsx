import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, CalendarClock, ChevronDown, ListChecks, MessageSquareText, RefreshCw, StickyNote, Wrench, X } from 'lucide-react';
import { api } from '../lib/api';
import { MessageRenderer } from '../features/chat/MessageRenderer';
import { AttachmentList } from '../features/chat/AttachmentList';
import type { BotConfig, HistoryPage, ThreadEntry, Topic } from '../types';

interface TopicHistoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conversationId: string | null;
  /** 打开哪一段。切换话题时换这个对象即可，组件内部会重新拉第一页。 */
  topic: Topic | null;
  /** 下一段的段首 id：读到它就说明已经跨出本段，停。`undefined` = 这是最新一段。 */
  nextTopicId?: string | null;
  allBots: BotConfig[];
  showTools?: boolean;
  showThinking?: boolean;
  onSelectBot?: (botId: string) => void;
}

const PAGE_SIZE = 50;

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
  topic,
  nextTopicId = null,
  allBots,
  showTools = false,
  showThinking = true,
  onSelectBot,
}) => {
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

  /** 读到下一段的第一条就截断：那些条目属于更新的话题。 */
  const cutAtNextTopic = useCallback(
    (list: ThreadEntry[]): { entries: ThreadEntry[]; stopped: boolean } => {
      if (!nextTopicId) return { entries: list, stopped: false };
      const boundary = list.findIndex((entry) => entry.id === nextTopicId);
      return boundary === -1
        ? { entries: list, stopped: false }
        : { entries: list.slice(0, boundary), stopped: true };
    },
    [nextTopicId],
  );

  const loadFirstPage = useCallback(async () => {
    if (!open || !conversationId || !topic) return;
    const seq = ++requestSeq.current;
    setLoading(true);
    setError('');
    setEntries([]);
    setPrevCursor(null);
    setDone(false);
    try {
      // `around`: 从段首 entry 起向**新**取一页（服务端语义），所以分页靠 `prevCursor`。
      const page = await api<HistoryPage>(
        `/api/threads/${encodeURIComponent(conversationId)}/entries?around=${encodeURIComponent(topic.id)}&limit=${PAGE_SIZE}`,
      );
      if (seq !== requestSeq.current) return;
      const cut = cutAtNextTopic(page.entries);
      setEntries(cut.entries);
      setPrevCursor(cut.stopped ? null : page.prevCursor);
      setDone(cut.stopped || !page.prevCursor || cut.entries.length >= topic.entryCount);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setError(err instanceof Error ? err.message : '读取话题失败');
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [open, conversationId, topic, cutAtNextTopic]);

  useEffect(() => {
    if (!open) {
      requestSeq.current += 1; // 关掉就算丢弃在途请求
      return;
    }
    void loadFirstPage();
  }, [open, loadFirstPage]);

  const loadMore = async () => {
    if (!conversationId || !topic || !prevCursor || pagingRef.current) return;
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
      const cut = cutAtNextTopic(page.entries);
      // 按 id 去重：翻页边界上偶尔会重复给同一条，宁可少一条也不能重复渲染。
      const seen = new Set(entries.map((entry) => entry.id));
      const merged = [...entries, ...cut.entries.filter((entry) => !seen.has(entry.id))];
      setEntries(merged);
      setPrevCursor(cut.stopped ? null : page.prevCursor);
      setDone(cut.stopped || !page.prevCursor || merged.length >= topic.entryCount);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setError(err instanceof Error ? err.message : '读取后续消息失败');
    } finally {
      pagingRef.current = false;
      if (seq === requestSeq.current) setLoadingMore(false);
    }
  };

  const visible = useMemo(
    () =>
      entries.filter((entry) => {
        if (entry.role === 'divider') return false;
        // 当 !showTools 时，彻底过滤/不渲染工具调用条目
        if (!showTools && entry.role === 'tool') return false;
        if (entry.role === 'assistant') {
          const hasText = Boolean(entry.text?.trim());
          const hasThinking = Boolean(showThinking && entry.thinking?.trim());
          const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
          const hasError = Boolean(entry.error);
          return hasText || hasThinking || hasAttachments || hasError;
        }
        if (entry.role === 'user') {
          return Boolean(entry.text?.trim() || (entry.attachments && entry.attachments.length > 0));
        }
        // Bot 主动投递的文件：历史里也要看得到，不能当空条目过滤掉。
        if (entry.role === 'bot-file') {
          return Boolean(entry.text?.trim() || (entry.attachments && entry.attachments.length > 0));
        }
        return true;
      }),
    [entries, showTools, showThinking],
  );
  const startedAt = stampOf(topic?.startedAt);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs animate-in fade-in duration-150" />
        {/* 移动端整屏覆盖（100dvh），桌面居中卡片。安全区靠 .pt-safe / .pb-safe 补，别再叠同方向的 pt- / pb- 工具类。 */}
        <Dialog.Content
          className="fixed inset-0 z-50 flex h-[100dvh] w-full flex-col bg-white outline-none
                     sm:inset-auto sm:top-1/2 sm:left-1/2 sm:h-auto sm:max-h-[85dvh] sm:w-[92vw] sm:max-w-3xl
                     sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl sm:border sm:border-zinc-200 sm:shadow-2xl
                     animate-in zoom-in-95 duration-150"
        >
          <div className="flex items-start justify-between gap-3 px-4 pt-[calc(0.75rem_+_env(safe-area-inset-top,0px))] pb-3 sm:px-5 sm:pt-4 border-b border-zinc-100">
            <div className="min-w-0">
              <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight">
                话题 {topic?.index ?? ''}
              </Dialog.Title>
              <Dialog.Description className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-400">
                {startedAt && <span className="tabular-nums">{startedAt}</span>}
                <span>{topic?.entryCount ?? 0} 条</span>
                <span className="text-zinc-300">只读</span>
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="关闭"
                className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800 sm:h-8 sm:w-8 sm:-mr-1"
              >
                <X className="h-[18px] w-[18px]" />
              </button>
            </Dialog.Close>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-3 py-3 sm:px-5 sm:py-4 space-y-3">
            {loading || (!done && entries.length === 0 && !error) ? (
              // 首帧 effect 还没跑：`loading` 尚未置 true，别在这一帧闪一下「没有内容」。
              <div className="space-y-3">
                <div className="ml-auto h-14 w-3/5 animate-pulse rounded-2xl bg-zinc-100" />
                <div className="h-20 w-4/5 animate-pulse rounded-2xl bg-zinc-50" />
                <div className="ml-auto h-10 w-1/2 animate-pulse rounded-2xl bg-zinc-100" />
              </div>
            ) : error && entries.length === 0 ? (
              <div className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-center">
                <AlertCircle className="h-4 w-4 text-red-500" />
                <p className="text-[12px] text-red-600">{error}</p>
                <button
                  type="button"
                  onClick={() => void loadFirstPage()}
                  className="inline-flex items-center gap-1 rounded-xl border border-zinc-200 px-3 py-1.5 text-[11.5px] text-zinc-700 hover:bg-zinc-50"
                >
                  <RefreshCw className="h-3 w-3" />
                  重试
                </button>
              </div>
            ) : visible.length === 0 ? (
              <p className="py-12 text-center text-[11.5px] text-zinc-400">该话题没有可显示的内容</p>
            ) : (
              visible.map((entry) => (
                <HistoryEntry
                  key={entry.id || entry.seq}
                  entry={entry}
                  allBots={allBots}
                  onSelectBot={onSelectBot}
                  showThinking={showThinking}
                />
              ))
            )}
          </div>

          <div className="border-t border-zinc-100 px-4 py-2.5 pb-[calc(0.625rem_+_env(safe-area-inset-bottom,0px))] sm:px-5 flex items-center justify-center gap-2 text-[11px] text-zinc-400">
            {done ? (
              <span>已到该话题末尾</span>
            ) : loading || loadingMore ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="h-3 w-3 animate-spin rounded-full border-2 border-zinc-300 border-t-transparent" />
                加载中…
              </span>
            ) : (
              <button
                type="button"
                onClick={() => void loadMore()}
                disabled={!prevCursor}
                className="inline-flex items-center gap-1 rounded-xl border border-zinc-200 px-3 py-1.5 text-[11.5px] text-zinc-700 transition-colors hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <ChevronDown className="h-3 w-3" />
                加载更多
              </button>
            )}
            {error && entries.length > 0 && <span className="text-red-600">{error}</span>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

const summaryOf = (entry: ThreadEntry): { icon: React.ComponentType<{ className?: string }>; text: string } => {
  if (entry.role === 'tool') {
    return { icon: Wrench, text: `${entry.toolName ?? '工具'}${entry.text ? ` · ${entry.text}` : ''}` };
  }
  if (entry.role === 'bot-message') {
    const head = entry.direction === 'reply' ? '回复' : `发给 ${entry.to ?? ''}`.trim();
    return { icon: MessageSquareText, text: `${head}：${entry.text}` };
  }
  if (entry.role === 'task-card') {
    return { icon: ListChecks, text: entry.text || entry.taskId || '任务' };
  }
  if (entry.role === 'scheduled-report') {
    return { icon: CalendarClock, text: `定时任务「${entry.title || '计划'}」· ${entry.text}` };
  }
  return { icon: StickyNote, text: entry.text };
};

/** user / assistant 渲染 markdown 气泡；其余角色一行摘要，不可点击、不接任何轮询。 */
const HistoryEntry: React.FC<{
  entry: ThreadEntry;
  allBots: BotConfig[];
  onSelectBot?: (botId: string) => void;
  showThinking?: boolean;
}> = ({ entry, allBots, onSelectBot, showThinking = true }) => {
  const stamp = stampOf(entry.ts);

  if (entry.role === 'user') {
    if (!entry.text?.trim() && (!entry.attachments || entry.attachments.length === 0)) {
      return null;
    }
    return (
      <div className="flex flex-col items-end gap-1">
        {/* 用户消息用纯文本，与主窗口一致（ChatArea 的 user 气泡）：`MessageRenderer` 的 `.prose`
            会把文字颜色写死成 zinc-800，套在深色气泡上就是黑底黑字。 */}
        <div className="max-w-[85%] sm:max-w-[75%] min-w-0 select-text whitespace-pre-wrap rounded-2xl rounded-tr-xs bg-zinc-900 px-4 py-3 text-sm leading-relaxed text-white break-words shadow-2xs font-sans">
          {entry.text}
        </div>
        {stamp && <span className="px-1 text-[10px] text-zinc-400 tabular-nums">{stamp}</span>}
      </div>
    );
  }

  if (entry.role === 'assistant') {
    const hasText = Boolean(entry.text?.trim());
    const hasThinking = Boolean(showThinking && entry.thinking?.trim());
    const hasAttachments = Boolean(entry.attachments && entry.attachments.length > 0);
    const hasError = Boolean(entry.error);
    if (!hasText && !hasThinking && !hasAttachments && !hasError) {
      return null;
    }

    return (
      <div className="flex flex-col items-start gap-1">
        <div className="max-w-[92%] sm:max-w-[85%] min-w-0 rounded-2xl rounded-tl-xs bg-[#f4f4f6] px-4 py-3 text-sm leading-relaxed text-zinc-900 break-words shadow-2xs">
          {hasAttachments && (
            <AttachmentList
              attachments={entry.attachments ?? []}
              entryId={entry.id}
              conversationId={entry.conversationId}
              className="mb-2"
            />
          )}
          <MessageRenderer
            content={entry.text}
            thinking={entry.thinking}
            allBots={allBots}
            onSelectBot={onSelectBot}
            showThinking={showThinking}
          />
        </div>
        {stamp && <span className="px-1 text-[10px] text-zinc-400 tabular-nums">{stamp}</span>}
      </div>
    );
  }

  // Bot 主动投递的文件（`send_file`）：以 Bot 气泡的形式展示图片 / 文件卡，不做“一行摘要”。
  if (entry.role === 'bot-file') {
    if (!entry.text?.trim() && (!entry.attachments || entry.attachments.length === 0)) return null;
    return (
      <div className="flex flex-col items-start gap-1">
        <div className="max-w-[92%] sm:max-w-[85%] min-w-0 rounded-2xl rounded-tl-xs bg-[#f4f4f6] px-4 py-3 text-sm leading-relaxed text-zinc-900 break-words shadow-2xs space-y-2">
          {entry.attachments && entry.attachments.length > 0 && (
            <AttachmentList
              attachments={entry.attachments}
              entryId={entry.id}
              conversationId={entry.conversationId}
              deletable={entry.role === 'bot-file'}
            />
          )}
          {entry.text?.trim() && <div className="whitespace-pre-wrap break-words">{entry.text}</div>}
        </div>
        {stamp && <span className="px-1 text-[10px] text-zinc-400 tabular-nums">{stamp}</span>}
      </div>
    );
  }

  const { icon: Icon, text } = summaryOf(entry);
  return (
    <div className="flex min-w-0 items-center gap-1.5 rounded-lg bg-zinc-50/80 px-2 py-1 text-[11px] text-zinc-500">
      <Icon className="h-3 w-3 flex-shrink-0 text-zinc-400" />
      <span className="min-w-0 flex-1 truncate">{text}</span>
      {stamp && <span className="flex-shrink-0 text-[10px] text-zinc-400 tabular-nums">{stamp}</span>}
    </div>
  );
};
