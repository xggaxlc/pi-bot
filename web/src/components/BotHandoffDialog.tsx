import React, { useState, useEffect } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowLeftRight, X } from 'lucide-react';
import { BotConfig, TeamTask, ThreadEntry } from '../types';
import { BotAvatarIcon } from './BotAvatarIcon';
import { MessageRenderer } from './MessageRenderer';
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

  useEffect(() => {
    if (!open || !task) {
      setEntries([]);
      return;
    }

    // M1 之后任务跑在目标 Bot 的 dm 里，直接拉会话就是整段聊天；`taskId` 让后端只给这条任务的区间。
    if (task.conversationId) {
      setLoading(true);
      api<{ entries: ThreadEntry[] }>(
        `/api/threads/${encodeURIComponent(task.conversationId)}?taskId=${encodeURIComponent(task.id)}`,
      )
        .then((res) => {
          if (res?.entries && res.entries.length > 0) {
            setEntries(res.entries);
          } else {
            setEntries([]);
          }
        })
        .catch(() => {
          setEntries([]);
        })
        .finally(() => {
          setLoading(false);
        });
    } else {
      setEntries([]);
    }
  }, [open, task]);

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
            ) : visible.length > 0 ? (
              visible.map((entry, index) => {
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
              })
            ) : (
              <div className="h-full flex flex-col items-center justify-center gap-1 text-center text-xs text-zinc-400">
                <span>暂无消息记录</span>
                <span>（工作过程在 {botBName} 自己的对话里）</span>
              </div>
            )}
          </div>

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
