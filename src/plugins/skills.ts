import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { AppThread } from '../runtime/docs.js';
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

  return defineExtension({ name: 'skills', tools: [skillList, skillRead] });
}
