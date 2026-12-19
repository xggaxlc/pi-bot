/** 把冻结的事实、扩展和工作目录收成 agent change 与 instructions。 */

import type { AgentChange, Extension } from '@earendil-works/pi-durable';
import type { BotConfig, ModelRef, ThinkingLevel } from '../../domain/types.js';
import {
  buildAgentChange,
  buildThreadInstructions,
  type PromptFacts,
  type ThreadInstructionContext,
} from '../thread-instructions.js';
import type { ThreadServiceInternal } from './internal.js';

/** The stored agent choices for one thread. */
export function agentChangeFor(
  this: ThreadServiceInternal,
  bot: BotConfig,
  thread: ThreadInstructionContext,
  facts: PromptFacts = this.liveFacts(bot),
  model: ModelRef | undefined = bot.model ?? this.defaultModel(),
  thinkingLevel?: ThinkingLevel,
  cwdOverride?: string,
): AgentChange {
    const extensions = this.extensionsForThread(bot, thread);
    // Resolve the working directory **once** and feed the same string to both the agent and its prompt (T-b, 08
    // §1.3): the cwd the tools run in and the "当前工作目录" line the model reads cannot disagree, because there is
    // only one lookup behind them. `workspace-rules` reads `input.agent.cwd`, so it follows the same value.
    const cwd = (cwdOverride && cwdOverride.trim()) || this.store.resolveCwd(bot);
    return buildAgentChange({
      bot,
      thread,
      extensions,
      cwd,
      facts,
      model,
      thinkingLevel,
      supportedThinkingLevels: this.supportedThinkingLevels,
      clampThinkingLevel: this.clampThinkingLevel,
    });
  }

/**
 * Prompt facts: who this bot is, who else exists, where it works, and what this thread is. Identity and
 * tone come from SOUL. Every bot is a peer of every other bot (see DECISIONS D21/D22).
 */
export function instructionsFor(
  this: ThreadServiceInternal,
  bot: BotConfig,
  thread: ThreadInstructionContext,
  extensions?: readonly Extension[],
  cwd?: string,
  facts: PromptFacts = this.liveFacts(bot),
): string {
    return buildThreadInstructions({
      bot,
      thread,
      extensions: extensions ?? this.extensionsForThread(bot, thread),
      cwd: cwd ?? this.store.resolveCwd(bot),
      facts,
    });
  }
