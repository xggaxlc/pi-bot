import type { AcpAgentStatus, SkillCatalog, SkillEntry } from '../types';
import type { ResolvedExtensionCommand } from './extensionCommands';
import { t } from './i18n';

export interface SlashActionSpec {
  command: string;
  label: string;
  description: string;
}

export type SlashMenuItem<A extends SlashActionSpec = SlashActionSpec> =
  | {
      kind: 'action';
      key: string;
      command: string;
      label: string;
      description: string;
      action: A;
    }
  | {
      kind: 'ext-command';
      key: string;
      command: string;
      label: string;
      description: string;
      extName: string;
      extCommand: ResolvedExtensionCommand;
    }
  | {
      kind: 'acp-agent';
      key: string;
      command: string;
      label: string;
      description: string;
      needsAuth: boolean;
      agent: AcpAgentStatus;
    }
  | {
      kind: 'skill-prefix';
      key: string;
      command: string;
      label: string;
      description: string;
    }
  | {
      kind: 'skill';
      key: string;
      command: string;
      skill: SkillEntry;
    };

/**
 * 从 `GET /api/skills/:botId` 载荷提取当前 Bot 实际生效的技能列表：
 * 私有技能优先，过滤掉被高优先级同名覆盖的共享项，并按名称去重。
 */
export function activeSkillsFromCatalog(catalog: SkillCatalog | null | undefined): SkillEntry[] {
  if (!catalog) return [];
  const seen = new Set<string>();
  const out: SkillEntry[] = [];
  for (const skill of catalog.private) {
    if (seen.has(skill.name)) continue;
    seen.add(skill.name);
    out.push(skill);
  }
  for (const skill of catalog.shared) {
    if (skill.overriddenBy || seen.has(skill.name)) continue;
    seen.add(skill.name);
    out.push(skill);
  }
  return out;
}

/**
 * 判断输入文本是否处于斜杠命令查询态；出现换行、空格或第二个 `/` 时退出命令补全。
 * 传入 `cursor` 时只检查光标之前的片段，支持先输入正文再把光标移到开头补输 `/`。
 */
export function extractSlashQuery(text: string, cursor?: number): string | null {
  const candidate =
    typeof cursor === 'number'
      ? text.slice(0, Math.max(0, Math.min(cursor, text.length)))
      : text;
  if (!candidate.startsWith('/') || candidate.includes('\n') || candidate.includes(' ')) return null;
  if (candidate.indexOf('/', 1) !== -1) return null;
  return candidate.toLowerCase();
}

/**
 * 将斜杠命令前缀替换光标前的查询片段 `[0, cursor)`，保留光标后已有正文。
 */
export function applySlashInsert(params: {
  text: string;
  cursor?: number;
  insert: string;
  trailingSpace?: boolean;
}): { text: string; cursor: number } {
  const { text, insert, trailingSpace = false } = params;
  const end =
    typeof params.cursor === 'number'
      ? Math.max(0, Math.min(params.cursor, text.length))
      : text.length;
  const suffix = text.slice(end);
  const needsSpace =
    trailingSpace &&
    (suffix.length === 0 || (suffix[0] !== ' ' && suffix[0] !== '\n'));
  const head = needsSpace ? `${insert} ` : insert;
  const nextCursor =
    trailingSpace && suffix.length > 0 && suffix[0] === ' '
      ? head.length + 1
      : head.length;
  return { text: `${head}${suffix}`, cursor: nextCursor };
}

/**
 * 在菜单里按 Enter 直接提交某条指令时，保留光标后已有的正文参数。
 */
export function composeSlashSubmit(params: {
  text: string;
  cursor?: number;
  command: string;
}): string {
  const { text, command } = params;
  const end =
    typeof params.cursor === 'number'
      ? Math.max(0, Math.min(params.cursor, text.length))
      : text.length;
  const remaining = text.slice(end).trimStart();
  return remaining ? `${command} ${remaining}` : command;
}

/**
 * 是否在输入 `/skill` 或 `/skill:...`（含 `/sk` 前缀）查询技能。
 */
export function isSkillSlashQuery(query: string | null): boolean {
  if (query === null) return false;
  return (
    query.startsWith('/skill:') ||
    query.startsWith('/skills:') ||
    query === '/skill' ||
    query === '/skills' ||
    (query.length >= 3 && '/skill:'.startsWith(query))
  );
}

function makePrefixItem(count: number, loading?: boolean): SlashMenuItem<never> {
  return {
    kind: 'skill-prefix',
    key: 'skill-prefix',
    command: '/skill:',
    label: t('chat.slash.skillLabel'),
    description: loading && count === 0 ? t('chat.slash.loadingSkills') : t('chat.slash.skillPrefixDesc', { count }),
  };
}

function makeSkillItem<A extends SlashActionSpec>(skill: SkillEntry): SlashMenuItem<A> {
  return {
    kind: 'skill',
    key: `skill:${skill.name}`,
    command: `/skill:${skill.name}`,
    skill,
  };
}

function makeExtCommandItem<A extends SlashActionSpec>(extCommand: ResolvedExtensionCommand): SlashMenuItem<A> {
  return {
    kind: 'ext-command',
    key: `ext-cmd:${extCommand.key}`,
    command: extCommand.slashCommand,
    label: extCommand.title,
    description: extCommand.description || t('chat.slash.extCommandDesc', { name: extCommand.extName }),
    extName: extCommand.extName,
    extCommand,
  };
}

function makeAcpAgentItem<A extends SlashActionSpec>(
  agent: AcpAgentStatus,
  reservedCommands: ReadonlySet<string>,
): Extract<SlashMenuItem<A>, { kind: 'acp-agent' }> {
  const bareCommand = `/${agent.id}`;
  const command = reservedCommands.has(bareCommand.toLowerCase()) ? `/acp:${agent.id}` : bareCommand;
  return {
    kind: 'acp-agent',
    key: `acp:${agent.id}`,
    command,
    label: agent.name,
    description: agent.description || t('chat.slash.acpDesc', { name: agent.name }),
    needsAuth: Boolean(agent.needsAuth),
    agent,
  };
}

function rankSkillMatches(skills: readonly SkillEntry[], needle: string, includeDescription: boolean): SkillEntry[] {
  if (!needle) return [...skills];
  const prefix: SkillEntry[] = [];
  const nameHit: SkillEntry[] = [];
  const descHit: SkillEntry[] = [];
  for (const skill of skills) {
    const lowerName = skill.name.toLowerCase();
    if (lowerName.startsWith(needle)) {
      prefix.push(skill);
    } else if (lowerName.includes(needle)) {
      nameHit.push(skill);
    } else if (includeDescription && skill.description.toLowerCase().includes(needle)) {
      descHit.push(skill);
    }
  }
  return [...prefix, ...nameHit, ...descHit];
}

export function filterSlashMenuItems<A extends SlashActionSpec>(params: {
  query: string | null;
  actions: readonly A[];
  skills: readonly SkillEntry[];
  skillsLoading?: boolean;
  extensionCommands?: readonly ResolvedExtensionCommand[];
  acpAgents?: readonly AcpAgentStatus[];
}): SlashMenuItem<A>[] {
  const { query, actions, skills, skillsLoading = false, extensionCommands = [], acpAgents = [] } = params;
  if (query === null) return [];

  const reservedCommands = new Set(actions.map((action) => action.command.toLowerCase()));
  const enabledAcpItems = acpAgents
    .filter((agent) => agent.enabled !== false)
    .map((agent) => makeAcpAgentItem<A>(agent, reservedCommands));

  const toActionItem = (action: A): SlashMenuItem<A> => ({
    kind: 'action',
    key: action.command,
    command: action.command,
    label: action.label,
    description: action.description,
    action,
  });

  if (query === '/') {
    const out: SlashMenuItem<A>[] = [
      ...actions.map(toActionItem),
      ...enabledAcpItems,
      ...extensionCommands.map((cmd) => makeExtCommandItem<A>(cmd)),
    ];
    if (skills.length > 0 || skillsLoading) {
      out.push(makePrefixItem(skills.length, skillsLoading));
    }
    return out;
  }

  if (isSkillSlashQuery(query)) {
    if (
      query === '/skills' ||
      (query.length <= '/skill:'.length && '/skill:'.startsWith(query))
    ) {
      const skillItems = skills.map((skill) => makeSkillItem<A>(skill));
      if (query.endsWith(':')) {
        return skillItems;
      }
      const q = query.slice(1);
      const matchingExt = extensionCommands
        .filter(
          (cmd) =>
            cmd.slashCommand.toLowerCase().startsWith(query) ||
            cmd.name.toLowerCase().includes(q) ||
            cmd.title.toLowerCase().includes(q) ||
            cmd.extName.toLowerCase().includes(q),
        )
        .map((cmd) => makeExtCommandItem<A>(cmd));
      return matchingExt.length > 0 ? [...matchingExt, ...skillItems] : skillItems;
    }
    const sub = query.startsWith('/skill:')
      ? query.slice('/skill:'.length)
      : query.slice('/skills:'.length);
    return rankSkillMatches(skills, sub, true).map((skill) => makeSkillItem<A>(skill));
  }

  const q = query.slice(1);
  const out: SlashMenuItem<A>[] = actions
    .filter((action) => action.command.startsWith(query) || action.label.toLowerCase().includes(q))
    .map(toActionItem);

  for (const item of enabledAcpItems) {
    const acpPrefixMatch =
      q.startsWith('acp:') &&
      (() => {
        const rest = q.slice(4);
        return (
          !rest ||
          item.agent.id.toLowerCase().includes(rest) ||
          item.label.toLowerCase().includes(rest)
        );
      })();
    if (
      item.command.toLowerCase().startsWith(query) ||
      item.agent.id.toLowerCase().includes(q) ||
      item.label.toLowerCase().includes(q) ||
      'acp'.startsWith(q) ||
      acpPrefixMatch
    ) {
      out.push(item);
    }
  }

  for (const cmd of extensionCommands) {
    if (
      cmd.slashCommand.toLowerCase().startsWith(query) ||
      cmd.name.toLowerCase().includes(q) ||
      cmd.title.toLowerCase().includes(q) ||
      cmd.extName.toLowerCase().includes(q)
    ) {
      out.push(makeExtCommandItem<A>(cmd));
    }
  }

  if ((skills.length > 0 || skillsLoading) && '/skill:'.startsWith(query)) {
    out.push(makePrefixItem(skills.length, skillsLoading));
  }

  // 直接输入 `/<技能名片段>`（例如 `/code-review`）且未命中内建/扩展命令时，按技能名补全 `/skill:<name>`
  if (out.length === 0 && q.length >= 2) {
    return rankSkillMatches(skills, q, false).map((skill) => makeSkillItem<A>(skill));
  }

  return out;
}

export function skillSourceLabel(source: SkillEntry['source']): string {
  switch (source) {
    case 'bot':
      return t('chat.slash.sourceBot');
    case 'shared':
      return t('chat.slash.sourceShared');
    case 'agents':
      return '~/.agents';
    case 'builtin':
      return t('chat.slash.sourceBuiltin');
  }
}
