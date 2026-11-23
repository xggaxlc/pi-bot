import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../log.js';
import { renderPrompt } from '../prompts/render.js';

/**
 * 工作目录规则（`workspace-rules` 段）的解析、渲染与缓存 —— T-k / P-g / C8-3，`docs/archive/refactor/08-prompts.md` §3.7。
 *
 * 以前 `plugins/identity.ts` 把 `AGENTS.md` **整份**塞进提示词：实测 14,757 字符 / 约 7.2k token，占挂仓库
 * Bot 的 system 的 67%，其中的目录、命令表、坑表对模型当轮多半没用。现在照抄 `AGENTS.md` 顶部的「阅读约定」：
 *
 *   1. 带 `【必读】` 的章节**全文**注入（章节范围 = 标题到下一个同级或更高级标题之前）；
 *   2. 其余章节**只注入标题**一行，编号原样保留；
 *   3. `#` 标题之后、第一个章节之前的**导语**始终全文注入；
 *   4. 存在 `AGENTS.local.md` 时整份追加，和上面共用 `AGENTS_PROMPT_LIMIT`。
 *
 * 超限一律**降级而不抛错**（完整顺序见 `renderWorkspacePrompt`）：先丢其余标题和 local，再按顺序截红线，
 * 末尾始终留一行「其余章节因超预算省略」。降级会 `log.warn` 一次，同一份文件不重复刷。
 */

const log = createLogger('agents-md');

/** 注入上限：主文件渲染结果 + `AGENTS.local.md`，含 `（来自 …）` 标签和空行分隔。 */
export const AGENTS_PROMPT_LIMIT = 8_000;

/** 实例规则有独立预算，不挤占工作目录的 8,000 字符。 */
export const INSTANCE_AGENTS_PROMPT_LIMIT = 2_000;

/** 章节标记：标题行里有它就算红线。 */
export const REQUIRED_MARK = '【必读】';

/** 主文件候选，顺序即优先级：`AGENTS.md` 优先，`CLAUDE.md` 是对老仓库的兼容。 */
const MAIN_FILES = ['AGENTS.md', 'CLAUDE.md'] as const;

/** 部署事实（机器、目录、端口、升级方式），不入库；模板 `AGENTS.local.example.md`。 */
export const LOCAL_FILE = 'AGENTS.local.md';

export interface AgentsSection {
  /** 原始标题行（`## 3. 文档地图`），编号原样保留。 */
  heading: string;
  /** 标题到下一个同级或更高级标题之间的正文，已 trim；可能为空。 */
  body: string;
  /** 标题里带 `【必读】`。 */
  required: boolean;
}

export interface ParsedAgents {
  /** 文档的 `#` 标题行；文档不以 `#` 开头时是空串。 */
  title: string;
  /** `#` 标题之后、第一个章节之前的导语。 */
  intro: string;
  /** 顶层章节，按文档顺序。更深一层的标题留在上一节的正文里。 */
  sections: AgentsSection[];
}

interface ScannedHeading {
  line: number;
  level: number;
  /** 标题行原文。 */
  raw: string;
  /** 去掉 `#` 和首尾空白的标题正文。 */
  text: string;
}

/**
 * 找出所有标题行，跳过 fenced code block 里的 `#`（`AGENTS.md` 的示例里常有 `# 注释`）：
 * 一个代码块就能把后面的章节切碎，红线章节会莫名其妙地提前结束。
 */
function scanHeadings(lines: readonly string[]): ScannedHeading[] {
  const headings: ScannedHeading[] = [];
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fence) fence = marker;
      else if (fence === marker) fence = undefined;
      continue;
    }
    if (fence) continue;
    const match = /^(#{1,6})\s+(\S.*)$/.exec(line);
    if (match) headings.push({ line: i, level: match[1].length, raw: line.trimEnd(), text: match[2].trim() });
  }
  return headings;
}

/** 按「阅读约定」把一份 AGENTS 风格的 Markdown 拆成 标题 / 导语 / 章节。纯函数，不碰磁盘。 */
export function parseAgentsDoc(text: string): ParsedAgents {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const headings = scanHeadings(lines);
  const first = headings[0];
  const titled = first !== undefined && first.level === 1;
  const title = titled ? first.raw : '';
  const rest = titled ? headings.slice(1) : headings;

  // 导语：`#` 标题之后（没有 `#` 标题时就是从文件开头）到第一个章节标题之前。
  const introStart = titled ? first.line + 1 : 0;
  const introEnd = rest.length > 0 ? rest[0].line : lines.length;
  const intro = lines.slice(introStart, introEnd).join('\n').trim();
  if (rest.length === 0) return { title, intro, sections: [] };

  // 顶层章节 = 最浅的那一级（正常是 `##`）；同一份文档里 `###` 之类只作为父章节的正文。
  const topLevel = Math.min(...rest.map((heading) => heading.level));
  const byLine = new Map(rest.map((heading) => [heading.line, heading]));
  const sections: AgentsSection[] = [];
  for (const heading of rest) {
    if (heading.level !== topLevel) continue;
    const body: string[] = [];
    for (let i = heading.line + 1; i < lines.length; i += 1) {
      const nested = byLine.get(i);
      if (nested && nested.level <= heading.level) break; // 同级或更高级：这一节到此为止
      body.push(lines[i]);
    }
    sections.push({
      heading: heading.raw,
      body: body.join('\n').trim(),
      required: heading.text.includes(REQUIRED_MARK),
    });
  }
  return { title, intro, sections };
}

export interface WorkspacePrompt {
  /** 直接塞进 `workspace-rules` 段的文本。 */
  text: string;
  /** 参与渲染的文件名，按注入顺序（主文件在前）。 */
  files: string[];
  /** 「导语 + 红线全文 + 其余标题」的字符数，不含 `（来自 …）` 标签 —— §3.7 验收用的就是这个口径。 */
  sectionsChars?: number;
  /** 未降级的完整渲染长度，降级日志里报它。 */
  fullChars: number;
  /** 注入文本总长，就是跟 `AGENTS_PROMPT_LIMIT` 比的数字。 */
  totalChars: number;
  /** none = 全量；no-extras = 丢了其余标题和 local；truncated = 连红线都截了。 */
  degraded: 'none' | 'no-extras' | 'truncated';
}

/** `（来自 AGENTS.md）` 前缀在 `prompts/kernel/workspace-preamble.md`（T-d §1.1 #3）：文件名是唯一变量。 */
const fileLabel = (name: string) => renderPrompt('kernel/workspace-preamble', { file: { name } });

/** `keepHeadings: false` = 只要导语 + 红线（降级第一级用的形态）。 */
function renderSections(parsed: ParsedAgents, keepHeadings: boolean): string {
  const blocks: string[] = [];
  if (parsed.title) blocks.push(parsed.title);
  if (parsed.intro) blocks.push(parsed.intro);
  for (const section of parsed.sections) {
    if (section.required) blocks.push([section.heading, section.body].filter(Boolean).join('\n'));
    else if (keepHeadings) blocks.push(section.heading);
  }
  return blocks.join('\n\n');
}

const joinBlocks = (blocks: readonly string[]) => blocks.join('\n\n');

/**
 * 渲染一个工作目录的规则文本，超限时按固定顺序降级（不抛错）：
 *
 *   0. 全量：主文件（导语 + 红线全文 + 其余标题）+ `AGENTS.local.md` 全文；
 *   1. 丢「其余章节标题」和 local（local 是部署事实、通常很短，且红线以 AGENTS 为准）→ 导语 + 红线 + 省略说明；
 *   2. 红线按文档顺序整节收，装不下的那一节截断；导语和标题优先级更低，红线都放不完整时一并省略；
 *   3. 兜底：万一预算算错，硬截到上限 —— 宁可少几句，也不能把请求撑爆。
 *
 * 为什么 local 不支持 `【必读】`：它是本部署的事实清单（机器、目录、端口、谁升级），本来就该整份看，
 * 通常只有几十行；再加一层标记解析只会让「哪些行进了提示词」更难核对。
 */
export function renderWorkspacePrompt(
  main: { name: string; parsed: ParsedAgents },
  local?: { name: string; text: string },
  limit = AGENTS_PROMPT_LIMIT,
): WorkspacePrompt {
  const sections = renderSections(main.parsed, true);
  const mainBlock = `${fileLabel(main.name)}\n${sections}`;
  const full = local ? joinBlocks([mainBlock, `${fileLabel(local.name)}\n${local.text}`]) : mainBlock;
  const base = {
    files: local ? [main.name, local.name] : [main.name],
    fullChars: full.length,
  };
  if (full.length <= limit) {
    return { ...base, text: full, sectionsChars: sections.length, totalChars: full.length, degraded: 'none' };
  }

  const note = `（其余章节因超预算省略，见 \`${main.name}\`）`;

  // 1：只留导语 + 红线 全文 + 省略说明。
  const redsOnly = `${fileLabel(main.name)}\n${renderSections(main.parsed, false)}`;
  const levelOne = joinBlocks([redsOnly, note]);
  if (levelOne.length <= limit) {
    return { ...base, text: levelOne, totalChars: levelOne.length, degraded: 'no-extras' };
  }

  // 2：按顺序保红线，再保导语，最后标题。
  const budget = limit - note.length - 2; // 留出末尾的空行分隔
  let used = 0;
  const take = (block: string): boolean => {
    const need = block.length + (used > 0 ? 2 : 0);
    if (used + need > budget) return false;
    used += need;
    return true;
  };

  const ellipsis = '…（本节因超预算截断）';
  const keptReds: string[] = [];
  let truncated = false;
  for (const section of main.parsed.sections) {
    if (!section.required) continue;
    const block = [section.heading, section.body].filter(Boolean).join('\n');
    if (take(block)) {
      keptReds.push(block);
      continue;
    }
    const room = budget - used - (used > 0 ? 2 : 0) - ellipsis.length;
    if (room > 0 && take(`${block.slice(0, room)}${ellipsis}`)) keptReds.push(`${block.slice(0, room)}${ellipsis}`);
    truncated = true;
    break;
  }

  const blocks: string[] = [];
  // 红线都放不完整时，导语和标题也一起省略：它们优先级更低，硬塞进来只会让红线更碎。
  if (!truncated) {
    if (main.parsed.title) blocks.push(main.parsed.title);
    if (main.parsed.intro) blocks.push(main.parsed.intro);
  }
  blocks.push(...keptReds, note);
  let text = joinBlocks(blocks);
  if (text.length > limit) text = text.slice(0, limit);
  return { ...base, text, totalChars: text.length, degraded: 'truncated' };
}

interface FileEntry {
  /** 上次决定这个条目是否有效的时间（毫秒；测试注入时钟）。 */
  checkedAt: number;
  /** 文件身份及时间戳，或 `absent`。 */
  stamp: string;
  identity?: string;
  /** 文件内容（已 trim）；不存在或空文件是 undefined。 */
  text?: string;
  /** `text` 的解析结果，读文件时算一次。 */
  parsed?: ParsedAgents;
}

export interface AgentsPromptCacheOptions {
  /**
   * 探测窗口：窗口内直接复用上次结果，一次 syscall 都不发。渲染是每个模型请求都跑的，而工作目录里的
   * 规则文件几分钟才改一次 —— 省下的是每轮的 stat，代价是最多 1 秒的延迟。
   */
  windowMs?: number;
  /** 时钟，测试注入用。 */
  now?: () => number;
}

function statFile(file: string, instance: boolean): fs.Stats | undefined {
  try {
    // 实例规则会进每个 Bot 的上下文，只接受实际文件，不跟随文件本身的软链。
    const stat = (instance ? fs.lstatSync : fs.statSync)(file, { throwIfNoEntry: false });
    return stat?.isFile() ? stat : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 规则文件的缓存（按文件身份、`mtime`、`ctime` 和大小）。两种状态都缓存：
 *
 *   - 命中（窗口外、stamp 没变）：只发一次 `statSync`，**不读文件**；
 *   - 缺失：也缓存成「空」。窗口一过就重新 stat，所以新建 `AGENTS.local.md` 最迟 `windowMs` 就能读到 ——
 *     缺文件不会被记成「永久缺失」。
 *
 * 时间戳精度取决于文件系统；建议用原子替换（新 inode）更新实例规则。不用 `fs.watch`，各平台语义不同。
 */
export class AgentsPromptCache {
  private readonly files = new Map<string, FileEntry>();
  /** 每个工作目录上次告警时的签名：同一份文件只吼一次，不按请求刷日志。 */
  private readonly warned = new Map<string, string>();
  private readonly windowMs: number;
  private readonly now: () => number;
  private stats = 0;
  private reads = 0;

  constructor(options: AgentsPromptCacheOptions = {}) {
    this.windowMs = options.windowMs ?? 1_000;
    this.now = options.now ?? Date.now;
  }

  /** 工作目录 → `workspace-rules` 段文本；目录里没有任何规则文件时 undefined（该段整个不出现）。 */
  promptFor(root: string): WorkspacePrompt | undefined {
    const main = this.workspaceMain(root);
    if (!main) return undefined;

    const localEntry = this.load(path.join(root, LOCAL_FILE));
    const local = localEntry.text ? { name: LOCAL_FILE, text: localEntry.text } : undefined;
    const prompt = renderWorkspacePrompt(main, local);
    this.warnOnce(`workspace:${root}`, `${main.name}|${main.stamp}|${localEntry.stamp}`,
      '工作目录规则', main.name, prompt, AGENTS_PROMPT_LIMIT);
    return prompt;
  }

  /** 只读实例根的 AGENTS.md。工作目录已加载同一个文件时，保留它的工作目录渲染（含 local）。 */
  instancePromptFor(dataDir: string, workspaceRoot?: string): string | undefined {
    const file = path.join(dataDir, 'AGENTS.md');
    const entry = this.load(file, true);
    if (!entry.parsed) return undefined;
    const main = workspaceRoot ? this.workspaceMain(workspaceRoot) : undefined;
    if (main && (main.file === file || (entry.identity && entry.identity === main.identity))) return undefined;

    const preamble = renderPrompt('kernel/instance-rules');
    const limit = INSTANCE_AGENTS_PROMPT_LIMIT - preamble.length - 2;
    const prompt = renderWorkspacePrompt({ name: '$PI_BOT_DATA/AGENTS.md', parsed: entry.parsed }, undefined, limit);
    this.warnOnce(`instance:${dataDir}`, entry.stamp, '实例规则', 'AGENTS.md', prompt, limit);
    return joinBlocks([preamble, prompt.text]);
  }

  private workspaceMain(root: string) {
    for (const name of MAIN_FILES) {
      const file = path.join(root, name);
      const entry = this.load(file);
      if (entry.parsed) return { name, file, parsed: entry.parsed, identity: entry.identity, stamp: entry.stamp };
    }
    return undefined;
  }

  /** Drop every cached entry. Tests use it; production has no need (the stamp self-heals). */
  clear(): void {
    this.files.clear();
    this.warned.clear();
  }

  /** 真正读过文件的次数（= `readFileSync` + 解析）。测试拿它证明缓存命中。 */
  readCount(): number {
    return this.reads;
  }

  /** 真正 `stat` 过的次数。窗口命中的渲染一次都不加，热路径靠这个数字证明。 */
  statCount(): number {
    return this.stats;
  }

  private load(file: string, instance = false): FileEntry {
    const key = instance ? `instance:${file}` : file;
    const now = this.now();
    const cached = this.files.get(key);
    if (cached && now - cached.checkedAt < this.windowMs) return cached;

    this.stats += 1;
    const stat = statFile(file, instance);
    const identity = stat?.ino ? `${stat.dev}:${stat.ino}` : undefined;
    const stamp = stat ? `${identity}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}` : 'absent';
    if (cached && cached.stamp === stamp) {
      cached.checkedAt = now; // 目录里什么都没变：只更新探测时间，不读文件
      return cached;
    }

    const entry: FileEntry = { checkedAt: now, stamp, identity };
    if (stamp !== 'absent') {
      this.reads += 1;
      try {
        const flag = instance ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK : 'r';
        entry.text = fs.readFileSync(file, { encoding: 'utf-8', flag }).trim() || undefined;
      } catch {
        entry.text = undefined; // 读不到（权限 / 是个目录）：当成空文件，不打断这一轮请求
      }
      if (entry.text) entry.parsed = parseAgentsDoc(entry.text);
    }
    this.files.set(key, entry);
    return entry;
  }

  private warnOnce(source: string, stamp: string, label: string, name: string, prompt: WorkspacePrompt, limit: number): void {
    if (prompt.degraded === 'none' || this.warned.get(source) === stamp) return;
    this.warned.set(source, stamp);
    log.warn(
      `${label} ${prompt.fullChars} 字符，超过 ${limit} 上限：降级为 ${prompt.degraded}` +
        `（实际注入 ${prompt.totalChars} 字符，${source}）。压缩 ${name} 或删掉冗余章节，别只调上限。`,
    );
  }
}

/**
 * `identity` 插件的实例规则和工作目录规则共用此缓存。模块级单例（同 `skillIndexCache`），
 * 所以多个 Bot 挂同一个工作目录时共用一份解析结果。
 */
export const agentsPromptCache = new AgentsPromptCache();
