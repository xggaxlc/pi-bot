/**
 * 工作详情（R-06，07-web W-i 第二段）：点卡片进来看这一项工作的全部阶段，并在同一处给出那**一个**手势。
 *
 * 三条硬约束：
 * 1. 手势与文案**只消费 `continueAffordance()`**（经 `lib/workGesture` 的适配器）：「在跑 → 插话」
 *    「撞轮次上限 → 继续交代」的判据只有 `lib/continue.ts` 一处（D190）。本文件里没有任何 status 判定，
 *    也没有路由字符串 —— 路径全部来自 affordance。
 * 2. 一次点击 = 一次请求（`runWorkGesture`），连点由重入闸挡住；失败时把服务端那句话画成一行错误
 *    （`role="alert"`），**不空 catch**。
 * 3. 本组件是**懒加载**的（`ChatEntryRow` 里 `React.lazy`）：它不进首屏包，`web/budget.json` 不受影响。
 */
import React, { useCallback, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Loader2, Send, X } from 'lucide-react';
import type { BoardTask, BotConfig } from '../../types';
import type { WorkCardView } from '../../lib/workCard';
import { StatusBadge } from '../../ui/StatusBadge';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { createWorkGestureGate, runWorkGesture, splitGestureLabel, workAffordance } from '../../lib/workGesture';

export interface WorkCardDetailProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  card: WorkCardView;
  /** 看板行：有它手势才有目标（`id` / 执行方 / 工单会话都在行上）。 */
  task?: BoardTask;
  /** 对方 Bot：「插话给谁」要写在输入框里（07-web-ux §3.4 的原话）。 */
  peerBot?: BotConfig;
  /** 送出去之后通知外层（这一项的手势被点过）。 */
  onSettled?: (result: { action: string; ok: boolean }) => void;
}

/** 阶段时间只到分钟（与 `WorkCard` 的 `clock` 同口径；W-j 之后统一到 `copy/time.ts`）。 */
function clock(at: number): string {
  if (!at || at <= 0) return '';
  const date = new Date(at);
  return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
}

export const WorkCardDetail: React.FC<WorkCardDetailProps> = ({
  open,
  onOpenChange,
  card,
  task,
  peerBot,
  onSettled,
}) => {
  // 与卡片同一个适配器：判定、文案、调用目标三者同源（`lib/continue.ts`）。
  const affordance = workAffordance(card, task);
  const gesture = affordance ? splitGestureLabel(affordance.label) : null;
  const gate = useRef(createWorkGestureGate());
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const send = useCallback(async () => {
    if (!affordance || pending) return;
    setPending(true);
    setError('');
    setNotice('');
    // 一次点击 = 一次请求；闸在这里，不在后端（后端那条同步 UPDATE 才是真正的幂等）。
    const result = await runWorkGesture({ affordance, taskId: card.taskId, text, gate: gate.current });
    setPending(false);
    if (!result.ok) {
      // 错误行必须留在界面上：服务端 400 的原话（「不是轮次上限停住的」）比一个空 catch 有用得多。
      setError(result.message || '没发出去，原因未知。');
    } else {
      setNotice(
        result.already
          ? `第 ${result.round ?? ''} 轮已经在跑，这次没有新开一轮。`
          : affordance.action === 'interject'
            ? '已插话，做完会一并汇报。'
            : '已让它接着跑。',
      );
      if (affordance.action === 'interject') setText('');
    }
    onSettled?.({ action: affordance.action, ok: result.ok });
  }, [affordance, card.taskId, onSettled, pending, text]);

  const lead = card.direction === 'inbound' ? '来自' : '交给';
  const peerName = peerBot?.name ?? card.peerBotId ?? (card.direction === 'subagent' ? '本 Bot' : '另一只 Bot');
  const failureText =
    card.status === 'failed' && (task?.failureReason ?? '') !== '' ? (task?.error ?? '').trim() : '';

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in duration-150" />
        <Dialog.Content
          data-work-detail=""
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[92vw] max-w-xl max-h-[86vh] flex flex-col bg-white rounded-2xl border border-zinc-200 shadow-2xl z-50 animate-in zoom-in-95 duration-150 focus:outline-none"
        >
          <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3 border-b border-zinc-100">
            <div className="min-w-0">
              <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight truncate">
                {card.title}
              </Dialog.Title>
              <Dialog.Description className="mt-1 flex items-center gap-1.5 text-[11px] text-zinc-400 min-w-0">
                {card.direction === 'subagent' ? (
                  <span className="truncate">后台处理</span>
                ) : (
                  <>
                    <span className="flex-shrink-0">{lead}</span>
                    <BotAvatarIcon avatar={peerBot?.avatar} name={peerName} size="xs" />
                    <span className="truncate">{peerName}</span>
                  </>
                )}
                <StatusBadge status={card.status} hint={task?.error || undefined} />
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="p-1 rounded-full text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors -mr-1"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto px-5 py-3 select-text">
            {card.latest ? <p className="text-[11px] text-zinc-500 mb-2 break-words">{card.latest}</p> : null}
            {failureText ? (
              <p className="text-[11px] text-rose-600 mb-2 break-words" data-work-detail-failure="">
                {failureText}
              </p>
            ) : null}
            <ol className="space-y-2">
              {card.stages.map((stage) => (
                <li key={stage.entryId} data-work-detail-stage="">
                  <div className="flex items-center gap-2 text-[10.5px] text-zinc-400">
                    <span className="font-medium text-zinc-500">{stage.label}</span>
                    {clock(stage.at) ? <span className="tabular-nums">{clock(stage.at)}</span> : null}
                  </div>
                  {stage.text ? (
                    <p className="mt-0.5 text-[11.5px] text-zinc-600 whitespace-pre-wrap break-words">
                      {stage.text}
                    </p>
                  ) : null}
                </li>
              ))}
            </ol>
          </div>

          {/* 手势区：`continueAffordance()` 给什么就画什么，绝不在附近再判一次。 */}
          <div className="border-t border-zinc-100 px-5 py-3">
            {affordance?.action === 'interject' ? (
              <div className="flex items-end gap-2">
                <label className="sr-only" htmlFor="work-detail-interject">
                  插话给 {peerName}
                </label>
                <textarea
                  id="work-detail-interject"
                  data-work-interject-input=""
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  rows={2}
                  placeholder={`插话给 ${peerName}（这一轮还在跑，这句话会递进这个任务的会话）`}
                  className="flex-1 resize-none rounded-xl border border-zinc-200 px-3 py-2 text-xs text-zinc-800 focus:outline-none focus:ring-2 focus:ring-zinc-300"
                />
                <button
                  type="button"
                  onClick={send}
                  disabled={pending}
                  data-work-gesture="interject"
                  className="inline-flex items-center gap-1 rounded-xl bg-zinc-900 px-3 py-2 text-xs font-medium text-white transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default"
                >
                  {pending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                  <span>{gesture?.verb}</span>
                </button>
              </div>
            ) : null}
            {affordance?.action === 'continue' ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={send}
                  disabled={pending}
                  data-work-gesture="continue"
                  className="inline-flex items-center gap-1 rounded-xl bg-zinc-900 px-3 py-2 text-xs font-medium text-white transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default"
                >
                  {pending ? (
                    '继续中…'
                  ) : (
                    <>
                      <span>{gesture?.verb}</span>
                      {gesture?.rest ? <span className="text-zinc-300">{gesture.rest}</span> : null}
                    </>
                  )}
                </button>
                {affordance.caveat ? (
                  <span className="text-[11px] text-zinc-400">{affordance.caveat}</span>
                ) : null}
              </div>
            ) : null}
            {!affordance ? (
              <p className="text-[11px] text-zinc-400" data-work-gesture-none="">
                这项工作时下没有可做的动作。
              </p>
            ) : null}
            {error ? (
              <p role="alert" data-work-gesture-error="" className="mt-2 text-[11px] text-red-500 break-words">
                {error}
              </p>
            ) : null}
            {notice ? (
              <p data-work-gesture-notice="" className="mt-2 text-[11px] text-zinc-500 break-words">
                {notice}
              </p>
            ) : null}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
