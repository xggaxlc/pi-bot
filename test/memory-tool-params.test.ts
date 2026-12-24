import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { validateToolArguments } from '@earendil-works/pi-ai';
import './helpers/hermetic-models.js';

/**
 * `memory` / `memory_files` 的参数只留一套命名：camelCase（与全仓其它工具的参数一致：`oldText`、`taskId`、
 * `conversationId`、`entryId`…；改之前全仓只有这两个工具带 snake_case 键，而且是双份）。
 *
 * 旧的 snake_case 名字**直接拒绝，不留别名**（D24「不做兼容层」、D183「删掉，不留别名」）。拒绝不是静默的：
 * schema 是 `additionalProperties: false`，harness 在调用 `execute` 之前就用 `validateToolArguments` 校验，
 * 模型拿到的是点名字段的 `invalid_arguments`（`old_str: unknown field`），下一轮照着 schema 重发即可 ——
 * 不会出现「旧名字被忽略、按空串去替换 / 删除」这种静默错写。仓库里没有任何代码路径以 snake_case 调这两个工具
 * （网页走 `/api/memory` 的 `oldText`，蒸馏直接调 `memory.apply`）。
 */

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-memory-params-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

type ToolResult = { output: { text: string }[]; isError?: boolean };
interface Tool {
  name: string;
  description: string;
  parameters: { properties: Record<string, { description?: string }>; additionalProperties?: unknown };
  execute: (args: unknown, api: unknown, context: unknown) => Promise<ToolResult>;
}

function memoryTool(name: string): Tool {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: Tool[] }> }).extensions;
  const found = (extensions.get('memory')?.tools ?? []).find((tool) => tool.name === name);
  assert.ok(found, `${name} 在 memory 扩展里`);
  return found;
}

const REMOVED: Record<string, string[]> = {
  memory: ['old_text'],
  memory_files: ['old_str', 'new_str', 'oldStr', 'newStr', 'insert_line', 'new_path', 'file_text'],
};
const KEPT: Record<string, string[]> = {
  memory: ['action', 'scope', 'content', 'oldText', 'limit', 'eventId'],
  memory_files: ['command', 'scope', 'path', 'oldText', 'newText', 'insertLine', 'newPath', 'fileText'],
};

test('schema 只剩一套 camelCase 参数，没有「别名」说明', () => {
  for (const name of ['memory', 'memory_files']) {
    const tool = memoryTool(name);
    const keys = Object.keys(tool.parameters.properties);
    assert.deepEqual(keys, KEPT[name], `${name} 的参数`);
    for (const key of keys) {
      assert.doesNotMatch(key, /_/, `${name}.${key} 不该是 snake_case`);
      assert.ok(tool.parameters.properties[key].description, `${name}.${key} 有参数描述`);
      assert.doesNotMatch(tool.parameters.properties[key].description!, /别名/, `${name}.${key} 不再写「别名」`);
    }
    assert.equal(tool.parameters.additionalProperties, false, `${name} 不收未知字段`);
  }
});

test('旧的 snake_case 名字被 harness 校验当场拒绝，并点名是哪个字段', () => {
  for (const [name, removed] of Object.entries(REMOVED)) {
    const tool = memoryTool(name);
    for (const key of removed) {
      const args = name === 'memory' ? { action: 'remove', [key]: 'x' } : { command: 'create', path: 'topics/a.md', [key]: 'x' };
      assert.throws(
        () => validateToolArguments(tool as never, { type: 'toolCall', id: 't1', name, arguments: args } as never),
        (error: Error) => error.message.includes(`${key}: unknown field`),
        `${name}.${key} 应当被拒绝`,
      );
    }
  }
  // 保留的名字照常通过。
  assert.doesNotThrow(() =>
    validateToolArguments(memoryTool('memory_files') as never, {
      type: 'toolCall',
      id: 't2',
      name: 'memory_files',
      arguments: { command: 'str_replace', path: 'topics/a.md', oldText: 'a', newText: 'b' },
    } as never),
  );
});

test('camelCase 参数端到端可用：memory_files create / str_replace / insert / rename，memory replace / remove', async () => {
  const bot = platform.store.createBot({ name: 'ParamBot' });
  const conversation = await platform.ensureDmThread(bot.id);
  const api = { conversationId: conversation.id, snapshot: async () => ({ botId: bot.id }) };
  const call = (name: string, args: Record<string, unknown>) => memoryTool(name).execute(args, api, BACKGROUND_CONTEXT);
  const botConfig = platform.store.getBot(bot.id)!;
  const topic = () => platform.memory.readTopic('bot', 'topics/params.md', botConfig);

  let result = await call('memory_files', { command: 'create', path: 'topics/params.md', fileText: '第一行\n第二行' });
  assert.ok(!result.isError, result.output[0].text);
  assert.equal(topic().trim(), '第一行\n第二行');

  result = await call('memory_files', { command: 'str_replace', path: 'topics/params.md', oldText: '第二行', newText: '第二行改' });
  assert.ok(!result.isError, result.output[0].text);
  assert.match(topic(), /第二行改/);

  result = await call('memory_files', { command: 'insert', path: 'topics/params.md', insertLine: '1', newText: '插入行' });
  assert.ok(!result.isError, result.output[0].text);
  assert.deepEqual(topic().trim().split('\n').slice(0, 2), ['第一行', '插入行']);

  result = await call('memory_files', { command: 'rename', path: 'topics/params.md', newPath: 'topics/params-2.md' });
  assert.ok(!result.isError, result.output[0].text);
  assert.match(platform.memory.readTopic('bot', 'topics/params-2.md', botConfig), /插入行/);

  result = await call('memory_files', { command: 'rename', path: 'topics/params-2.md' });
  assert.ok(result.isError);
  assert.match(result.output[0].text, /newPath 必填/);

  result = await call('memory', { action: 'add', content: '参数命名统一用 camelCase 的事实' });
  assert.ok(!result.isError, result.output[0].text);
  result = await call('memory', { action: 'replace', oldText: '参数命名统一', content: '参数命名统一用 camelCase（已替换）' });
  assert.ok(!result.isError, result.output[0].text);
  assert.match(platform.memory.read('bot', botConfig).text, /已替换/);
  result = await call('memory', { action: 'remove', oldText: '已替换' });
  assert.ok(!result.isError, result.output[0].text);
  assert.doesNotMatch(platform.memory.read('bot', botConfig).text, /已替换/);
});
