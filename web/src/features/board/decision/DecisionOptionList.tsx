import React from 'react';
import { Check, PenLine, Sparkles } from 'lucide-react';
import { cn } from '../../../lib/utils';
import type { WorkDecisionOptionView, WorkDecisionQuestionDraft } from '../../../lib/workDecision';
import { Kbd } from '../../../ui/Kbd';
import { DecisionMarkdown } from './DecisionMarkdown';

interface DecisionOptionListProps {
  ariaLabel: string;
  options: WorkDecisionOptionView[];
  multiSelect: boolean;
  allowCustom: boolean;
  open: boolean;
  activeIndex: number;
  activeCustomOpen: boolean;
  hasQuestionContext: boolean;
  activeDraft?: WorkDecisionQuestionDraft;
  selectedIds: string[];
  onOptionClick: (idx: number, optionId: string) => void;
  onCustomToggle: () => void;
}

export const DecisionOptionList: React.FC<DecisionOptionListProps> = ({
  ariaLabel,
  options,
  multiSelect,
  allowCustom,
  open,
  activeIndex,
  activeCustomOpen,
  hasQuestionContext,
  activeDraft,
  selectedIds,
  onOptionClick,
  onCustomToggle,
}) => (
  <div
    role={multiSelect ? 'group' : 'radiogroup'}
    aria-label={ariaLabel}
    className="space-y-1.5"
  >
    {options.map((option, idx) => {
      const selected = hasQuestionContext
        ? multiSelect
          ? Boolean(activeDraft?.optionIds?.includes(option.id))
          : activeDraft?.optionId === option.id
        : multiSelect && selectedIds.includes(option.id);
      const focused = activeIndex === idx;
      return (
        <button
          key={option.id}
          type="button"
          role={multiSelect ? 'checkbox' : 'radio'}
          aria-checked={selected}
          disabled={!open}
          onClick={() => onOptionClick(idx, option.id)}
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
          {multiSelect ? (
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
                selected || focused || option.recommended
                  ? 'border-[var(--accent-brand)]'
                  : 'border-[var(--border-strong)] group-hover:border-[var(--accent-brand)]/70',
              )}
            >
              <span
                className={cn(
                  'h-2 w-2 rounded-full bg-[var(--accent-brand)] transition-transform',
                  selected || focused ? 'scale-100' : 'scale-0 group-hover:scale-75',
                )}
              />
            </span>
          )}
          <span className="flex-1 min-w-0">
            <span className="flex items-center flex-wrap gap-1.5">
              <span className="text-[13px] font-medium text-[var(--text-primary)] leading-snug break-words">
                <DecisionMarkdown inline inButton content={option.label} />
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
                <DecisionMarkdown inline inButton content={option.description} />
              </span>
            ) : null}
          </span>
        </button>
      );
    })}

    {allowCustom ? (
      <button
        type="button"
        disabled={!open}
        onClick={onCustomToggle}
        data-decision-custom=""
        aria-expanded={activeCustomOpen}
        className={cn(
          'w-full flex items-center gap-2.5 rounded-xl border border-dashed px-3 py-2 text-left transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default',
          hasQuestionContext && Boolean(activeDraft?.text)
            ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)]'
            : activeCustomOpen || activeIndex === options.length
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
);
