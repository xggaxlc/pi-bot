import { defineExtension, defineTool, section, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { arr, bool, obj, opt, str } from '@earendil-works/pi-schema';
import { AppSkills, AppThread } from '../domain/docs.js';
import { SKILL_BODY_MAX_CHARS, SKILL_DESCRIPTION_MAX } from '../domain/skill-save.js';
import { SKILL_FILE_MAX_BYTES, SKILL_FILE_MAX_SEGMENTS } from '../domain/skills.js';
import type { SkillFileListing } from '../domain/skills.js';
import { SKILL_SAVE_HINT, renderSkillLine } from '../domain/skills-index.js';
import { SWARM_SKILL_PROMOTE_REFUSAL, isSwarmBackgroundSession } from '../runtime/session-kind.js';
import type { PluginServices } from '../runtime/services.js';
import { renderPrompt } from '../prompts/render.js';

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
    description: renderPrompt('tools/skill_read'),
    parameters: obj({
      name: str({ description: '技能目录名，来自技能索引。' }),
      file: opt(str({ description: '技能目录里的文件名；省略读 SKILL.md。' })),
    }),
    execute: async (rawArgs, api, ctx): Promise<ToolExecutionResult> => {
      const args = rawArgs as { name?: string; file?: string };
      const name = args.name ?? '';
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      const file = (args.file ?? '').trim();
      // `file` is a helper inside the skill directory; `SKILL.md` or nothing is the body path below.
      if (file && file !== 'SKILL.md') {
        const helper = services.readSkillFile(thread.botId, name, file);
        if (helper.ok === false) {
          return {
            output: [{ type: 'text' as const, text: skillFileError(name, helper) }],
            isError: true,
          };
        }
        return {
          output: [
            {
              type: 'text' as const,
              text: `# ${name} / ${helper.path}（${helper.bytes} 字节）\n\n${helper.text}`,
            },
          ],
          details: { name, file: helper.path, bytes: helper.bytes },
        };
      }
      const result = services.readSkill(thread.botId, name);
      // `=== false` narrows; `!result.ok` does not under this project's `strict: false`.
      if (result.ok === false) {
        const text =
          result.reason === 'invalid'
            ? `非法技能名「${result.name}」：只接受单个技能目录名，不能包含 / \\ .. 或绝对路径。`
            : `没有找到技能 ${result.name}（先 tool_search 技能列表）。`;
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
    deferred: true,
    // The old sentence was 64 characters; `query` 的参数 schema 占 25（`{"query":{"type":"string"}}`），所以这句话
    // 只能留 39 字，否则五个场景的长度预算都要上调 —— T-l 禁止为了这件事动别的项（`prompts/budget.json`）。
    description: renderPrompt('tools/skill_list'),
    parameters: obj({ query: opt(str({ description: '按名称或描述过滤，省略列全部。' })) }),
    execute: async (rawArgs, api, ctx): Promise<ToolExecutionResult> => {
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      const skills = services.listSkills(thread.botId);
      // No `query`: exactly what it always returned — every skill, hidden ones included, descriptions uncut. The
      // prompt index leaves `hidden` out; the tool is where a skill the user knows about stays reachable (K-c).
      const query = String((rawArgs as { query?: string } | undefined)?.query ?? '').trim();
      if (!query) {
        return {
          output: [
            {
              type: 'text' as const,
              text: skills.length > 0 ? skills.map((skill) => renderSkillLine(skill)).join('\n') : '(没有技能)',
            },
          ],
          details: { count: skills.length },
        };
      }
      // A plain case-insensitive substring match over the name and the description (K-g). Not a vector search, not
      // the helper-file listing: the point is to fetch the description an index of more than 100 skills left out.
      const needle = query.toLowerCase();
      const hits = skills.filter(
        (skill) =>
          skill.name.toLowerCase().includes(needle) || skill.description.toLowerCase().includes(needle),
      );
      return {
        output: [
          {
            type: 'text' as const,
            text: hits.length > 0 ? hits.map((skill) => renderSkillLine(skill)).join('\n') : `(没有匹配「${query}」的技能)`,
          },
        ],
        details: { count: hits.length, query },
      };
    },
  });

  /**
   * The one write path into the skills directory (K-d). It writes the bot's private root only: the shared
   * `~/.agents/skills` is the user's, and a save that lands there would edit somebody else's skill.
   */
  const skillSave = defineTool({
    name: 'skill_save',
    deferred: true,
    description: renderPrompt('tools/skill_save', { hint: SKILL_SAVE_HINT }),
    parameters: obj({
      name: str({ description: '技能目录名，单个名字，不含路径分隔符。' }),
      description: str({ description: `一句话说明什么时候用这个技能（折叠空白后最多 ${SKILL_DESCRIPTION_MAX} 字符）。` }),
      body: str({ description: `SKILL.md 的正文（markdown，最多 ${SKILL_BODY_MAX_CHARS} 字符）。` }),
      files: opt(
        arr(
          obj({
            path: str({ description: '相对技能目录的文件名。' }),
            content: str({ description: '这个文件的内容。' }),
          }),
          { description: '可带同目录附件：path 与 content。' },
        ),
      ),
      overwrite: opt(bool({ description: '同名技能已存在时是否覆盖，默认 false。' })),
    }),
    execute: async (rawArgs, api, ctx): Promise<ToolExecutionResult> => {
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
        // K-f: the prompt index is frozen, so a save is readable at once (`skill_read`) but does not enter the index
        // until the next freeze point. Saying so here is what K-d's contract referred to.
        '本会话现在就能 skill_read 它；提示词里的技能索引要等下一次重置（或压缩 / 改设置）才更新。',
      ].filter(Boolean);
      return {
        output: [{ type: 'text' as const, text: lines.join('\n') }],
        details: { name: result.name, dir: result.dir, written: result.written, created: result.created },
      };
    },
  });

  /**
   * `skill_promote` (K-e): copy one private skill into the instance-shared root `{data-dir}/skills`. Governed by
   * the normal `skill.promote` security policy (`ask` in `strict`/`standard`, `allow` in `open`; bot overrides,
   * `backgroundApproval`, and 「始终允许」 apply uniformly). When it resolves to `ask`, a read-only precheck refuses
   * calls that could only fail before raising a card; `execute` repeats every check before backing up and writing.
   * Deferred: found through `tool_search`, not in every request.
   */
  const skillPromote = defineTool({
    name: 'skill_promote',
    deferred: true,
    description: renderPrompt('tools/skill_promote'),
    parameters: obj({
      name: str({ description: '要提升的私有技能目录名，来自技能索引里 (bot) 的那些。' }),
      overwrite: opt(bool({ description: '实例共享里已有同名技能时是否覆盖（旧版先备份），默认 false。' })),
    }),
    execute: async (rawArgs, api, ctx): Promise<ToolExecutionResult> => {
      const args = rawArgs as { name?: string; overwrite?: boolean };
      const thread = await api.snapshot(AppThread, api.conversationId, ctx);
      if (thread?.kind === 'task' && isSwarmBackgroundSession(thread)) {
        return { output: [{ type: 'text' as const, text: SWARM_SKILL_PROMOTE_REFUSAL }], isError: true };
      }
      if (!thread?.botId) return { output: [{ type: 'text' as const, text: 'Error: 无法确定当前 Bot' }], isError: true };
      const result = services.promoteSkill({
        botId: thread.botId,
        conversationId: String(api.conversationId),
        name: args.name ?? '',
        overwrite: args.overwrite === true,
      });
      if (result.ok === false) {
        return { output: [{ type: 'text' as const, text: result.message }], isError: true };
      }
      const lines = [
        `已把技能 ${result.name} 复制到实例共享技能目录（${result.dir}），共 ${result.files.length} 个文件。`,
        `本 Bot 仍优先用私有副本（${result.source}，未改动），其他 Bot 用共享版。要让本 Bot 也跟随共享版，需要用户自己删除或改名私有目录。`,
      ];
      if (result.replaced && result.changes) {
        const { added, changed, removed, unchanged } = result.changes;
        const list = (label: string, paths: string[]) => (paths.length ? `${label} ${paths.join('、')}` : '');
        lines.push(
          `覆盖了原有的同名共享技能，旧版已备份到 ${result.backup}。改动：${
            [list('新增', added), list('修改', changed), list('删除', removed)].filter(Boolean).join('；') || '内容相同'
          }${unchanged ? `；未变 ${unchanged} 个` : ''}。`,
        );
      }
      if (result.shadowsAgents) lines.push('~/.agents/skills 里也有同名技能：实例共享版会盖住它，那份没动。');
      lines.push('其他 Bot 现在就能 skill_read 它；它们提示词里的技能索引要等各自下一次重置（或压缩 / 改设置）才更新。');
      return {
        output: [{ type: 'text' as const, text: lines.join('\n') }],
        details: {
          name: result.name,
          dir: result.dir,
          files: result.files,
          replaced: result.replaced,
          ...(result.backup ? { backup: result.backup } : {}),
        },
      };
    },
  });

  /**
   * The L4 index, read from this conversation's frozen snapshot (K-f). The text was rendered when the conversation
   * was created or last re-frozen (`domain/skills-index.ts`), and a skill added to the disk since then does **not**
   * appear here — `skill_list` does, which is the way to ask for the current list. It lives in this plugin (not in
   * `identity`) so the rendered prompt order is L0 instructions → memory → capability plugins → skill index last,
   * which is what memory_design.md §4.2 / architecture §5 prescribe.
   */
  const skillsIndex = section('skills', async (input, ctx) => {
    const doc = await input.read.snapshot(AppSkills, input.conversationId, ctx);
    // Empty covers both "no skills" and "never frozen": an empty section renders nothing, and the freeze points
    // (create / reset / compaction / settings change / before a dispatch) fill it in before the next run.
    return doc?.text.trim() ? doc.text : undefined;
  });

  return defineExtension({ name: 'skills', tools: [skillList, skillRead, skillSave, skillPromote], sections: [skillsIndex] });
}
