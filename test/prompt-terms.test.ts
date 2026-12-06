/**
 * 术语门禁（D227 起，D228 改成读术语表）：模型看得见的文字里不许出现已废弃的叫法。模型会把提示词里的词原样
 * 说给用户，所以一个概念只许有一个名字。
 *
 * **禁用词表不写在这里**：唯一来源是 `src/prompts/forbidden-terms.json`。加一个词只改那个文件；下面那段旧术语表
 * 同步检查只在那份 md 还在时生效（`docs/` 已随 #736 删除，现在是空转）。
 *
 * 扫四处：
 *   1. `prompts/**\/*.md`（固定句的唯一来源）；
 *   2. 真注册表里每个工具的 description 与参数 description（含延迟工具，取法同 `prompt-resident-tools`）；
 *   3. 黄金快照里的 system 段（渲染后的提示词）。夹具自己写的段（soul / workspace-rules / user-profile /
 *      skills）是测试数据，不算产品文案，跳过；
 *   4. `src/**\/*.ts` 里的**每个字符串字面量与模板字符串片段**（oxc 解析，注释不算）。工具的返回值、拒绝提示、
 *      抛给模型的错误都是代码里的字符串，没法从注册表取，只能按源码扫；日志、运维 CLI、HTTP 错误也一并扫进来，
 *      因为它们和模型看到的句子常常是同一个常量，分开管只会漏。
 *
 * 注释、`web/src` 的界面文案不在范围内（界面另有用语约定）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseSync } from 'oxc-parser';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOTS = path.join(REPO_ROOT, 'test/__snapshots__/prompts');
const TERMS_JSON = path.join(REPO_ROOT, 'src/prompts/forbidden-terms.json');
const GLOSSARY = path.join(REPO_ROOT, 'docs/architecture/prompts.md');
const FIXTURE_SECTIONS = new Set(['soul', 'workspace-rules', 'user-profile', 'skills']);

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-terms-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-terms-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
const { platform } = await import('../src/server.js');

after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

interface Forbidden {
  word: string;
  instead: string;
  pattern: RegExp;
}

/**
 * 读规范术语禁用表 `src/prompts/forbidden-terms.json`。
 * 纯 ASCII 的词（`DM`）按整词匹配，`DMs` / `dm:` 这类标识不算；中文词按子串匹配。
 */
function readForbidden(): Forbidden[] {
  const entries = JSON.parse(fs.readFileSync(TERMS_JSON, 'utf-8')) as { word: string; instead: string; asciiWord?: boolean }[];
  return entries.map(({ word, instead, asciiWord }) => {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern =
      asciiWord || /^[\x20-\x7e]+$/.test(word)
        ? new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'g')
        : new RegExp(escaped, 'g');
    return { word, instead, pattern };
  });
}

if (fs.existsSync(GLOSSARY)) {
  // Keep the old optional glossary synced if it comes back.
  const text = fs.readFileSync(GLOSSARY, 'utf-8');
  const start = text.indexOf('## 禁用写法');
  if (start >= 0) {
    const end = text.indexOf('\n## ', start + 1);
    const table = text.slice(start, end < 0 ? undefined : end);
    const docWords = new Set<string>();
    for (const line of table.split('\n')) {
      const cells = line.split('|').map((cell) => cell.trim());
      if (cells.length >= 5 && cells[3]!.startsWith('是')) docWords.add(cells[1]!);
    }
    const jsonWords = new Set((JSON.parse(fs.readFileSync(TERMS_JSON, 'utf-8')) as { word: string }[]).map((x) => x.word));
    for (const w of docWords) {
      assert.ok(jsonWords.has(w), `旧术语表 md 中的禁用词 ${w} 未同步到 src/prompts/forbidden-terms.json`);
    }
  }
}

const FORBIDDEN = readForbidden();

/** 一段文字里命中的禁用词，格式化成「<来源>: 「旧词」→ 改成「新词」：…上下文…」。 */
function hits(where: string, text: string): string[] {
  const found: string[] = [];
  for (const { word, instead, pattern } of FORBIDDEN) {
    for (const match of text.matchAll(pattern)) {
      const at = match.index ?? 0;
      const context = text.slice(Math.max(0, at - 12), at + word.length + 12).replace(/\s+/g, ' ');
      found.push(`${where}: 「${word}」→ 改成「${instead}」：…${context}…`);
    }
  }
  return found;
}

test('术语表读得到：禁用写法表里至少有「工单」和「主会话」', () => {
  const words = FORBIDDEN.map((row) => row.word);
  assert.ok(words.includes('工单') && words.includes('主会话'), `术语表没读到禁用写法：${JSON.stringify(words)}`);
});

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

/** schema 里所有 `description`（递归到 properties / items / anyOf 等）。 */
function descriptions(node: unknown, at: string, out: [string, string][]): void {
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'description' && typeof value === 'string') out.push([at, value]);
    else descriptions(value, key === 'properties' ? at : `${at}.${key}`, out);
  }
}

test('prompts/ 下的 md 不含禁用词', () => {
  const files = walk(path.join(REPO_ROOT, 'prompts')).filter((file) => file.endsWith('.md'));
  assert.ok(files.length > 50, `prompts/ 看起来没读到（只有 ${files.length} 个 md）`);
  const problems = files.flatMap((file) => hits(path.relative(REPO_ROOT, file), fs.readFileSync(file, 'utf-8')));
  assert.deepEqual(problems, [], `提示词里有禁用词：\n${problems.join('\n')}`);
});

test('注册表里每个工具的描述与参数说明不含禁用词（含延迟工具）', () => {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions;
  const problems: string[] = [];
  let tools = 0;
  for (const extension of extensions.values()) {
    for (const tool of extension.tools ?? []) {
      tools += 1;
      const found: [string, string][] = [];
      descriptions(tool, `tool ${tool.name}`, found);
      for (const [where, text] of found) problems.push(...hits(where, text));
    }
  }
  assert.ok(tools > 30, `注册表看起来没读到（只有 ${tools} 个工具）`);
  assert.deepEqual(problems, [], `工具文案里有禁用词：\n${problems.join('\n')}`);
});

test('五个场景渲染出来的 system 不含禁用词（夹具段除外）', () => {
  const problems: string[] = [];
  for (const file of fs.readdirSync(SNAPSHOTS).filter((name) => name.endsWith('.txt'))) {
    for (const block of fs.readFileSync(path.join(SNAPSHOTS, file), 'utf-8').split(/^=== /m).slice(1)) {
      const label = block.slice(0, block.indexOf('==='));
      const section = /^system · ([\w-]+)/.exec(label)?.[1];
      if (!section || FIXTURE_SECTIONS.has(section)) continue;
      problems.push(...hits(`${file} · ${section}`, block.slice(block.indexOf('===') + 3)));
    }
  }
  assert.deepEqual(problems, [], `渲染后的提示词里有禁用词：\n${problems.join('\n')}`);
});

/** 一个 TS 文件里所有字符串字面量与模板片段的 `[行号, 文本]`。 */
function stringLiterals(file: string): [number, string][] {
  const text = fs.readFileSync(file, 'utf-8');
  const { program, errors } = parseSync(file, text);
  assert.equal(errors.length, 0, `${file} 解析失败：${errors.map((error) => error.message).join('; ')}`);
  const out: [number, string][] = [];
  const lineOf = (offset: number) => text.slice(0, offset).split('\n').length;
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    const n = node as { type?: string; value?: unknown; start?: number };
    if (n.type === 'Literal' && typeof n.value === 'string') out.push([lineOf(n.start ?? 0), n.value]);
    else if (n.type === 'TemplateElement') {
      const value = n.value as { cooked?: string | null; raw: string };
      out.push([lineOf(n.start ?? 0), value.cooked ?? value.raw]);
    }
    for (const [key, child] of Object.entries(n)) if (key !== 'type') visit(child);
  };
  visit(program);
  return out;
}

test('src/ 里的字符串（工具返回值、拒绝提示、错误、日志）不含禁用词', () => {
  const files = walk(path.join(REPO_ROOT, 'src')).filter((file) => file.endsWith('.ts'));
  assert.ok(files.length > 100, `src/ 看起来没读到（只有 ${files.length} 个 ts）`);
  const problems: string[] = [];
  let literals = 0;
  for (const file of files) {
    for (const [line, text] of stringLiterals(file)) {
      literals += 1;
      problems.push(...hits(`${path.relative(REPO_ROOT, file)}:${line}`, text));
    }
  }
  assert.ok(literals > 5000, `字符串字面量看起来没收全（只有 ${literals} 个）`);
  assert.deepEqual(problems, [], `代码里的字符串有禁用词：\n${problems.join('\n')}`);
});

test('源码扫描真的能抓到：模板字符串里的旧词会命中', () => {
  const sample = path.join(home, 'sample.ts');
  fs.writeFileSync(sample, "// 注释里的工单不算\nexport const a = (n: number) => `已停止：${n} 个后台任务`;\n");
  const found = stringLiterals(sample).flatMap(([line, text]) => hits(`sample.ts:${line}`, text));
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.match(found[0]!, /^sample\.ts:2: 「后台任务」/);
});
