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
  options: Array<{ id: string; label: string; recommended?: boolean }>;
  allowCustom: boolean;
  answer?: { optionId?: string; text?: string; at: number };
  closedReason?: 'stopped' | 'failed' | 'timeout' | 'superseded';
  at: number;
}

/** 关闭原因的人话（交互稿 §3.3）。 */
export const CLOSED_TEXT: Record<NonNullable<WorkDecisionView['closedReason']>, string> = {
  stopped: '这项工作已停止',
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

/** 留痕那一行的正文：「你选择了「…」」/「你写了「…」」。 */
export function answerText(decision: WorkDecisionView): string {
  const answer = decision.answer;
  if (!answer) return '';
  if (answer.text) return `你写了「${answer.text}」`;
  const option = decision.options.find((item) => item.id === answer.optionId);
  return `你选择了「${option?.label ?? answer.optionId ?? ''}」`;
}
