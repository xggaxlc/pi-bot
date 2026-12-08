import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { renderPrompt } from '../src/prompts/render.js';

/**
 * T-f：工具描述的形状（08-spec-prompt-dedup §2.2 / §2.4 / §2.5）。
 *
 * 段 1（D212）管五个超长描述的字数与「不列参数」；段 2（D215）把判据扩到**每一个工具**与**每一个参数**：
 * 前 4 例只读 `prompts/tools/*.md` 的文本，后 5 例直接读真注册表（`platform.extensions`）里的 schema
 * —— 延迟的那 16 个工具不在快照里，但它们同样要过这两条。
 *
 * 判据只描述**文字本身**的性质，不看实现：
 *   1. 每个描述不超过 `LIMITS` 里的字数。`≤ 90` 是这一段的硬目标；`spawn_subagent` 是唯一例外（§2.4 定稿
 *      108 字）—— 它必须同时装下「什么时候用」「任务会话 / 分身会话 / 定时执行里不要调用」「spec 必须自包含」和唯一
 *      被允许的行为句（「说完就停」），压到 90 就得删掉规格要求保留的内容。
 *   2. 是中文：没有英文散文。工具名、参数名、`mode` 枚举值仍是英文标识符，所以只拦常用虚词。
 *   3. 不复述参数：路径 / 类型 / 大小这类约束交给 schema 的参数 description（段 2 补齐），描述里最多留一句
 *      「见参数」，不列清单、不举长例子。
 *
 * 变化方向：字数只会往下压。要把某条上限调大，先改规格 §2.4 的表，再改这里的数字。
 */
const LIMITS: Record<string, number> = {
  send_file: 90,
  spawn_subagent: 108,
  message_task: 90,
  report_to_user: 90,
  cancel_task: 90,
};

/**
 * 段 2 的硬上限（§2.2 第 1 条，按工单收窄到 90）：描述只说「什么时候用 / 什么时候不用」，参数细节进 schema。
 * 例外必须在这里逐条写清理由 —— `例外表不是摆设` 那例会反查（还在超限、理由非空），否则红。
 */
const GLOBAL_LIMIT = 90;

const OVER_LIMIT: Record<string, { limit: number; reason: string }> = {
  spawn_subagent: {
    limit: 108,
    reason:
      '规格 §2.4 在 D260 后实为 108：要同时装下「什么时候用」「任务会话 / 分身会话 / 定时执行里不要调用」「spec 必须自包含」和唯一被允许的行为句（说完就停）；压到 90 必须删掉规格要求保留的一条',
  },
  bash: {
    limit: 128,
    reason:
      'PR #779 后台命令托管：需同时保留「合并输出 / 留最后 400 行 / 16KB / read·glob·grep·list_dir / 改文件用 edit」旧语义，并点名 background / waitSec / daemon 三个后台参数；压到 90 必须删掉其中一条硬约束',
  },
  remote_bash: {
    limit: 132,
    reason:
      'PR #779 后台命令托管：需同时保留「返回合并的 stdout/stderr / 危险命令拦截 / 不回退本机 / 不带 Bot 凭据 / 需要时用会话绑定的 bash」旧语义，并点名 background / waitSec / daemon 三个后台参数；压到 90 做不到',
  },
  codemode: {
    limit: 2445,
    reason:
      '上游 @earendil-works/pi-durable 提供的 QuickJS 沙盒编程工具，描述含 globals/store/load/models 完整 API 契约（英文原样保留以防翻译漂移），仅在启用 codemode 插件时暴露给模型',
  },
};

/** 常用英文虚词。工具名 / 参数名是英文标识符，不在拦截范围里。 */
const ENGLISH_PROSE = /\b(?:the|and|that|this|when|with|from|into|only|after|before|does|doesn't|must)\b/i;

test('五个超长工具描述都不超过目标字数，且是中文', () => {
  for (const [name, limit] of Object.entries(LIMITS)) {
    const text = renderPrompt(`tools/${name}`);
    const length = Array.from(text).length;
    assert.ok(length <= limit, `${name} 的描述 ${length} 字，超过 ${limit}：${text}`);
    assert.doesNotMatch(text, ENGLISH_PROSE, `${name} 的描述里还有英文散文：${text}`);
    assert.equal(text.includes('\n'), false, `${name} 的描述应当是一段，不分行：${text}`);
  }
});

test('send_file：安全约束没为了短丢掉，参数清单也没搬回描述里', () => {
  const text = renderPrompt('tools/send_file');
  for (const must of ['工作目录', '软链', '目录', '空文件', '密钥', '脚本']) {
    assert.ok(text.includes(must), `send_file 的描述里少了「${must}」：${text}`);
  }
  // 参数约束由 schema 承载（§2.2 第 2 条）：不再复述 path / caption，也不再列大小与张数。
  for (const gone of ['path', 'caption', 'MB', 'lightbox', 'Deliver']) {
    assert.equal(text.includes(gone), false, `send_file 的描述里又出现了「${gone}」：${text}`);
  }
});

test('spawn_subagent：必须保留的边界与唯一被允许的行为句都还在', () => {
  const text = renderPrompt('tools/spawn_subagent');
  for (const must of ['任务会话', '分身会话', 'spec 必须自包含', '定时任务', '已转到后台，完成后会回来']) {
    assert.ok(text.includes(must), `spawn_subagent 的描述里少了「${must}」：${text}`);
  }
  // C1-e 的 `continueId` 不写进描述（§2.4），改由参数说明承载。
  assert.equal(text.includes('continueId'), false, `spawn_subagent 的描述里又出现 continueId：${text}`);
});

test('§2.5：spawn_subagent 的返回值只说事实，不再下指令', () => {
  const text = renderPrompt('events/spawn-result', { run: { id: 'sa1', title: '快照分身' } });
  assert.equal(text, '已启动分身 #sa1（「快照分身」）。它在后台跑，完成后会回到这个会话。');
  // 停止只留两处：工具描述（§2.4 那句）与 DM 的 system（`prompts/thread/dm.md`）。
  for (const gone of ['现在收尾', '已转到后台', '不要再调用工具']) {
    assert.equal(text.includes(gone), false, `spawn_subagent 的返回值里又出现「${gone}」：${text}`);
  }
});

// -----------------------------------------------------------------------------
// 段 2（D215）：整张注册表 —— 每个工具的描述、每个参数的描述
// -----------------------------------------------------------------------------

/**
 * 真注册表，不是快照里出现的那 25 个：延迟的 16 个（`platform` / `routine_*` / `web_*` / `remote_bash` …）同样
 * 要有参数描述，它们只是不进当轮请求体。`src/config.ts` 在 import 时就解析数据目录，所以先给它一个临时目录
 * （同 `prompt-stability.test.ts` / `prompt-resident-tools.test.ts`）。
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tool-desc-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tool-desc-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');

after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

interface SchemaNode {
  type?: string;
  description?: string;
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  required?: string[];
  additionalProperties?: unknown;
}

interface RegisteredTool {
  name: string;
  description?: string;
  parameters?: SchemaNode;
  deferred?: boolean;
  callers?: string[];
}

function isModelCallable(tool: RegisteredTool): boolean {
  return !tool.callers || tool.callers.includes('model');
}

/** 注册表里的全部工具，按名字排序。MCP 的记在 `mcp` 扩展下（描述由外部服务器给，本仓库说了不算）。 */
function registeredTools(): { extension: string; tool: RegisteredTool }[] {
  const extensions = (platform as unknown as { extensions: Map<string, { name: string; tools?: RegisteredTool[] }> })
    .extensions;
  const rows: { extension: string; tool: RegisteredTool }[] = [];
  for (const extension of extensions.values()) {
    for (const tool of extension.tools ?? []) rows.push({ extension: extension.name, tool });
  }
  return rows.sort((a, b) => a.tool.name.localeCompare(b.tool.name));
}

function findTool(name: string): RegisteredTool {
  const found = registeredTools().find((row) => row.tool.name === name);
  assert.ok(found, `注册表里没有 ${name}`);
  return found.tool;
}

/**
 * 缺描述的参数位置（`tool.param`、`tool.arr[].inner`）。
 *
 * 只要求**具名参数**有描述，容器（`items` 那个匿名对象）不要求：`edits` 的说明挂在数组上，`items` 只是个壳。
 * 递归是必需的 —— `edit.edits[].oldText`、`todo_write.items[].status`、`skill_save.files[].path` 这些嵌套参数
 * 模型同样看得到，只扫一层会漏掉它们。
 */
function missingParameterDescriptions(properties: Record<string, SchemaNode> | undefined, prefix: string): string[] {
  const out: string[] = [];
  for (const [name, child] of Object.entries(properties ?? {})) {
    const at = `${prefix}.${name}`;
    if (typeof child.description !== 'string' || child.description.trim() === '') out.push(at);
    out.push(...missingParameterDescriptions(child.properties, at));
    out.push(...missingParameterDescriptions(child.items?.properties, `${at}[]`));
  }
  return out;
}

test('每个工具描述都不超过 90 字（唯一例外 spawn_subagent / 108，见 OVER_LIMIT）', () => {
  const rows = registeredTools();
  assert.ok(rows.length >= 40, `注册表看起来没读到（只有 ${rows.length} 个工具）`);
  const over: string[] = [];
  for (const { extension, tool } of rows) {
    if (extension === 'mcp') continue;
    if (!isModelCallable(tool)) continue;
    const limit = OVER_LIMIT[tool.name]?.limit ?? GLOBAL_LIMIT;
    const text = tool.description ?? '';
    const length = Array.from(text).length;
    if (length === 0) over.push(`${tool.name}: 没有 description`);
    else if (length > limit) over.push(`${tool.name}: ${length} 字，超过 ${limit}`);
  }
  assert.deepEqual(over, [], `工具描述超字数（参数细节该进 schema，不该进描述）：\n${over.join('\n')}`);
});

test('例外表不是摆设：每条都还在超 90、理由具体，且没有多余条目', () => {
  for (const [name, entry] of Object.entries(OVER_LIMIT)) {
    const tool = findTool(name);
    const length = Array.from(tool.description ?? '').length;
    assert.ok(length > GLOBAL_LIMIT, `${name} 现在只有 ${length} 字，已经不超 ${GLOBAL_LIMIT} 了：把例外删掉`);
    assert.equal(length, entry.limit, `${name} 的字数（${length}）与例外表写的 ${entry.limit} 对不上`);
    assert.ok(entry.reason.trim().length >= 20, `${name} 的例外理由太短，写清为什么不能压到 ${GLOBAL_LIMIT}`);
  }
});

test('每个参数都有非空 description（含 items 里的嵌套参数）', () => {
  const problems: string[] = [];
  const tools = registeredTools().filter((row) => row.extension !== 'mcp' && isModelCallable(row.tool));
  for (const { tool } of tools) problems.push(...missingParameterDescriptions(tool.parameters?.properties, tool.name));
  assert.deepEqual(problems, [], `这些参数没有 description：\n${problems.join('\n')}`);
  // 数字只用来发现「扫描器扫空了」：今天 41 个工具 / 108 个参数。只增不减，减了要在这里说明。
  // 114 → 108：提示词抽离收尾去掉了 memory / memory_files 的 6 个 snake_case 别名参数（`test/memory-tool-params.test.ts`）。
  const total = tools.reduce((sum, row) => sum + Object.keys(row.tool.parameters?.properties ?? {}).length, 0);
  assert.ok(total >= 108, `参数总数只有 ${total}，注册表或扫描器有问题`);
});

test('send_file：大小与类型限制写在 path 的参数描述里（段 1 从描述里删掉的那部分）', () => {
  const tool = findTool('send_file');
  const text = tool.parameters?.properties?.path?.description ?? '';
  for (const must of ['视频', '1GB', '8 个', '软链', '目录', '空文件', '密钥', '脚本']) {
    assert.ok(text.includes(must), `send_file.path 的描述里少了「${must}」：${text}`);
  }
  // 别把限制搬回工具描述：那里仍是一句「见参数」（段 1 的字数判据继续有效）。
  assert.equal((tool.description ?? '').includes('GB'), false, `send_file 的描述里又出现 GB：${tool.description}`);
  assert.equal((tool.description ?? '').includes('MB'), false, `send_file 的描述里又出现 MB：${tool.description}`);
});

test('acp_run：timeout / maxDuration 的说明用常量拼出数字（不写死）', async () => {
  const {
    ACP_DEFAULT_TIMEOUT_SEC,
    ACP_MAX_TIMEOUT_SEC,
    ACP_RUN_DEFAULT_WALL_CLOCK_SEC,
    ACP_MAX_TURN_WALL_CLOCK_SEC,
  } = await import('../src/domain/acp-config.js');
  const timeout = findTool('acp_run').parameters?.properties?.timeout?.description ?? '';
  const maxDuration = findTool('acp_run').parameters?.properties?.maxDuration?.description ?? '';
  for (const n of [ACP_DEFAULT_TIMEOUT_SEC, ACP_MAX_TIMEOUT_SEC]) {
    assert.ok(timeout.includes(String(n)), `acp_run.timeout 的说明里少了常量值 ${n}：${timeout}`);
  }
  for (const n of [ACP_RUN_DEFAULT_WALL_CLOCK_SEC, ACP_MAX_TURN_WALL_CLOCK_SEC]) {
    assert.ok(maxDuration.includes(String(n)), `acp_run.maxDuration 的说明里少了常量值 ${n}：${maxDuration}`);
  }
});

test('spawn_subagent.continueId 与 message_task.mode 的三个取值都有各自的说明（C1-e / 段 2 点名项）', () => {
  const continueId = findTool('spawn_subagent').parameters?.properties?.continueId?.description ?? '';
  assert.ok(continueId.includes('runId'), `continueId 的说明没说要填 runId：${continueId}`);
  const mode = findTool('message_task').parameters?.properties?.mode?.description ?? '';
  for (const value of ['steer', 'followUp', 'interrupt']) {
    assert.ok(mode.includes(value), `message_task.mode 的说明里少了「${value}」：${mode}`);
  }
});

test('上游的 read / write / edit / bash / tool_search：只换文字，schema 仍是开着的对象', () => {
  // 这五个来自 `@earendil-works/pi-durable`（`createEditTool()` 那一档）：仓库里没有它们的文本，只能在包装时覆盖
  // description / 参数说明。**行为不能跟着变**：上游 schema 是 `open: true`（允许额外参数），包装后必须还是。
  const expectedRequired: Record<string, string[]> = {
    read: ['path'],
    write: ['path', 'content'],
    edit: ['path', 'edits'],
    bash: ['command'],
    tool_search: ['query'],
  };
  for (const [name, required] of Object.entries(expectedRequired)) {
    const parameters = findTool(name).parameters ?? {};
    assert.equal(parameters.type, 'object', `${name} 的 schema 不是对象`);
    assert.notEqual(parameters.additionalProperties, false, `${name} 的 schema 被关成封闭对象了（上游是 open: true）`);
    assert.deepEqual(parameters.required ?? [], required, `${name} 的必填项变了`);
  }
});

test('规格 §2.4 点名的那两句：edit 46 字、platform 76 字，逐字如此', () => {
  assert.equal(
    findTool('edit').description,
    '用精确替换改一个文件。两处改动碰在一起时合成一次替换，不要交叠。路径和每处替换的约束见参数。',
  );
  assert.equal(Array.from(findTool('edit').description ?? '').length, 46);
  assert.equal(
    findTool('platform').description,
    '管理 Bot、分组，并查看模型目录。写操作属于不可逆破坏性变更，执行前须向用户说明并获确认；不要用它派任务或发消息。各 action 用法详见参数说明。',
  );
  assert.equal(Array.from(findTool('platform').description ?? '').length, 76);
});
