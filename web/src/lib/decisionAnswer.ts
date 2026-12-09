/**
 * 决定卡的「回答」这一步（C1-d / D148；G-27 / G-28 的修）。
 *
 * 为什么单独一个模块：本仓库的渲染测试是 `react-dom/server` 静态渲染（不跑 effect、不处理点击），而这一步的
 * 三个约束全是时序问题 —— 同一 tick 连点两下只发一次、409 落到已回答并说清「你选的是哪个」、网络失败恢复可点。
 * 所以「取闸 → POST → 解释返回体 → 打补丁」写成纯函数（零 DOM、零 React），组件只管把结果画出来、测试直接驱动它。
 * 重入闸原先在 `ChatMessageList` 里是一个裸 `useRef<Set>`，测试只能断言旁边的纯函数 `shouldSubmitDecision`，
 * 把 ref 删掉测试照样全绿（G-28）—— 现在闸本身就在被测试驱动的这条路径上。
 *
 * 为什么不做「回答之后重拉 transcript」：回答只改 `work_decisions` 一行、不写 entry（D140：派生不入库），
 * 而服务端的 `entries` 事件只推**新增** entry，`snapshot`（刷新 / 切会话）才带上 `answeredWith`。所以重拉拿不到
 * 新东西（只会白打一枪），前端必须用 `POST` 的返回体自己打这个补丁。
 */
import type { ThreadEntry, WorkDecisionQuestionAnswer } from '../types';
import { answerText, getClosedText } from './workDecision';
import type { WorkDecisionView } from './workDecision';
import { t as translate } from './i18n';

/** 一次回答：单选、多选、自由输入，或多题 `answers`（后端会再校验一遍，见 D148 §4）。 */
export interface DecisionAnswerInput {
  optionId?: string;
  optionIds?: string[];
  text?: string;
  answers?: WorkDecisionQuestionAnswer[];
}

/**
 * `POST /api/work/:id/decisions/:progressId` 的结果形状。
 *
 * `status` 与 `body` 一起交出来，而不是「非 2xx 就抛」：409 的返回体里带着**已有的答案**（要显示成
 * 「已经回答过（你选了「…」）」并把卡片落到已回答），400 / 500 的 `error` 也要原样给用户看。
 */
export interface DecisionAnswerResponse {
  status: number;
  body: unknown;
}

/** 打到 entry 上的本地补丁：让卡片立刻变成留痕 / 关闭态（不写 entry、不重拉）。 */
export interface DecisionPatch {
  answer?: WorkDecisionView['answer'];
  closedReason?: WorkDecisionView['closedReason'];
}

/**
 * 一次点击的结局。
 *
 * - `answered`：200。`patch` 让这张卡立刻变成「✓ 你选择了…」。
 * - `conflict`：409。卡片落到**服务端已有的状态**（已回答 / 已关闭），`notice` 是卡片上那一行话。
 * - `failed`：400 / 404 / 500 / 网络失败。卡片保持可点（按钮恢复），`notice` 是原因。
 */
export type DecisionAnswerOutcome =
  | { kind: 'answered'; status: number; answer: NonNullable<WorkDecisionView['answer']>; patch: DecisionPatch }
  | { kind: 'conflict'; status: number; notice: string; patch?: DecisionPatch }
  | { kind: 'failed'; status: number; error: string; notice: string };

/**
 * 同一 tick 内的重入闸：`Set` 而不是 React state —— 同一个 tick 里的两次点击都读得到最新集合，state 会滞后。
 *
 * 包成对象是为了让测试直接驱动它（组件把一个实例放在 `useState` 的惰性初始化里，跨渲染不变）。
 * 真正的幂等在后端（`BEGIN IMMEDIATE` + 表主键）；这里只是别把同一个请求发两遍。
 */
export interface DecisionGate {
  has(progressId: string): boolean;
  /** 抢占：第一个返回 `true`，同一张卡已经有请求在飞时返回 `false`。 */
  begin(progressId: string): boolean;
  /** 释放。成功 / 409 / 失败都要放，否则这张卡再也点不动。 */
  end(progressId: string): void;
}

export function createDecisionGate(): DecisionGate {
  const inFlight = new Set<string>();
  return {
    has: (progressId) => inFlight.has(progressId),
    begin: (progressId) => {
      if (inFlight.has(progressId)) return false;
      inFlight.add(progressId);
      return true;
    },
    end: (progressId) => {
      inFlight.delete(progressId);
    },
  };
}

/**
 * 失败时卡片上那一行。
 *
 * 服务端 500 的文案本来就叫「没送出」，别拼成「没送出：没送出」；其它（网络失败、400、404）带上细节。
 */
function failureNotice(detail: string): string {
  const text = detail.trim();
  if (!text) return translate('ws.decision.notSent');
  return text.startsWith('没送出') ? text : translate('ws.decision.notSentReason', { reason: text });
}

/** 返回体的最小形状（服务端 D148 §4；`at` 用不上就不信它）。 */
interface DecisionAnswerBody {
  answer?: {
    optionId?: string;
    optionIds?: string[];
    text?: string;
    answers?: WorkDecisionQuestionAnswer[];
    at?: number;
  };
  closedReason?: WorkDecisionView['closedReason'];
  error?: string;
}

function normalizeQuestionAnswers(raw: unknown): WorkDecisionQuestionAnswer[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const normalized: WorkDecisionQuestionAnswer[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as { questionId?: unknown; optionId?: unknown; optionIds?: unknown; text?: unknown };
    const questionId = typeof row.questionId === 'string' ? row.questionId.trim() : '';
    if (!questionId) continue;
    const optionIds = Array.isArray(row.optionIds)
      ? row.optionIds.map((id) => String(id)).filter(Boolean)
      : undefined;
    const optionId = typeof row.optionId === 'string' && row.optionId ? row.optionId : undefined;
    const text = typeof row.text === 'string' && row.text ? row.text : undefined;
    normalized.push({
      questionId,
      ...(optionId ? { optionId } : {}),
      ...(optionIds && optionIds.length > 0 ? { optionIds } : {}),
      ...(text ? { text } : {}),
    });
  }
  return normalized.length > 0 ? normalized : undefined;
}

function answerOf(body: DecisionAnswerBody): NonNullable<WorkDecisionView['answer']> | undefined {
  const answer = body.answer;
  if (!answer || typeof answer.at !== 'number') return undefined;
  const optionIds = Array.isArray(answer.optionIds)
    ? answer.optionIds.map((id) => String(id)).filter(Boolean)
    : undefined;
  const answers = normalizeQuestionAnswers(answer.answers);
  return {
    ...(answer.optionId ? { optionId: String(answer.optionId) } : {}),
    ...(optionIds && optionIds.length > 0 ? { optionIds } : {}),
    ...(answer.text ? { text: String(answer.text) } : {}),
    ...(answers ? { answers } : {}),
    at: answer.at,
  };
}

/**
 * 返回体 → 卡片要落到哪一步（纯函数，什么都不改）。
 *
 * `decision` 只用来把 409 里的 `optionId` 翻成选项文案（「你选了「现在就发」」）；拿不到也能跑，只是文案退化成
 * id。前端从不拿它当判断依据 —— 状态以服务端返回体为准。
 */
export function answerOutcome(response: DecisionAnswerResponse, decision?: WorkDecisionView): DecisionAnswerOutcome {
  const status = Number(response.status) || 0;
  const body = (response.body ?? {}) as DecisionAnswerBody;
  const answer = answerOf(body);
  if (status === 200) {
    if (!answer) {
      const msg = translate('ws.decision.noAnswerInBody');
      return { kind: 'failed', status, error: msg, notice: failureNotice(msg) };
    }
    return { kind: 'answered', status, answer, patch: { answer } };
  }
  if (status === 409) {
    // 已经回答过：用它换来的答案把卡片落到已回答（用户选的哪一项要看得见，否则「明明点过却还是待办」）。
    if (answer) {
      const chosen = decision ? answerText({ ...decision, answer }) : '';
      return { kind: 'conflict', status, notice: chosen ? translate('ws.decision.alreadyAnsweredWith', { choice: chosen }) : translate('ws.decision.alreadyAnswered'), patch: { answer } };
    }
    const closedReason = body.closedReason;
    if (closedReason) {
      return {
        kind: 'conflict',
        status,
        notice: translate('ws.decision.alreadyClosedWith', { reason: getClosedText(closedReason) }),
        patch: { closedReason },
      };
    }
    return { kind: 'conflict', status, notice: translate('ws.decision.alreadyAnswered') };
  }
  const detail = typeof body.error === 'string' && body.error.trim() ? body.error : `HTTP ${status}`;
  return { kind: 'failed', status, error: detail, notice: failureNotice(detail) };
}

/**
 * `fetch` / `post` 抛出来的东西 → 失败结局。
 *
 * `TypeError` 就是连不上（断网、服务没起），不要给用户看 `Failed to fetch`。
 */
export function networkFailure(error: unknown): DecisionAnswerOutcome {
  const message = error instanceof TypeError ? translate('ws.decision.networkDown') : error instanceof Error ? error.message : String(error);
  return { kind: 'failed', status: 0, error: message, notice: failureNotice(message) };
}

export interface SubmitDecisionAnswerInput {
  progressId: string;
  /** 本地这张卡的视图（把 409 的 `optionId` 翻成文案用）。 */
  decision?: WorkDecisionView;
  answer: DecisionAnswerInput;
  /** 重入闸（同一个实例跨渲染复用）。 */
  gate: DecisionGate;
  /**
   * 发请求：返回 HTTP 状态码 + 返回体，**不要**在非 2xx 里抛（409 的已有答案在返回体里）。
   * 网络失败照常抛，这里会翻成 `failed`。
   */
  post: (answer: DecisionAnswerInput) => Promise<DecisionAnswerResponse>;
  /** 拿到闸、请求发出之前（画「正在送出…」）。被闸挡下时不调用。 */
  onStart?: () => void;
  /** 有结果了（200 / 409 / 失败都会调用；被闸挡下时不调用）。 */
  onOutcome?: (outcome: DecisionAnswerOutcome) => void;
}

/**
 * 一次点击的完整时序：抢闸 → `onStart` → POST → 解释返回体 → `onOutcome` → 放闸（`finally`）。
 *
 * 返回 `undefined` = 这次点击被闸挡下（同一张卡已有请求在飞），同一 tick 的第二次点击走这条。
 */
export async function submitDecisionAnswer(
  input: SubmitDecisionAnswerInput,
): Promise<DecisionAnswerOutcome | undefined> {
  const { progressId, gate } = input;
  if (!gate.begin(progressId)) return undefined;
  try {
    input.onStart?.();
    let outcome: DecisionAnswerOutcome;
    try {
      outcome = answerOutcome(await input.post(input.answer), input.decision);
    } catch (error) {
      outcome = networkFailure(error);
    }
    input.onOutcome?.(outcome);
    return outcome;
  } finally {
    gate.end(progressId);
  }
}

/**
 * 渲染前把本地补丁盖到 entries 上（G-27 的「立刻变留痕」）。
 *
 * 只动 `work-progress` + `decision` 的 entry，其它原样返回；没有补丁时连数组都不新建。服务端一旦真的带上
 * `answeredWith`（刷新 / 切会话后的 `snapshot`），补丁与它一致，盖不盖都一样。
 */
export function applyDecisionPatches(
  entries: ThreadEntry[],
  patches: Record<string, DecisionPatch>,
): ThreadEntry[] {
  if (Object.keys(patches).length === 0) return entries;
  return entries.map((entry) => {
    if (entry.role !== 'work-progress' || entry.progressKind !== 'decision') return entry;
    const patch = patches[entry.id];
    if (!patch) return entry;
    return {
      ...entry,
      ...(patch.answer ? { answeredWith: patch.answer } : {}),
      ...(patch.closedReason ? { closedReason: patch.closedReason } : {}),
    };
  });
}
