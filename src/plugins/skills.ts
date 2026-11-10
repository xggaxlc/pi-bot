import { defineExtension, defineTool, section } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { AppThread } from '../runtime/docs.js';
import type { Skill } from '../domain/skills.js';
import type { PluginServices } from '../runtime/services.js';

/** Prompt budget: the index lists ~80 skills on a normal machine, so a description gets one clipped line. */
const INDEX_DESCRIPTION_LIMIT = 120;

const clip = (text: string, limit?: number) => (limit && text.length > limit ? `${text.slice(0, limit)}…` : text);

/**
 * `- name (source[, hidden]): description` — the source tells the user whether a skill is bot-private or
 * shared, and `hidden` explains why a skill the user knows about is missing from the prompt index.
 */
const renderSkill = (skill: Skill, limit?: number) =>
  `- ${skill.name} (${skill.source}${skill.hidden ? ', hidden' : ''}): ${clip(skill.description, limit) || '（无描述）'}`;

/**
 * Skills are indexed in the system prompt by `identity`; this tool loads the full text on demand,
 * which is the L4 layer: procedural memory the agent reads only when it needs it.
 *
 * Both the tools and the index go through `services.listSkills` / `services.readSkill`, which resolve the
 * roots in `domain/skills.ts` — the two used to read the bot directory with two different regexes, which is
 * how a standard `description: >` block lost its text. The per-root scans are cached by mtime
 * (`domain/skills-cache.ts`, K-a), so rendering the index no longer reads every SKILL.md.
 */
export function createSkillsPlugin(services: PluginServices) {
  const skillRead = defineTool({
    name: 'skill_read',
    description: 'Read a SKILL.md by name. Names come from skill_list; a path is refused.',
    parameters: obj({ name: str() }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { name?: string };
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      const result = services.readSkill(thread.botId, args.name ?? '');
      // `=== false` narrows; `!result.ok` does not under this project's `strict: false`.
      if (result.ok === false) {
        const text =
          result.reason === 'invalid'
            ? `非法技能名「${result.name}」：只接受单个技能目录名，不能包含 / \\ .. 或绝对路径。`
            : `没有找到技能 ${result.name}（用 skill_list 查看可读的技能）。`;
        return { output: [{ type: 'text' as const, text }], isError: true };
      }
      return {
        output: [{ type: 'text' as const, text: `# ${result.skill.name}（${result.skill.source}）\n\n${result.text}` }],
        details: { name: result.skill.name, source: result.skill.source },
      };
    },
  });

  const skillList = defineTool({
    name: 'skill_list',
    description: 'List the skills this bot can use, with where each one came from.',
    parameters: obj({}),
    execute: async (_args, api, ctx) => {
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      const skills = services.listSkills(thread.botId);
      return {
        output: [
          {
            type: 'text' as const,
            text: skills.length > 0 ? skills.map((skill) => renderSkill(skill)).join('\n') : '(没有技能)',
          },
        ],
        details: { count: skills.length },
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
    // `hidden: true` skills stay out of the prompt: the model is not steered toward them, but `skill_list`
    // and `skill_read` still reach them.
    const skills = services.listSkills(thread.botId).filter((skill) => !skill.hidden);
    if (skills.length === 0) return undefined;
    return `可用技能（用 skill_read <name> 读取全文）：\n${skills
      .map((skill) => renderSkill(skill, INDEX_DESCRIPTION_LIMIT))
      .join('\n')}`;
  });

  return defineExtension({ name: 'skills', tools: [skillList, skillRead], sections: [skillsIndex] });
}
