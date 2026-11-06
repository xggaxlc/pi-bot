import fs from 'node:fs';
import path from 'node:path';
import { defineExtension, section } from '@earendil-works/pi-durable';
import type { PromptSection } from '@earendil-works/pi-durable';
import { AppThread } from '../runtime/docs.js';
import type { PluginServices } from '../runtime/services.js';
import { botDir, botSkillsDir } from '../config.js';

/**
 * L0 instructions and the workspace rules file. These are human-written and injected whole: they
 * are short, they change rarely, and the agent must follow them literally.
 */
export function createIdentityPlugin(services: PluginServices) {
  const soul = section('soul', async (input, ctx) => {
    const thread = await input.read.snapshot(AppThread, input.conversationId, ctx);
    if (!thread?.botId) return undefined;
    const text = services.store.readSoul(thread.botId);
    return text.trim() || undefined;
  });

  const teamBrief = section('team-brief', async (input, ctx) => {
    const thread = await input.read.snapshot(AppThread, input.conversationId, ctx);
    if (!thread?.teamId) return undefined;
    const text = services.store.readTeamBrief(thread.teamId);
    return text.trim() || undefined;
  });

  const workspaceRules: PromptSection = section('workspace-rules', async (input) => {
    const root = input.agent.cwd;
    if (!root) return undefined;
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      const file = path.join(root, name);
      if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, 'utf-8').trim();
        if (text) return `（来自 ${name}）\n${text}`;
      }
    }
    return undefined;
  });

  const skillsIndex = section('skills', async (input, ctx) => {
    const thread = await input.read.snapshot(AppThread, input.conversationId, ctx);
    if (!thread?.botId) return undefined;
    const dir = botSkillsDir(thread.botId);
    if (!fs.existsSync(dir)) return undefined;
    const found: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(dir, entry.name, 'SKILL.md');
      if (!fs.existsSync(file)) continue;
      const head = fs.readFileSync(file, 'utf-8').split('\n').slice(0, 12).join(' ');
      const description = /description:\s*(.+)/.exec(head)?.[1]?.trim() ?? '';
      found.push(`- ${entry.name}: ${description || '（无描述）'}`);
    }
    if (found.length === 0) return undefined;
    return `可用技能（需要时用 read 打开 ${path.join(botDir(thread.botId), 'skills')}/<name>/SKILL.md）：\n${found.join('\n')}`;
  });

  return defineExtension({
    name: 'identity',
    sections: [soul, teamBrief, workspaceRules, skillsIndex],
  });
}
