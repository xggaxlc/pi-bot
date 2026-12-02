/**
 * 界面上的工具标签（`web/src/lib/processGroup.ts` 的 `TOOL_LABELS`）与真注册表对齐。
 *
 * 用语约定：界面不对用户报工具原名。以前只有 11 个工具有中文标签，其余直接显示 `memory_search`、`routine_create`
 * 这类原名；这里拿注册表（含延迟工具，取法同 `prompt-terms`）逐个核对，新加工具忘了配标签就红。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { importWeb } from './helpers/web.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tool-labels-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tool-labels-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
const { platform } = await import('../src/server.js');
const { TOOL_LABELS, getToolLabel } = await importWeb<{
  TOOL_LABELS: Readonly<Record<string, string>>;
  getToolLabel: (name?: string, args?: Record<string, unknown>) => string;
}>('lib/processGroup');

after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

/** 不在注册表里、但别处还会出现的名字：`powershell`（Windows 上的终端，见 approvals.ts 的 SHELL_TOOLS）、`read_file` / `web_search`（旧转录）。 */
const ALIASES = new Set([
  'powershell',
  'read_file',
  'web_search',
  'acp_step',
  'acp_plan',
  'acp_ask',
  'acp_subagent',
  'acp_delete',
  'acp_move',
  'acp_switch_mode',
]);

function registeredTools(): string[] {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions;
  return [...extensions.values()].flatMap((extension) => (extension.tools ?? []).map((tool) => tool.name));
}

test('注册表里每个工具都有中文标签，标签表里没有已经不存在的工具', () => {
  const tools = registeredTools();
  assert.ok(tools.length > 30, `注册表看起来没读到（只有 ${tools.length} 个工具）`);
  const missing = tools.filter((name) => !Object.prototype.hasOwnProperty.call(TOOL_LABELS, name));
  assert.deepEqual(missing, [], `这些工具在界面上没有中文标签（web/src/lib/processGroup.ts 的 TOOL_LABELS）：${missing.join(', ')}`);
  const stale = Object.keys(TOOL_LABELS).filter((name) => !tools.includes(name) && !ALIASES.has(name));
  assert.deepEqual(stale, [], `标签表里有注册表已经没有的工具：${stale.join(', ')}`);
  for (const [name, label] of Object.entries(TOOL_LABELS)) {
    assert.doesNotMatch(label, /[a-z]+_[a-z]+/, `${name} 的标签不该再带工具原名：${label}`);
  }
});

test('不认识的工具不露原名：MCP 工具叫「外部工具调用」，其余叫「工具调用」', () => {
  assert.equal(getToolLabel('mcp_github_create_issue'), '外部工具调用');
  assert.equal(getToolLabel('some_future_tool'), '工具调用');
  assert.equal(getToolLabel(undefined), '工具调用');
  // 原型链上的名字不算标签（`constructor` / `toString` 不能取到函数）。
  assert.equal(getToolLabel('constructor'), '工具调用');
  assert.equal(getToolLabel('memory_search'), '搜索记忆');
});

test('按参数细化多动作工具标签：分身续用、记忆读写、任务传话、汇报类型、扩展与平台管理', () => {
  assert.equal(getToolLabel('spawn_subagent'), '启动分身');
  assert.equal(getToolLabel('spawn_subagent', { spec: '排查日志' }), '启动分身');
  assert.equal(getToolLabel('spawn_subagent', { continueId: 'sa123', spec: '补充要求' }), '给分身发消息');

  assert.equal(getToolLabel('memory', { action: 'view' }), '查看记忆');
  assert.equal(getToolLabel('memory', { action: 'add' }), '写入记忆');
  assert.equal(getToolLabel('memory', { action: 'replace' }), '更新记忆');
  assert.equal(getToolLabel('memory', { action: 'remove' }), '删除记忆');

  assert.equal(getToolLabel('memory_files', { command: 'view' }), '读取记忆文件');
  assert.equal(getToolLabel('memory_files', { command: 'create' }), '新建记忆文件');
  assert.equal(getToolLabel('memory_files', { command: 'str_replace' }), '编辑记忆文件');
  assert.equal(getToolLabel('memory_files', { command: 'delete' }), '删除记忆文件');
  assert.equal(getToolLabel('memory_files', { command: 'rename' }), '重命名记忆文件');

  assert.equal(getToolLabel('message_task', { mode: 'steer' }), '调整任务方向');
  assert.equal(getToolLabel('message_task', { mode: 'followUp' }), '向任务发消息');
  assert.equal(getToolLabel('message_task', { mode: 'interrupt' }), '打断并重派任务');

  assert.equal(getToolLabel('report_to_user', { kind: 'decision' }), '发起决策确认');
  assert.equal(getToolLabel('report_to_user', { kind: 'blocked' }), '上报阻塞问题');

  assert.equal(getToolLabel('todo_update', { action: 'complete' }), '完成待办事项');
  assert.equal(getToolLabel('ext_manage', { uninstall: true }), '卸载功能扩展');
  assert.equal(getToolLabel('ext_manage', { enabled: false }), '停用功能扩展');
  assert.equal(getToolLabel('platform', { action: 'bots.create' }), '创建 Bot');
  assert.equal(getToolLabel('routine_update', { id: 'r1', enabled: false }), '停用定时任务');
  assert.equal(getToolLabel('routine_update', { id: 'r1', enabled: true, title: '新标题' }), '修改定时任务');
});
