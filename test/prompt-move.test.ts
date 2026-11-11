import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertPrompts, renderPrompt, resetPromptCache } from '../src/prompts/render.js';

/**
 * 搬迁表的逐条核对（T-d，`docs/refactor/08-spec-prompt-move.md`）。
 *
 * 分两半：
 *
 *   - **进 system 的段**（§1.1）由 `npm run prompt:snapshot` 逐字守着 —— 那是真正发给模型的字节，快照一致就是
 *     搬对了。这里只钉几条**结构性**约定（标签由谁加、列表由谁拼、末尾换行），避免以后有人把标签也搬进 md。
 *   - **按事件写进对话的文字**（§1.3）快照看不到，等式只能写在这里：期望值是从旧 TS 字面量抄下来的，改期望值就是
 *     改行为，本 PR 内不许动。
 */

const NO_VARIABLE = [
  'kernel/capabilities-header',
  'kernel/conversation',
  'kernel/peers',
  'kernel/recent-work',
  'kernel/send-file',
  'kernel/skills-index',
  'memory/guide',
  'thread/dm',
  // §1.2 的 11 个工具描述（无变量）
  'tools/assign_task',
  'tools/cancel_subagent',
  'tools/cancel_task',
  'tools/get_task',
  'tools/list_bots',
  'tools/list_tasks',
  'tools/message_task',
  'tools/report_to_user',
  'tools/send_file',
  'tools/send_message',
  'tools/spawn_subagent',
] as const;

test('名单里的文件都在、剥掉末尾一个换行后非空', () => {
  resetPromptCache();
  assert.doesNotThrow(() => assertPrompts());
});

test('无变量的固定句渲染后没有模板残留，也没有末尾换行', () => {
  for (const name of NO_VARIABLE) {
    const text = renderPrompt(name);
    assert.ok(text.length > 0, `${name} 是空的`);
    assert.ok(!text.includes('{{'), `${name} 里还有 {{`);
    assert.ok(!text.endsWith('\n'), `${name} 的末尾换行没剥干净`);
  }
});

test('memory/guide 不带 <memory-guide> 标签（标签仍由 section() 加）', () => {
  const text = renderPrompt('memory/guide');
  assert.ok(!text.includes('<memory-guide>'));
  assert.ok(!text.includes('</memory-guide>'));
  assert.ok(text.startsWith('记忆有两个作用域'));
});

test('kernel/skills-index 只有一行：技能列表仍由 renderSkill 拼在后面', () => {
  const text = renderPrompt('kernel/skills-index');
  assert.equal(text.split('\n').length, 1);
  assert.equal(text, '可用技能（用 skill_read <name> 读取全文）：');
});

test('kernel/peers 只有句头，名单仍由 TS 用 \\n 接在后面', () => {
  assert.equal(renderPrompt('kernel/peers'), '其他 Bot：');
});

// -----------------------------------------------------------------------------
// 快照看不到的 system 段：远程环境 / MCP（没有配环境时整段不渲染，快照里是空的）
// 期望值来自搬迁前的 `renderRemoteEnvironmentsPrompt` / `renderMcpEnvironmentsPrompt`，逐字抄。
// -----------------------------------------------------------------------------

// `threads.ts` 在 import 时解析 `PATHS`（`PI_BOT_TEST=1` 且没有数据目录会抛），所以先给它一个临时目录再动态 import。
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-prompt-move-'));
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';
const { renderMcpEnvironmentsPrompt, renderRemoteEnvironmentsPrompt } = await import('../src/runtime/threads.js');
const { cleanUserMessageText } = await import('../src/runtime/live-view.js');

/** `platformLabel()` 的口径：本机平台，不是写死的 OS。 */
const PLATFORM = ({ darwin: 'macOS', linux: 'Linux', win32: 'Windows' } as Record<string, string>)[process.platform] ?? process.platform;

test('远程环境段：机器行由调用方拼好传入，desc 的尾随空格仍由 TS 决定', () => {
  const text = renderRemoteEnvironmentsPrompt({
    'jp-arm': { id: 'jp-arm', name: 'jp-arm', enabled: true, cwd: '/home/ubuntu', description: '  开发机 Arc  ' },
    openwrt: { id: 'openwrt', name: 'openwrt', enabled: true, cwd: '/root' },
    off: { id: 'off', name: 'off', enabled: false, cwd: '/x' },
  } as never);
  const expected = "<remote-environments>\n## 远程服务器环境（Remote Environments）\n当前系统已接入以下全局远程机器资产。要在指定远程机器上执行操作，必须使用对应的 `remote_*` 工具并传入明确的 `machine` 参数：\n- jp-arm (jp-arm): 开发机 Arc (默认工作目录: /home/ubuntu)\n- openwrt (openwrt): (默认工作目录: /root)\n\n指引准则：\n- 本地工具（bash, read, write, edit, list_dir 等）只在 pi-bot 服务所在的本机运行（当前平台：{{platform}}），不是远程机；要操作远程机器必须用 remote_* 工具；\n- 当且仅当用户明确指示在某台远程服务器执行操作，或上下文明确要求远端时，使用对应的 remote_* 工具；\n- 调用 remote_* 工具必须提供明确的 machine 标识（例如 machine=\"dev-vps\"）；\n- 若用户指示模糊且未指明具体机器，严禁自行猜测，先向用户提问澄清。\n</remote-environments>";
  assert.equal(text, expected.replace('{{platform}}', PLATFORM));
});

test('远程环境段：没有启用的机器时整段不渲染', () => {
  assert.equal(renderRemoteEnvironmentsPrompt({ off: { id: 'off', name: 'off', enabled: false, cwd: '/x' } } as never), '');
});

test('MCP 段：状态三种字留在 TS 当值，工具名仍走 sanitizeMcpToolName', () => {
  const text = renderMcpEnvironmentsPrompt([
    { name: 'files', type: 'stdio', connected: true, tools: [{ name: 'read_file' }, { name: 'write_file' }] },
    { name: 'broken', type: 'http', connected: false, error: 'ECONNREFUSED', tools: [] },
    { name: 'idle', type: 'sse', connected: false, tools: [{ name: 'ping' }] },
  ] as never);
  const expected = "<mcp-environments>\n## 模型上下文协议（MCP 环境与工具）\n当前系统支持 Model Context Protocol (MCP)。配置文件为 `~/.pi-bot/mcp.json`，或在平台设置「MCP 服务」中图形化管理。\n\n当前可用 MCP 服务与挂载工具：\n- files (stdio, 已连接): 包含工具 mcp_files_read_file, mcp_files_write_file\n- broken (http, 连接失败: ECONNREFUSED): 包含工具 无可用工具\n- idle (sse, 未连接): 包含工具 mcp_idle_ping\n\n代配与维护指引：\n- 当用户希望接入新的 MCP 服务时，你可以直接通过读取/编辑 `~/.pi-bot/mcp.json` 协助添加，或指导用户在设置界面配置标准 command/args 或 url。\n</mcp-environments>";
  assert.equal(text, expected);
});

test('MCP 段：一个服务都没有时整段不渲染', () => {
  assert.equal(renderMcpEnvironmentsPrompt([]), '');
});

test('用户正文前缀逐字不变：剥前缀的正则仍认同一串', () => {
  const prefix = renderPrompt('events/user-prefix');
  assert.equal(prefix, '[来自系统真实用户本人]：');
  // `platform.ts` 的 `startsWith` 与 `live-view.ts` 的正则都对着这一串；前缀搬进 md 但字一个字没改。
  assert.equal(cleanUserMessageText(`${prefix}\n你好`), '你好');
});

// -----------------------------------------------------------------------------
// §1.3 事件文本：等式对账（期望值 = 搬迁前 TS 表达式的值，本 PR 内不许改）
// -----------------------------------------------------------------------------

test('分身 spec / 回执：与搬迁前逐字相同', () => {
  const run = { id: 'sa-fix', title: '快照分身' };
  assert.equal(
    renderPrompt('events/subagent-spec', { run: { ...run, spec: '把 AGENTS.md 读一遍' } }),
    '[私有分身 #sa-fix] 快照分身\n\n把 AGENTS.md 读一遍\n\n做完把结论写在最后一条回复里。不要再开分身，也不要把任务派给自己。',
  );
  assert.equal(renderPrompt('events/subagent-header-completed', { run }), '[分身 #sa-fix 完成] 快照分身');
  assert.equal(renderPrompt('events/subagent-header-timeout', { run }), '[分身 #sa-fix 超时] 快照分身');
  assert.equal(renderPrompt('events/subagent-header-failed', { run }), '[分身 #sa-fix 未完成] 快照分身');
  assert.equal(renderPrompt('events/subagent-empty'), '（分身没有产出文本结果）');
  assert.equal(renderPrompt('events/subagent-footer'), '请据此向用户汇总，或决定下一步。');
});

test('分身 spec 里的 {{ }} 不被二次扫描', () => {
  const text = renderPrompt('events/subagent-spec', {
    run: { id: 'sa-1', title: 't', spec: '照 {{run.title}} 这个写法当字面量' },
  });
  assert.ok(text.includes('照 {{run.title}} 这个写法当字面量'));
});

test('工单 spec / 回执：与搬迁前逐字相同（页脚是「汇报」，不是分身的「汇总」）', () => {
  assert.equal(
    renderPrompt('events/task-spec', {
      task: { fromBotId: 'pi-bot-pm', id: 'tmwbflkas3iw', spec: '做完写回执' },
    }),
    '[来自同伴智能体 pi-bot-pm 的委派任务 #tmwbflkas3iw]：\n做完写回执\n\n这是该工单的专属会话。做完把结论写在最后一条回复里：回合结束即交付。',
  );
  const task = { id: 'tmwbf123', title: '把结论写进工单' };
  assert.equal(renderPrompt('events/task-header-completed', { task }), '[任务 #tmwbf123 完成] 把结论写进工单');
  assert.equal(renderPrompt('events/task-header-timeout', { task }), '[任务 #tmwbf123 超时] 把结论写进工单');
  assert.equal(renderPrompt('events/task-header-failed', { task }), '[任务 #tmwbf123 未完成] 把结论写进工单');
  assert.equal(renderPrompt('events/task-empty'), '（执行方没有产出文本结果）');
  assert.equal(renderPrompt('events/task-footer'), '请据此向用户汇报或决定下一步。');
});

test('追加要求 / 派单成功 / 开分身成功：与搬迁前逐字相同', () => {
  assert.equal(renderPrompt('events/append', { task: { id: 't1' }, text: '继续' }), '[任务 #t1 追加要求]：\n\n继续');
  assert.equal(
    renderPrompt('events/assign-result', { task: { id: 't1', title: '干活' }, target: { id: 'dev' } }),
    '任务 #t1 已派给 dev（「干活」）。它在对方的工单会话里执行，完成或失败时会自动回到这个会话。',
  );
  assert.equal(
    renderPrompt('events/spawn-result', { run: { id: 'sa1', title: '快照分身' } }),
    '已启动分身 #sa1（「快照分身」）。它在后台跑，完成后会回到这个会话。现在收尾：对用户说一句「已转到后台，完成后会回来」，然后停止——不要接着做，也不要再调用工具。',
  );
});

test('定时任务触发：触发方式两种字 + 整段执行提示与搬迁前逐字相同', () => {
  assert.equal(renderPrompt('events/routine-trigger-manual'), '手动立即触发');
  assert.equal(
    renderPrompt('events/routine-trigger-scheduled', { routine: { schedule: '每小时' } }),
    '计划自动触发（每小时）',
  );
  const expected = [
    '【定时任务触发】',
    '任务名称：巡检一遍这个仓库',
    '触发方式：计划自动触发（每小时）',
    '当前时间：2026/11/11 10:00:00（Asia/Shanghai）',
    '',
    '任务内容：',
    '看一遍 git status',
    '',
    '请独立完成上述任务。',
    '',
    '关于结果如何汇报（重要）：',
    '- 一切正常、没有需要人处理的事：**不要输出任何内容**，直接结束本轮。空回复就是“静默”，平台不会向你的主对话投递任何消息。',
    '- 一定要显式声明本次无需汇报：整条回复只写 `[SILENT]`（不要写字、不要写解释）。',
    '- 有结论、有异常、有需要用户知道的变化：写清楚完整摘要，它会自动通知到你的主对话。',
    '- 不要写“（无内容）”“（无异常，按约定静默）”这类占位文字——需要说话时就说清楚，不需要就空着。',
  ].join('\n');
  const rendered = renderPrompt('events/routine', {
    routine: {
      title: '巡检一遍这个仓库',
      trigger: '计划自动触发（每小时）',
      now: '2026/11/11 10:00:00',
      timezone: 'Asia/Shanghai',
      prompt: '看一遍 git status',
    },
  });
  assert.equal(rendered, expected);
  // 任务正文由用户写，里面的 {{ 不能被吃掉（渲染器单次替换）。
  assert.ok(
    renderPrompt('events/routine', {
      routine: { title: 't', trigger: '手动立即触发', now: 'n', timezone: 'z', prompt: '照 {{routine.title}} 写' },
    }).includes('照 {{routine.title}} 写'),
  );
});

test('工作记忆提炼器的 system 提示：行数 / 长度 / 转义与收尾逐字不变', () => {
  const text = renderPrompt('memory/distill-system');
  assert.equal(text.split('\n').length, 22);
  assert.equal(text.length, 1488);
  assert.ok(text.startsWith('你是 Bot 任务结束后的「工作记忆提炼器」（Hermes 学习循环）。'));
  // 例子里的 JSON 带**字面**的 \n（两个字符）：搬进 md 时不能被解释成真换行。
  assert.ok(text.includes('"content":"- 要点1...\\n- 要点2...'));
  assert.ok(text.endsWith('","summary":"可选：确需留在 L1 的一句高频红线摘要（<=120字）；不需要则省略"}`'));
  assert.ok(!text.includes('{{'));
});
