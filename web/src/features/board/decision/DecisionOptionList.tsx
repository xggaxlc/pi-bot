import React from 'react';
import { Check, PenLine, Sparkles } from 'lucide-react';
import { cn } from '../../../lib/utils';
import type { WorkDecisionOptionView, WorkDecisionQuestionDraft } from '../../../lib/workDecision';
import { Kbd } from '../../../ui/Kbd';
import { DecisionMarkdown } from './DecisionMarkdown';
import { useI18n } from '../../../lib/i18n';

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
}) => {
  const { t } = useI18n();
  return (
  <div
    role={multiSelect ? 'group' : 'radiogroup'}
    aria-label={ariaLabel}
    className="space-y-2"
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
            'group w-full flex items-start gap-3 rounded-md border px-3.5 py-2.5 text-left transition-all cursor-pointer disabled:opacity-50 disabled:cursor-default',
            selected
              ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] shadow-xs'
              : focused
                ? 'border-[var(--border-strong)] bg-[var(--bg-hover)] ring-1 ring-primary/30'
                : option.recommended
                  ? 'border-primary/35 bg-primary/[0.05] dark:bg-primary/[0.08] hover:bg-primary/[0.09] dark:hover:bg-primary/[0.14] hover:border-primary/55'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] hover:border-[var(--border-strong)]',
          )}
        >
          {multiSelect ? (
            <span
              aria-hidden="true"
              className={cn(
                'mt-[2px] flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] border transition-colors',
                selected
                  ? 'border-[var(--accent-brand)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-elevated)] group-enabled:group-hover:border-primary/75',
              )}
            >
              {selected ? <Check className="w-3 h-3 stroke-[2.75]" /> : null}
            </span>
          ) : (
            <span
              aria-hidden="true"
              className={cn(
                'mt-[2px] flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border transition-colors',
                selected || focused || option.recommended
                  ? 'border-[var(--accent-brand)]'
                  : 'border-[var(--border-strong)] group-enabled:group-hover:border-primary/75',
              )}
            >
              <span
                className={cn(
                  'h-2.5 w-2.5 rounded-full bg-[var(--accent-brand)] transition-transform',
                  selected || focused ? 'scale-100' : 'scale-0 group-enabled:group-hover:scale-75',
                )}
              />
            </span>
          )}
          <span className="flex-1 min-w-0">
            <span className="flex items-center flex-wrap gap-1.5">
              <span className="text-[13.5px] font-medium text-[var(--text-primary)] leading-[1.45] break-words">
                <DecisionMarkdown inline inButton content={option.label} />
              </span>
              {option.recommended ? (
                <span className="inline-flex items-center gap-0.5 rounded-full border border-primary/25 bg-[var(--accent-brand-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent-brand)] shrink-0">
                  <Sparkles className="w-2.5 h-2.5" />
                  <span>{t('ws.decision.recommended')}</span>
                </span>
              ) : null}
            </span>
            {option.description ? (
              <span className="block mt-1 text-[12.5px] leading-[1.5] text-[var(--text-secondary)] break-words">
                <DecisionMarkdown inline inButton content={option.description} />
              </span>
            ) : null}
          </span>
          <span className="hidden sm:inline-flex mt-[2px] shrink-0 opacity-65 group-hover:opacity-100 transition-opacity">
            <Kbd>{idx + 1}</Kbd>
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
          'group w-full flex items-center gap-3 rounded-md border border-dashed px-3.5 py-2.5 text-left transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default',
          hasQuestionContext && Boolean(activeDraft?.text)
            ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)]'
            : activeCustomOpen || activeIndex === options.length
              ? 'border-[var(--border-strong)] bg-[var(--bg-hover)]'
              : 'border-[var(--border-strong)] bg-transparent hover:bg-[var(--bg-hover)]',
        )}
      >
        <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors">
          <PenLine className="w-3.5 h-3.5" />
        </span>
        <span className="flex-1 min-w-0 flex items-baseline gap-2">
          <span className="text-[13.5px] font-medium text-[var(--text-primary)]">{t('ws.decision.otherOption')}</span>
          <span className="text-[12px] text-[var(--text-muted)]">{t('ws.decision.customInput')}</span>
        </span>
        <span className="hidden sm:inline-flex shrink-0 opacity-65 group-hover:opacity-100 transition-opacity">
          <Kbd>{options.length + 1}</Kbd>
        </span>
      </button>
    ) : null}
  </div>
);
};
