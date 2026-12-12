/**
 * `browser.allowEval` 打开后**不重启进程**就要生效（P1）。
 *
 * 归因：工具列表只在进程启动时 `buildExtensions()` 一次（`plugins/index.ts` → `platform.start()`），
 * 默认关 → 生产注册表里本来就没有 `browser_eval`。设置页写的是「改完立刻生效」，但旧实现打开开关后
 * 必须重启进程工具才出现；模型按 `capabilities.md` 去调只会得到「没有这个工具」。
 * 修法：`Platform.saveGlobalSettings` 检测到开关值真的变了就重建 `browser-ext` 扩展并就地替换
 * （同名扩展在注册表里覆盖、`extensions` Map 原地 set —— `ThreadService` 持的是这个 Map 的引用）。
 *
 * 负对照：把 `saveGlobalSettings` 里的重建钩子去掉（或把 `refreshBrowserExtTools` 改成空实现），
 * 本文件第一个用例立刻红（`browser_eval` 打开后仍不在注册表里）。
 * 反方向也盯住：关掉开关后注册表里必须消失，会话里缓存的定义再调用要被执行层拒绝（不许真的执行）。
 */
import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-eval-hot-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-eval-hot-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { Platform } = await import('../src/runtime/platform.js');

const platform = new Platform();
await platform.start();

after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

interface ToolLike {
  name: string;
  execute: (args: unknown, api: unknown) => Promise<{ output?: Array<{ type: string; text?: string }> }>;
}
interface PlatformView {
  registry: { snapshot(): { tools(): Array<{ tool: ToolLike }> } };
  extensions: Map<string, { tools?: ToolLike[] }>;
}

const view = platform as unknown as PlatformView;
const browserExtTools = (): ToolLike[] => view.extensions.get('browser-ext')?.tools ?? [];
const inRegistry = (name: string): boolean => view.registry.snapshot().tools().some((entry) => entry.tool.name === name);
const inExtension = (name: string): boolean => browserExtTools().some((tool) => tool.name === name);

function textOf(result: { output?: Array<{ type: string; text?: string }> }): string {
  return (result.output ?? []).map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');
}

test('allowEval 热生效：打开后不重启就注册 browser_eval，关掉立刻消失且残留调用被拒', async () => {
  // 启动时默认关：注册表与会话用的扩展表里都没有它。
  assert.equal(inRegistry('browser_eval'), false, '默认关闭时注册表里不该有 browser_eval');
  assert.equal(inExtension('browser_eval'), false);

  // 走真实的设置写入路径（设置页保存就是这个）：不重启进程，工具立刻出现。
  platform.saveGlobalSettings({ 'browser.allowEval': true });
  assert.equal(inRegistry('browser_eval'), true, '打开开关后注册表里必须立刻出现 browser_eval（旧实现要重启进程）');
  assert.equal(inExtension('browser_eval'), true, '会话取扩展用的 Map 也必须是重建后的（ThreadService 持的是同一个 Map）');

  // 未变更的写入不重建：拿扩展实例的引用判断（重建会换实例）。
  const extBefore = view.extensions.get('browser-ext');
  platform.saveGlobalSettings({ 'browser.revealSensitive': true });
  assert.equal(view.extensions.get('browser-ext'), extBefore, 'allowEval 没变就不许重建（不是每次写设置都重建）');
  platform.saveGlobalSettings({ 'browser.revealSensitive': false });

  // 「已经载入工具的会话」手里的定义：关掉开关后残留调用必须被拒（这是执行层复检，不是注册层）。
  const loaded = browserExtTools().find((tool) => tool.name === 'browser_eval');
  assert.ok(loaded, '开着时扩展里必须有 browser_eval');

  platform.saveGlobalSettings({ 'browser.allowEval': false });
  assert.equal(inRegistry('browser_eval'), false, '关掉后注册表里必须消失');
  assert.equal(inExtension('browser_eval'), false);

  const refused = await loaded.execute({ script: 'return 1' }, { conversationId: 'dm:hot-register' } as never);
  const text = textOf(refused);
  assert.match(text, /设置 → 浏览器/);
  assert.match(text, /允许在页面内执行脚本/);
  assert.equal(text.includes('脚本已在页面执行'), false, '关掉后绝不许真的执行');
});
