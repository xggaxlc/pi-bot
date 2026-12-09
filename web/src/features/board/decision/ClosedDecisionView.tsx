import React from 'react';
import { Check, HelpCircle } from 'lucide-react';
import type { WorkDecisionView } from '../../../lib/workDecision';
import { getClosedText, answerText, multiQuestionAnswerItems } from '../../../lib/workDecision';
import { DecisionMarkdown } from './DecisionMarkdown';
import { useI18n } from '../../../lib/i18n';

function clock(at: number): string {
  if (!at || at <= 0) return '';
  const date = new Date(at);
  return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
}

interface ClosedDecisionViewProps {
  decision: WorkDecisionView;
  isMultiQuestion: boolean;
  notice?: string;
  showId?: boolean;
}

export const AnsweredDecisionView: React.FC<ClosedDecisionViewProps> = ({
  decision,
  isMultiQuestion,
  notice,
  showId = false,
}) => {
  const { t } = useI18n();
  void t;
  const time = clock(decision.answer?.at ?? 0);
  const multiItems = isMultiQuestion ? multiQuestionAnswerItems(decision) : [];
  return (
    <div
      className="my-2 pl-11 flex justify-start max-w-full min-w-0"
      data-decision-card={decision.progressId}
      data-decision-closed=""
    >
      <div className="min-w-0 max-w-xl border-l-2 border-emerald-500/45 pl-3 py-0.5">
        {decision.prompt ? (
          <DecisionMarkdown
            dataPrompt
            content={decision.prompt}
            className="text-[13px] leading-[1.55] text-[var(--text-secondary)] mb-1.5"
          />
        ) : null}
        {multiItems.length > 0 ? (
          <div className="space-y-1">
            <ul className="space-y-1 text-[12px] leading-snug text-[var(--text-primary)]">
              {multiItems.map((item) => (
                <li key={item.questionId} className="flex items-start gap-1.5">
                  <Check className="w-3.5 h-3.5 mt-0.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span
                    className="prose break-words [overflow-wrap:anywhere]"
                    style={{ color: 'inherit', lineHeight: 'inherit' }}
                  >
                    {item.index + 1}.{' '}
                    {item.prompt ? (
                      <>
                        <DecisionMarkdown inline bare content={item.prompt} />
                        {' → '}
                      </>
                    ) : null}
                    {item.isCustom ? item.choiceText : <DecisionMarkdown inline bare content={item.choiceText} />}
                  </span>
                </li>
              ))}
            </ul>
            {time || showId ? (
              <p className="pl-5 text-[11px] text-[var(--text-muted)]">
                {time}
                {time && showId ? ' · ' : ''}
                {showId ? <span className="font-mono">#{decision.progressId}</span> : null}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="inline-flex items-start gap-1.5 text-[12px] leading-snug text-[var(--text-primary)]">
            <Check className="w-3.5 h-3.5 mt-0.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="prose break-words [overflow-wrap:anywhere]" style={{ color: 'inherit', lineHeight: 'inherit' }}>
              {decision.answer?.text ? answerText(decision) : <DecisionMarkdown inline bare content={answerText(decision)} />}
              {time ? <span className="text-[var(--text-muted)]">{` · ${time}`}</span> : null}
              {showId ? <span className="ml-1.5 text-[var(--text-muted)] font-mono text-[11px]">#{decision.progressId}</span> : null}
            </span>
          </p>
        )}
        {notice ? (
          <p data-decision-notice="" className="mt-1 text-[11.5px] text-[var(--text-muted)] break-words">
            {notice}
          </p>
        ) : null}
      </div>
    </div>
  );
};

export const ClosedDecisionView: React.FC<Pick<ClosedDecisionViewProps, 'decision' | 'notice' | 'showId'>> = ({
  decision,
  notice,
  showId = false,
}) => {
  const { t } = useI18n();
  return (
  <div
    className="my-2 pl-11 flex justify-start max-w-full min-w-0"
    data-decision-card={decision.progressId}
    data-decision-closed=""
  >
    <div className="min-w-0 max-w-xl border-l-2 border-[var(--border-strong)] pl-3 py-0.5">
      {decision.prompt ? (
        <DecisionMarkdown
          dataPrompt
          content={decision.prompt}
          className="text-[13px] leading-[1.55] text-[var(--text-secondary)] mb-1.5"
        />
      ) : null}
      <p className="inline-flex items-start gap-1.5 text-[12px] leading-snug text-[var(--text-secondary)]">
        <HelpCircle className="w-3.5 h-3.5 mt-0.5 text-[var(--text-muted)] shrink-0" />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {t('ws.decision.closedPrefix')}{getClosedText(decision.closedReason)}
          {showId ? <span className="ml-1.5 text-[var(--text-muted)] font-mono text-[11px]">#{decision.progressId}</span> : null}
        </span>
      </p>
      {notice ? (
        <p data-decision-notice="" className="mt-1 text-[11.5px] text-[var(--text-muted)] break-words">
          {notice}
        </p>
      ) : null}
    </div>
  </div>
);
};
