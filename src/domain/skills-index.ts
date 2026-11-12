import fs from 'node:fs';
import { renderPrompt } from '../prompts/render.js';
import { skillIndexCache } from './skills-cache.js';
import { skillRoots } from './skills.js';
import type { Skill } from './skills.js';

/**
 * 技能索引的渲染与冻结（K-f / K-g，`docs/archive/refactor/10-spec-phase3.md` §3）。
 *
 * 这段文本**不再每轮扫盘**：`ThreadService` 在建会话 / reset / 压缩 / 设置变化 / 派活前把它渲染一次，写进
 * `app.skills.snapshot`；`skills` 段只读那份文档。渲染放在 domain 层，是因为写快照的地方（`runtime/threads.ts`）
 * 不是插件，而两边必须是同一份文本 —— 复制一份就一定会漂。
 *
 * `SkillIndexCache`（K-a）只服务「重画快照那一次」：冻结期间没有任何人调用它。
 */

/** 描述截断：索引里一行描述的上限（T-l 实测的那个「全描述」长度就由它决定）。 */
export const SKILL_INDEX_DESCRIPTION_LIMIT = 120;

/**
 * 非 hidden 技能超过这个数时，冻结文本只列名字（K-g）。30 来自 `docs/archive/refactor/04-skills.md` §3.2，
 * **写死在这里，不进 `settings.yaml`**：它是提示词形状的一部分，不是部署参数，也不该每台机器调出不同前缀。
 */
export const SKILL_INDEX_NAME_ONLY_ABOVE = 30;

/**
 * 索引里那句「提议保存技能」（K-d §4）。`skill_save` 的描述也用同一句，两处共用这个常量，避免说法漂移。
 * 一个技能都没有时不渲染整段，所以这句在没有技能的机器上不花字符。
 */
export const SKILL_SAVE_HINT = '完成了一个以后会重复的多步流程时，提议用 skill_save 保存，不要自动保存。';

const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

/**
 * `- name (source[, hidden]): description` — `skill_list` 的每一行，也是索引不超过 30 个时的行。
 * `hidden` 解释了「用户知道有这个技能、却不在提示词索引里」，所以保留在工具输出里。
 */
export function renderSkillLine(skill: Skill, limit?: number): string {
  const description = (limit ? clip(skill.description, limit) : skill.description) || '（无描述）';
  return `- ${skill.name} (${skill.source}${skill.hidden ? ', hidden' : ''}): ${description}`;
}

/** 超过 30 个时的行：只有名字和来源，描述靠 `skill_list(query)` 现取（K-g）。 */
export function renderSkillNameLine(skill: Skill): string {
  return `- ${skill.name} (${skill.source})`;
}

/**
 * 整段技能索引（含 `kernel/skills-index` 开头那句与保存提示）。技能为零返回空串 —— 空的段不渲染，
 * 一个没装技能的机器不该为这段花一个字符。
 *
 * `namesOnly` 由调用方按可见技能个数决定，不由这里算：写快照与 T-l 的字符预算必须量的是同一份文本。
 */
export function renderSkillIndexText(skills: readonly Skill[], namesOnly: boolean): string {
  if (skills.length === 0) return '';
  const lines = skills.map((skill) =>
    namesOnly ? renderSkillNameLine(skill) : renderSkillLine(skill, SKILL_INDEX_DESCRIPTION_LIMIT),
  );
  return [renderPrompt('kernel/skills-index'), SKILL_SAVE_HINT, ...lines].join('\n');
}

/** 一份渲染结果：要么是要冻进快照的文本，要么是「读失败，保留上一份」的理由。 */
export type SkillIndexRender =
  | { ok: true; index: { text: string; count: number; namesOnly: boolean } }
  | { ok: false; reason: string };

/**
 * 读磁盘、决定用哪种形状、渲染成一段文本。**这是唯一的重画入口**：写完快照之后，索引段不再碰文件系统。
 */
export function renderSkillIndex(botId: string): SkillIndexRender {
  const unreadable = unreadableSkillRoot(botId);
  if (unreadable) return { ok: false, reason: unreadable };

  let skills: Skill[];
  try {
    skills = skillIndexCache.indexFor(botId);
  } catch (error) {
    return { ok: false, reason: `扫描技能目录失败：${error instanceof Error ? error.message : String(error)}` };
  }

  // `hidden: true` 的技能不进提示词：模型不被引导去用它，但 `skill_list` / `skill_read` 仍然够得着（K-c）。
  const visible = skills.filter((skill) => !skill.hidden);
  const namesOnly = visible.length > SKILL_INDEX_NAME_ONLY_ABOVE;
  return {
    ok: true,
    index: { text: renderSkillIndexText(visible, namesOnly), count: visible.length, namesOnly },
  };
}

/**
 * 技能根目录**在但列不出来**（`EACCES`、`ENOTDIR`、符号链接成环）和「没有技能」是两件事：前者必须沿用上一份
 * 快照，写成空段会让模型以为技能被卸掉了（K-f）。`ENOENT` 是正常情况 —— 多数 Bot 根本没有 `skills/` 目录。
 *
 * 只多做一次 `readdir`（每个根一次），而且只在重画快照那一次发生；`skillsInRoot` 把读不了的根当成空数组，
 * 没有这个探针就分不出上面两种情形。
 */
function unreadableSkillRoot(botId: string): string | undefined {
  for (const root of skillRoots({ botId })) {
    try {
      fs.readdirSync(root.dir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') continue;
      return `技能目录 ${root.dir} 读不了（${code ?? String(error)}）`;
    }
  }
  return undefined;
}
