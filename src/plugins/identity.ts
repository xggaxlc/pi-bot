import { defineExtension, section } from '@earendil-works/pi-durable';
import type { PromptSection } from '@earendil-works/pi-durable';
import { PATHS } from '../config.js';
import { agentsPromptCache } from '../domain/agents-md.js';
import { AppThread } from '../runtime/docs.js';
import type { PluginServices } from '../runtime/services.js';

/**
 * Bot instructions, instance defaults and project rules.
 *
 * `soul` is human-written and injected whole: it is short and the agent must follow it literally.
 *
 * `workspace-rules` is not: a repo's `AGENTS.md` is written for developers, so injecting it whole cost a
 * repo-hooked Bot about 7.2k tokens per request (T-k, `docs/archive/refactor/08-prompts.md` §3.7). It now goes through
 * `domain/agents-md.ts`: 【必读】 sections in full, every other section as a heading line, the intro always,
 * `AGENTS.local.md` appended, all of it capped at `AGENTS_PROMPT_LIMIT` with a documented degradation ladder.
 * `instance-rules` uses the same cache and folding rules with its own budget.
 */
export function createIdentityPlugin(services: PluginServices) {
  const soul = section('soul', async (input, ctx) => {
    const thread = await input.read.snapshot(AppThread, input.conversationId, ctx);
    if (!thread?.botId) return undefined;
    const text = services.store.readSoul(thread.botId);
    return text.trim() || undefined;
  });

  const instanceRules = section('instance-rules', async (input) =>
    agentsPromptCache.instancePromptFor(PATHS.data, input.agent.cwd),
  );

  const workspaceRules: PromptSection = section('workspace-rules', async (input) => {
    const root = input.agent.cwd;
    if (!root) return undefined;
    return agentsPromptCache.promptFor(root)?.text;
  });

  return defineExtension({
    name: 'identity',
    sections: [soul, instanceRules, workspaceRules],
  });
}
