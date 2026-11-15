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
import { Check, ChevronLeft, ChevronRight, HelpCircle, PenLine, Sparkles } from 'lucide-react';
import type { Components } from 'react-markdown';
import { Button } from '../../ui/Button';
import { Kbd } from '../../ui/Kbd';
import { readMarkdownRuntime } from '../../lib/markdownRuntime';
import { cn } from '../../lib/utils';
import type { DecisionAnswerInput } from '../../lib/decisionAnswer';
import type { WorkDecisionDraftMap, WorkDecisionOptionView, WorkDecisionView } from '../../lib/workDecision';
import {
  CLOSED_TEXT,
  answerText,
  buildMultiQuestionAnswers,
  hasSelectModeHint,
  isQuestionDraftComplete,
  multiQuestionAnswerItems,
  nextQuestionStepAfterAnswer,
  orderDecisionOptionIds,
  resolveCustomDecisionSubmit,
  resolveDecisionKeyAction,
  shouldSubmitDecision,
  stripMarkdownInline,
  toggleDecisionOption,
  willCustomSubmitImmediately,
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

const INLINE_MARKDOWN_COMPONENTS: Components = {
  p: ({ children }) => <>{children}</>,
  a: ({ href, children, ...props }) => (
    <a href={href} target="_blank" rel="noreferrer" {...props}>
      {children}
    </a>
  ),
};

const OPTION_MARKDOWN_COMPONENTS: Components = {
  p: ({ children }) => <>{children}</>,
  // 选项外层本身是 <button>，里面不渲染嵌套 <a>
  a: ({ children }) => <span className="underline">{children}</span>,
};

const BLOCK_MARKDOWN_COMPONENTS: Components = {
  p: ({ children }) => <p className="mb-1.5 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="list-disc pl-5 mb-1.5 last:mb-0 space-y-0.5">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal pl-5 mb-1.5 last:mb-0 space-y-0.5">{children}</ol>,
  a: ({ href, children, ...props }) => (
    <a href={href} target="_blank" rel="noreferrer" {...props}>
      {children}
    </a>
  ),
};

const DecisionMarkdown: React.FC<{
  content: string;
  inline?: boolean;
  bare?: boolean;
  inButton?: boolean;
  className?: string;
  dataPrompt?: boolean;
}> = ({ content, inline = false, bare = false, inButton = false, className, dataPrompt = false }) => {
  if (!content) return null;
  const { ReactMarkdown, remarkPlugins } = readMarkdownRuntime();
  if (inline) {
    const md = (
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        components={inButton ? OPTION_MARKDOWN_COMPONENTS : INLINE_MARKDOWN_COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    );
    if (bare) return md;
    return (
      <span
        className={cn('prose min-w-0 [overflow-wrap:anywhere]', className)}
        style={{ color: 'inherit', lineHeight: 'inherit' }}
      >
        {md}
      </span>
    );
  }
  return (
    <div
      {...(dataPrompt ? { 'data-decision-prompt': '' } : {})}
      className={cn('min-w-0 [overflow-wrap:anywhere]', className)}
    >
      <div
        className="prose min-w-0 [overflow-wrap:anywhere]"
        style={{ color: 'inherit', lineHeight: 'inherit' }}
      >
        <ReactMarkdown remarkPlugins={remarkPlugins} components={BLOCK_MARKDOWN_COMPONENTS}>
          {content}
        </ReactMarkdown>
      </div>
    </div>
  );
};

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
  const [step, setStep] = useState(0);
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
    const time = clock(decision.answer?.at ?? 0);
    const multiItems = isMultiQuestion ? multiQuestionAnswerItems(decision) : [];
    return (
      <div
        className="my-1.5 pl-11 flex justify-start max-w-full min-w-0"
        data-decision-card={decision.progressId}
        data-decision-closed=""
      >
        <div className="min-w-0 max-w-xl">
          {decision.prompt ? (
            <DecisionMarkdown
              dataPrompt
              content={decision.prompt}
              className="text-[12.5px] leading-relaxed text-[var(--text-secondary)] mb-1.5"
            />
          ) : null}
          {multiItems.length > 0 ? (
            <div className="space-y-0.5">
              <ul className="space-y-0.5 text-[11.5px] text-[var(--text-secondary)]">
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
                <p className="pl-5 text-[10.5px] text-[var(--text-muted)]">
                  {time}
                  {time && showId ? ' · ' : ''}
                  {showId ? <span className="font-mono">#{decision.progressId}</span> : null}
                </p>
              ) : null}
            </div>
          ) : (
            <p className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
              <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span className="prose break-words [overflow-wrap:anywhere]" style={{ color: 'inherit', lineHeight: 'inherit' }}>
                {decision.answer?.text ? answerText(decision) : <DecisionMarkdown inline bare content={answerText(decision)} />}
                {time ? ` · ${time}` : ''}
              </span>
              {showId ? <span className="text-[var(--text-muted)] font-mono">#{decision.progressId}</span> : null}
            </p>
          )}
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
            <DecisionMarkdown
              dataPrompt
              content={decision.prompt}
              className="text-[12.5px] leading-relaxed text-[var(--text-secondary)] mb-1.5"
            />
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
    <div className="my-1.5 pl-11 flex justify-start max-w-full min-w-0" data-decision-card={decision.progressId}>
      <div
        ref={cardRef}
        tabIndex={-1}
        data-decision-surface=""
        onKeyDown={handleKeyDown}
        className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-sm overflow-hidden max-w-xl max-w-full min-w-0 w-full transition-shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-brand)]/35 data-[located=true]:ring-2 data-[located=true]:ring-[var(--accent-brand)]/45"
      >
        <div className="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-[var(--border-subtle)] bg-amber-500/[0.06] dark:bg-amber-400/[0.06]">
          <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-amber-700 dark:text-amber-300 min-w-0">
            <HelpCircle className="w-3.5 h-3.5 shrink-0" />
            {hasMultipleSteps ? (
              <span data-decision-step="">
                问题 {safeStep + 1} / {questions.length}
              </span>
            ) : (
              <span>{activeMultiSelect ? '多选 · 需要你选择' : '需要你选择'}</span>
            )}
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
          {isMultiQuestion ? (
            <>
              {decision.prompt ? (
                <DecisionMarkdown
                  dataPrompt
                  content={decision.prompt}
                  className="text-[12.5px] leading-relaxed text-[var(--text-secondary)] mb-2.5"
                />
              ) : null}
              {hasMultipleSteps ? (
                <div className="flex flex-wrap items-center gap-1.5 mb-3" aria-label="问题步骤">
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
                        'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default',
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
                className="text-[13.5px] leading-relaxed font-medium text-[var(--text-primary)] mb-3"
              >
                <DecisionMarkdown inline content={activeQuestion!.prompt} />
                {hasSelectModeHint(activeQuestion!.prompt) ? null : (
                  <span className="ml-1.5 text-[11px] font-normal text-[var(--text-muted)]">
                    {activeMultiSelect ? '（可多选）' : '（单选）'}
                  </span>
                )}
              </div>
            </>
          ) : (
            <DecisionMarkdown
              content={decision.prompt}
              className="text-[13.5px] leading-relaxed font-medium text-[var(--text-primary)] mb-3"
            />
          )}

          <div
            role={activeMultiSelect ? 'group' : 'radiogroup'}
            aria-label={stripMarkdownInline(activeQuestion ? activeQuestion.prompt : decision.prompt)}
            className="space-y-1.5"
          >
            {options.map((option, idx) => {
              const selected = activeQuestion
                ? activeMultiSelect
                  ? Boolean(activeDraft?.optionIds?.includes(option.id))
                  : activeDraft?.optionId === option.id
                : decision.multiSelect && selectedIds.includes(option.id);
              const focused = activeIndex === idx;
              return (
                <button
                  key={option.id}
                  type="button"
                  role={activeMultiSelect ? 'checkbox' : 'radio'}
                  aria-checked={selected}
                  disabled={!open}
                  onClick={() => {
                    setActiveIndex(idx);
                    if (activeMultiSelect) {
                      toggleMultiOption(option.id);
                    } else {
                      selectSingleOption(option.id);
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
                  {activeMultiSelect ? (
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

            {activeAllowCustom ? (
              <button
                type="button"
                disabled={!open}
                onClick={() => {
                  setActiveIndex(options.length);
                  setCustomOpenForActive(!activeCustomOpen);
                }}
                data-decision-custom=""
                aria-expanded={activeCustomOpen}
                className={cn(
                  'w-full flex items-center gap-2.5 rounded-xl border border-dashed px-3 py-2 text-left transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default',
                  (activeQuestion && Boolean(activeDraft?.text))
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

          {activeCustomOpen && activeAllowCustom ? (
            <div className="mt-2.5 flex items-center gap-1.5">
              <input
                ref={inputRef}
                value={activeCustomText}
                maxLength={200}
                disabled={!open}
                onChange={(event) => handleCustomTextChange(event.target.value)}
                placeholder={
                  customSubmitsImmediately
                    ? hasMultipleSteps
                      ? '写一句（最多 200 字，Enter 提交，Esc 收起）'
                      : '写一句（最多 200 字，Enter 发送，Esc 收起）'
                    : '写一句（最多 200 字，Enter 确认，Esc 收起）'
                }
                data-decision-input=""
                className="flex-1 min-w-0 text-[12px] px-3 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)]"
              />
              <Button
                type="button"
                variant="primary"
                size="xs"
                disabled={!open || !activeCustomText.trim()}
                onClick={submitCustomForActive}
                data-decision-send=""
              >
                {customSubmitsImmediately ? (hasMultipleSteps ? '提交全部' : '发送') : '确定'}
              </Button>
            </div>
          ) : null}

          {showMultiQuestionFooter ? (
            <div className="mt-3 pt-2.5 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2 flex-wrap">
              {hasMultipleSteps ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={!open || safeStep === 0}
                    onClick={() => goToStep(safeStep - 1)}
                    data-decision-prev=""
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    <span>上一题</span>
                  </Button>
                  {safeStep < questions.length - 1 && activeQuestionComplete ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      disabled={!open}
                      onClick={() => goToStep(safeStep + 1)}
                      data-decision-next=""
                    >
                      <span>下一题</span>
                      <ChevronRight className="w-3.5 h-3.5" />
                    </Button>
                  ) : null}
                </div>
              ) : (
                <span className="text-[11.5px] text-[var(--text-secondary)] tabular-nums">
                  {activeDraft?.text
                    ? '已填写自定义内容'
                    : activeDraft?.optionIds?.length
                      ? `已选 ${activeDraft.optionIds.length} 项`
                      : '请至少选择一项'}
                </span>
              )}
              <Button
                type="button"
                variant="primary"
                size="xs"
                disabled={!open || !readyAnswers}
                onClick={() => {
                  if (readyAnswers) submit({ answers: readyAnswers });
                }}
                data-decision-submit-all=""
              >
                {hasMultipleSteps ? `提交全部 (${answeredCount}/${questions.length})` : '确认选择'}
              </Button>
            </div>
          ) : !isMultiQuestion && decision.multiSelect ? (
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
