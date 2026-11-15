/**
 * 决定卡的纯逻辑（C1-d / D148，交互稿 §3）。
 *
 * 为什么单独一个模块：本仓库的渲染测试是 `react-dom/server` 静态渲染（不跑 effect、不处理点击），
 * 「点两次只发一次请求」这种约束没法靠模拟点击验证 —— 所以判定抽成纯函数，组件用它、测试也用它。
 * React 里不做第二套判断。
 */
import type { ThreadEntry } from '../types';

/** 决定卡在界面上要的一切，从一条 `work-progress` entry 摊平。 */
export interface WorkDecisionView {
  progressId: string;
  prompt: string;
  options: Array<{ id: string; label: string; description?: string; recommended?: boolean }>;
  multiSelect: boolean;
  allowCustom: boolean;
  answer?: { optionId?: string; optionIds?: string[]; text?: string; at: number };
  closedReason?: 'stopped' | 'completed' | 'failed' | 'timeout' | 'superseded';
  at: number;
}

/** 关闭原因的人话（交互稿 §3.3）。 */
export const CLOSED_TEXT: Record<NonNullable<WorkDecisionView['closedReason']>, string> = {
  stopped: '这项工作已停止',
  completed: '这项工作已结束',
  failed: '这项工作没完成',
  timeout: '这项工作超时了',
  superseded: '已被新的决定取代',
};

/** 这条 entry 是不是一张决定卡（不是的话是普通进展）。 */
export function isDecisionEntry(entry: ThreadEntry): boolean {
  return entry.role === 'work-progress' && entry.progressKind === 'decision';
}

/** 一条 `work-progress` entry → 决定卡视图；不是决定卡返回 `undefined`。 */
export function toDecisionView(entry: ThreadEntry): WorkDecisionView | undefined {
  if (!isDecisionEntry(entry)) return undefined;
  return {
    progressId: entry.id,
    prompt: (entry.text ?? '').trim(),
    options: Array.isArray(entry.options) ? entry.options : [],
    multiSelect: entry.multiSelect === true,
    // 平台恒加「其他…」（规格 §4）；旧数据没有这个字段也当能自由输入。
    allowCustom: entry.allowCustom !== false,
    answer: entry.answeredWith,
    closedReason: entry.closedReason,
    at: entry.ts,
  };
}

/**
 * 还能不能点：已回答、已关闭都没有按钮。
 *
 * 幂等的第一道闸在**后端**（`BEGIN IMMEDIATE` + 表主键）；这里只是别把同一个请求发两遍。
 */
export function isDecisionOpen(decision: WorkDecisionView | undefined): boolean {
  if (!decision) return false;
  if (decision.answer) return false;
  if (decision.closedReason) return false;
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

/** 留痕那一行的正文：「你选择了「…」」/「你选择了「A」、「B」」/「你写了「…」」。 */
export function answerText(decision: WorkDecisionView): string {
  const answer = decision.answer;
  if (!answer) return '';
  if (answer.text) return `你写了「${answer.text}」`;
  if (Array.isArray(answer.optionIds) && answer.optionIds.length > 0) {
    const labels = answer.optionIds.map(
      (id) => decision.options.find((item) => item.id === id)?.label ?? id,
    );
    return `你选择了「${labels.join('」、「')}」`;
  }
  const option = decision.options.find((item) => item.id === answer.optionId);
  return `你选择了「${option?.label ?? answer.optionId ?? ''}」`;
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
