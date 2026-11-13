/**
 * 术语门禁（D227）：模型看得见的文字里不许出现已废弃的叫法。模型会把提示词里的词原样说给用户，所以
 * 「工单」这类旧词一旦混进提示词，界面上统一成「任务」也白搭。
 *
 * 扫三处，都是「真正发给模型的」：
 *   1. `prompts/**\/*.md`（固定句的唯一来源）；
 *   2. 真注册表里每个工具的 description 与参数 description（含延迟工具，取法同 `prompt-resident-tools`）；
 *   3. 黄金快照里的 system 段（渲染后的提示词）。夹具自己写的段（soul / workspace-rules / user-profile /
 *      skills）是测试数据，不算产品文案，跳过。
 *
 * 加禁用词：往 FORBIDDEN 里加一行「旧词 → 该用的词」。日志、注释、运维 CLI 输出不在范围内。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const FORBIDDEN: Record<string, string> = { 工单: '任务' };

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOTS = path.join(REPO_ROOT, 'test/__snapshots__/prompts');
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

/** 一段文字里命中的禁用词，格式化成「<来源>: 「旧词」→ 改成「新词」：…上下文…」。 */
function hits(where: string, text: string): string[] {
  const found: string[] = [];
  for (const [word, instead] of Object.entries(FORBIDDEN)) {
    let at = text.indexOf(word);
    while (at >= 0) {
      const context = text.slice(Math.max(0, at - 12), at + word.length + 12).replace(/\s+/g, ' ');
      found.push(`${where}: 「${word}」→ 改成「${instead}」：…${context}…`);
      at = text.indexOf(word, at + word.length);
    }
  }
  return found;
}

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
