import { defineExtension, defineTool, section } from '@earendil-works/pi-durable';
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema';
import { AppThread } from '../runtime/docs.js';
import { SKILL_FILE_MAX_BYTES, SKILL_FILE_MAX_SEGMENTS } from '../domain/skills.js';
import type { Skill, SkillFileListing } from '../domain/skills.js';
import type { PluginServices } from '../runtime/services.js';
import { renderPrompt } from '../prompts/render.js';

/** Prompt budget: the index lists ~80 skills on a normal machine, so a description gets one clipped line. */
const INDEX_DESCRIPTION_LIMIT = 120;

const clip = (text: string, limit?: number) => (limit && text.length > limit ? `${text.slice(0, limit)}…` : text);

/**
 * One sentence in the index and in `skill_save`'s own description (K-d §4). The prompt says "propose it", not
 * "do it": saving is a user decision, and the same line in both places keeps the two from drifting apart.
 * Zero visible skills still renders no section at all, so this costs nothing on a machine without skills.
 */
const SKILL_SAVE_HINT = '完成了一个以后会重复的多步流程时，提议用 skill_save 保存，不要自动保存。';

/**
 * `- name (source[, hidden]): description` — the source tells the user whether a skill is bot-private or
 * shared, and `hidden` explains why a skill the user knows about is missing from the prompt index.
 */
const renderSkill = (skill: Skill, limit?: number) =>
  `- ${skill.name} (${skill.source}${skill.hidden ? ', hidden' : ''}): ${clip(skill.description, limit) || '（无描述）'}`;

/**
 * The `## 同目录文件` block `skill_read` appends (K-b). It is a tool result, never part of the prompt index,
 * so it can be longer than one line — but a skill with a hundred fixtures still only shows the first 40.
 */
function renderSkillFiles(listing: SkillFileListing): string {
  if (listing.ok === false) {
    return `\n\n## 同目录文件\n（列不出来：${listing.reason === 'invalid' ? '技能名非法' : '技能目录不见了'}）`;
  }
  if (listing.total === 0) return '\n\n## 同目录文件\n（没有其它文件）';
  const lines = listing.files.map((file) => `- ${file.path} (${file.bytes} 字节)`);
  const left = listing.total - listing.files.length;
  if (left > 0) lines.push(`- 还有 ${left} 个未列出`);
  return `\n\n## 同目录文件\n${lines.join('\n')}`;
}

/** Why a `file` read failed — each reason gets its own sentence, nothing is silently retried as a body read. */
function skillFileError(name: string, result: { reason: 'invalid' | 'missing' | 'outside' | 'too-large'; path: string; bytes?: number }): string {
  switch (result.reason) {
    case 'invalid':
      return `非法文件路径「${result.path}」：只接受技能目录内的相对路径（不能含 .. / \\ 或空字节，最多 ${SKILL_FILE_MAX_SEGMENTS} 段）。`;
    case 'outside':
      return `文件「${result.path}」不在技能目录内（符号链接指向别处），拒绝读取。`;
    case 'too-large':
      return `文件 ${result.path} 有 ${result.bytes} 字节，超过 ${SKILL_FILE_MAX_BYTES / 1024}KB 上限：不截断返回，需要时用 bash 直接看。`;
    default:
      return `技能 ${name} 里没有文件 ${result.path}。`;
  }
}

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
    description:
      'Read a SKILL.md by name, followed by the files in its directory. Pass `file` to read one of those files instead. Names come from skill_list; a path is refused.',
    parameters: obj({ name: str(), file: opt(str()) }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as { name?: string; file?: string };
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      const file = (args.file ?? '').trim();
      // `file` is a helper inside the skill directory; `SKILL.md` or nothing is the body path below.
      if (file && file !== 'SKILL.md') {
        const helper = services.readSkillFile(thread.botId, args.name ?? '', file);
        if (helper.ok === false) {
          return {
            output: [{ type: 'text' as const, text: skillFileError(args.name ?? '', helper) }],
            isError: true,
          };
        }
        return {
          output: [
            {
              type: 'text' as const,
              text: `# ${args.name} / ${helper.path}（${helper.bytes} 字节）\n\n${helper.text}`,
            },
          ],
          details: { name: args.name, file: helper.path, bytes: helper.bytes },
        };
      }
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
        output: [
          {
            type: 'text' as const,
            text: `# ${result.skill.name}（${result.skill.source}）\n\n${result.text}${renderSkillFiles(
              services.listSkillFiles(thread.botId, result.skill.name),
            )}`,
          },
        ],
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
   * The one write path into the skills directory (K-d). It writes the bot's private root only: the shared
   * `~/.agents/skills` is the user's, and a save that lands there would edit somebody else's skill.
   */
  const skillSave = defineTool({
    name: 'skill_save',
    description: `保存一个技能到本 Bot 的私有技能目录，可带同目录文件。只写私有根，不动共享技能。${SKILL_SAVE_HINT}`,
    parameters: obj({
      name: str(),
      description: str(),
      body: str(),
      files: opt(arr(obj({ path: str(), content: str() }))),
      overwrite: opt(bool()),
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = rawArgs as {
        name?: string;
        description?: string;
        body?: string;
        files?: Array<{ path?: string; content?: string }>;
        overwrite?: boolean;
      };
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      const result = services.saveSkill({
        botId: thread.botId,
        conversationId: String(api.conversationId),
        name: args.name ?? '',
        description: args.description ?? '',
        body: args.body ?? '',
        files: (args.files ?? []).map((file) => ({
          path: String(file?.path ?? ''),
          content: String(file?.content ?? ''),
        })),
        overwrite: args.overwrite === true,
      });
      if (result.ok === false) {
        return { output: [{ type: 'text' as const, text: result.message }], isError: true };
      }
      const lines = [
        `${result.created ? '已新建' : '已覆盖'}技能 ${result.name}（${result.dir}），写入：${result.written.join('、')}。`,
        result.overridesShared ? '共享目录里有同名技能：本 Bot 的索引从现在起用私有这份，共享文件没动。' : '',
        '下一次渲染提示词时生效（索引按 SKILL.md 的 mtime 重扫）。',
      ].filter(Boolean);
      return {
        output: [{ type: 'text' as const, text: lines.join('\n') }],
        details: { name: result.name, dir: result.dir, written: result.written, created: result.created },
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
    return `${renderPrompt('kernel/skills-index')}\n${SKILL_SAVE_HINT}\n${skills
      .map((skill) => renderSkill(skill, INDEX_DESCRIPTION_LIMIT))
      .join('\n')}`;
  });

  return defineExtension({ name: 'skills', tools: [skillList, skillRead, skillSave], sections: [skillsIndex] });
}
