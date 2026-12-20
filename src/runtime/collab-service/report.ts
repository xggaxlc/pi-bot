import type { WorkDecisionOption, WorkDecisionQuestion, WorkProgressKind } from '../../domain/types.js';
import { WORK_PROGRESS_KINDS } from '../../domain/types.js';

/**
 * `report_to_user` / 决定卡的契约（C1-d / D148）。放模块级是因为它同时是校验器和测试的入口：
 * 纯函数、不碰数据库、不碰时钟。
 */
export type ReportToUserCode =
  | 'written'
  | 'merged'
  | 'bad_args'
  | 'no_bot'
  | 'no_work'
  | 'no_parent'
  | 'dm_non_decision'
  | 'routine_decision'
  | 'bad_session';

export interface ReportToUserQuestionInput {
  id?: string;
  prompt: string;
  options: Array<{ id?: string; label: string; description?: string; recommended?: boolean }>;
  multiSelect?: boolean;
}

export interface ReportToUserInput {
  fromBotId: string;
  conversationId: string;
  text: string;
  kind?: WorkProgressKind;
  options?: Array<{ id?: string; label: string; description?: string; recommended?: boolean }>;
  multiSelect?: boolean;
  questions?: ReportToUserQuestionInput[];
}

export interface ReportToUserResult {
  ok: boolean;
  code: ReportToUserCode;
  message: string;
  /** 写成功时是那个 `app.work-progress` entry 的 id（决定卡的幂等键就是它）。 */
  progressId?: string;
  /** 主对话挂出决定卡时为 true，工具层据此设 `control.terminate` 直接结束本轮，免得模型再补一句。 */
  terminate?: boolean;
}

/** 进展限频窗口（D148）：`progress` / `plan_change` 共用一个桶，刚好 60 秒允许写。 */
export const PROGRESS_WINDOW_MS = 60_000;
/** 协调者工作会话通过 `report_to_user(kind:'decision')` 挂出的决定卡 workId 前缀（与自动暂停卡的 `swarm:` 隔离）。 */
export const SWARM_COORDINATOR_DECISION_WORK_PREFIX = 'swcoord:';
/** 同一对 Bot 连续调用 `send_message` 的统计时间窗（10 分钟无新传话则自动清零）。 */
export const BOT_MESSAGE_STREAK_WINDOW_MS = 10 * 60_000;
/** 同一对 Bot 在无真实用户新消息介入时允许连续传话的次数上限（例如 A→B→A→B 最多 4 次，第 5 次熔断拦截）。 */
export const BOT_MESSAGE_MAX_STREAK = 4;
const PROGRESS_TEXT_MAX = 500;
const DECISION_LABEL_MAX = 40;
const DECISION_DESC_MAX = 120;
const DECISION_OPTION_MAX = 4;
const DECISION_OPTION_MIN = 2;
const DECISION_QUESTION_MIN = 1;
const DECISION_QUESTION_MAX = 4;
const DECISION_OPTION_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** 平台自己加「其他…」，模型不能再写一个（否则会出现两个「其他」）。 */
const DECISION_OTHER_LABELS = new Set(['其他', '其他…', '其他...']);
const NO_BOT_MESSAGE = '无法确定当前 Bot。这次没有写出。';
const NO_PARENT_MESSAGE = '上一级会话已经不在了，进展没有写出。';
const NO_WORK_MESSAGE = '当前会话没有对应的工作，进展没有写出。';
const BAD_SESSION_MESSAGE = '这个会话不能向用户报进展。这次没有写出。';
const SWARM_COORDINATOR_DECISION_GONE_MESSAGE =
  '当前协调者工作会话所属的 Swarm 不存在或已失效，决定卡没有写出。';
const SWARM_COORDINATOR_DECISION_CLOSED_MESSAGE =
  '当前 Swarm 已结束或正在收口，不能再挂决定卡。决定卡没有写出。';
const DM_NON_DECISION_MESSAGE =
  '主对话里可以直接回复用户，不需要用 report_to_user 报进展或结果；只有需要单选、多选或分步提问让用户拍板时才传 kind: "decision"。这次没有写出。';
const ROUTINE_DECISION_MESSAGE = '定时任务里不能向用户要决定。把需要拍板的事写进 routine_complete 的 summary（notify: true），交给主对话。这次没有写出。';
const ROUTINE_REPORT_MESSAGE =
  '定时任务里不需要调用 report_to_user。把进展或要通知用户的结论写进 routine_complete 的 summary（notify: true）。这次没有写出。';

/** 字数按 Unicode 码点算（`Array.from`），不按 UTF-16：一个 emoji 不是两个字的配额。 */
export function codePoints(text: string): number {
  return Array.from(text).length;
}

function truncated(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join('') : text;
}

type CheckedReport =
  | {
      ok: true;
      kind: WorkProgressKind;
      text: string;
      /** 正文被截断过时为 true：写出的 entry 要带同一个标记，卡片据此挂「已截断」。 */
      truncated?: boolean;
      options?: WorkDecisionOption[];
      multiSelect?: boolean;
      questions?: WorkDecisionQuestion[];
      note?: string;
    }
  | { ok: false; message: string };

type CheckedOptions =
  | { ok: true; options: WorkDecisionOption[]; multiRecommended: boolean }
  | { ok: false; message: string };

function checkDecisionOptions(
  raw: ReadonlyArray<{ id?: string; label: string; description?: string; recommended?: boolean }>,
  questionIndex?: number,
): CheckedOptions {
  const scope = questionIndex === undefined ? '' : `第 ${questionIndex + 1} 个问题的`;
  if (raw.length < DECISION_OPTION_MIN || raw.length > DECISION_OPTION_MAX) {
    const target = questionIndex === undefined ? '决定卡' : `第 ${questionIndex + 1} 个问题`;
    return {
      ok: false,
      message: `${target}需要 ${DECISION_OPTION_MIN} 到 ${DECISION_OPTION_MAX} 个选项。这次没有写出。`,
    };
  }
  const options: WorkDecisionOption[] = [];
  const seen = new Set<string>();
  let recommendedSeen = false;
  for (const [index, option] of raw.entries()) {
    const label = typeof option?.label === 'string' ? option.label.trim() : '';
    const desc = typeof option?.description === 'string' ? option.description.trim() : '';
    const id = typeof option?.id === 'string' ? option.id.trim() : '';
    const bad =
      !option ||
      typeof option !== 'object' ||
      !label ||
      codePoints(label) > DECISION_LABEL_MAX ||
      (option.description !== undefined && (typeof option.description !== 'string' || codePoints(desc) > DECISION_DESC_MAX)) ||
      (option.recommended !== undefined && typeof option.recommended !== 'boolean') ||
      (id !== '' && !DECISION_OPTION_ID.test(id)) ||
      (id !== '' && seen.has(id));
    if (bad) return { ok: false, message: `${scope}第 ${index + 1} 个选项不合法。这次没有写出。` };
    if (DECISION_OTHER_LABELS.has(label)) {
      return { ok: false, message: '不要自己加「其他…」，平台会加。这次没有写出。' };
    }
    const optionId = id || `o${index + 1}`;
    if (seen.has(optionId)) return { ok: false, message: `${scope}第 ${index + 1} 个选项不合法。这次没有写出。` };
    seen.add(optionId);
    // 多个推荐只留第一个：不失败，其余当普通选项写下去。
    const recommended = option.recommended === true && !recommendedSeen;
    if (recommended) recommendedSeen = true;
    options.push({
      id: optionId,
      label: truncated(label, DECISION_LABEL_MAX),
      ...(desc ? { description: truncated(desc, DECISION_DESC_MAX) } : {}),
      ...(recommended ? { recommended: true as const } : {}),
    });
  }
  return {
    ok: true,
    options,
    multiRecommended: recommendedSeen && raw.filter((option) => option.recommended === true).length > 1,
  };
}

/**
 * Validate one `report_to_user` call. Order matters: empty text → bad kind → options on a non-decision → the
 * options/questions themselves. Every failure is a 「句干」+「这次没有写出。」, so the model always knows nothing was written.
 */
function checkReport(input: ReportToUserInput): CheckedReport {
  let text = (input.text ?? '').trim();
  if (!text) return { ok: false, message: 'text 不能为空。这次没有写出。' };
  const kind = (input.kind ?? 'progress') as WorkProgressKind;
  if (!WORK_PROGRESS_KINDS.includes(kind)) {
    return { ok: false, message: 'kind 只能是 progress、result、decision、blocked、plan_change。这次没有写出。' };
  }
  // `progress` / `plan_change` 是随手报的流水账：超了就截断写出去，绝不因为「长了一点」让一条进展消失。
  // `result` / `blocked` / 决定卡是里程碑，用户要读的就是那句话，截一半比不写更糟：仍旧拒绝，让模型自己精简。
  const origLen = codePoints(text);
  let truncatedFlag = false;
  if (origLen > PROGRESS_TEXT_MAX) {
    if (kind === 'progress' || kind === 'plan_change') {
      text = `${truncated(text, PROGRESS_TEXT_MAX - 1)}…`;
      truncatedFlag = true;
    } else {
      return {
        ok: false,
        message: `text 超出 ${PROGRESS_TEXT_MAX} 字上限（当前 ${origLen} 字），请精简至 ${PROGRESS_TEXT_MAX} 字以内（长背景先发在普通回复里）后重试。这次没有写出。`,
      };
    }
  }
  const raw = input.options ?? [];
  const hasQuestionsProp = input.questions !== undefined;
  if (kind !== 'decision') {
    if (raw.length > 0) return { ok: false, message: '只有 kind 为 decision 时才能带 options。这次没有写出。' };
    if (input.multiSelect !== undefined) return { ok: false, message: '只有 kind 为 decision 时才能带 multiSelect。这次没有写出。' };
    if (hasQuestionsProp) return { ok: false, message: '只有 kind 为 decision 时才能带 questions。这次没有写出。' };
    return {
      ok: true,
      kind,
      text,
      // 回执里说清「砍过」，模型才不会以为用户看到的是全文；写出的 entry 带 `truncated` 给卡片用。
      ...(truncatedFlag
        ? {
            truncated: true,
            note: `已写出进展（原长 ${origLen} 字，已自动截断至 ${PROGRESS_TEXT_MAX} 字上限，并在卡片上标了「已截断」；长背景请直接写在普通回复里）。`,
          }
        : {}),
    };
  }
  if (hasQuestionsProp) {
    if (!Array.isArray(input.questions)) {
      return { ok: false, message: 'questions 必须是数组。这次没有写出。' };
    }
    if (raw.length > 0 && input.questions.length > 0) {
      return { ok: false, message: 'options 与 questions 不能同时传。这次没有写出。' };
    }
    if (input.questions.length > 0) {
      if (input.multiSelect !== undefined) {
        return { ok: false, message: '传入 questions 时不能在顶层传 multiSelect，请写在对应问题上。这次没有写出。' };
      }
      if (input.questions.length > DECISION_QUESTION_MAX) {
        return {
          ok: false,
          message: `决定卡的 questions 需要 ${DECISION_QUESTION_MIN} 到 ${DECISION_QUESTION_MAX} 个问题。这次没有写出。`,
        };
      }
      const questions: WorkDecisionQuestion[] = [];
      const seenQuestions = new Set<string>();
      let multiRecommended = false;
      for (const [qIndex, rawQuestion] of input.questions.entries()) {
        if (!rawQuestion || typeof rawQuestion !== 'object') {
          return { ok: false, message: `第 ${qIndex + 1} 个问题不合法。这次没有写出。` };
        }
        const prompt = typeof rawQuestion.prompt === 'string' ? rawQuestion.prompt.trim() : '';
        if (!prompt || codePoints(prompt) > PROGRESS_TEXT_MAX) {
          return {
            ok: false,
            message: `第 ${qIndex + 1} 个问题的 prompt 不能为空且最长 ${PROGRESS_TEXT_MAX} 字。这次没有写出。`,
          };
        }
        const id = typeof rawQuestion.id === 'string' ? rawQuestion.id.trim() : '';
        if (id !== '' && !DECISION_OPTION_ID.test(id)) {
          return { ok: false, message: `第 ${qIndex + 1} 个问题的 id 不合法。这次没有写出。` };
        }
        const questionId = id || `q${qIndex + 1}`;
        if (seenQuestions.has(questionId)) {
          return { ok: false, message: `第 ${qIndex + 1} 个问题的 id 重复。这次没有写出。` };
        }
        seenQuestions.add(questionId);
        if (rawQuestion.multiSelect !== undefined && typeof rawQuestion.multiSelect !== 'boolean') {
          return { ok: false, message: `第 ${qIndex + 1} 个问题的 multiSelect 必须是布尔值。这次没有写出。` };
        }
        const checkedOptions = checkDecisionOptions(Array.isArray(rawQuestion.options) ? rawQuestion.options : [], qIndex);
        if (!checkedOptions.ok) return checkedOptions;
        if (checkedOptions.multiRecommended) multiRecommended = true;
        questions.push({
          id: questionId,
          prompt: truncated(prompt, PROGRESS_TEXT_MAX),
          options: checkedOptions.options,
          allowCustom: true,
          ...(rawQuestion.multiSelect === true ? { multiSelect: true } : {}),
        });
      }
      return {
        ok: true,
        kind,
        text,
        questions,
        note: multiRecommended ? '多个推荐只保留了第一项。' : undefined,
      };
    }
    if (raw.length === 0) {
      return {
        ok: false,
        message: `决定卡的 questions 需要 ${DECISION_QUESTION_MIN} 到 ${DECISION_QUESTION_MAX} 个问题。这次没有写出。`,
      };
    }
  }
  if (input.multiSelect !== undefined && typeof input.multiSelect !== 'boolean') {
    return { ok: false, message: 'multiSelect 必须是布尔值。这次没有写出。' };
  }
  const checkedOptions = checkDecisionOptions(raw);
  if (!checkedOptions.ok) return checkedOptions;
  return {
    ok: true,
    kind,
    text,
    options: checkedOptions.options,
    ...(input.multiSelect === true ? { multiSelect: true } : {}),
    note: checkedOptions.multiRecommended ? '多个推荐只保留了第一项。' : undefined,
  };
}

export {
  BAD_SESSION_MESSAGE,
  DM_NON_DECISION_MESSAGE,
  NO_BOT_MESSAGE,
  NO_PARENT_MESSAGE,
  NO_WORK_MESSAGE,
  ROUTINE_DECISION_MESSAGE,
  ROUTINE_REPORT_MESSAGE,
  SWARM_COORDINATOR_DECISION_CLOSED_MESSAGE,
  SWARM_COORDINATOR_DECISION_GONE_MESSAGE,
  checkReport,
};
