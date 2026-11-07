import React, { useState, useEffect } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowLeftRight, FileText, Loader2, MessageSquareText, X } from 'lucide-react';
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

const trimmed = (value?: string | null) => (value ?? '').trim();

/** 失败/取消/超时的标签；正常态由调用方按「有没有名字」决定措辞。 */
const terminalLabel = (status: BoardTask['status']) =>
  status === 'failed' ? '执行失败' : status === 'cancelled' ? '任务已取消' : status === 'timeout' ? '执行超时' : status;

export interface HandoffHeadline {
  /**
   * cross：两侧都解析到且不是同一个 Bot（真正的 Bot 间往来）
   * one：只解析到一侧（历史数据缺字段）
   * record：两侧都没有或就是同一个 Bot —— 本 Bot 自己的工作记录
   */
  mode: 'cross' | 'one' | 'record';
  /** 顶部胶囊文字：`A ⇄ B` / 单侧名字 / `工作记录` */
  title: string;
  /** 请求行前缀：`发起：A` / `回复方：B` / null（工作记录不显示） */
  origin: string | null;
  /** 状态标签 */
  status: string;
}

/**
 * 名字只能来自真实解析结果（`fromBot`/`toBot` 的 name、任务里的 id）。D2：宁可中性措辞，不许编造。
 * 所以这里没有 `智能体 A` / `智能体 B` 这类兜底 —— 解析不到就不出现名字，关系也退化成中性表达。
 */
export function describeHandoff(
  task: { status: BoardTask['status']; conversationId?: string | null },
  names: { from?: string | null; to?: string | null },
): HandoffHeadline {
  const from = trimmed(names.from);
  const to = trimmed(names.to);
  const status = task.status;

  if (from !== '' && to !== '' && from !== to) {
    return {
      mode: 'cross',
      title: `${from} ⇄ ${to}`,
      origin: `发起：${from}`,
      status:
        status === 'queued'
          ? `正在发送给 ${to}…`
          : status === 'running'
            ? task.conversationId
              ? `${to} 正在处理…`
              : `已发送，等待 ${to} 接单…`
            : status === 'completed'
              ? `${to} 已回复`
              : terminalLabel(status),
    };
  }

  // 同名（同一个 Bot）不算"跨智能体往来"：落进下面的 record 分支，避免出现「发起：X / X 已回复」。
  if ((from !== '' || to !== '') && from !== to) {
    return {
      mode: 'one',
      title: from || to,
      origin: from ? `发起：${from}` : `回复方：${to}`,
      status:
        status === 'queued'
          ? '正在发送…'
          : status === 'running'
            ? task.conversationId
              ? '正在处理…'
              : '已发送，等待接单…'
            : status === 'completed'
              ? '已回复'
              : terminalLabel(status),
    };
  }

  return {
    mode: 'record',
    title: '工作记录',
    // 没有发起/回复关系，「发起：X」这一行不显示。
    origin: null,
    status:
      status === 'completed'
        ? '已完成'
        : status === 'queued' || status === 'running'
          ? '进行中'
          : terminalLabel(status),
  };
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
  /** 轮询拿到的最新任务：状态、progress 与 `conversationId` 都从它来。 */
  const [liveTask, setLiveTask] = useState<BoardTask | null>(null);
  const [specOpen, setSpecOpen] = useState(false);

  const current = liveTask ?? task;
  // 会话读取对齐 AGENTS.md §6.4：worker 会话优先，DM 兜底
  const executionConvId = current?.workerConversationId || current?.conversationId || null;
  const spec = (current?.spec ?? '').trim();
  const hasWorker = Boolean(current?.workerConversationId);

  useEffect(() => {
    if (!open) return;
    setEntries([]);
    setLiveTask(null);
  }, [open, task?.id]);

  // 线程条目读取执行流数据（包含任务说明、中途思考过程与最终回复）
  useEffect(() => {
    if (!open || !task || !executionConvId) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    api<{ entries: ThreadEntry[] }>(
      `/api/threads/${encodeURIComponent(executionConvId)}?taskId=${encodeURIComponent(task.id)}`,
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
  }, [open, task?.id, executionConvId]);

  // 只刷新任务状态：进入终态或弹窗关闭就停。进行中时同步拉取最新条目
  const status = current?.status;
  useEffect(() => {
    if (!open || !task || (status && TERMINAL_STATUSES.includes(status))) return;
    const timer = setInterval(() => {
      void api<BoardTask>(`/api/tasks/${encodeURIComponent(task.id)}`)
        .then((updated) => {
          setLiveTask(updated);
          const convId = updated?.workerConversationId || updated?.conversationId;
          if (convId) {
            api<{ entries: ThreadEntry[] }>(
              `/api/threads/${encodeURIComponent(convId)}?taskId=${encodeURIComponent(task.id)}`,
            )
              .then((res) => setEntries(res?.entries ?? []))
              .catch(() => {});
          }
        })
        .catch(() => {
          // 轮询失败不打断：下一次 tick 再来。
        });
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [open, task?.id, status]);

  if (!task || !current) return null;

  // 只认解析得到的东西：`fromBot`/`toBot` 的 name 优先，其次任务里的 id；都没有就是空。
  const fromName = trimmed(fromBot?.name) || trimmed(task.fromBotId);
  const toName = trimmed(toBot?.name) || trimmed(task.toBotId);
  const headline = describeHandoff(current, { from: fromName, to: toName });
  const crossMode = headline.mode === 'cross';
  const recordMode = headline.mode === 'record';

  // 结构化条目自带 from/to，名字从这里解析，不再按 role==='user' 猜发送方。
  const nameOf = (id?: string) => (id ? allBots.find((bot) => bot.id === id)?.name ?? id : '');
  const avatarOf = (id?: string) => allBots.find((bot) => bot.id === id)?.avatar;

  // 派发那条请求由任务板渲染（第 1 块），会话里的同一条按正文去重，免得同一句话出现两次。
  const isHandoffEcho = (entry: ThreadEntry) =>
    (entry.direction === 'request' || entry.role === 'user') &&
    spec !== '' &&
    entry.text.trim() === spec;

  // 开放执行过程渲染：允许展示 bot-message 与 assistant（包含子 Agent 深度思考与阶段产出）
  const visible = entries.filter((entry) => {
    if (isHandoffEcho(entry)) return false;
    if (!entry.text && (!entry.attachments || entry.attachments.length === 0)) return false;
    return entry.role === 'bot-message' || entry.role === 'assistant';
  });

  const statusLabel = headline.status;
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

            {/* 居中胶囊：只有两侧都解析到（且不是同一个 Bot）才画 ⇄；否则只显示解析到的一侧，
                都解析不到就是「工作记录」，绝不出现编造的名字。 */}
            <div className="inline-flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3.5 py-1 sm:py-1.5 rounded-full bg-zinc-100/90 border border-zinc-200/80 shadow-2xs max-w-[calc(100%-48px)]">
              {crossMode ? (
                <>
                  <div className="flex items-center gap-1.5 font-semibold text-xs text-zinc-800 min-w-0">
                    <BotAvatarIcon avatar={fromBot?.avatar} name={fromName} size="sm" />
                    <span className="truncate max-w-[65px] xs:max-w-[100px] sm:max-w-[140px]">{fromName}</span>
                  </div>

                  <ArrowLeftRight className="w-3.5 h-3.5 text-zinc-400 flex-shrink-0" />

                  <div className="flex items-center gap-1.5 font-semibold text-xs text-zinc-800 min-w-0">
                    <BotAvatarIcon avatar={toBot?.avatar} name={toName} size="sm" />
                    <span className="truncate max-w-[65px] xs:max-w-[100px] sm:max-w-[140px]">{toName}</span>
                  </div>
                </>
              ) : recordMode ? (
                <div className="flex items-center gap-1.5 font-semibold text-xs text-zinc-800 min-w-0">
                  <FileText className="w-3.5 h-3.5 flex-shrink-0 text-zinc-400" />
                  <span className="truncate max-w-[140px]">工作记录</span>
                </div>
              ) : (
                <div className="flex items-center gap-1.5 font-semibold text-xs text-zinc-800 min-w-0">
                  <BotAvatarIcon
                    avatar={fromName ? fromBot?.avatar : toBot?.avatar}
                    name={headline.title}
                    size="sm"
                  />
                  <span className="truncate max-w-[65px] xs:max-w-[100px] sm:max-w-[140px]">{headline.title}</span>
                </div>
              )}

              {hasWorker && (
                <span className="ml-1 px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/80 flex-shrink-0">
                  子 Agent 后台工作流
                </span>
              )}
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
                {recordMode ? (
                  <FileText className="w-3.5 h-3.5 flex-shrink-0 text-zinc-400" />
                ) : (
                  <BotAvatarIcon
                    avatar={fromName ? fromBot?.avatar : toBot?.avatar}
                    name={fromName || toName}
                    size="sm"
                  />
                )}
                {headline.origin ? (
                  <span className="text-[12px] font-medium text-zinc-500">{headline.origin}</span>
                ) : (
                  <span className="text-[12px] font-medium text-zinc-500">工作记录</span>
                )}
                {hasWorker && (
                  <span className="rounded-full px-1.5 py-0.5 text-[9.5px] font-medium bg-zinc-100 text-zinc-600 border border-zinc-200">
                    独立 Worker
                  </span>
                )}
                <span className={`ml-auto flex-shrink-0 rounded-full px-1.5 py-0.5 text-[10px] ${statusClass}`}>
                  {statusLabel}
                </span>
              </div>

              {recordMode ? (
                <div className="pl-8 text-[11px] text-zinc-400">该 Bot 的过程记录，不是 Bot 之间的往来</div>
              ) : current.title ? (
                <div className="pl-8 text-[11px] text-zinc-400">{current.title}</div>
              ) : null}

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
                {onOpenBot && current.toBotId !== '' && toName !== '' && (
                  <button
                    type="button"
                    onClick={() => {
                      onOpenChange(false);
                      onOpenBot(current.toBotId);
                    }}
                    className="text-emerald-700 hover:text-emerald-800 hover:underline transition-colors"
                  >
                    查看 {toName} 的工作过程 →
                  </button>
                )}
              </div>
            </div>

            {/* 2. 正在执行中进度提示卡片 */}
            {current.status === 'running' && (
              <div className="rounded-xl border border-blue-200/80 bg-blue-50/60 p-3 flex items-start gap-2.5">
                <Loader2 className="w-4 h-4 text-blue-600 animate-spin flex-shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1 text-xs">
                  <div className="font-semibold text-blue-900 flex items-center gap-1.5">
                    <span>{toName || '执行方'} 正在后台工作中…</span>
                    {hasWorker && (
                      <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-blue-200/80 text-blue-800 font-medium">
                        独立 Worker
                      </span>
                    )}
                  </div>
                  {current.progress ? (
                    <p className="mt-1 text-blue-700 leading-relaxed font-mono text-[11.5px]">
                      {current.progress}
                    </p>
                  ) : (
                    <p className="mt-1 text-blue-600/80 leading-relaxed text-[11px]">
                      子 Agent 正在执行指令、运行工具或组织产出，请稍候…
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* 3. 还没接单：请求已经在上面了，这里只提示进度 */}
            {!executionConvId && (
              <div className="flex items-center gap-1.5 pl-8 text-[11px] text-zinc-400 select-none">
                <Loader2 className="w-3 h-3 animate-spin" />
                等待 {toName || '对方'} 开始执行…
              </div>
            )}

            {/* 4. 回复与中途消息 */}
            {executionConvId && loading && entries.length === 0 && (
              <div className="pl-8 text-[11px] text-zinc-400 select-none">加载执行记录中…</div>
            )}

            {visible.map((entry, index) => {
              const key = entry.id || String(index);
              const isAssistant = entry.role === 'assistant';
              const senderName = isAssistant ? (toName || '执行智能体') : nameOf(entry.from);
              const receiverName = isAssistant ? '' : nameOf(entry.to);
              const avatar = isAssistant ? (toBot?.avatar ?? avatarOf(current.toBotId)) : avatarOf(entry.from);

              // 方向与发送方说明
              const label = isAssistant
                ? hasWorker
                  ? `${senderName} · 子 Agent 思考与产出`
                  : `${senderName} · 执行输出`
                : entry.direction === 'reply'
                  ? senderName
                    ? `回复：${senderName}`
                    : '回复'
                  : senderName && receiverName
                    ? `${senderName} → ${receiverName}`
                    : senderName
                      ? `${senderName} 发出`
                      : '消息';

              return (
                <div key={key} className="space-y-1.5">
                  <div className="flex items-center gap-2 select-none">
                    {senderName ? (
                      <BotAvatarIcon avatar={avatar} name={senderName} size="sm" />
                    ) : (
                      <MessageSquareText className="w-3.5 h-3.5 flex-shrink-0 text-zinc-400" />
                    )}
                    <span className="text-[12px] font-medium text-zinc-600">{label}</span>
                    <span className="ml-auto flex-shrink-0 text-[10.5px] text-zinc-400">
                      {formatTime(entry.ts)}
                    </span>
                  </div>
                  <div className="pl-8 text-[13px] leading-relaxed text-zinc-800">
                    <MessageRenderer content={entry.text} allBots={allBots} showThinking={true} />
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
