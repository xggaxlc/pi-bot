/**
 * 决定卡的纯逻辑（C1-d / D148，交互稿 §3）。
 *
 * 为什么单独一个模块：本仓库的渲染测试是 `react-dom/server` 静态渲染（不跑 effect、不处理点击），
 * 「点两次只发一次请求」这种约束没法靠模拟点击验证 —— 所以判定抽成纯函数，组件用它、测试也用它。
 * React 里不做第二套判断。
 */
import type { ThreadEntry, WorkDecisionClosedReason, WorkDecisionQuestionAnswer } from '../types';

export interface WorkDecisionOptionView {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface WorkDecisionQuestionView {
  id: string;
  prompt: string;
  options: WorkDecisionOptionView[];
  multiSelect: boolean;
  allowCustom: boolean;
}

export interface WorkDecisionQuestionDraft {
  optionId?: string;
  optionIds?: string[];
  text?: string;
}

export type WorkDecisionDraftMap = Record<string, WorkDecisionQuestionDraft>;

/** 决定卡在界面上要的一切，从一条 `work-progress` entry 摊平。 */
export interface WorkDecisionView {
  progressId: string;
  prompt: string;
  options: WorkDecisionOptionView[];
  multiSelect: boolean;
  allowCustom: boolean;
  questions?: WorkDecisionQuestionView[];
  answer?: {
    optionId?: string;
    optionIds?: string[];
    text?: string;
    answers?: WorkDecisionQuestionAnswer[];
    at: number;
  };
  /** 关闭原因（D238 加了 `answered_by_text`：用户在对话框里直接用文字回复了）。 */
  closedReason?: WorkDecisionClosedReason;
  at: number;
}

/** 关闭原因的人话（交互稿 §3.3）。 */
export const CLOSED_TEXT: Record<NonNullable<WorkDecisionView['closedReason']>, string> = {
  stopped: '这项工作已停止',
  completed: '这项工作已结束',
  failed: '这项工作没完成',
  timeout: '这项工作超时了',
  superseded: '已被新的决定取代',
  answered_by_text: '你已用文字回复',
};

const SELECT_MODE_HINT_RE = /[（(]\s*(?:可)?(?:多选|单选)\s*[)）]/;

/**
 * 问题本身已经带了 `（可多选）` / `（单选）` 时不再重复追加尾部提示。
 */
export function hasSelectModeHint(prompt: string): boolean {
  return SELECT_MODE_HINT_RE.test(prompt);
}

/**
 * 把标题/描述里的常见 Markdown 标记剥成单行纯文本，用于摘要条、tooltip 与无障碍标签。
 */
export function stripMarkdownInline(text: string): string {
  return text
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`+([^`\r\n]+)`+/g, '$1')
    .replace(/\*\*([^\r\n*]+)\*\*/g, '$1')
    .replace(/__([^_\r\n]+)__/g, '$1')
    .replace(/\*([^\r\n*]+)\*/g, '$1')
    .replace(/~~([^~\r\n]+)~~/g, '$1')
    .replace(/\s*\r?\n\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** 这条 entry 是不是一张决定卡（不是的话是普通进展）。 */
export function isDecisionEntry(entry: ThreadEntry): boolean {
  return entry.role === 'work-progress' && entry.progressKind === 'decision';
}

/** 一条 `work-progress` entry → 决定卡视图；不是决定卡返回 `undefined`。 */
export function toDecisionView(entry: ThreadEntry): WorkDecisionView | undefined {
  if (!isDecisionEntry(entry)) return undefined;
  const questions: WorkDecisionQuestionView[] | undefined =
    Array.isArray(entry.questions) && entry.questions.length > 0
      ? entry.questions.map((q) => ({
          id: q.id,
          prompt: (q.prompt ?? '').trim(),
          options: Array.isArray(q.options) ? q.options : [],
          multiSelect: q.multiSelect === true,
          allowCustom: q.allowCustom !== false,
        }))
      : undefined;
  return {
    progressId: entry.id,
    prompt: (entry.text ?? '').trim(),
    options: Array.isArray(entry.options) ? entry.options : [],
    multiSelect: entry.multiSelect === true,
    // 平台恒加「其他…」（规格 §4）；旧数据没有这个字段也当能自由输入。
    allowCustom: entry.allowCustom !== false,
    ...(questions ? { questions } : {}),
    answer: entry.answeredWith,
    closedReason: entry.closedReason,
    at: entry.ts,
  };
}

/**
 * 还能不能点：已回答、已关闭都没有按钮。
 *
 * 关闭包含 `answered_by_text`（用户直接发了文字消息，D238）—— 最新一张开放的卡不命中，输入框上方的
 * 「待你选择」条自然就消失了。
 *
 * 幂等的第一道闸在**后端**（`BEGIN IMMEDIATE` + 表主键）；这里只是别把同一个请求发两遍。
 */
export function isDecisionOpen(decision: WorkDecisionView | undefined): boolean {
  if (!decision) return false;
  if (decision.answer) return false;
  if (decision.closedReason) return false;
  if (decision.questions && decision.questions.length > 0) return true;
  // 一个选项都没有、又没有自由输入的卡不画按钮（选项不合法时平台根本没写出 entry，这里只防脏数据）。
  return decision.options.length > 0 || decision.allowCustom;
}

/**
 * 这次点击要不要发请求。同一个 `progressId` 在飞（`inFlight`）或已经答过 → `false`。
 *
 * 连点两次：第一次把 `progressId` 放进 in-flight 集合，第二次到这里直接返回 `false`，所以只发一次。
 */
export function shouldSubmitDecision(decision: WorkDecisionView | undefined, inFlight: boolean): boolean {
  if (inFlight) return false;
  return isDecisionOpen(decision);
}

export interface MultiQuestionAnswerItem {
  index: number;
  questionId: string;
  prompt: string;
  choiceText: string;
  isCustom?: boolean;
}

function formatChoiceLabels(
  options: readonly WorkDecisionOptionView[],
  choice: { optionId?: string; optionIds?: string[]; text?: string },
): string {
  if (choice.text) return `「${choice.text}」`;
  if (Array.isArray(choice.optionIds) && choice.optionIds.length > 0) {
    const labels = choice.optionIds.map(
      (id) => options.find((item) => item.id === id)?.label ?? id,
    );
    return `「${labels.join('」、「')}」`;
  }
  const option = options.find((item) => item.id === choice.optionId);
  return `「${option?.label ?? choice.optionId ?? ''}」`;
}

/** 将多题回答拆成带题干与可读选项文案的条目列表（供留痕与 409 提示共用）。 */
export function multiQuestionAnswerItems(decision: WorkDecisionView): MultiQuestionAnswerItem[] {
  const answers = decision.answer?.answers;
  if (!Array.isArray(answers) || answers.length === 0) return [];
  const questions = decision.questions ?? [];
  return answers.map((item, index) => {
    const question = questions.find((q) => q.id === item.questionId);
    const options = question?.options ?? [];
    return {
      index,
      questionId: item.questionId,
      prompt: question?.prompt ?? '',
      choiceText: formatChoiceLabels(options, item),
      isCustom: Boolean(item.text),
    };
  });
}

/** 留痕那一行的正文：「你选择了「…」」/「你选择了「A」、「B」」/「你写了「…」」或多题汇总。 */
export function answerText(decision: WorkDecisionView): string {
  const answer = decision.answer;
  if (!answer) return '';
  if (Array.isArray(answer.answers) && answer.answers.length > 0) {
    const items = multiQuestionAnswerItems(decision);
    return items
      .map((item) => `${item.index + 1}. ${item.prompt ? `${item.prompt} → ` : ''}${item.choiceText}`)
      .join('；');
  }
  if (answer.text) return `你写了${formatChoiceLabels(decision.options, answer)}`;
  return `你选择了${formatChoiceLabels(decision.options, answer)}`;
}

/** 判断多题决定卡中的单个问题草稿是否已作答完成。 */
export function isQuestionDraftComplete(
  question: { multiSelect?: boolean; allowCustom?: boolean },
  draft: WorkDecisionQuestionDraft | undefined,
): boolean {
  if (!draft) return false;
  const trimmedText = typeof draft.text === 'string' ? draft.text.trim() : '';
  if (question.allowCustom !== false && trimmedText.length > 0) return true;
  if (question.multiSelect) {
    return Array.isArray(draft.optionIds) && draft.optionIds.some((id) => Boolean(id.trim()));
  }
  return typeof draft.optionId === 'string' && draft.optionId.trim().length > 0;
}

/** 答完当前题后自动推进到的下一步索引（已是最后一题时停在原地）。 */
export function nextQuestionStepAfterAnswer(questionsLength: number, currentStep: number): number {
  if (questionsLength <= 0 || currentStep < 0) return 0;
  return currentStep < questionsLength - 1 ? currentStep + 1 : currentStep;
}

/**
 * 悬浮条直选某一项时要提交的回答结构：
 * - 旧单题卡直接 `{ optionId }`
 * - 单题 `questions` 卡（`questions.length === 1`）按后端协议包装成 `{ answers: [{ questionId, optionId }] }`
 */
export function buildDockOptionAnswer(
  decision: Pick<WorkDecisionView, 'questions'>,
  optionId: string,
): { optionId: string } | { answers: WorkDecisionQuestionAnswer[] } {
  const questions = decision.questions ?? [];
  if (questions.length === 1) {
    return { answers: [{ questionId: questions[0].id, optionId }] };
  }
  return { optionId };
}

export type CustomDecisionSubmitResult =
  | { type: 'noop' }
  | {
      type: 'submit';
      answer: { text: string } | { answers: WorkDecisionQuestionAnswer[] };
      drafts?: WorkDecisionDraftMap;
    }
  | { type: 'step'; nextStep: number; drafts: WorkDecisionDraftMap };

/**
 * 处理决定卡「自定义输入」框的提交动作（点击发送/确定按钮或按 Enter）：
 * - 旧单题卡、或只有 1 道题的 `questions` 卡：直接提交，不再要求额外再点一次确认；
 * - 多题向导（`questions.length > 1`）：
 *   - 未到最后一题：保存当前题草稿并推进到下一题；
 *   - 已在最后一题且其余题均已完成：直接提交整套 `answers`；
 *   - 已在最后一题但前面还有未答题：保存当前题草稿并跳回第一道未答题。
 */
export function resolveCustomDecisionSubmit(input: {
  questions: ReadonlyArray<{
    id: string;
    options: readonly { id: string }[];
    multiSelect?: boolean;
    allowCustom?: boolean;
  }>;
  step: number;
  drafts: WorkDecisionDraftMap;
  rawText: string;
}): CustomDecisionSubmitResult {
  const trimmed = input.rawText.trim();
  if (!trimmed) return { type: 'noop' };
  if (input.questions.length === 0) {
    return { type: 'submit', answer: { text: trimmed } };
  }
  const safeStep = Math.min(Math.max(input.step, 0), input.questions.length - 1);
  const activeQuestion = input.questions[safeStep];
  const nextDrafts: WorkDecisionDraftMap = {
    ...input.drafts,
    [activeQuestion.id]: { text: trimmed },
  };
  if (input.questions.length === 1) {
    const answers = buildMultiQuestionAnswers(input.questions, nextDrafts);
    return answers ? { type: 'submit', answer: { answers }, drafts: nextDrafts } : { type: 'noop' };
  }
  if (safeStep < input.questions.length - 1) {
    return { type: 'step', nextStep: safeStep + 1, drafts: nextDrafts };
  }
  const answers = buildMultiQuestionAnswers(input.questions, nextDrafts);
  if (answers) {
    return { type: 'submit', answer: { answers }, drafts: nextDrafts };
  }
  const firstIncomplete = input.questions.findIndex(
    (q) => !isQuestionDraftComplete(q, nextDrafts[q.id]),
  );
  return {
    type: 'step',
    nextStep: firstIncomplete >= 0 ? firstIncomplete : safeStep,
    drafts: nextDrafts,
  };
}

/** 当前自定义输入框点按钮 / 按 Enter 时是否会直接提交（而非跳到下一题）。 */
export function willCustomSubmitImmediately(
  questions: ReadonlyArray<{ id: string; multiSelect?: boolean; allowCustom?: boolean }>,
  step: number,
  drafts: WorkDecisionDraftMap,
): boolean {
  if (questions.length <= 1) return true;
  const safeStep = Math.min(Math.max(step, 0), questions.length - 1);
  if (safeStep < questions.length - 1) return false;
  return questions.every((q, idx) => idx === safeStep || isQuestionDraftComplete(q, drafts[q.id]));
}

/** 校验并组装多题回答数组（多选 `optionIds` 按问题选项顺序规范化）；任一题未完成返回 `undefined`。 */
export function buildMultiQuestionAnswers(
  questions: ReadonlyArray<{
    id: string;
    options: readonly { id: string }[];
    multiSelect?: boolean;
    allowCustom?: boolean;
  }>,
  drafts: WorkDecisionDraftMap,
): WorkDecisionQuestionAnswer[] | undefined {
  if (questions.length === 0) return undefined;
  const result: WorkDecisionQuestionAnswer[] = [];
  for (const question of questions) {
    const draft = drafts[question.id];
    if (!isQuestionDraftComplete(question, draft) || !draft) return undefined;
    const trimmedText = typeof draft.text === 'string' ? draft.text.trim() : '';
    if (question.allowCustom !== false && trimmedText.length > 0) {
      result.push({ questionId: question.id, text: trimmedText });
      continue;
    }
    if (question.multiSelect) {
      const ordered = orderDecisionOptionIds(question.options, draft.optionIds ?? []);
      if (ordered.length === 0) return undefined;
      result.push({ questionId: question.id, optionIds: ordered });
      continue;
    }
    const optionId = typeof draft.optionId === 'string' ? draft.optionId.trim() : '';
    if (!optionId) return undefined;
    result.push({ questionId: question.id, optionId });
  }
  return result;
}

/** 多选切换：已选则取消，未选则追加（纯函数，不改原数组）。 */
export function toggleDecisionOption(selected: readonly string[], optionId: string): string[] {
  return selected.includes(optionId)
    ? selected.filter((id) => id !== optionId)
    : [...selected, optionId];
}

/** 按卡片选项展示顺序规范化多选 id，确保无论点击顺序如何都与服务端幂等校验口径一致。 */
export function orderDecisionOptionIds(
  options: readonly { id: string }[],
  selected: readonly string[],
): string[] {
  const picked = new Set(selected);
  return options.map((option) => option.id).filter((id) => picked.has(id));
}

/**
 * 在当前会话 entries 中找**最新**一张仍可回答的决定卡（倒序扫描，叠加本地补丁）。
 *
 * 用于输入区上方的悬浮待选择条（Docked Active Decision Bar）。
 */
export function findLatestOpenDecision(
  entries: readonly ThreadEntry[],
  patches?: Record<string, Partial<WorkDecisionView>>,
): { decision: WorkDecisionView; workId: string } | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    const view = toDecisionView(entry);
    if (!view) continue;
    const patch = patches?.[view.progressId];
    const patched: WorkDecisionView = patch
      ? {
          ...view,
          ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
          ...(patch.options !== undefined ? { options: patch.options } : {}),
          ...(patch.multiSelect !== undefined ? { multiSelect: patch.multiSelect } : {}),
          ...(patch.allowCustom !== undefined ? { allowCustom: patch.allowCustom } : {}),
          ...(patch.questions !== undefined ? { questions: patch.questions } : {}),
          ...(patch.answer !== undefined ? { answer: patch.answer } : {}),
          ...(patch.closedReason !== undefined ? { closedReason: patch.closedReason } : {}),
        }
      : view;
    if (!isDecisionOpen(patched)) continue;
    const workId = (entry.workId ?? '').trim() || (entry.taskId ?? '').trim() || `dm:${entry.conversationId}`;
    return { decision: patched, workId };
  }
  return undefined;
}

export interface DecisionKeyInput {
  key: string;
  optionCount: number;
  allowCustom: boolean;
  multiSelect: boolean;
  activeIndex: number;
  customOpen: boolean;
  inTextInput: boolean;
  inCustomInput?: boolean;
  isComposing?: boolean;
  hasModifier?: boolean;
  open?: boolean;
}

export type DecisionKeyAction =
  | { type: 'none' }
  | { type: 'focus'; index: number }
  | { type: 'select-option'; index: number }
  | { type: 'toggle-option'; index: number }
  | { type: 'open-custom' }
  | { type: 'close-custom' }
  | { type: 'submit-multi' }
  | { type: 'submit-custom' };

/**
 * 决定卡键盘交互（纯函数）：
 * - `1–9` 快选对应选项（或打开「其他…」）
 * - `ArrowUp` / `ArrowDown` 在选项与「其他…」之间循环聚焦
 * - `Enter` 确认单选聚焦项 / 提交多选 / 提交自定义输入
 * - `Escape` 收起自定义输入
 * - 光标在其它文本输入控件内时全部忽略；在本卡自定义输入框内只放行 `Escape` 与 `Enter`。
 */
export function resolveDecisionKeyAction(input: DecisionKeyInput): DecisionKeyAction {
  if (input.open === false || input.isComposing || input.hasModifier) {
    return { type: 'none' };
  }
  const totalRows = input.optionCount + (input.allowCustom ? 1 : 0);
  if (totalRows <= 0) return { type: 'none' };

  if (input.inTextInput) {
    if (input.inCustomInput && input.customOpen) {
      if (input.key === 'Escape') return { type: 'close-custom' };
      if (input.key === 'Enter') return { type: 'submit-custom' };
    }
    return { type: 'none' };
  }

  if (input.key === 'Escape') {
    return input.customOpen ? { type: 'close-custom' } : { type: 'none' };
  }

  if (input.key === 'ArrowDown') {
    const next =
      input.activeIndex < 0 || input.activeIndex >= totalRows
        ? 0
        : (input.activeIndex + 1) % totalRows;
    return { type: 'focus', index: next };
  }

  if (input.key === 'ArrowUp') {
    const next =
      input.activeIndex < 0 || input.activeIndex >= totalRows
        ? totalRows - 1
        : (input.activeIndex - 1 + totalRows) % totalRows;
    return { type: 'focus', index: next };
  }

  if (/^[1-9]$/.test(input.key)) {
    const idx = Number(input.key) - 1;
    if (idx < input.optionCount) {
      return input.multiSelect
        ? { type: 'toggle-option', index: idx }
        : { type: 'select-option', index: idx };
    }
    if (input.allowCustom && idx === input.optionCount) {
      return { type: 'open-custom' };
    }
    return { type: 'none' };
  }

  if (input.key === ' ' && input.multiSelect) {
    if (input.activeIndex >= 0 && input.activeIndex < input.optionCount) {
      return { type: 'toggle-option', index: input.activeIndex };
    }
    if (input.allowCustom && input.activeIndex === input.optionCount) {
      return { type: 'open-custom' };
    }
    return { type: 'none' };
  }

  if (input.key === 'Enter') {
    if (input.allowCustom && input.activeIndex === input.optionCount) {
      return { type: 'open-custom' };
    }
    if (input.multiSelect) {
      return { type: 'submit-multi' };
    }
    if (input.activeIndex >= 0 && input.activeIndex < input.optionCount) {
      return { type: 'select-option', index: input.activeIndex };
    }
    return { type: 'none' };
  }

  return { type: 'none' };
}
