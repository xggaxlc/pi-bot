/**
 * P-d 门禁：**点过名的工具不许延迟**（`docs/archive/refactor/10-spec-phase3.md` §2 第 3 条）。
 *
 * 判据直接从黄金快照里读**实际发给模型的请求体**：system 文本里出现的每个工具名，必须出现在同一份快照的 tools
 * 数组里。对不上就失败——那种状态是最坏的一种：提示词写着「用 `web_fetch`」，当轮却没有它，模型会去调一个它没有
 * 的工具（`unoffered`），用户看到的是「做不到 / 出错了」，而不是「先搜一下」。
 *
 * 为什么用快照而不是现场拼一份 `instructionsFor`：快照就是请求体的归一化副本（假 provider 截的），并且五个场景
 * （DM / Dev DM / 分身 / 工单 / 定时）各跑了一遍；现场拼一份只能证明那一种配置。
 *
 * 名字表来自**真注册表**（`platform.extensions`），不是快照里出现的那些：延迟的工具本来就不在 tools 数组里，
 * 拿 tools 数组当全集等于自己检查自己。写死一份名单也不行——新加一个延迟工具时，这个门禁就该自动盯上它。
 *
 * 已知的边界（写在这里，免得以后有人当成 bug）：这条门禁只看**工具名**。句子里说「用远程工具」而不点名
 * （`prompts/kernel/remote-environments.md` 的 `remote_*` 通配）它管不到——那是有意的：模型该先 `tool_search`。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOTS = path.join(REPO_ROOT, 'test/__snapshots__/prompts');
const SCENARIOS = ['assistant-dm', 'dev-dm', 'subagent', 'work-order', 'routine'] as const;

// `src/config.ts` 在 import 时就解析数据目录，所以先给它一个临时目录（同 `prompt-stability.test.ts`）。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-resident-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-resident-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');

after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

interface ParsedSnapshot {
  /** 归一化后的 system 全文（各段按快照里的顺序接起来）。 */
  system: string;
  /** 当轮提供的工具名，顺序即请求里的顺序。 */
  tools: string[];
}

/** 读一份快照：`=== system · <段>` 的正文接成 system，`=== tools（…）===` 的正文是 JSON 数组。 */
function readSnapshot(scenario: string): ParsedSnapshot {
  const file = path.join(SNAPSHOTS, `${scenario}.txt`);
  const text = fs.readFileSync(file, 'utf-8');
  const blocks = text.split(/^=== /m).slice(1);
  const systems: string[] = [];
  let tools: string[] = [];
  for (const block of blocks) {
    const label = block.slice(0, block.indexOf('==='));
    const body = block.slice(block.indexOf('===') + 3).replace(/^\n/, '');
    if (label.startsWith('system · ')) {
      systems.push(body.trimEnd());
      continue;
    }
    if (label.startsWith('tools')) {
      const start = body.indexOf('[');
      const end = body.lastIndexOf(']');
      assert.ok(start >= 0 && end > start, `${scenario}: tools 段里找不到 JSON 数组`);
      const parsed = JSON.parse(body.slice(start, end + 1)) as { function?: { name?: string } }[];
      tools = parsed.map((entry) => entry.function?.name ?? '').filter((name) => name !== '');
    }
  }
  assert.ok(systems.length > 0, `${scenario}: 快照里没有 system 段`);
  assert.ok(tools.length > 0, `${scenario}: 快照里没有 tools`);
  return { system: systems.join('\n'), tools };
}

/** 工具名在文本里出现：前后不能紧挨着标识符字符（`web_fetch` 不该在 `web_fetch_extra` 里被算成一次点名）。 */
function mentions(text: string, name: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(text);
}

/** 真注册表里的全部工具名。 */
function registeredToolNames(): string[] {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions;
  const names = new Set<string>();
  for (const extension of extensions.values()) {
    for (const tool of extension.tools ?? []) names.add(tool.name);
  }
  return [...names].sort();
}

test('system 里点过名的工具，必须在同一份快照的 tools 里（点过名的不许延迟）', () => {
  const registry = registeredToolNames();
  assert.ok(registry.length > 30, `注册表看起来没读到（只有 ${registry.length} 个工具）`);

  const problems: string[] = [];
  for (const scenario of SCENARIOS) {
    const { system, tools } = readSnapshot(scenario);
    const offered = new Set(tools);
    for (const name of registry) {
      if (!mentions(system, name)) continue;
      if (offered.has(name)) continue;
      problems.push(`${scenario}: 提示词点了名但这一轮没提供 -> ${name}`);
    }
  }
  assert.deepEqual(problems, [], `点过名的工具不许延迟：\n${problems.join('\n')}`);
});

test('延迟的那一档不在快照的请求体里（15 个 + env_list + list_secrets），常驻的那一档在', () => {
  const deferred = [
    'remote_bash',
    // S-g：`schedule_task` 拆成 9 个 `routine_*`，只留 `routine_list` 常驻，其余 8 个延迟。
    'routine_create',
    'routine_update',
    'routine_pause',
    'routine_resume',
    'routine_delete',
    'routine_run_now',
    'routine_cancel_run',
    'routine_history',
    'platform',
    'web_search',
    'web_fetch',
    'message_task',
    'cancel_task',
    'cancel_subagent',
    'env_list',
    'list_secrets',
  ];
  const resident = [
    'tool_search',
    'routine_list',
    'stop_all_work',
    'list_tasks',
    'get_task',
    'assign_task',
    'spawn_subagent',
    'send_file',
    'bash',
  ];
  for (const scenario of SCENARIOS) {
    const { system, tools } = readSnapshot(scenario);
    const offered = new Set(tools);
    for (const name of deferred) {
      assert.equal(offered.has(name), false, `${scenario}: ${name} 不该出现在请求体里`);
      assert.equal(mentions(system, name), false, `${scenario}: ${name} 也不该被提示词点名`);
    }
    for (const name of resident) {
      assert.ok(offered.has(name), `${scenario}: ${name} 必须常驻`);
    }
    // 延迟工具没有独立入口：提示词里必须留着那句「先 tool_search」。
    assert.ok(system.includes('先 `tool_search`'), `${scenario}: 少了那句「列表里没有的先 tool_search」`);
  }
});
