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
      className="mb-2 rounded-[var(--radius-md)] border border-amber-500/30 bg-[var(--bg-elevated)] px-3 py-2 shadow-xs"
    >
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse shrink-0" />
          <span className="text-[11px] font-medium text-amber-700 dark:text-amber-300 shrink-0">
            {hasMultipleQuestions ? `待你选择（共 ${questionCount} 题）：` : '待你选择：'}
          </span>
          <span
            className="text-[12px] font-medium text-[var(--text-primary)] truncate"
            title={headerPrompt}
          >
            {headerPrompt}
          </span>
        </div>
        <button
          type="button"
          onClick={() => onLocateCard(decision.progressId)}
          data-decision-locate={decision.progressId}
          className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] px-2 py-0.5 rounded-[var(--radius-xs)] transition-colors cursor-pointer shrink-0 whitespace-nowrap"
        >
          <LocateFixed className="w-3 h-3 shrink-0" />
          <span>{hasMultipleQuestions ? '去作答' : effectiveMultiSelect ? '定位去选择' : '定位卡片'}</span>
        </button>
      </div>

      {hasMultipleQuestions ? (
        <p className="mt-1 text-[11px] text-[var(--text-secondary)] truncate">
          {questions.map((q, idx) => `${idx + 1}. ${stripMarkdownInline(q.prompt)}`).join(' / ')}
        </p>
      ) : effectiveMultiSelect ? (
        <p className="mt-1 text-[11px] text-[var(--text-secondary)] truncate">
          多选（{effectiveOptions.length} 项可选）：
          {effectiveOptions.map((option) => stripMarkdownInline(option.label)).join(' / ')}
        </p>
      ) : effectiveOptions.length > 0 ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {effectiveOptions.map((option, idx) => (
            <button
              key={option.id}
              type="button"
              disabled={!open}
              onClick={() => onAnswer(workId, decision.progressId, buildDockOptionAnswer(decision, option.id))}
              data-decision-dock-option={option.id}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default max-w-[14rem]',
                option.recommended
                  ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] text-[var(--text-primary)] font-medium hover:brightness-95'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
              )}
            >
              <Kbd className="text-[9.5px] px-1 py-0 shrink-0">{idx + 1}</Kbd>
              <span className="truncate">{stripMarkdownInline(option.label)}</span>
              {option.recommended ? <Sparkles className="w-2.5 h-2.5 text-[var(--accent-brand)] shrink-0" /> : null}
            </button>
          ))}
        </div>
      ) : null}

      {pending ? <p className="mt-1 text-[11px] text-[var(--text-secondary)]">正在送出…</p> : null}
      {notice ? (
        <p role="alert" data-decision-dock-notice="" className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 break-words">
          {notice}
        </p>
      ) : null}
    </div>
  );
};
