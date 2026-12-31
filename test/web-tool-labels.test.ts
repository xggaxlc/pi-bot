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
const { BROWSER_EXT_DECLARED_TOOL_NAMES } = await import('../src/plugins/browser-ext.js');
const { TOOL_LABELS, getToolLabel } = await importWeb<{
  TOOL_LABELS: Readonly<Record<string, string>>;
  getToolLabel: (name?: string, args?: Record<string, unknown>) => string;
}>('lib/processGroup');
const { zhHansChatTools } = await importWeb<{ zhHansChatTools: Readonly<Record<string, string>> }>(
  'lib/i18n/locales/zh-Hans/chatTools',
);
const { zhHantChatTools } = await importWeb<{ zhHantChatTools: Readonly<Record<string, string>> }>(
  'lib/i18n/locales/zh-Hant/chatTools',
);
const { enChatTools } = await importWeb<{ enChatTools: Readonly<Record<string, string>> }>(
  'lib/i18n/locales/en/chatTools',
);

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
  'acp_compact',
  'acp_ask',
  'acp_subagent',
  'acp_delete',
  'acp_move',
  'acp_switch_mode',
  // 只经 ACP 平台 MCP 桥暴露、不在原生注册表里的工具（#977）。
  'secret_bash',
  'bg_job_start',
  'platform_mcp_list',
  'platform_mcp_call',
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
  // 孤儿标签的判据是「静态声明清单」不是运行时注册表：被开关关掉、本次未注册的工具（如 browser_eval）
  // 仍然是真实工具、标签必须保留。用注册表判会逼人删标签或把工具无条件注册，两条都错。
  const declared = new Set<string>([...tools, ...BROWSER_EXT_DECLARED_TOOL_NAMES]);
  const stale = Object.keys(TOOL_LABELS).filter((name) => !declared.has(name) && !ALIASES.has(name));
  assert.deepEqual(stale, [], `标签表里有静态声明清单也没有的工具：${stale.join(', ')}`);
  // 静态声明里的每个工具都必须有标签——包括开关关掉、这次没注册的（标签是静态的，不随开关消失）。
  const missingDeclared = BROWSER_EXT_DECLARED_TOOL_NAMES.filter((name) => !Object.prototype.hasOwnProperty.call(TOOL_LABELS, name));
  assert.deepEqual(missingDeclared, [], `静态声明的工具在界面上没有中文标签：${missingDeclared.join(', ')}`);
  for (const [name, label] of Object.entries(TOOL_LABELS)) {
    assert.doesNotMatch(label, /[a-z]+_[a-z]+/, `${name} 的标签不该再带工具原名：${label}`);
  }
});

test('开关关闭时：browser_eval 未注册但标签仍在，孤儿检查按静态声明清单通过', () => {
  // 本测试的平台用临时数据目录启动，browser.allowEval 默认关闭。
  const tools = registeredTools();
  assert.equal(tools.includes('browser_eval'), false, '开关默认关闭时 browser_eval 不应进注册表');
  assert.ok(BROWSER_EXT_DECLARED_TOOL_NAMES.includes('browser_eval'), '静态声明清单必须包含被开关关掉的 browser_eval');
  assert.equal(TOOL_LABELS['browser_eval'], '在页面内执行脚本');
  const declared = new Set<string>([...tools, ...BROWSER_EXT_DECLARED_TOOL_NAMES]);
  const stale = Object.keys(TOOL_LABELS).filter((name) => !declared.has(name) && !ALIASES.has(name));
  assert.deepEqual(stale, [], `开关关闭时不应有孤儿标签：${stale.join(', ')}`);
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

test('acp_compact 在标签表与三语词典中均已注册', () => {
  assert.equal(TOOL_LABELS['acp_compact'], '压缩上下文');
  assert.equal(getToolLabel('acp_compact'), '压缩上下文');
  assert.equal(zhHansChatTools['chat.tool.acpCompact'], '压缩上下文');
  assert.equal(zhHantChatTools['chat.tool.acpCompact'], '壓縮上下文');
  assert.equal(enChatTools['chat.tool.acpCompact'], 'Compact Context');
});

test('bg_job_start 在标签表与三语词典中均已注册', () => {
  assert.equal(TOOL_LABELS['bg_job_start'], '启动后台命令');
  assert.equal(getToolLabel('bg_job_start'), '启动后台命令');
  assert.equal(zhHansChatTools['chat.tool.bgJobStart'], '启动后台命令');
  assert.equal(zhHantChatTools['chat.tool.bgJobStart'], '啟動背景指令');
  assert.equal(enChatTools['chat.tool.bgJobStart'], 'Start Background Command');
});
