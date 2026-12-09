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
import { ChevronLeft, ChevronRight, HelpCircle } from 'lucide-react';
import { Button } from '../../ui/Button';
import { Kbd } from '../../ui/Kbd';
import { cn } from '../../lib/utils';
import type { DecisionAnswerInput } from '../../lib/decisionAnswer';
import type { WorkDecisionDraftMap, WorkDecisionOptionView, WorkDecisionView } from '../../lib/workDecision';
import {
  buildMultiQuestionAnswers,
  hasSelectModeHint,
  isQuestionDraftComplete,
  nextQuestionStepAfterAnswer,
  orderDecisionOptionIds,
  resolveCustomDecisionSubmit,
  resolveDecisionKeyAction,
  shouldSubmitDecision,
  stripMarkdownInline,
  toggleDecisionOption,
  willCustomSubmitImmediately,
} from '../../lib/workDecision';
import { DecisionMarkdown } from './decision/DecisionMarkdown';
import { AnsweredDecisionView, ClosedDecisionView } from './decision/ClosedDecisionView';
import { DecisionOptionList } from './decision/DecisionOptionList';
import { useI18n } from '../../lib/i18n';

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
  const [step, setStep] = useState(0);
  const { t } = useI18n();
  const [drafts, setDrafts] = useState<WorkDecisionDraftMap>({});
  const [customOpenByQ, setCustomOpenByQ] = useState<Record<string, boolean>>({});
  const [customTextByQ, setCustomTextByQ] = useState<Record<string, string>>({});
  const cardRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const questions = decision.questions ?? [];
  const isMultiQuestion = questions.length > 0;
  const hasMultipleSteps = questions.length > 1;
  const safeStep = isMultiQuestion ? Math.min(Math.max(step, 0), questions.length - 1) : 0;
  const activeQuestion = isMultiQuestion ? questions[safeStep] : undefined;

  const answered = Boolean(decision.answer);
  const closed = Boolean(decision.closedReason);
  const open = shouldSubmitDecision(decision, pending);
  const options: WorkDecisionOptionView[] = activeQuestion ? activeQuestion.options : decision.options;
  const activeMultiSelect = activeQuestion ? activeQuestion.multiSelect : decision.multiSelect;
  const activeAllowCustom = activeQuestion ? activeQuestion.allowCustom : decision.allowCustom;
  const activeDraft = activeQuestion ? drafts[activeQuestion.id] : undefined;
  const activeCustomOpen = activeQuestion
    ? (customOpenByQ[activeQuestion.id] ?? Boolean(activeDraft?.text))
    : custom;
  const activeCustomText = activeQuestion
    ? (customTextByQ[activeQuestion.id] ?? activeDraft?.text ?? '')
    : text;
  const totalChoices = options.length + (activeAllowCustom ? 1 : 0);

  useEffect(() => {
    setCustom(false);
    setText('');
    setSelectedIds([]);
    setActiveIndex(-1);
    setStep(0);
    setDrafts({});
    setCustomOpenByQ({});
    setCustomTextByQ({});
  }, [decision.progressId]);

  useEffect(() => {
    if (activeCustomOpen) {
      inputRef.current?.focus();
    }
  }, [activeCustomOpen, safeStep]);

  const submit = (answer: DecisionAnswerInput) => {
    if (!open) return;
    onAnswer?.(decision.progressId, answer);
  };

  if (answered) {
    return (
      <AnsweredDecisionView
        decision={decision}
        isMultiQuestion={isMultiQuestion}
        notice={notice}
        showId={showId}
      />
    );
  }

  if (closed) {
    return <ClosedDecisionView decision={decision} notice={notice} showId={showId} />;
  }

  const goToStep = (nextStep: number) => {
    setStep(Math.min(Math.max(nextStep, 0), Math.max(0, questions.length - 1)));
    setActiveIndex(-1);
  };

  const selectSingleOption = (optionId: string) => {
    if (!activeQuestion) {
      submit({ optionId });
      return;
    }
    if (!hasMultipleSteps) {
      submit({ answers: [{ questionId: activeQuestion.id, optionId }] });
      return;
    }
    setDrafts((prev) => ({ ...prev, [activeQuestion.id]: { optionId } }));
    setCustomOpenByQ((prev) => ({ ...prev, [activeQuestion.id]: false }));
    const next = nextQuestionStepAfterAnswer(questions.length, safeStep);
    if (next !== safeStep) goToStep(next);
  };

  const toggleMultiOption = (optionId: string) => {
    if (!activeQuestion) {
      setSelectedIds((prev) => toggleDecisionOption(prev, optionId));
      return;
    }
    setDrafts((prev) => {
      const current = prev[activeQuestion.id]?.optionIds ?? [];
      const nextIds = toggleDecisionOption(current, optionId);
      return {
        ...prev,
        [activeQuestion.id]: nextIds.length > 0 ? { optionIds: nextIds } : {},
      };
    });
    setCustomOpenByQ((prev) => ({ ...prev, [activeQuestion.id]: false }));
  };

  const setCustomOpenForActive = (nextOpen: boolean) => {
    if (!activeQuestion) {
      setCustom(nextOpen);
      return;
    }
    setCustomOpenByQ((prev) => ({ ...prev, [activeQuestion.id]: nextOpen }));
    if (nextOpen && customTextByQ[activeQuestion.id] === undefined && activeDraft?.text) {
      setCustomTextByQ((prev) => ({ ...prev, [activeQuestion.id]: activeDraft.text! }));
    }
  };

  const handleCustomTextChange = (value: string) => {
    if (!activeQuestion) {
      setText(value);
      return;
    }
    setCustomTextByQ((prev) => ({ ...prev, [activeQuestion.id]: value }));
    const trimmed = value.trim();
    if (trimmed) {
      setDrafts((prev) => ({ ...prev, [activeQuestion.id]: { text: trimmed } }));
    } else if (drafts[activeQuestion.id]?.text !== undefined) {
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[activeQuestion.id];
        return next;
      });
    }
  };

  const submitCustomForActive = () => {
    const outcome = resolveCustomDecisionSubmit({
      questions,
      step: safeStep,
      drafts,
      rawText: activeCustomText,
    });
    if (outcome.type === 'noop') return;
    if (outcome.drafts) {
      setDrafts(outcome.drafts);
    }
    if (outcome.type === 'submit') {
      submit(outcome.answer);
      return;
    }
    goToStep(outcome.nextStep);
  };

  const readyAnswers = isMultiQuestion ? buildMultiQuestionAnswers(questions, drafts) : undefined;
  const answeredCount = isMultiQuestion
    ? questions.filter((q) => isQuestionDraftComplete(q, drafts[q.id])).length
    : 0;
  const activeQuestionComplete = activeQuestion ? isQuestionDraftComplete(activeQuestion, activeDraft) : false;
  const customSubmitsImmediately = willCustomSubmitImmediately(questions, safeStep, drafts);
  const showMultiQuestionFooter = hasMultipleSteps || (isMultiQuestion && activeMultiSelect);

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
      allowCustom: activeAllowCustom,
      multiSelect: activeMultiSelect,
      activeIndex,
      customOpen: activeCustomOpen,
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
        if (chosen) selectSingleOption(chosen.id);
        break;
      }
      case 'toggle-option': {
        const chosen = options[action.index];
        if (chosen) {
          setActiveIndex(action.index);
          toggleMultiOption(chosen.id);
        }
        break;
      }
      case 'open-custom':
        setActiveIndex(options.length);
        setCustomOpenForActive(true);
        break;
      case 'close-custom':
        setCustomOpenForActive(false);
        cardRef.current?.focus();
        break;
      case 'submit-multi': {
        if (!activeQuestion) {
          const ordered = orderDecisionOptionIds(options, selectedIds);
          if (ordered.length > 0) submit({ optionIds: ordered });
        } else if (safeStep < questions.length - 1 && activeQuestionComplete) {
          goToStep(safeStep + 1);
        } else if (readyAnswers) {
          submit({ answers: readyAnswers });
        }
        break;
      }
      case 'submit-custom': {
        submitCustomForActive();
        break;
      }
    }
  };

  return (
    <div className="my-3 pl-11 flex justify-start max-w-full min-w-0" data-decision-card={decision.progressId}>
      <div
        ref={cardRef}
        tabIndex={-1}
        data-decision-surface=""
        onKeyDown={handleKeyDown}
        className="w-full max-w-xl min-w-0 overflow-hidden rounded-[var(--radius-lg)] border border-amber-500/35 dark:border-amber-400/30 bg-[var(--bg-elevated)] shadow-md ring-1 ring-amber-500/10 transition-shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 data-[located=true]:ring-2 data-[located=true]:ring-amber-500/60"
      >
        <div className="flex items-center justify-between gap-3 px-4 py-2.5 border-b border-amber-500/20 dark:border-amber-400/15 bg-amber-500/[0.09] dark:bg-amber-400/[0.08]">
          <div className="flex items-center gap-2 min-w-0">
            <span className="inline-flex h-5 w-5 items-center justify-center rounded-xs bg-amber-500/20 dark:bg-amber-400/15 text-amber-700 dark:text-amber-300 shrink-0">
              <HelpCircle className="w-3.5 h-3.5" />
            </span>
            <span className="text-[12px] font-semibold tracking-tight text-amber-900 dark:text-amber-200 truncate">
              {hasMultipleSteps ? (
                <span data-decision-step="">
                  {t('ws.decision.stepOf', { step: safeStep + 1, total: questions.length })}
                </span>
              ) : (
                <span>{activeMultiSelect ? t('ws.decision.multiTitle') : t('ws.decision.singleTitle')}</span>
              )}
            </span>
            {showId ? (
              <span className="text-[11px] text-[var(--text-secondary)] font-mono font-normal truncate">
                #{decision.progressId}
              </span>
            ) : null}
          </div>
          {totalChoices > 0 ? (
            <span className="hidden sm:inline-flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] shrink-0 select-none">
              <Kbd>{totalChoices > 1 ? `1–${Math.min(9, totalChoices)}` : '1'}</Kbd>
              <span>{t('ws.decision.quickSelect')}</span>
            </span>
          ) : null}
        </div>

        <div className="p-4">
          {isMultiQuestion ? (
            <>
              {decision.prompt ? (
                <div className="mb-3.5 rounded-md border border-[var(--border-subtle)] bg-secondary/70 px-3.5 py-2.5">
                  <DecisionMarkdown
                    dataPrompt
                    content={decision.prompt}
                    className="text-[13px] leading-[1.6] text-[var(--text-secondary)]"
                  />
                </div>
              ) : null}
              {hasMultipleSteps ? (
                <div className="flex flex-wrap items-center gap-1.5 mb-3" aria-label={t('ws.decision.stepsAria')}>
                  {questions.map((q, idx) => {
                    const isCurrent = idx === safeStep;
                    const isDone = isQuestionDraftComplete(q, drafts[q.id]);
                    return (
                      <button
                        key={q.id}
                        type="button"
                        disabled={!open}
                        onClick={() => goToStep(idx)}
                        title={stripMarkdownInline(q.prompt)}
                        aria-current={isCurrent ? 'step' : undefined}
                        data-decision-step-pill={String(idx + 1)}
                        className={cn(
                          'inline-flex h-6 items-center gap-1 rounded-full border px-2.5 text-[11.5px] font-semibold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default',
                          isCurrent
                            ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] text-[var(--accent-brand)]'
                            : isDone
                              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/15'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                        )}
                      >
                        <span>{idx + 1}</span>
                        {isDone ? <span aria-hidden="true">✓</span> : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
              <div
                data-decision-question-prompt=""
                className="text-[15px] leading-[1.5] font-semibold tracking-[-0.01em] text-[var(--text-primary)] mb-3.5"
              >
                <DecisionMarkdown inline content={activeQuestion!.prompt} />
                {hasSelectModeHint(activeQuestion!.prompt) ? null : (
                  <span className="ml-2 inline-flex align-middle rounded-xs bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                    {activeMultiSelect ? t('ws.decision.multiTag') : t('ws.decision.singleTag')}
                  </span>
                )}
              </div>
            </>
          ) : (
            <DecisionMarkdown
              content={decision.prompt}
              className="text-[15px] leading-[1.5] font-semibold tracking-[-0.01em] text-[var(--text-primary)] mb-3.5"
            />
          )}

          <DecisionOptionList
            ariaLabel={stripMarkdownInline(activeQuestion ? activeQuestion.prompt : decision.prompt)}
            options={options}
            multiSelect={activeMultiSelect}
            allowCustom={activeAllowCustom}
            open={open}
            activeIndex={activeIndex}
            activeCustomOpen={activeCustomOpen}
            hasQuestionContext={Boolean(activeQuestion)}
            activeDraft={activeDraft}
            selectedIds={selectedIds}
            onOptionClick={(idx, optionId) => {
              setActiveIndex(idx);
              if (activeMultiSelect) {
                toggleMultiOption(optionId);
              } else {
                selectSingleOption(optionId);
              }
            }}
            onCustomToggle={() => {
              setActiveIndex(options.length);
              setCustomOpenForActive(!activeCustomOpen);
            }}
          />

          {activeCustomOpen && activeAllowCustom ? (
            <div className="mt-3 flex items-center gap-2">
              <input
                ref={inputRef}
                value={activeCustomText}
                maxLength={200}
                disabled={!open}
                onChange={(event) => handleCustomTextChange(event.target.value)}
                placeholder={
                  customSubmitsImmediately
                    ? hasMultipleSteps
                      ? t('ws.decision.inputSubmit')
                      : t('ws.decision.inputSend')
                    : t('ws.decision.inputConfirm')
                }
                data-decision-input=""
                className="flex-1 min-w-0 h-9 px-3 rounded-sm border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)] focus:ring-2 focus:ring-primary/20 transition-all"
              />
              <Button
                type="button"
                variant="primary"
                size="md"
                disabled={!open || !activeCustomText.trim()}
                onClick={submitCustomForActive}
                data-decision-send=""
              >
                {customSubmitsImmediately ? (hasMultipleSteps ? t('ws.decision.submitAllBtn') : t('ws.decision.sendBtn')) : t('ws.decision.okBtn')}
              </Button>
            </div>
          ) : null}

          {showMultiQuestionFooter ? (
            <div className="mt-3.5 pt-3 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2 flex-wrap">
              {hasMultipleSteps ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={!open || safeStep === 0}
                    onClick={() => goToStep(safeStep - 1)}
                    data-decision-prev=""
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    <span>{t('ws.decision.prevQ')}</span>
                  </Button>
                  {safeStep < questions.length - 1 && activeQuestionComplete ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={!open}
                      onClick={() => goToStep(safeStep + 1)}
                      data-decision-next=""
                    >
                      <span>{t('ws.decision.nextQ')}</span>
                      <ChevronRight className="w-3.5 h-3.5" />
                    </Button>
                  ) : null}
                </div>
              ) : (
                <span className="text-[12px] text-[var(--text-secondary)] tabular-nums">
                  {activeDraft?.text
                    ? t('ws.decision.customEntered')
                    : activeDraft?.optionIds?.length
                      ? t('ws.decision.selectedCount', { count: activeDraft.optionIds.length })
                      : t('ws.decision.selectAtLeastOne')}
                </span>
              )}
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={!open || !readyAnswers}
                onClick={() => {
                  if (readyAnswers) submit({ answers: readyAnswers });
                }}
                data-decision-submit-all=""
              >
                {hasMultipleSteps ? t('ws.decision.submitAllCount', { answered: answeredCount, total: questions.length }) : t('ws.decision.confirmChoice')}
              </Button>
            </div>
          ) : !isMultiQuestion && decision.multiSelect ? (
            <div className="mt-3.5 pt-3 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2">
              <span className="text-[12px] text-[var(--text-secondary)] tabular-nums">
                {selectedIds.length > 0 ? t('ws.decision.selectedCount', { count: selectedIds.length }) : t('ws.decision.selectAtLeastOne')}
              </span>
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={!open || selectedIds.length === 0}
                onClick={() => {
                  const ordered = orderDecisionOptionIds(options, selectedIds);
                  if (ordered.length > 0) submit({ optionIds: ordered });
                }}
                data-decision-confirm=""
              >
                {t('ws.decision.confirmChoice')}
              </Button>
            </div>
          ) : null}

          {pending ? <p className="mt-2.5 text-[12px] text-[var(--text-secondary)]">{t('ws.decision.sending')}</p> : null}
          {notice ? (
            <p role="alert" data-decision-notice="" className="mt-2.5 text-[12px] text-rose-600 dark:text-rose-400 break-words">
              {notice}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
};
