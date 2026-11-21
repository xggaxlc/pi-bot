import React from 'react';
import { LocateFixed, Sparkles } from 'lucide-react';
import { Kbd } from '../../../ui/Kbd';
import { cn } from '../../../lib/utils';
import type { DecisionAnswerInput } from '../../../lib/decisionAnswer';
import {
  buildDockOptionAnswer,
  shouldSubmitDecision,
  stripMarkdownInline,
  type WorkDecisionView,
} from '../../../lib/workDecision';

export interface ActiveDecisionBarProps {
  decision: WorkDecisionView;
  workId: string;
  pending?: boolean;
  notice?: string;
  onAnswer: (workId: string, progressId: string, answer: DecisionAnswerInput) => void;
  onLocateCard: (progressId: string) => void;
}

/** 输入框上方的悬浮待选择条：当前会话存在未回答的决定卡时显示，支持直选或定位原卡。 */
export const ActiveDecisionBar: React.FC<ActiveDecisionBarProps> = ({
  decision,
  workId,
  pending = false,
  notice,
  onAnswer,
  onLocateCard,
}) => {
  const open = shouldSubmitDecision(decision, pending);
  const questions = decision.questions ?? [];
  const questionCount = questions.length;
  const hasMultipleQuestions = questionCount > 1;
  const singleQuestion = questionCount === 1 ? questions[0] : undefined;
  const effectiveMultiSelect = singleQuestion ? singleQuestion.multiSelect : decision.multiSelect;
  const effectiveOptions = singleQuestion ? singleQuestion.options : decision.options;
  const headerPrompt = singleQuestion
    ? stripMarkdownInline(singleQuestion.prompt || decision.prompt)
    : stripMarkdownInline(decision.prompt);

  return (
    <div
      data-decision-dock={decision.progressId}
      className="mb-2.5 rounded-md border border-amber-500/35 dark:border-amber-400/30 bg-[var(--bg-elevated)] px-3.5 py-2.5 shadow-sm ring-1 ring-amber-500/10"
    >
      <div className="flex items-center justify-between gap-2.5 min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1.5 rounded-xs bg-amber-500/[0.12] dark:bg-amber-400/15 px-2 py-0.5 text-[11.5px] font-semibold text-amber-800 dark:text-amber-200 shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse shrink-0" aria-hidden="true" />
            <span>{hasMultipleQuestions ? `待你选择（共 ${questionCount} 题）：` : '待你选择：'}</span>
          </span>
          <span
            className="text-[13px] font-semibold text-[var(--text-primary)] truncate"
            title={headerPrompt}
          >
            {headerPrompt}
          </span>
        </div>
        <button
          type="button"
          onClick={() => onLocateCard(decision.progressId)}
          data-decision-locate={decision.progressId}
          className="inline-flex items-center gap-1 rounded-sm border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer shrink-0 whitespace-nowrap"
        >
          <LocateFixed className="w-3 h-3 shrink-0" />
          <span>{hasMultipleQuestions ? '去作答' : effectiveMultiSelect ? '定位去选择' : '定位卡片'}</span>
        </button>
      </div>

      {hasMultipleQuestions ? (
        <p className="mt-1.5 text-[12px] text-[var(--text-secondary)] truncate">
          {questions.map((q, idx) => `${idx + 1}. ${stripMarkdownInline(q.prompt)}`).join(' / ')}
        </p>
      ) : effectiveMultiSelect ? (
        <p className="mt-1.5 text-[12px] text-[var(--text-secondary)] truncate">
          多选（{effectiveOptions.length} 项可选）：
          {effectiveOptions.map((option) => stripMarkdownInline(option.label)).join(' / ')}
        </p>
      ) : effectiveOptions.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {effectiveOptions.map((option, idx) => (
            <button
              key={option.id}
              type="button"
              disabled={!open}
              onClick={() => onAnswer(workId, decision.progressId, buildDockOptionAnswer(decision, option.id))}
              data-decision-dock-option={option.id}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-sm border px-2.5 py-1.5 text-[12.5px] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default max-w-[min(16rem,100%)]',
                option.recommended
                  ? 'border-primary/55 bg-[var(--accent-brand-soft)] text-[var(--text-primary)] font-semibold hover:brightness-95'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] font-medium hover:bg-[var(--bg-hover)] hover:border-[var(--border-strong)]',
              )}
            >
              <Kbd className="shrink-0">{idx + 1}</Kbd>
              <span className="truncate">{stripMarkdownInline(option.label)}</span>
              {option.recommended ? <Sparkles className="w-3 h-3 text-[var(--accent-brand)] shrink-0" /> : null}
            </button>
          ))}
        </div>
      ) : null}

      {pending ? <p className="mt-1.5 text-[11.5px] text-[var(--text-secondary)]">正在送出…</p> : null}
      {notice ? (
        <p role="alert" data-decision-dock-notice="" className="mt-1.5 text-[11.5px] text-rose-600 dark:text-rose-400 break-words">
          {notice}
        </p>
      ) : null}
    </div>
  );
};
