/** 把冻结的事实、扩展和工作目录收成 agent change 与 instructions。 */

import type { AgentChange, Extension } from '@earendil-works/pi-durable';
import type { BotConfig, ModelRef, ThinkingLevel } from '../../domain/types.js';
import {
  buildAgentChange,
  buildThreadInstructions,
  type PromptFacts,
  type ThreadInstructionContext,
} from '../thread-instructions.js';
import { extensionsForThread } from './extensions.js';
import type { ThreadServiceState } from './internal.js';

/** The stored agent choices for one thread. */
export function agentChangeFor(
  state: ThreadServiceState,
  bot: BotConfig,
  thread: ThreadInstructionContext,
  facts: PromptFacts = state.liveFacts(bot),
  model: ModelRef | undefined = bot.model ?? state.defaultModel(),
  thinkingLevel?: ThinkingLevel,
  cwdOverride?: string,
): AgentChange {
  const extensions = extensionsForThread(state, bot, thread);
  // Resolve the working directory **once** and feed the same string to both the agent and its prompt (T-b, 08
  // §1.3): the cwd the tools run in and the "当前工作目录" line the model reads cannot disagree, because there is
  // only one lookup behind them. `workspace-rules` reads `input.agent.cwd`, so it follows the same value.
  const cwd = (cwdOverride && cwdOverride.trim()) || state.store.resolveCwd(bot);
  return buildAgentChange({
    bot,
    thread,
    extensions,
    cwd,
    facts,
    model,
    thinkingLevel,
    supportedThinkingLevels: state.supportedThinkingLevels,
    clampThinkingLevel: state.clampThinkingLevel,
  });
}

/**
 * Prompt facts: who this bot is, who else exists, where it works, and what this thread is. Identity and
 * tone come from SOUL. Every bot is a peer of every other bot (see DECISIONS D21/D22).
 */
export function instructionsFor(
  state: ThreadServiceState,
  bot: BotConfig,
  thread: ThreadInstructionContext,
  extensions?: readonly Extension[],
  cwd?: string,
  facts: PromptFacts = state.liveFacts(bot),
): string {
  return buildThreadInstructions({
    bot,
    thread,
    extensions: extensions ?? extensionsForThread(state, bot, thread),
    cwd: cwd ?? state.store.resolveCwd(bot),
    facts,
  });
}
