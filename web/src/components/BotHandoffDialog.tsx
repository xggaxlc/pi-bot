import React, { useState, useEffect } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowLeftRight, Loader2, X } from 'lucide-react';
import { BotConfig, BoardTask, ThreadEntry } from '../types';
import { BotAvatarIcon } from './BotAvatarIcon';
import { MessageRenderer } from './MessageRenderer';
import { MessageDialog } from './MessageDialog';
import { api } from '../lib/api';
import { Hint } from './Tooltip';

interface BotHandoffDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  task: BoardTask | null;
  fromBot: BotConfig | null;
  toBot: BotConfig | null;
  allBots: BotConfig[];
  /** 切到某个 Bot 的对话（用于「查看工作过程」）；不传则链接不显示。 */
  onOpenBot?: (botId: string) => void;
}

/** 任务状态刷新间隔：只用来更新状态标签，不决定内容能不能看。 */
const POLL_INTERVAL_MS = 1500;

/** 任务已经不会再变的状态，到了这些就停轮询。 */
const TERMINAL_STATUSES: BoardTask['status'][] = ['completed', 'failed', 'cancelled', 'timeout'];

export const BotHandoffDialog: React.FC<BotHandoffDialogProps> = ({
  open,
  onOpenChange,
  task,
  fromBot,
  toBot,
  allBots,
  onOpenBot,
}) => {
  const [entries, setEntries] = useState<ThreadEntry[]>([]);
  const [loading, setLoading] = useState(false);
  /** 轮询拿到的最新任务：状态、progress 与 `conversationId` 都从它来。 */
  const [liveTask, setLiveTask] = useState<BoardTask | null>(null);
  const [specOpen, setSpecOpen] = useState(false);

  const current = liveTask ?? task;
  const conversationId = current?.conversationId ?? null;
  const spec = (current?.spec ?? '').trim();

  useEffect(() => {
    if (!open) return;
    setEntries([]);
    setLiveTask(null);
  }, [open, task?.id]);

  // 线程条目只用来补「回复」和「中途消息」。请求本身来自任务板，不依赖会话是否存在。
  useEffect(() => {
    if (!open || !task || !conversationId) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    api<{ entries: ThreadEntry[] }>(
      `/api/threads/${encodeURIComponent(conversationId)}?taskId=${encodeURIComponent(task.id)}`,
    )
      .then((res) => {
        if (!cancelled) setEntries(res?.entries ?? []);
      })
      .catch(() => {
        if (!cancelled) setEntries([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, task?.id, conversationId]);

  // 只刷新任务状态：进入终态或弹窗关闭就停。
  const status = current?.status;
  useEffect(() => {
    if (!open || !task || (status && TERMINAL_STATUSES.includes(status))) return;
    const timer = setInterval(() => {
      void api<BoardTask>(`/api/tasks/${encodeURIComponent(task.id)}`)
        .then(setLiveTask)
        .catch(() => {
          // 轮询失败不打断：下一次 tick 再来。
        });
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [open, task?.id, status]);

  if (!task || !current) return null;

  const botAName = fromBot?.name || task.fromBotId || '智能体 A';
  const botBName = toBot?.name || task.toBotId || '智能体 B';

  // 结构化条目自带 from/to，名字从这里解析，不再按 role==='user' 猜发送方。
  const nameOf = (id?: string) => (id ? allBots.find((bot) => bot.id === id)?.name ?? id : '');
  const avatarOf = (id?: string) => allBots.find((bot) => bot.id === id)?.avatar;

  // 这里只放「消息往来」：请求与回复。工具调用、助手文本属于执行方自己的对话（PRD：工作输出铺在
  // 接收方自己的对话流里），任务卡在右栏也有，因此都过滤掉。
  // 派发那条请求由任务板渲染（第 1 块），会话里的同一条按正文去重，免得同一句话出现两次。
  const isHandoffEcho = (entry: ThreadEntry) =>
    entry.direction === 'request' && spec !== '' && entry.text.trim() === spec;
  const visible = entries.filter((entry) => entry.role === 'bot-message' && !isHandoffEcho(entry));

  const statusLabel = (() => {
    switch (current.status) {
      case 'queued':
        return `正在发送给 ${botBName}…`;
      case 'running':
        return conversationId ? `${botBName} 正在处理…` : `已发送，等待 ${botBName} 接单…`;
      case 'completed':
        return `${botBName} 已回复`;
      case 'failed':
        return '执行失败';
      case 'cancelled':
        return '任务已取消';
      case 'timeout':
        return '执行超时';
      default:
        return current.status;
    }
  })();
  const statusClass =
    current.status === 'failed'
      ? 'bg-red-50 text-red-600'
      : current.status === 'cancelled'
        ? 'bg-zinc-100 text-zinc-500'
        : current.status === 'timeout'
          ? 'bg-amber-50 text-amber-700'
          : current.status === 'completed'
            ? 'bg-emerald-50 text-emerald-700'
            : 'bg-zinc-100 text-zinc-500';

  const formatTime = (ts?: number) => {
    if (!ts) return '';
    const date = new Date(ts);
    const now = new Date();
    const hours = date.getHours().toString().padStart(2, '0');
    const minutes = date.getMinutes().toString().padStart(2, '0');
    const sameDay =
      date.getDate() === now.getDate() &&
      date.getMonth() === now.getMonth() &&
      date.getFullYear() === now.getFullYear();
    return sameDay ? `今天 ${hours}:${minutes}` : `${date.getMonth() + 1}月${date.getDate()}日 ${hours}:${minutes}`;
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in transition-opacity" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] max-w-[620px] h-[88vh] h-[88dvh] max-h-[720px] bg-white rounded-3xl shadow-2xl z-50 flex flex-col overflow-hidden border border-zinc-200 outline-none animate-in zoom-in-95">
          {/* 顶部胶囊导航 */}
          <div className="pt-4 pb-3 px-3 sm:px-6 flex items-center justify-between border-b border-zinc-100 select-none bg-white">
            <div className="w-8"></div>

            {/* 居中双向 Bot 胶囊 */}
            <div className="inline-flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3.5 py-1 sm:py-1.5 rounded-full bg-zinc-100/90 border border-zinc-200/80 shadow-2xs max-w-[calc(100%-48px)]">
              <div className="flex items-center gap-1.5 font-semibold text-xs text-zinc-800 min-w-0">
                <BotAvatarIcon avatar={fromBot?.avatar} name={botAName} size="sm" />
                <span className="truncate max-w-[65px] xs:max-w-[100px] sm:max-w-[140px]">{botAName}</span>
              </div>

              <ArrowLeftRight className="w-3.5 h-3.5 text-zinc-400 flex-shrink-0" />

              <div className="flex items-center gap-1.5 font-semibold text-xs text-zinc-800 min-w-0">
                <BotAvatarIcon avatar={toBot?.avatar} name={botBName} size="sm" />
                <span className="truncate max-w-[65px] xs:max-w-[100px] sm:max-w-[140px]">{botBName}</span>
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                className="w-8 h-8 rounded-full flex items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors flex-shrink-0"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {/* 消息往来：请求来自任务板（立刻可见），回复来自会话条目 */}
          <div className="flex-1 overflow-y-auto px-3 sm:px-6 py-4 sm:py-5 space-y-4 sm:space-y-6 bg-white">
            {/* 1. 请求：派发那一刻就已确定，不等执行方接单 */}
            <div className="space-y-1">
              <div className="flex items-center gap-2 select-none">
                <BotAvatarIcon avatar={fromBot?.avatar} name={botAName} size="sm" />
                <span className="text-[12px] font-medium text-zinc-500">发起：{botAName}</span>
                <span className={`ml-auto flex-shrink-0 rounded-full px-1.5 py-0.5 text-[10px] ${statusClass}`}>
                  {statusLabel}
                </span>
              </div>

              {current.title && <div className="pl-8 text-[11px] text-zinc-400">{current.title}</div>}

              {spec ? (
                <Hint label="查看任务说明全文">
                  <button
                    aria-label="查看任务说明全文"
                    type="button"
                    onClick={() => setSpecOpen(true)}
                    className="block w-full text-left pl-8 pr-2 py-1 rounded-lg text-[13px] leading-relaxed text-zinc-800 hover:bg-zinc-50 transition-colors cursor-pointer"
                  >
                    <div className="line-clamp-6">
                      <MessageRenderer content={spec} allBots={allBots} />
                    </div>
                  </button>
                </Hint>
              ) : (
                <div className="pl-8 text-[13px] text-zinc-400">（任务说明为空）</div>
              )}

              <div className="pl-8 flex items-center gap-2 text-[10.5px] text-zinc-400 select-none">
                <span>{formatTime(current.createdAt)}</span>
                {onOpenBot && (
                  <button
                    type="button"
                    onClick={() => {
                      onOpenChange(false);
                      onOpenBot(current.toBotId);
                    }}
                    className="text-emerald-700 hover:text-emerald-800 hover:underline transition-colors"
                  >
                    查看 {botBName} 的工作过程 →
                  </button>
                )}
              </div>
            </div>

            {/* 2. 还没接单：请求已经在上面了，这里只提示进度 */}
            {!conversationId && (
              <div className="flex items-center gap-1.5 pl-8 text-[11px] text-zinc-400 select-none">
                <Loader2 className="w-3 h-3 animate-spin" />
                等待 {botBName} 开始执行…
              </div>
            )}

            {/* 3. 回复与中途消息 */}
            {conversationId && loading && (
              <div className="pl-8 text-[11px] text-zinc-400 select-none">加载回复中…</div>
            )}

            {visible.map((entry, index) => {
              const key = entry.id || String(index);
              const fromName = nameOf(entry.from) || '未知 Bot';
              const toName = nameOf(entry.to) || '未知 Bot';
              // 方向与发送方都来自条目字段，不猜。
              const label =
                entry.direction === 'reply' ? `回复：${fromName}` : `${fromName} → ${toName}`;

              return (
                <div key={key} className="space-y-1">
                  <div className="flex items-center gap-2 select-none">
                    <BotAvatarIcon avatar={avatarOf(entry.from)} name={fromName} size="sm" />
                    <span className="text-[12px] font-medium text-zinc-500">{label}</span>
                    <span className="ml-auto flex-shrink-0 text-[10.5px] text-zinc-400">
                      {formatTime(entry.ts)}
                    </span>
                  </div>
                  <div className="pl-8 text-[13px] leading-relaxed text-zinc-800">
                    <MessageRenderer content={entry.text} allBots={allBots} />
                  </div>
                </div>
              );
            })}
          </div>

          {/* 任务说明全文（请求行点开） */}
          <MessageDialog
            open={specOpen}
            onOpenChange={setSpecOpen}
            title={current.title ? `任务说明：${current.title}` : '任务说明'}
            content={spec}
            allBots={allBots}
            onSelectBot={onOpenBot}
          />

          {/* 底部按钮栏 */}
          <div className="p-4 border-t border-zinc-100 flex items-center justify-center bg-white select-none">
            <Dialog.Close asChild>
              <button
                type="button"
                className="px-6 py-2 rounded-full bg-zinc-100 hover:bg-zinc-200 text-xs font-semibold text-zinc-800 transition-colors shadow-2xs"
              >
                关闭
              </button>
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
