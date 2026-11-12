import type { ModelRef } from '../domain/types.js';

/**
 * G-8 备用模型（R-14 段 2）：**主模型算不算「宕了」**，以及那个只在进程里的标记。
 *
 * 判据只有一段文字：一次失败的模型调用会被底座结算成 `pi.live.runFailure = { reason: 'model_error', detail }`
 * （pi-durable `harness/generation.js` 的 `endFailedRun`），`detail` 就是 provider 的原话
 * （`message.errorMessage`）。手里没有 HTTP 状态码、也没有错误类型 —— pi-ai 已经把各家厂商的报错摊平成一
 * 句话，`isRetryableAssistantError` 也只看这段文字，这里看同一段。
 *
 * 两类的区别就是「备用模型能不能救」：
 * - **服务不可用**（5xx / 429 限流 / 过载 / 超时 / 连接断开）：换一台机器（或同一台机器上的另一个模型）
 *   就有救 → 可切。
 * - **额度与鉴权**（`insufficient_quota` / `billing` / 401 / 402 / 403 / 余额不足）与**上下文溢出**：
 *   换模型还是那把钥匙、那个窗口 → 不可切，**连标记都不置**：置了等于让后面的新会话白白生在备用模型上，
 *   而备用模型会用同一句错误再失败一次。
 *
 * 顺序是判据的一部分：**额度与鉴权先判**。它们常以 429 + 限流文案出现，文本里同样有 `429` / `rate limit`；
 * 先看状态码就会把「钱包空了」当成「服务挂了」。
 */

/** 备用模型救不了的：额度、鉴权、窗口溢出，以及用户自己按的停止。 */
const NOT_HELPED: readonly RegExp[] = [
  // 额度 / 计费（与 pi-ai `isRetryableAssistantError` 的非重试名单同一批词）
  /insufficient[ _-]?quota/i,
  /quota exceeded/i,
  /exceeded your current quota/i,
  /out of budget/i,
  /\bbilling\b/i,
  /insufficient[ _-]?(?:balance|credit|funds)/i,
  /余额不足/,
  /欠费/,
  // Zhipu / Z.ai 的套餐上限，HTTP 429 送出来（pi-ai 也当非重试）
  /"code"\s*:\s*"?1308(?![0-9])/,
  // 鉴权
  /(?<![a-z0-9])(?:401|402|403)(?![a-z0-9])/,
  /unauthorized/i,
  /invalid[ _-]?api[ _-]?key/i,
  /incorrect api key/i,
  /authentication/i,
  /\bpermission denied\b/i,
  /\bforbidden\b/i,
  // 窗口溢出：换模型不会让这段上下文变短
  /context[ _-]?(?:length|window)?[ _-]?exceeded/i,
  /maximum context length/i,
  /context overflow/i,
  /prompt is too long/i,
  // 用户自己按的停止
  /\baborted\b/i,
];

/** 服务不可用类：换备用模型有意义。状态码的边界照抄 pi-ai（不能落在长单词 / 长数字里）。 */
const HELPFUL: readonly RegExp[] = [
  /(?<![a-z0-9])(?:429|500|502|503|504|520|524)(?![a-z0-9])/,
  /overloaded/i,
  /server[ _-]?busy/i,
  /high demand/i,
  /at capacity/i,
  /rate[ _-]?limit/i,
  /too many requests/i,
  /service\.?(?:is\.?)?(?:temporarily\.?)?unavailable/i,
  /bad gateway/i,
  /gateway[ _-]?time[ _-]?out/i,
  /server[ _-]?error/i,
  /internal[ _-]?error/i,
  /provider[ _-]?returned[ _-]?(?:an[ _-]?)?error/i,
  /upstream/i,
  /timed?[ _-]?out/i,
  /\btimeout\b/i,
  // 传输层：连接被拒 / 被重置 / 断开、DNS、socket
  /ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENETUNREACH|ENETDOWN|ENOTFOUND|EAI_AGAIN/,
  /fetch failed/i,
  /socket hang up/i,
  /connection[ _-]?(?:refused|reset|lost|error|closed)/i,
  /other side closed/i,
  /\bterminated\b/i,
  /\bnetwork\b/i,
  /服务不可用/,
  /超时/,
  /限流/,
  /繁忙/,
];

/** 一次失败属于哪一类。空文本 = 说不出原因的 `model_error`，不换。 */
export type ModelFailureClass = 'switchable' | 'quota' | 'other';

export function classifyModelFailure(detail: string | undefined): ModelFailureClass {
  const text = (detail ?? '').trim();
  if (!text) return 'other';
  if (NOT_HELPED.some((pattern) => pattern.test(text))) return 'quota';
  if (HELPFUL.some((pattern) => pattern.test(text))) return 'switchable';
  return 'other';
}

/** 标记的存活时间（规格 §3：10 分钟或主模型下一次成功后清除）。 */
export const FALLBACK_MARK_TTL_MS = 10 * 60_000;

/**
 * 时间线里那句话：告诉用户这个会话为什么换了模型。
 *
 * 不贴 provider 原文 —— 原文已经在失败的那轮里（`failureCopy()` 的「模型服务出错：…」），这里只回答
 * 「那我接下来用的是哪个模型」。
 */
export function fallbackNoteText(ref: ModelRef): string {
  return `主模型不可用，这个会话用 ${ref.provider}/${ref.modelId}。`;
}

/**
 * 进程内「主模型宕了」的标记，**按 Bot 一份**（别的 Bot 没坏，不能被一个全局开关连坐）。
 *
 * 只活在内存里：重启即没，不进 `bot.db`、不进 `bot.yaml`。用途只有一个 —— 让**还没有助手消息的会话**
 * （新建的工单 / 定时 worker / 没聊起来的 DM）生在备用模型上。已经有助手消息的会话永远不换（规格 §3）。
 */
export class FallbackMarks {
  private readonly marks = new Map<string, number>();

  constructor(private readonly ttlMs = FALLBACK_MARK_TTL_MS) {}

  mark(botId: string, now = Date.now()): void {
    this.marks.set(botId, now);
  }

  /** 标记还在有效期内？过期的顺手丢掉，免得内存里攒下一堆过期键。 */
  active(botId: string, now = Date.now()): boolean {
    const at = this.marks.get(botId);
    if (at === undefined) return false;
    if (now - at >= this.ttlMs) {
      this.marks.delete(botId);
      return false;
    }
    return true;
  }

  clear(botId: string): void {
    this.marks.delete(botId);
  }
}
