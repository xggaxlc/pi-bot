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
import React, { useCallback, useEffect, useRef, useState } from 'react';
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
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!text) {
      el.style.height = '';
      return;
    }
    el.style.height = 'auto';
    const borderHeight = el.offsetHeight - el.clientHeight;
    el.style.height = `${Math.min(el.scrollHeight + borderHeight, 96)}px`;
  }, [text]);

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
        <Dialog.Overlay className="fixed inset-0 bg-black/50 backdrop-blur-xs z-50 animate-in fade-in duration-150" />
        <Dialog.Content
          data-work-detail=""
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[92vw] max-w-xl max-h-[86vh] flex flex-col bg-[var(--bg-elevated)] rounded-[var(--radius-xl)] border border-[var(--border-subtle)] shadow-[var(--shadow-lg)] z-50 animate-in zoom-in-95 duration-150 focus:outline-none"
        >
          <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3 border-b border-[var(--border-subtle)]">
            <div className="min-w-0">
              <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] tracking-tight truncate">
                {card.title}
              </Dialog.Title>
              <Dialog.Description className="mt-1 flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] min-w-0">
                {card.direction === 'subagent' ? (
                  <span className="truncate">后台处理</span>
                ) : (
                  <>
                    <span className="flex-shrink-0">{lead}</span>
                    <BotAvatarIcon avatar={peerBot?.avatar} name={peerName} size="xs" />
                    <span className="truncate text-[var(--text-secondary)]">{peerName}</span>
                  </>
                )}
                <StatusBadge status={card.status} hint={task?.error || undefined} />
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="p-1.5 rounded-full text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors -mr-1 cursor-pointer"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto px-5 py-3 select-text">
            {card.latest ? <p className="text-[11px] text-[var(--text-secondary)] mb-2 break-words">{card.latest}</p> : null}
            {failureText ? (
              <p className="text-[11px] text-rose-600 dark:text-rose-400 mb-2 break-words" data-work-detail-failure="">
                {failureText}
              </p>
            ) : null}
            <ol className="space-y-2.5 border-l border-[var(--border-subtle)] pl-3 ml-1">
              {card.stages.map((stage) => (
                <li key={stage.entryId} data-work-detail-stage="">
                  <div className="flex items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
                    <span className="font-medium text-[var(--text-secondary)]">{stage.label}</span>
                    {clock(stage.at) ? <span className="tabular-nums">{clock(stage.at)}</span> : null}
                  </div>
                  {stage.text ? (
                    <p className="mt-0.5 text-[11.5px] text-[var(--text-primary)] whitespace-pre-wrap break-words">
                      {stage.text}
                    </p>
                  ) : null}
                </li>
              ))}
            </ol>
          </div>

          {/* 手势区：`continueAffordance()` 给什么就画什么，绝不在附近再判一次。 */}
          <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/40 rounded-b-[var(--radius-xl)] px-5 py-3">
            {affordance?.action === 'interject' ? (
              <div className="flex items-end gap-2">
                <label className="sr-only" htmlFor="work-detail-interject">
                  插话给 {peerName}
                </label>
                <textarea
                  ref={textareaRef}
                  id="work-detail-interject"
                  data-work-interject-input=""
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                  rows={1}
                  placeholder={`插话给 ${peerName}（Enter 发送，Shift+Enter 换行）`}
                  className="min-w-0 flex-1 min-h-10 max-h-24 resize-none overflow-y-auto rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-xs leading-[18px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)] focus:ring-2 focus:ring-[var(--accent-brand)]/20 transition-colors"
                />
                <button
                  type="button"
                  onClick={send}
                  disabled={pending}
                  data-work-gesture="interject"
                  className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent-brand)] hover:opacity-90 px-4 text-xs font-medium text-[var(--accent-brand-fg)] transition-opacity cursor-pointer disabled:opacity-50 disabled:cursor-default"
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
                  className="inline-flex h-10 shrink-0 items-center justify-center gap-1 rounded-[var(--radius-md)] bg-[var(--accent-brand)] hover:opacity-90 px-4 text-xs font-medium text-[var(--accent-brand-fg)] transition-opacity cursor-pointer disabled:opacity-50 disabled:cursor-default"
                >
                  {pending ? (
                    '继续中…'
                  ) : (
                    <>
                      <span>{gesture?.verb}</span>
                      {gesture?.rest ? <span className="opacity-80">{gesture.rest}</span> : null}
                    </>
                  )}
                </button>
                {affordance.caveat ? (
                  <span className="text-[11px] text-[var(--text-muted)]">{affordance.caveat}</span>
                ) : null}
              </div>
            ) : null}
            {!affordance ? (
              <p className="text-[11px] text-[var(--text-muted)]" data-work-gesture-none="">
                这项工作时下没有可做的动作。
              </p>
            ) : null}
            {error ? (
              <p role="alert" data-work-gesture-error="" className="mt-2 text-[11px] text-rose-600 dark:text-rose-400 break-words">
                {error}
              </p>
            ) : null}
            {notice ? (
              <p data-work-gesture-notice="" className="mt-2 text-[11px] text-[var(--text-secondary)] break-words">
                {notice}
              </p>
            ) : null}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
