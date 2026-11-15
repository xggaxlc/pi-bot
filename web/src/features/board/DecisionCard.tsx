/**
 * 决定卡（C1-d / D148，交互稿 §3）。
 *
 * 一张卡只在**没有回答、也没有关闭**时有交互；回答之后折叠为保留问题上下文的留痕行，
 * 时间线不另插气泡（D140：回执行派生不入库）。支持单选、多选（`multiSelect`）、选项补充说明
 * （`description`）、数字键/方向键快选与「其他…」自定义输入。
 *
 * 幂等：后端用 `BEGIN IMMEDIATE` + 表主键保证一张卡只答一次，重放同一答案是 200；这里用
 * `shouldSubmitDecision` 保证**同一个请求不会发两遍**（连点第二下直接返回）。
 *
 * `notice` 是回答这一步的一条结果话（G-27）：409「已经回答过（你选了…）」落到已回答态、网络失败时卡片
 * 恢复可点并显示原因。文案由 `lib/decisionAnswer` 拼，组件不自己造。
 */
import React, { useEffect, useRef, useState } from 'react';
import { Check, HelpCircle, PenLine, Sparkles } from 'lucide-react';
import { Button } from '../../ui/Button';
import { Kbd } from '../../ui/Kbd';
import { cn } from '../../lib/utils';
import type { DecisionAnswerInput } from '../../lib/decisionAnswer';
import type { WorkDecisionView } from '../../lib/workDecision';
import {
  CLOSED_TEXT,
  answerText,
  orderDecisionOptionIds,
  resolveDecisionKeyAction,
  shouldSubmitDecision,
  toggleDecisionOption,
} from '../../lib/workDecision';

export interface DecisionCardProps {
  decision: WorkDecisionView;
  /** 回答一张卡：单选 `optionId`、多选 `optionIds`，或自由输入 `text`（1–200 字）。 */
  onAnswer?: (progressId: string, answer: DecisionAnswerInput) => void;
  /** 这张卡的回答请求在飞：按钮置灰，连点不会发第二个请求。 */
  pending?: boolean;
  /** 回答这一步的结果话（409 冲突 / 没送出）：一行小字，卡片落到哪个态由 `decision` 决定。 */
  notice?: string;
  /** 开发者视图：显示 entry id。 */
  showId?: boolean;
}

function clock(at: number): string {
  if (!at || at <= 0) return '';
  const date = new Date(at);
  return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
}

export const DecisionCard: React.FC<DecisionCardProps> = ({
  decision,
  onAnswer,
  pending = false,
  notice,
  showId = false,
}) => {
  const [custom, setCustom] = useState(false);
  const [text, setText] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [activeIndex, setActiveIndex] = useState(-1);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const answered = Boolean(decision.answer);
  const closed = Boolean(decision.closedReason);
  const open = shouldSubmitDecision(decision, pending);
  const options = decision.options;
  const totalChoices = options.length + (decision.allowCustom ? 1 : 0);

  useEffect(() => {
    if (custom) {
      inputRef.current?.focus();
    }
  }, [custom]);

  const submit = (answer: DecisionAnswerInput) => {
    if (!open) return;
    onAnswer?.(decision.progressId, answer);
  };

  if (answered) {
    const time = clock(decision.answer?.at ?? 0);
    return (
      <div
        className="my-1.5 pl-11 flex justify-start max-w-full min-w-0"
        data-decision-card={decision.progressId}
        data-decision-closed=""
      >
        <div className="min-w-0 max-w-xl">
          {decision.prompt ? (
            <p
              data-decision-prompt=""
              className="text-[11px] text-[var(--text-muted)] line-clamp-2 mb-0.5 break-words"
            >
              {decision.prompt}
            </p>
          ) : null}
          <p className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
            <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>
              {answerText(decision)}
              {time ? ` · ${time}` : ''}
            </span>
            {showId ? <span className="text-[var(--text-muted)] font-mono">#{decision.progressId}</span> : null}
          </p>
          {notice ? (
            <p data-decision-notice="" className="mt-0.5 text-[11px] text-[var(--text-muted)] break-words">
              {notice}
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  if (closed) {
    return (
      <div
        className="my-1.5 pl-11 flex justify-start max-w-full min-w-0"
        data-decision-card={decision.progressId}
        data-decision-closed=""
      >
        <div className="min-w-0 max-w-xl">
          {decision.prompt ? (
            <p
              data-decision-prompt=""
              className="text-[11px] text-[var(--text-muted)] line-clamp-2 mb-0.5 break-words"
            >
              {decision.prompt}
            </p>
          ) : null}
          <p className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
            <HelpCircle className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            <span>已关闭 · {CLOSED_TEXT[decision.closedReason!] ?? '这项工作已结束'}</span>
            {showId ? <span className="text-[var(--text-muted)] font-mono">#{decision.progressId}</span> : null}
          </p>
          {notice ? (
            <p data-decision-notice="" className="mt-0.5 text-[11px] text-[var(--text-muted)] break-words">
              {notice}
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    const tagName = target?.tagName?.toLowerCase();
    const inTextInput = Boolean(
      target && (tagName === 'input' || tagName === 'textarea' || tagName === 'select' || target.isContentEditable),
    );
    const inCustomInput = Boolean(target?.hasAttribute('data-decision-input'));
    const action = resolveDecisionKeyAction({
      key: event.key,
      optionCount: options.length,
      allowCustom: decision.allowCustom,
      multiSelect: decision.multiSelect,
      activeIndex,
      customOpen: custom,
      inTextInput,
      inCustomInput,
      isComposing: event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229,
      hasModifier: event.metaKey || event.ctrlKey || event.altKey,
      open,
    });
    if (action.type === 'none') return;
    event.preventDefault();
    switch (action.type) {
      case 'focus':
        setActiveIndex(action.index);
        break;
      case 'select-option': {
        const chosen = options[action.index];
        if (chosen) submit({ optionId: chosen.id });
        break;
      }
      case 'toggle-option': {
        const chosen = options[action.index];
        if (chosen) {
          setActiveIndex(action.index);
          setSelectedIds((prev) => toggleDecisionOption(prev, chosen.id));
        }
        break;
      }
      case 'open-custom':
        setActiveIndex(options.length);
        setCustom(true);
        break;
      case 'close-custom':
        setCustom(false);
        cardRef.current?.focus();
        break;
      case 'submit-multi': {
        const ordered = orderDecisionOptionIds(options, selectedIds);
        if (ordered.length > 0) submit({ optionIds: ordered });
        break;
      }
      case 'submit-custom': {
        const trimmed = text.trim();
        if (trimmed) submit({ text: trimmed });
        break;
      }
    }
  };

  return (
    <div className="my-1.5 pl-11 flex justify-start max-w-full min-w-0" data-decision-card={decision.progressId}>
      <div
        ref={cardRef}
        tabIndex={-1}
        data-decision-surface=""
        onKeyDown={handleKeyDown}
        className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-sm overflow-hidden max-w-xl max-w-full min-w-0 w-full focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)]/35"
      >
        <div className="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-[var(--border-subtle)] bg-amber-500/[0.06] dark:bg-amber-400/[0.06]">
          <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-amber-700 dark:text-amber-300 min-w-0">
            <HelpCircle className="w-3.5 h-3.5 shrink-0" />
            <span>{decision.multiSelect ? '多选 · 需要你选择' : '需要你选择'}</span>
            {showId ? (
              <span className="text-[var(--text-muted)] font-mono font-normal truncate">#{decision.progressId}</span>
            ) : null}
          </div>
          {totalChoices > 0 ? (
            <span className="hidden sm:inline-flex items-center gap-1 text-[10.5px] text-[var(--text-muted)] shrink-0 select-none">
              <Kbd>{totalChoices > 1 ? `1–${Math.min(9, totalChoices)}` : '1'}</Kbd>
              <span>快选</span>
              <span>·</span>
              <Kbd>↑↓</Kbd>
              <span>切换</span>
              <span>·</span>
              <Kbd>Enter</Kbd>
              <span>确认</span>
            </span>
          ) : null}
        </div>

        <div className="p-3.5">
          <p className="text-[13.5px] leading-relaxed font-medium text-[var(--text-primary)] whitespace-pre-wrap break-words mb-3">
            {decision.prompt}
          </p>

          <div
            role={decision.multiSelect ? 'group' : 'radiogroup'}
            aria-label={decision.prompt}
            className="space-y-1.5"
          >
            {options.map((option, idx) => {
              const selected = decision.multiSelect && selectedIds.includes(option.id);
              const focused = activeIndex === idx;
              return (
                <button
                  key={option.id}
                  type="button"
                  role={decision.multiSelect ? 'checkbox' : 'radio'}
                  aria-checked={decision.multiSelect ? selected : false}
                  disabled={!open}
                  onClick={() => {
                    setActiveIndex(idx);
                    if (decision.multiSelect) {
                      setSelectedIds((prev) => toggleDecisionOption(prev, option.id));
                    } else {
                      submit({ optionId: option.id });
                    }
                  }}
                  data-decision-option={option.id}
                  className={cn(
                    'group w-full flex items-start gap-2.5 rounded-xl border px-3 py-2 text-left transition-all cursor-pointer disabled:opacity-50 disabled:cursor-default',
                    selected
                      ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] shadow-2xs'
                      : focused
                        ? 'border-[var(--border-strong)] bg-[var(--bg-hover)] ring-1 ring-[var(--accent-brand)]/25'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] hover:border-[var(--border-strong)]',
                  )}
                >
                  <Kbd className="mt-0.5 shrink-0">{idx + 1}</Kbd>
                  {decision.multiSelect ? (
                    <span
                      aria-hidden="true"
                      className={cn(
                        'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors',
                        selected
                          ? 'border-[var(--accent-brand)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)]'
                          : 'border-[var(--border-strong)] bg-[var(--bg-elevated)] group-hover:border-[var(--accent-brand)]/70',
                      )}
                    >
                      {selected ? <Check className="w-2.5 h-2.5 stroke-[2.75]" /> : null}
                    </span>
                  ) : (
                    <span
                      aria-hidden="true"
                      className={cn(
                        'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors',
                        focused || option.recommended
                          ? 'border-[var(--accent-brand)]'
                          : 'border-[var(--border-strong)] group-hover:border-[var(--accent-brand)]/70',
                      )}
                    >
                      <span
                        className={cn(
                          'h-2 w-2 rounded-full bg-[var(--accent-brand)] transition-transform',
                          focused ? 'scale-100' : 'scale-0 group-hover:scale-75',
                        )}
                      />
                    </span>
                  )}
                  <span className="flex-1 min-w-0">
                    <span className="flex items-center flex-wrap gap-1.5">
                      <span className="text-[13px] font-medium text-[var(--text-primary)] leading-snug break-words">
                        {option.label}
                      </span>
                      {option.recommended ? (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-[var(--accent-brand-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-brand)] shrink-0">
                          <Sparkles className="w-2.5 h-2.5" />
                          <span>推荐</span>
                        </span>
                      ) : null}
                    </span>
                    {option.description ? (
                      <span className="block mt-0.5 text-[12px] leading-snug text-[var(--text-secondary)] break-words">
                        {option.description}
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })}

            {decision.allowCustom ? (
              <button
                type="button"
                disabled={!open}
                onClick={() => {
                  setActiveIndex(options.length);
                  setCustom((value) => !value);
                }}
                data-decision-custom=""
                aria-expanded={custom}
                className={cn(
                  'w-full flex items-center gap-2.5 rounded-xl border border-dashed px-3 py-2 text-left transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default',
                  custom || activeIndex === options.length
                    ? 'border-[var(--border-strong)] bg-[var(--bg-hover)]'
                    : 'border-[var(--border-strong)] bg-transparent hover:bg-[var(--bg-hover)]',
                )}
              >
                <Kbd className="shrink-0">{options.length + 1}</Kbd>
                <PenLine className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                <span className="text-[12.5px] font-medium text-[var(--text-secondary)]">其他…</span>
                <span className="text-[11.5px] text-[var(--text-muted)]">自定义输入</span>
              </button>
            ) : null}
          </div>

          {custom && decision.allowCustom ? (
            <div className="mt-2.5 flex items-center gap-1.5">
              <input
                ref={inputRef}
                value={text}
                maxLength={200}
                disabled={!open}
                onChange={(event) => setText(event.target.value)}
                placeholder="写一句（最多 200 字，Enter 发送，Esc 收起）"
                data-decision-input=""
                className="flex-1 min-w-0 text-[12px] px-3 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)]"
              />
              <Button
                type="button"
                variant="primary"
                size="xs"
                disabled={!open || !text.trim()}
                onClick={() => submit({ text: text.trim() })}
                data-decision-send=""
              >
                发送
              </Button>
            </div>
          ) : null}

          {decision.multiSelect ? (
            <div className="mt-3 pt-2.5 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2">
              <span className="text-[11.5px] text-[var(--text-secondary)] tabular-nums">
                {selectedIds.length > 0 ? `已选 ${selectedIds.length} 项` : '请至少选择一项'}
              </span>
              <Button
                type="button"
                variant="primary"
                size="xs"
                disabled={!open || selectedIds.length === 0}
                onClick={() => {
                  const ordered = orderDecisionOptionIds(options, selectedIds);
                  if (ordered.length > 0) submit({ optionIds: ordered });
                }}
                data-decision-confirm=""
              >
                确认选择
              </Button>
            </div>
          ) : null}

          {pending ? <p className="mt-2 text-[11.5px] text-[var(--text-secondary)]">正在送出…</p> : null}
          {notice ? (
            <p role="alert" data-decision-notice="" className="mt-2 text-[11.5px] text-rose-600 dark:text-rose-400 break-words">
              {notice}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
};
