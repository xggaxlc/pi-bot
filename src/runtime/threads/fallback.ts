/** 主模型不可用时，还没聊起来的会话改走备用模型（G-8）。 */

import { LiveDoc } from '@earendil-works/pi-durable';
import type { Cursor } from '@earendil-works/pi-durable';
import type { BotConfig, ModelRef } from '../../domain/types.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { classifyModelFailure } from '../model-fallback.js';
import { MODEL_ERROR_REASON } from '../turn-limit.js';
import { log, ASSISTANT_SCAN_PAGES, ASSISTANT_SCAN_PAGE } from './shared.js';
import { sameModel, isSuccessfulAssistant } from './types.js';
import type { ThreadServiceInternal } from './internal.js';

/** 这个 Bot 的主模型现在算不算「宕了」（用例读它来断言「额度类不置标记」）。 */
export function fallbackActive(this: ThreadServiceInternal, botId: string): boolean {
    return this.fallbackMarks.active(botId);
  }

/**
 * `bot.fallbackModel` → 目录里的引用。没配、或配了但目录里没有 → `undefined`（= 不启用）。
 *
 * 解析不了不能当「切过去」：`configure` 会写进一个模型目录里不存在的模型，之后每一轮都报错，比不切更糟。
 */
export function fallbackRef(this: ThreadServiceInternal, bot: BotConfig): ModelRef | undefined {
    const raw = bot.fallbackModel?.trim();
    if (!raw) return undefined;
    const ref = this.resolveModel(raw);
    if (ref) return ref;
    const key = `${bot.id}\u0000${raw}`;
    if (!this.warnedFallback.has(key)) {
      this.warnedFallback.add(key);
      log.warn(`bot ${bot.id} 的备用模型「${raw}」不在模型目录里，按没配备用模型处理`);
    }
    return undefined;
  }

/**
 * 上一次 run 是怎么结束的（只有 `model_error` 才带得动判据）。
 *
 * `pi.live.runFailure` 会一直留到下一次 run 开始（底座的 `startRun` 才清它），所以 run 开始前读到的正是
 * 「上一轮为什么失败」——这就是「再试一次」要用的那个信号，不需要我们包一层自己的重试循环。
 */
export async function lastModelError(this: ThreadServiceInternal, conversationId: string): Promise<string | undefined> {
    const live = await this.harness.snapshot(LiveDoc, conversationIdOf(conversationId), this.background);
    const failure = live?.runFailure;
    if (!failure || failure.reason !== MODEL_ERROR_REASON) return undefined;
    return typeof failure.detail === 'string' ? failure.detail : '';
  }

/**
 * 这个会话「聊起来」过没有：有没有一条真正产出了内容的助手消息。
 *
 * 判据与界面一致（`live-view` 的 `isError`）：`stopReason === 'error'` 或带 `errorMessage` 的助手条目**不算**。
 * 一次失败也会往转录里写一条助手条目（底座先 `appendAssistant` 再标 `model_error`），把它算成「已有助手消息」
 * 会让备用模型永远切不上去 —— 而它恰恰就是我们要救的那种会话。
 *
 * 翻到上限还没找到，按「聊起来过」算：宁可这次不切，也不去动一个真在用的会话。
 */
export async function hasSuccessfulAssistant(this: ThreadServiceInternal, conversationId: string): Promise<boolean> {
    const conversation = await this.harness.conversation(conversationIdOf(conversationId), this.background);
    if (!conversation) return false;
    let cursor: Cursor | undefined;
    for (let page = 0; page < ASSISTANT_SCAN_PAGES; page += 1) {
      const chunk = await conversation.entries({ order: 'ascending' }, ASSISTANT_SCAN_PAGE, cursor, this.background);
      if (chunk.items.some(isSuccessfulAssistant)) return true;
      cursor = chunk.next;
      if (!cursor) return false;
    }
    return true;
  }

/**
 * 这个会话这一轮该用哪个模型（G-8）。`model: undefined` = 主模型（Bot 自己的 / 目录默认）。
 *
 * 三条判据，顺序就是这个顺序：
 * 1. 没配（或目录里解析不到）`fallbackModel` → 主模型，**一个额外读都不做**；
 * 2. 这个会话已经在备用模型上 → 还是备用（切过就留着，不换回主模型）；
 * 3. 主模型宕了（上一轮是可切的服务不可用类 `model_error`）**而且**这个会话还没有助手消息 → 备用，否则主模型。
 *
 * 「主模型宕了」这个标记只在这一处写：上一轮是**可切的**错误才置（额度 / 鉴权 / 窗口溢出不置）；仍绑在
 * 主模型上的会话正常跑完一轮且没有 `runFailure` 就清（主模型回来了，新会话该回到主模型上）。
 */
export async function modelChoiceFor(
  this: ThreadServiceInternal,
  bot: BotConfig,
  conversationId: string,
  storedModel: ModelRef | undefined,
): Promise<{ model: ModelRef | undefined; useFallback: boolean; switched: boolean }> {
    // A subscription connection is an explicit billing/auth choice. Never silently
    // switch its conversations to API-key/default credentials, even for network errors.
    const primary = bot.model ?? this.defaultModel();
    if (primary?.provider === 'openai-codex' || primary?.provider === 'chatgpt-subscription') {
      return { model: undefined, useFallback: false, switched: false };
    }
    const fallback = this.fallbackRef(bot);
    if (!fallback) return { model: undefined, useFallback: false, switched: false };
    if (sameModel(storedModel, fallback)) return { model: fallback, useFallback: true, switched: false };
    const detail = await this.lastModelError(conversationId);
    const switchable = detail !== undefined && classifyModelFailure(detail) === 'switchable';
    if (switchable) this.fallbackMarks.mark(bot.id);
    if (!this.fallbackMarks.active(bot.id)) return { model: undefined, useFallback: false, switched: false };
    if (!(await this.hasSuccessfulAssistant(conversationId))) {
      return { model: fallback, useFallback: true, switched: true };
    }
    // 已经聊起来了：不换。但它正常跑完一轮就说明主模型回来了。
    const onMain = storedModel === undefined || sameModel(storedModel, bot.model ?? this.defaultModel());
    if (detail === undefined && onMain) this.fallbackMarks.clear(bot.id);
    return { model: undefined, useFallback: false, switched: false };
  }
