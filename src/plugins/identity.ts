import { defineExtension, section } from '@earendil-works/pi-durable';
import type { PromptSection } from '@earendil-works/pi-durable';
import { agentsPromptCache } from '../domain/agents-md.js';
import { AppThread } from '../domain/docs.js';
import { feishuGroupPrompt } from '../domain/feishu-prompt.js';
import type { PluginServices } from '../runtime/services.js';

/**
 * L0 instructions and the L3 workspace rules.
 *
 * `soul` is human-written and injected whole: it is short and the agent must follow it literally.
 *
 * `workspace-rules` is not: a repo's `AGENTS.md` is written for developers, so injecting it whole cost a
 * repo-hooked Bot about 7.2k tokens per request (T-k, 08-prompts §3.7). It now goes through
 * `domain/agents-md.ts`: 【必读】 sections in full, every other section as a heading line, the intro always,
 * `AGENTS.local.md` appended, all of it capped at `AGENTS_PROMPT_LIMIT` with a documented degradation ladder.
 * The file is cached by `mtime + size`, so a render costs neither a read nor a parse.
 */
export function createIdentityPlugin(services: PluginServices) {
  const soul = section('soul', async (input, ctx) => {
    const thread = await input.read.snapshot(AppThread, input.conversationId, ctx);
    if (!thread?.botId) return undefined;
    const text = services.store.readSoul(thread.botId);
    return text.trim() || undefined;
  });

  const workspaceRules: PromptSection = section('workspace-rules', async (input) => {
    const root = input.agent.cwd;
    if (!root) return undefined;
    return agentsPromptCache.promptFor(root)?.text;
  });

  /** Main conversation only, and only while a Feishu group is bound. */
  const feishuGroup = section('feishu-group', async (input, ctx) => {
    const thread = await input.read.snapshot(AppThread, input.conversationId, ctx);
    if (!thread?.botId || thread.kind !== 'dm') return undefined;
    return feishuGroupPrompt(services.db.db, thread.botId) || undefined;
  });

  return defineExtension({
    name: 'identity',
    sections: [soul, workspaceRules, feishuGroup],
  });
}
