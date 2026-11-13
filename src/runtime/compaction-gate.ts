/**
 * 压缩的两件事：交给 harness 的那一份策略（`compactionSettings()`，`Harness.open` 的 `settings` 每次调用时读），
 * 与每个 Bot 的阈值闸（`allowThresholdCompaction()`，插件经 `PluginServices` 调）。
 *
 * 从 `platform.ts` 原样搬出（方法体一行不改，接收者从 `this.*` 换成 `this.deps.*`）。`Platform.allowThresholdCompaction`
 * 是同名转发。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord';
import type { Harness } from '@earendil-works/pi-durable';
import { loadCompactionSettings, reserveFromTrigger } from '../domain/compaction.js';
import { getSpec, triggerTokensForModel } from '../domain/settings.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import { createLogger } from '../log.js';
import { conversationIdOf } from './ids.js';
import { contextTokensOfEntries } from './live-view.js';
import type { ModelManager } from './models.js';

// 日志仍记在 `platform` 名下：搬家不改任何一行日志的来源。
const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

export interface CompactionGateDeps {
  readonly store: DomainStore;
  readonly models: ModelManager;
  /** `start()` 之后才有：取值函数。 */
  harness(): Harness;
  whoIs(conversationId: string): Promise<{ bot: BotConfig }>;
}

export class CompactionGate {
  constructor(private readonly deps: CompactionGateDeps) {}

  private compactionTriggerDefault(): number {
    const fallback = Number(getSpec('compaction.triggerTokens')?.default ?? 400_000);
    return Number.isFinite(fallback) && fallback > 0 ? fallback : 400_000;
  }

  /**
   * The harness' single compaction policy.
   *
   * `reserveTokens` is "how much room the context must leave", so the user-facing trigger ("compact once
   * this many tokens accumulate") is its complement: `reserve = window - trigger`. The base library keys
   * `modelOverrides` by the exact `"<provider>/<modelId>"` of the agent's model ref, so each model a bot names gets
   * its own entry, built from that model's own threshold (`triggerTokensForModel`: the per-model table, else
   * the global value — never a bot-level setting, since a bot's model can change). A model no bot names
   * falls back to the most conservative entry we know, or to the legacy reserve when nothing is known.
   */
  compactionSettings(): {
    enabled: boolean;
    reserveTokens: number;
    keepRecentTokens: number;
    backgroundTokens: number;
    modelOverrides: Record<string, { reserveTokens: number }>;
  } {
    const bots = this.deps.store.listBots();
    // One policy for the harness: the global block as stored. Per-model thresholds below turn the
    // user-facing `triggerTokens` into the reserve the base library wants; there is no bot level any more.
    const global = loadCompactionSettings();

    const perModel = new Map<string, { window: number; trigger: number }>();
    for (const bot of bots) {
      const ref = bot.model ?? this.deps.models.defaultModelRef();
      if (!ref) continue;
      const window = this.deps.models.contextWindow(ref);
      // Unknown window: no guess, the global fallback covers it.
      if (!window || window <= 0) continue;
      const key = `${ref.provider}/${ref.modelId}`;
      if (perModel.has(key)) continue; // already seen: the trigger belongs to the model, not the bot
      perModel.set(key, { window, trigger: triggerTokensForModel(key) });
    }

    const modelOverrides: Record<string, { reserveTokens: number }> = {};
    for (const [key, entry] of perModel) {
      modelOverrides[key] = { reserveTokens: reserveFromTrigger(entry.trigger, entry.window) };
    }

    const known = [...perModel.values()];
    const reserveTokens =
      known.length > 0
        ? reserveFromTrigger(
            Math.min(...known.map((entry) => entry.trigger)),
            Math.min(...known.map((entry) => entry.window)),
          )
        : global.reserveTokens;

    return { ...global, reserveTokens, modelOverrides };
  }

  /**
   * Gate a threshold compaction for this bot. Overflow and manual compaction do not come here:
   * a full window still has to compact, and a hand compact is explicit.
   * Unknown window or a failed read fails open, so a gate bug cannot trap a conversation.
   */
  async allowThresholdCompaction(conversationId: string): Promise<boolean> {
    try {
      const { bot } = await this.deps.whoIs(conversationId);
      const policy = loadCompactionSettings();
      if (!policy.enabled) return false;
      const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), ctx);
      if (!conversation) return true;
      const view = await conversation.context(ctx);
      const modelRef = bot.model ?? this.deps.models.defaultModelRef();
      const window = this.deps.models.contextWindow(modelRef);
      if (!window) return true;
      // The real number, not an estimate: the same provider-reported prompt tokens (input + cacheRead + cacheWrite)
      // the UI's context ring shows, read from the newest assistant entry. That includes the system prompt and the
      // tool schemas, which `JSON.stringify(messages).length / 4` never saw — the panel could show 414k against a
      // 400k trigger while this gate still believed it was below the line. Anything unreadable fails open.
      const tokens = contextTokensOfEntries(view.entries);
      if (tokens === undefined) return true;
      // Same line the harness used to decide: the current model's own threshold, capped at 90% of its window.
      const trigger = modelRef ? triggerTokensForModel(`${modelRef.provider}/${modelRef.modelId}`) : this.compactionTriggerDefault();
      const capped = Math.min(trigger, Math.floor(window * 0.9));
      if (tokens > capped) return true;
      // Below the line by `backgroundTokens`: let a background compaction start early.
      if (policy.backgroundTokens > 0 && tokens > capped - policy.backgroundTokens) return true;
      return false;
    } catch (error) {
      log.warn('compaction gate failed open', error);
      return true;
    }
  }
}
