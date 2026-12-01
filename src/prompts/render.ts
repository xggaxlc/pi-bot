import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROMPT_NAMES } from './manifest.js';

/**
 * 提示词模板：`prompts/<name>.md` + `{{a.b}}` 替换（T-d，`docs/archive/refactor/08-spec-prompt-move.md` §2）。
 *
 * 只做两件事，多一件都不做：
 *
 *   1. `{{a.b}}` —— 按点路径从 `vars` 取值，`String()` 后代入。
 *   2. 独占一行的 `{{#if a.b}}` … `{{/if}}` —— 没有 else、不支持嵌套、没有 `{{#unless}}`。
 *
 * 为什么必须这么窄：搬到 md 里的文字**逐字**就是今天发出去的字符串（快照门禁盯的就是这个）。任何「顺手」
 * 能力（转义、二次扫描、`trim`）都会在某个场景悄悄改掉一个换行或一段用户正文。
 *
 * 三条容易被写错的约定：
 *
 *   - **单次从左到右替换**。代入的文本不再扫描，所以用户正文里的 `{{` 不会被吃掉（`{{run.spec}}` /
 *     `{{mcp.lines}}` 这种由调用方拼好的整段就是这个用途）。
 *   - **缺变量抛错，不当假值**。`undefined` / `null` 一律抛，`{{#if}}` 的条件也抛。假值只有 `''` 和 `false`；
 *     `0` 为真，渲染成 `0`（工单的委派深度 0 是合法值）。
 *   - **换行只认 `\n`，末尾只剥一个**。读文件与喂给 `renderTemplate` 的夹具字符串都先过 `normalizeNewlines`
 *     （CRLF / 裸 CR 折成 `\n`），再剥**一个**末尾换行，不 `trim`。git 的末尾换行不该多进模型，再剥第二个就会
 *     吃掉正文的空行；而 `core.autocrlf=true` 的检出给的是 CRLF，只剥 `\n` 会留下一个 `\r`，于是同一份模板在
 *     Windows 与 Linux 上渲染出不同字节（每个提示词尾部多一个 CR）。
 *
 * 这个模块**不 import `config.ts`**：那个模块在 import 时解析 `PATHS`，`PI_BOT_TEST=1` 且没有数据目录会直接抛，
 * 而渲染器要能在 `test/capability-prompt.test.ts` 这类纯格式化测试里用。路径类的值（`{{paths.data}}`）由调用方
 * 传进来。
 */

/** 模板里允许的值类型。对象一律不收：调用方先拼成字符串（`{{env.lines}}` 就是这么来的）。 */
export type PromptScalar = string | number | boolean;

/** 变量树。点路径逐层取值。 */
export interface PromptVars {
  readonly [key: string]: PromptScalar | PromptVars;
}

/** `kernel/identity`、`tools/assign_task`：至少一段 `/`，每段小写字母 / 数字 / 连字符 / 下划线（工具名是 snake_case）。 */
const NAME_PATTERN = /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)+$/;
const PATH_PATTERN = /^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*$/;
const IF_LINE = /^\{\{#if ([A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*)\}\}$/;
const END_LINE = '{{/if}}';
const VARIABLE = /\{\{([A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*)\}\}/g;

/** 启动时读好的模板；`renderPrompt` 之后只读它，不再碰磁盘。 */
let cache: Map<string, string> | undefined;

/**
 * 本模块所在的包根：从 `import.meta.url` 向上找，停在同时有 `package.json` 和 `prompts/` 的目录，最多 4 层。
 *
 * 不用 `process.cwd()`：`npm test` / `tsx scripts/*` / 解包验收（`test/…` 之外）的 cwd 都不一样，模板位置只跟
 * 代码在哪儿有关。
 */
function packageRoot(): string {
  const start = path.dirname(fileURLToPath(import.meta.url));
  let dir = start;
  for (let depth = 0; depth <= 4; depth += 1) {
    if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'prompts'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`找不到提示词包根：从 ${start} 向上 4 层里没有同时含 package.json 和 prompts/ 的目录`);
}

/**
 * 换行统一成 `\n`：CRLF 与老式的裸 CR 都折成单个 `\n`。
 *
 * 模板的字节只该由文件内容决定，与检出方式无关：`core.autocrlf=true` 的机器上 md 是 CRLF，`\r` 漏进渲染结果
 * 就是每个提示词尾部多一个 CR（CHANGELOG 里那个 CRLF 病的另一半）。夹具字符串走同一个入口，CRLF / LF 两种
 * 输入才能渲染出同一份字节。
 */
function normalizeNewlines(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
}

/** 读一个模板文件；不存在或剥换行后为空都算「缺」，返回 `undefined` 让调用方一次把缺的列全。 */
function readTemplate(file: string): string | undefined {
  let raw: string;
  try {
    raw = normalizeNewlines(fs.readFileSync(file, 'utf-8'));
  } catch {
    return undefined;
  }
  // 换行已经统一成 `\n`，这里只剥**一个**末尾换行：git 的末尾换行不该多进模型；再剥一个就会吃掉正文的空行。
  return raw.endsWith('\n') ? raw.slice(0, -1) : raw;
}

/**
 * 按名单装载全部模板。缺文件 / 空文件一次列全再抛 —— 不要渲染成空段继续跑。
 */
function loadPrompts(): Map<string, string> {
  if (cache) return cache;
  const root = packageRoot();
  const missing: string[] = [];
  const loaded = new Map<string, string>();
  for (const name of PROMPT_NAMES) {
    if (!NAME_PATTERN.test(name)) {
      throw new Error(`prompts/manifest.ts 里的名字 ${JSON.stringify(name)} 不合法（示例：kernel/identity）`);
    }
    const relative = `prompts/${name}.md`;
    const template = readTemplate(path.join(root, relative));
    if (template === undefined) missing.push(relative);
    else loaded.set(name, template);
  }
  if (missing.length > 0) {
    throw new Error(`缺少提示词文件（${missing.length} 个，检查 prompts/manifest.ts）：\n- ${missing.join('\n- ')}`);
  }
  cache = loaded;
  return loaded;
}

/**
 * 启动自检：名单上的文件都在、剥换行后非空。
 *
 * 挂在 `server.ts` 的 `if (!PI_BOT_NO_SERVE)` **之前**，所以 `import './server.ts'` 的测试也会自检。缺文件时
 * 进程非 0 退出，而不是带着一段空提示词继续跑 —— 提示词少了没人发现，比进程起不来更贵。
 */
export function assertPrompts(): void {
  loadPrompts();
}

/** 测试用：丢掉已装载的模板，下一个人重新从磁盘读。 */
export function resetPromptCache(): void {
  cache = undefined;
}

function lookup(name: string, vars: PromptVars, dotted: string): PromptScalar {
  let current: PromptVars | PromptScalar | undefined = vars;
  for (const key of dotted.split('.')) {
    if (typeof current !== 'object' || current === null) {
      current = undefined;
      break;
    }
    current = current[key];
  }
  if (current === undefined || current === null) throw new Error(`prompt ${name}: missing {{${dotted}}}`);
  if (typeof current === 'object') {
    throw new Error(`prompt ${name}: {{${dotted}}} 必须是 string / number / boolean，对象请由调用方先拼成字符串`);
  }
  return current;
}

/** 假值只有 `''` 和 `false`；`0` 为真（委派深度 0 必须能渲染出来）。 */
function isTruthy(value: PromptScalar): boolean {
  return value !== '' && value !== false;
}

/** 一行正文里的 `{{a.b}}`。`String.replace` 带函数：代入的文本不会再被扫一遍。 */
function substitute(name: string, text: string, vars: PromptVars): string {
  if (!text.includes('{{')) return text;
  if (text.replace(VARIABLE, '').includes('{{')) {
    const [unknown] = text.replace(VARIABLE, '').match(/\{\{[^}]*\}?/) ?? ['{{'];
    throw new Error(`prompt ${name}: 不认识的模板标记 ${unknown}（只支持 {{a.b}} 与独占一行的 {{#if a.b}}）`);
  }
  return text.replace(VARIABLE, (_whole, dotted: string) => String(lookup(name, vars, dotted)));
}

/**
 * 渲染一段模板文本。
 *
 * 单测直接喂夹具字符串，生产走 `renderPrompt`（它负责读文件）。`name` 只用于报错。
 */
export function renderTemplate(name: string, template: string, vars: PromptVars = {}): string {
  // 夹具 / 调用方给的字符串与文件走同一条换行规则：CRLF 输入必须渲染出与 LF 相同的字节。
  const lines = normalizeNewlines(template).split('\n');
  const out: string[] = [];
  let insideIf = false;
  let emitting = true;
  for (const line of lines) {
    if (line === END_LINE) {
      if (!insideIf) throw new Error(`prompt ${name}: 多了一个 ${END_LINE}`);
      insideIf = false;
      emitting = true;
      // `{{/if}}` 那一行（含行尾换行）删掉：真时中间字节原样留下，假时整段丢掉。
      continue;
    }
    const condition = IF_LINE.exec(line);
    if (condition) {
      if (insideIf) throw new Error(`prompt ${name}: {{#if}} 不支持嵌套（本单的模板都不用条件，分支留在 TS 里）`);
      insideIf = true;
      emitting = isTruthy(lookup(name, vars, condition[1]));
      continue;
    }
    if (line.includes('{{#if') || line.includes('{{/if')) {
      throw new Error(`prompt ${name}: {{#if}} / {{/if}} 必须独占一行，不能和文字写在同一行：${line}`);
    }
    if (emitting) out.push(substitute(name, line, vars));
  }
  if (insideIf) throw new Error(`prompt ${name}: {{#if}} 没有配对的 ${END_LINE}`);
  return out.join('\n');
}

/**
 * 取 `prompts/<name>.md` 并按 `vars` 渲染。
 *
 * 名字必须在 `prompts/manifest.ts` 的名单里，且已由 `assertPrompts()` 装进内存（首次调用会自己装，这样单测
 * 里不必先启动服务器）；名单外的名字直接抛，不做磁盘兜底。
 */
export function renderPrompt(name: string, vars: PromptVars = {}): string {
  const template = loadPrompts().get(name);
  if (template === undefined) {
    throw new Error(`prompt ${name}: prompts/manifest.ts 里没有这个名字（${PATH_PATTERN.test(name) ? '文件也没进包' : '名字不合法'}）`);
  }
  return renderTemplate(name, template, vars);
}
