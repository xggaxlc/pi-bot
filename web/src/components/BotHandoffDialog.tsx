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
}

export const BotHandoffDialog: React.FC<BotHandoffDialogProps> = ({
  open,
  onOpenChange,
  task,
  fromBot,
  toBot,
  allBots,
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
  // 任务卡在右栏/卡片里已有，上下文重置分隔线与本次任务的区间无关，都不在这个视图里出现。
  const visible = entries.filter((entry) => entry.role !== 'task-card' && entry.role !== 'divider');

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

          {/* 中间传话流滚动区（复刻截图 2 的聊天气泡交互） */}
          <div className="flex-1 overflow-y-auto px-3 sm:px-6 py-4 sm:py-5 space-y-4 sm:space-y-6 bg-white">
            {loading ? (
              <div className="h-full flex items-center justify-center text-xs text-zinc-400">
                加载传话记录中…
              </div>
            ) : visible.length > 0 ? (
              visible.map((entry, index) => {
                const key = entry.id || String(index);
                const fromName = nameOf(entry.from) || '未知 Bot';
                const toName = nameOf(entry.to) || '未知 Bot';

                if (entry.role === 'tool') {
                  return (
                    <div key={key} className="pl-7 space-y-1">
                      <div className="text-[11px] text-zinc-400 font-mono select-none">工具 {entry.toolName ?? 'tool'}</div>
                      <div className="text-[11px] text-zinc-400 font-mono bg-zinc-50 p-2 rounded-lg border border-zinc-100 max-h-32 overflow-auto">
                        {entry.text.slice(0, 300)}
                      </div>
                    </div>
                  );
                }

                if (entry.role === 'note') {
                  return (
                    <div key={key} className="pl-7 text-[11px] text-zinc-400 whitespace-pre-wrap">
                      系统通知：{entry.text}
                    </div>
                  );
                }

                if (entry.role === 'user') {
                  return (
                    <div key={key} className="space-y-1">
                      <div className="flex items-center gap-2 select-none">
                        <span className="w-6 h-6 rounded-full bg-zinc-100 text-zinc-500 text-[10px] font-semibold flex items-center justify-center flex-shrink-0">
                          你
                        </span>
                        <span className="text-[12px] font-medium text-zinc-600">用户</span>
                      </div>
                      <div className="pl-8 text-[13px] leading-relaxed text-zinc-800 whitespace-pre-wrap">
                        {entry.text}
                      </div>
                    </div>
                  );
                }

                if (entry.role === 'assistant') {
                  return (
                    <div key={key} className="space-y-1">
                      <div className="flex items-center gap-2 select-none">
                        <BotAvatarIcon avatar={toBot?.avatar} name={botBName} size="sm" />
                        <span className="text-[12px] font-medium text-emerald-700">{botBName} 的输出</span>
                      </div>
                      <div className="pl-8 text-[13px] leading-relaxed text-zinc-800">
                        <MessageRenderer content={entry.text} allBots={allBots} />
                      </div>
                    </div>
                  );
                }

                // bot-message：方向与发送方都来自条目字段，不猜。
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
                  </div>
                );
              })
            ) : (
              <div className="h-full flex items-center justify-center text-xs text-zinc-400">
                该任务暂无可展示的执行记录
              </div>
            )}
          </div>

          {/* 底部按钮栏（复刻截图 2 底部红箭头指向的“关闭聊天”按钮） */}
          <div className="p-4 border-t border-zinc-100 flex items-center justify-center bg-white select-none">
            <Dialog.Close asChild>
              <button
                type="button"
                className="px-6 py-2 rounded-full bg-zinc-100 hover:bg-zinc-200 text-xs font-semibold text-zinc-800 transition-colors shadow-2xs"
              >
                关闭聊天
              </button>
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
