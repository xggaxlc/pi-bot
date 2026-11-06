import fs from 'node:fs';
import path from 'node:path';
import { defineExtension, defineTool, section } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { AppThread } from '../runtime/docs.js';
import { botDir, botSkillsDir } from '../config.js';
import type { PluginServices } from '../runtime/services.js';

/**
 * Skills are indexed in the system prompt by `identity`; this tool loads the full text on demand,
 * which is the L4 layer: procedural memory the agent reads only when it needs it.
 */
export function createSkillsPlugin(services: PluginServices) {
  const skillRead = defineTool({
    name: 'skill_read',
    description: 'Read a SKILL.md by name from this bot\'s skills directory.',
    parameters: obj({ name: str() }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { name?: string };
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      const text = services.readSkill(thread.botId, args.name ?? '');
      if (!text) return { output: [{ type: 'text' as const, text: `没有找到技能 ${args.name}` }], isError: true };
      return { output: [{ type: 'text' as const, text }] };
    },
  });

  const skillList = defineTool({
    name: 'skill_list',
    description: 'List available skills for this bot.',
    parameters: obj({}),
    execute: async (_args, api, ctx) => {
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      const skills = services.listSkills(thread.botId);
      return {
        output: [
          {
            type: 'text' as const,
            text: skills.length > 0 ? skills.map((skill) => `- ${skill.name}: ${skill.description}`).join('\n') : '(没有技能)',
          },
        ],
      };
    },
  });

  /**
   * The L4 index: names and descriptions only, never the bodies. It lives in this plugin (not in
   * `identity`) so the rendered prompt order is L0 instructions → memory → capability plugins →
   * skill index last, which is what memory_design.md §4.2 / architecture §5 prescribe.
   */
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

  return defineExtension({ name: 'skills', tools: [skillList, skillRead], sections: [skillsIndex] });
}
