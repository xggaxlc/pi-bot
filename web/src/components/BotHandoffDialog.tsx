import React, { useState, useEffect } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowLeftRight, Loader2, X } from 'lucide-react';
import { BotConfig, TeamTask, ThreadEntry } from '../types';
import { BotAvatarIcon } from './BotAvatarIcon';
import { MessageRenderer } from './MessageRenderer';
import { MessageDialog } from './MessageDialog';
import { api } from '../lib/api';

interface BotHandoffDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  task: TeamTask | null;
  fromBot: BotConfig | null;
  toBot: BotConfig | null;
  allBots: BotConfig[];
  /** 切到某个 Bot 的对话（用于「查看工作过程」）；不传则链接不显示。 */
  onOpenBot?: (botId: string) => void;
}

/** `conversationId` 写回通常在几秒内：1.5s 一次、最多 20 次（30 秒）。 */
const POLL_INTERVAL_MS = 1500;
const POLL_TRIES = 20;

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
  /** 轮询拿到的最新任务：`conversationId` 由 assignment 的 prepare 阶段写回，父组件的 task 快照不会自己变。 */
  const [liveTask, setLiveTask] = useState<TeamTask | null>(null);
  /** 等满 30s 仍没有 conversationId：任务还没开始执行。 */
  const [waitedOut, setWaitedOut] = useState(false);
  /** 「重试」按钮：只是让下面的 effect 再跑一遍。 */
  const [reloadKey, setReloadKey] = useState(0);
  const [specOpen, setSpecOpen] = useState(false);

  const conversationId = task?.conversationId ?? liveTask?.conversationId ?? null;
  const spec = (liveTask?.spec ?? task?.spec ?? '').trim();

  useEffect(() => {
    if (!open) return;
    setEntries([]);
    setLiveTask(null);
    setWaitedOut(false);
  }, [open, task?.id]);

  useEffect(() => {
    if (!open || !task) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    const load = async (cid: string) => {
      setLoading(true);
      try {
        const res = await api<{ entries: ThreadEntry[] }>(
          `/api/threads/${encodeURIComponent(cid)}?taskId=${encodeURIComponent(task.id)}`,
        );
        if (!cancelled) setEntries(res?.entries ?? []);
      } catch {
        if (!cancelled) setEntries([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    if (conversationId) {
      setWaitedOut(false);
      void load(conversationId);
      return () => {
        cancelled = true;
        if (timer) clearInterval(timer);
      };
    }

    // 任务刚派发：看板任务已经存在，但会话要等 assignment 接单后才写回，所以轮询任务本身，而不是等
    // 父组件的快照刷新（那是一份不会变的拷贝）。
    setEntries([]);
    setWaitedOut(false);
    let tries = 0;
    timer = setInterval(() => {
      tries += 1;
      void api<TeamTask>(`/api/tasks/${encodeURIComponent(task.id)}`)
        .then((fresh) => {
          if (cancelled) return;
          setLiveTask(fresh);
          if (fresh.conversationId && timer) clearInterval(timer);
        })
        .catch(() => {
          // 轮询失败不打断：下一次 tick 再来，等满次数就显示「任务还没开始执行」。
        });
      if (tries >= POLL_TRIES && timer) {
        clearInterval(timer);
        timer = undefined;
        if (!cancelled) setWaitedOut(true);
      }
    }, POLL_INTERVAL_MS);

    // 关闭弹窗 / 换任务 / 卸载：停掉轮询，绝不能留定时器。
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [open, task?.id, conversationId, reloadKey]);

  if (!task) return null;

  const botAName = fromBot?.name || task.fromBotId || '智能体 A';
  const botBName = toBot?.name || task.toBotId || '智能体 B';

  // 结构化条目自带 from/to，名字从这里解析，不再按 role==='user' 猜发送方。
  const nameOf = (id?: string) => (id ? allBots.find((bot) => bot.id === id)?.name ?? id : '');
  const avatarOf = (id?: string) => allBots.find((bot) => bot.id === id)?.avatar;
  // 这里只放「消息往来」：请求与回复。工具调用、助手文本属于执行方自己的对话（PRD：工作输出铺在
  // 接收方自己的对话流里），任务卡在右栏也有，因此都过滤掉。
  const visible = entries.filter((entry) => entry.role === 'bot-message');

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in transition-opacity" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] max-w-[620px] h-[88vh] h-[88dvh] max-h-[720px] bg-white rounded-3xl shadow-2xl z-50 flex flex-col overflow-hidden border border-zinc-200 outline-none animate-in zoom-in-95">
          {/* 顶部胶囊导航（复刻截图 2 顶部红箭头指向的胶囊） */}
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

            {/* 右上角关闭小叉号 */}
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

          {/* 消息往来：只有 Bot 之间的请求与回复，工作过程在执行方自己的对话里 */}
          <div className="flex-1 overflow-y-auto px-3 sm:px-6 py-4 sm:py-5 space-y-4 sm:space-y-6 bg-white">
            {loading ? (
              <div className="h-full flex items-center justify-center text-xs text-zinc-400">
                加载消息往来中…
              </div>
            ) : (
              <div className="space-y-4 sm:space-y-6">
                {/* 任务刚派发：会话还没建立，这不是「没有消息」，而是还没开始执行。 */}
                {!conversationId && (
                  <div className="flex flex-col items-center justify-center gap-1 py-6 text-center text-xs text-zinc-400 select-none">
                    {waitedOut ? (
                      <>
                        <span>任务还没开始执行</span>
                        <button
                          type="button"
                          onClick={() => setReloadKey((key) => key + 1)}
                          className="mt-1.5 px-3 py-1.5 rounded-xl border border-zinc-200 text-[11.5px] text-zinc-600 hover:bg-zinc-50 transition-colors cursor-pointer"
                        >
                          重试
                        </button>
                      </>
                    ) : (
                      <>
                        <span className="flex items-center gap-1.5">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          任务已派发，等待 {botBName} 接单…
                        </span>
                        <span>（消息会在开始执行后出现）</span>
                      </>
                    )}
                  </div>
                )}

                {visible.map((entry, index) => {
                const key = entry.id || String(index);
                const fromName = nameOf(entry.from) || '未知 Bot';
                const toName = nameOf(entry.to) || '未知 Bot';
                // 方向与发送方都来自条目字段，不猜。
                const label =
                  entry.direction === 'request' && entry.from && entry.from === task.fromBotId
                    ? `发起：${fromName}`
                    : entry.direction === 'reply'
                      ? `回复：${fromName}`
                      : `${fromName} → ${toName}`;

                return (
                  <div key={key} className="space-y-1">
                    <div className="flex items-center gap-2 select-none">
                      <BotAvatarIcon avatar={avatarOf(entry.from)} name={fromName} size="sm" />
                      <span className="text-[12px] font-medium text-zinc-500">{label}</span>
                    </div>
                    {entry.direction === 'request' && task.title && (
                      <div className="pl-8 text-[11px] text-zinc-400">{task.title}</div>
                    )}
                    <div className="pl-8 text-[13px] leading-relaxed text-zinc-800">
                      <MessageRenderer content={entry.text} allBots={allBots} />
                    </div>
                    {entry.direction === 'request' && entry.to && onOpenBot && (
                      <div className="pl-8">
                        <button
                          type="button"
                          onClick={() => {
                            onOpenChange(false);
                            onOpenBot(entry.to!);
                          }}
                          className="text-[11px] text-emerald-700 hover:text-emerald-800 hover:underline transition-colors"
                        >
                          查看 {nameOf(entry.to) || entry.to} 的工作过程 →
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}

                {/* 真实条目为 0 时才用任务板兜底，避免和真消息重复。 */}
                {visible.length === 0 && spec !== '' && (
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 select-none">
                      <BotAvatarIcon avatar={fromBot?.avatar} name={botAName} size="sm" />
                      <span className="text-[12px] font-medium text-zinc-500">发起：{botAName}</span>
                      <span className="rounded bg-zinc-100 px-1 text-[10px] text-zinc-500">
                        任务说明（来自任务板）
                      </span>
                    </div>
                    {task.title && <div className="pl-8 text-[11px] text-zinc-400">{task.title}</div>}
                    <button
                      type="button"
                      onClick={() => setSpecOpen(true)}
                      title="查看任务说明全文"
                      className="block w-full text-left pl-8 pr-2 py-1 rounded-lg text-[13px] leading-relaxed text-zinc-800 hover:bg-zinc-50 transition-colors cursor-pointer"
                    >
                      <div className="line-clamp-6">
                        <MessageRenderer content={spec} allBots={allBots} />
                      </div>
                    </button>
                  </div>
                )}

                {conversationId && visible.length === 0 && spec === '' && (
                  <div className="h-full flex flex-col items-center justify-center gap-1 text-center text-xs text-zinc-400">
                    <span>暂无消息记录</span>
                    <span>（工作过程在 {botBName} 自己的对话里）</span>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 任务说明全文（任务板兜底条目点开） */}
          <MessageDialog
            open={specOpen}
            onOpenChange={setSpecOpen}
            title={task.title ? `任务说明：${task.title}` : '任务说明'}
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
