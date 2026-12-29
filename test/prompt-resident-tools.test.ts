/**
 * P-d / D241 门禁：**点过名的工具不许延迟**（10-spec-phase3 §2 第 3 条，D241 允许专用延迟索引节）。
 *
 * 判据直接从黄金快照里读**实际发给模型的请求体**：除「## 需要先 `tool_search` 才可用的工具」索引节外，
 * system 文本里出现的每个工具名，必须出现在同一份快照的 tools 数组里。对不上就失败——那种状态是最坏的一种：
 * 提示词写着「用 `web_fetch`」，当轮却没有它，模型会去调一个它没有的工具（`unoffered`），用户看到的是「做不到 / 出错了」，
 * 而不是「先搜一下」。
 *
 * D241 补充：在能力清单末尾集中索引 20 个内置延迟工具名，明确告知模型须先 `tool_search`。
 * 该节内部点名合法，但该节之外依然严禁私自点名延迟工具。
 *
 * 为什么用快照而不是现场拼一份 `instructionsFor`：快照就是请求体的归一化副本（假 provider 截的），并且五个场景
 * （DM / Dev DM / 分身 / 工单 / 定时）各跑了一遍；现场拼一份只能证明那一种配置。
 *
 * 名字表来自**真注册表**（`platform.extensions`），不是快照里出现的那些：延迟的工具本来就不在 tools 数组里，
 * 拿 tools 数组当全集等于自己检查自己。写死一份名单也不行——新加一个延迟工具时，这个门禁就该自动盯上它。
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
  /** 当轮常驻工具的 description 原文（name + description），防常驻工具描述直接诱导调用延迟工具。 */
  toolDescriptions: { name: string; description: string }[];
}

/** 读一份快照：`=== system · <段>` 的正文接成 system，`=== tools（…）===` 的正文是 JSON 数组。 */
function readSnapshot(scenario: string): ParsedSnapshot {
  const file = path.join(SNAPSHOTS, `${scenario}.txt`);
  const text = fs.readFileSync(file, 'utf-8');
  const blocks = text.split(/^=== /m).slice(1);
  const systems: string[] = [];
  let tools: string[] = [];
  let toolDescriptions: { name: string; description: string }[] = [];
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
      const parsed = JSON.parse(body.slice(start, end + 1)) as {
        function?: { name?: string; description?: string };
      }[];
      tools = parsed.map((entry) => entry.function?.name ?? '').filter((name) => name !== '');
      toolDescriptions = parsed
        .map((entry) => ({
          name: entry.function?.name ?? '',
          description: entry.function?.description ?? '',
        }))
        .filter((entry) => entry.name !== '' && entry.description !== '');
    }
  }
  assert.ok(systems.length > 0, `${scenario}: 快照里没有 system 段`);
  assert.ok(tools.length > 0, `${scenario}: 快照里没有 tools`);
  return { system: systems.join('\n'), tools, toolDescriptions };
}

/** 工具名在文本里出现：前后不能紧挨着标识符字符（`web_fetch` 不该在 `web_fetch_extra` 里被算成一次点名）。 */
function mentions(text: string, name: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(text);
}

/**
 * 剥除 `<skills>` 索引行首的技能 slug（如 `- swarm (builtin): `）：那里点的是供 `skill_read` 使用的技能名，
 * 不是工具调用；技能描述正文及提示词其他区域仍完整接受延迟工具名扫描。
 */
function stripSkillCatalogSlugs(text: string): string {
  return text.replace(/^- [a-z0-9-]+ \((?:builtin|bot|shared|agents)\): /gm, '- <skill>: ');
}

/** 剥除 D241 延迟工具索引块，只保留常规提示词文本，用于检查非索引区是否违规点名延迟工具。 */
function stripDeferredToolsIndex(system: string): string {
  return stripSkillCatalogSlugs(
    system.replace(/## 需要先 `tool_search` 才可用的工具[\s\S]*?(?=\n<\/capabilities>|\n## |\n平台所有合法能力|\n===|$)/, ''),
  );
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

test('system 里点过名的工具，除「需要先 tool_search 才可用」索引外必须在同一份快照的 tools 里（D174 / D241）', () => {
  const registry = registeredToolNames();
  assert.ok(registry.length > 30, `注册表看起来没读到（只有 ${registry.length} 个工具）`);

  const problems: string[] = [];
  for (const scenario of SCENARIOS) {
    const { system, tools, toolDescriptions } = readSnapshot(scenario);
    const offered = new Set(tools);
    const cleanSystem = stripDeferredToolsIndex(system);
    for (const name of registry) {
      if (offered.has(name)) continue;
      if (mentions(cleanSystem, name)) {
        problems.push(`${scenario}: 提示词（非延迟索引区）点了名但这一轮没提供 -> ${name}`);
      }
      for (const tool of toolDescriptions) {
        if (mentions(tool.description, name)) {
          problems.push(`${scenario}: 常驻工具 ${tool.name} 的 description 点了名但这一轮没提供 -> ${name}`);
        }
      }
    }
  }
  assert.deepEqual(problems, [], `点过名的工具不许延迟：\n${problems.join('\n')}`);
});

test('延迟的那一档不在快照的请求体里（32 个），常驻的那一档在，且延迟清单在索引中点名（D241）', async () => {
  const { removedToolNamesForThread, ROUTINE_SESSION_CAPABILITY_VIEW, TASK_OR_SUBAGENT_SESSION_CAPABILITY_VIEW } = await import(
    '../src/runtime/capabilities.js'
  );
  // 各快照场景对应的会话身份（与 scripts/prompt-snapshot.ts 的场景构造一致），用于算实际移除集（omit 减去 hideOnly）。
  const scenarioThread: Record<(typeof SCENARIOS)[number], { kind: string; taskId?: string }> = {
    'assistant-dm': { kind: 'dm' },
    'dev-dm': { kind: 'dm' },
    subagent: { kind: 'task', taskId: 'sa-snapshot' },
    'work-order': { kind: 'task', taskId: 'task-snapshot' },
    routine: { kind: 'task', taskId: 'sched:snapshot' },
  };
  const deferred = [
    'routine_create',
    'routine_update',
    'routine_pause',
    'routine_resume',
    'routine_delete',
    'routine_run_now',
    'routine_cancel_run',
    'routine_history',
    'message_task',
    'cancel_task',
    'cancel_subagent',
    'list_secrets',
    'list_bots',
    'share_workspace',
    'followup_set',
    'followup_cancel',
    'followup_list',
    'env_list',
    'web_fetch',
    'session_read',
    'todo_read',
    'skill_list',
    'skill_save',
    'skill_promote',
    'platform',
    'ext_inspect',
    'ext_save',
    'ext_test',
    'ext_apply',
    'ext_manage',
    'acp_list',
    'acp_run',
    'swarm',
    'swarm_post',
    'swarm_read',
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
    'remote_bash',
    'grep',
    'glob',
    'todo_write',
    'todo_update',
  ];
  for (const scenario of SCENARIOS) {
    const { system, tools } = readSnapshot(scenario);
    const offered = new Set(tools);
    const cleanSystem = stripDeferredToolsIndex(system);
    const indexSection = system.slice(system.indexOf('## 需要先 `tool_search` 才可用的工具'));
    const endOfIndex = indexSection.indexOf('</capabilities>');
    const deferredIndex = endOfIndex >= 0 ? indexSection.slice(0, endOfIndex) : indexSection;
    const omitted =
      scenario === 'routine'
        ? ROUTINE_SESSION_CAPABILITY_VIEW.omit
        : scenario === 'work-order' || scenario === 'subagent'
          ? TASK_OR_SUBAGENT_SESSION_CAPABILITY_VIEW.omit
          : undefined;
    for (const name of deferred) {
      assert.equal(offered.has(name), false, `${scenario}: ${name} 不该出现在请求体里`);
      assert.equal(mentions(cleanSystem, name), false, `${scenario}: ${name} 也不该在延迟索引之外被提示词点名`);
      if (omitted?.has(name)) {
        assert.equal(mentions(deferredIndex, name), false, `${scenario}: 被当前会话禁用的 ${name} 不该进延迟索引（D227/D231/D260）`);
      } else {
        assert.ok(mentions(deferredIndex, name), `${scenario}: ${name} 必须在延迟工具索引中点名供模型发现（D241）`);
      }
    }
    // 常驻工具中已被本会话真正移除的必须不在请求体 offered；其余常驻工具仍必须在 offered（不放宽非移除项）。
    const removedForScenario = new Set(removedToolNamesForThread(scenarioThread[scenario]));
    for (const name of resident) {
      assert.equal(offered.has(name), !removedForScenario.has(name), `${scenario}: ${name} 常驻/移除状态不符`);
    }
    // 延迟工具没有独立入口：提示词里必须留着那句「先 tool_search」。
    assert.ok(system.includes('先 `tool_search`'), `${scenario}: 少了那句「列表里没有的先 tool_search」`);
  }
});
