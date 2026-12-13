import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolRegistration } from '@earendil-works/pi-durable';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tiering-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tiering-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { buildExtensions, clampToolSearchLimit, toolSearchTruncationHint } =
  await import('../src/plugins/index.js');
const { executeRemoteBash } = await import('../src/plugins/remote-tools.js');
const { saveEnvironments } = await import('../src/domain/environments.js');
const { Platform } = await import('../src/runtime/platform.js');

const platform = new Platform();
await platform.start();
const extensions = buildExtensions(platform);

after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

function getTool(extName: string, toolName: string): ToolRegistration {
  const ext = extensions.get(extName);
  assert.ok(ext, `extension ${extName} must exist`);
  const found = ext.tools?.find((t) => t.name === toolName);
  assert.ok(found, `tool ${toolName} must exist in ${extName}`);
  return found;
}

function textOf(result: { output?: Array<{ type: string; text?: string }> }): string {
  return (result.output ?? []).map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join('\n');
}

test('tiering: remote_bash and stop_all_work are resident while env_list and the 6 rare tools are deferred', () => {
  assert.notEqual(getTool('remote-tools', 'remote_bash').deferred, true, 'remote_bash must be resident');
  assert.equal(getTool('remote-tools', 'env_list').deferred, true, 'env_list must stay deferred');

  const demoted: Array<[string, string]> = [
    ['skills', 'skill_save'],
    ['skills', 'skill_list'],
    ['bot-comm', 'share_workspace'],
    ['bot-comm', 'list_bots'],
    ['todo', 'todo_read'],
    ['memory', 'session_read'],
  ];
  for (const [extName, toolName] of demoted) {
    assert.equal(getTool(extName, toolName).deferred, true, `${toolName} must be deferred`);
  }

  const keptResident: Array<[string, string]> = [
    ['bot-comm', 'stop_all_work'],
    ['skills', 'skill_read'],
    ['todo', 'todo_write'],
    ['todo', 'todo_update'],
    ['memory', 'memory'],
    ['memory', 'memory_files'],
    ['memory', 'memory_search'],
  ];
  for (const [extName, toolName] of keptResident) {
    assert.notEqual(getTool(extName, toolName).deferred, true, `${toolName} must stay resident`);
  }
});

test('tool_search: returns already-offered resident tools hint when deferred misses', async () => {
  const toolSearch = getTool('tool-search', 'tool_search');
  const bash = getTool('shell', 'bash');
  const remoteBash = getTool('remote-tools', 'remote_bash');
  const read = getTool('coding', 'read');
  const webFetch = getTool('web', 'web_fetch');
  const listBots = getTool('bot-comm', 'list_bots');

  const fakeApi = {
    agent: async () => ({
      tools: [toolSearch, bash, remoteBash, read],
      deferred: [webFetch, listBots],
    }),
  } as never;

  const bashRes = await toolSearch.execute({ query: 'bash' }, fakeApi, BACKGROUND_CONTEXT);
  const bashText = textOf(bashRes);
  assert.match(bashText, /未找到新的延迟工具，但以下工具已在当前可用工具列表中，可直接调用（无需 tool_search）：/);
  assert.match(bashText, /^- bash: /m);
  assert.match(bashText, /^- remote_bash: /m);
  assert.equal(bashText.includes('- tool_search:'), false, 'must exclude tool_search itself');
  assert.equal(bashRes.control, undefined, 'no addTools control when deferred missed');

  // Exact resident match on remote_bash
  const remoteRes = await toolSearch.execute({ query: 'remote_bash' }, fakeApi, BACKGROUND_CONTEXT);
  assert.match(textOf(remoteRes), /^- remote_bash: /m);

  // Limit parameter caps returned resident hints
  const limitedRes = await toolSearch.execute({ query: 'bash', limit: 1 }, fakeApi, BACKGROUND_CONTEXT);
  const limitedMatches = textOf(limitedRes)
    .split('\n')
    .filter((line) => line.startsWith('- '));
  assert.equal(limitedMatches.length, 1);
  assert.match(limitedMatches[0]!, /^- bash: /);

  // When a deferred tool actually matches, upstream load path is preserved
  const deferredHit = await toolSearch.execute({ query: 'web_fetch' }, fakeApi, BACKGROUND_CONTEXT);
  assert.deepEqual((deferredHit.details as { loaded?: string[] })?.loaded, ['web_fetch']);
  assert.deepEqual(deferredHit.control?.addTools, ['web_fetch']);

  // Unmatched non-web_search query keeps upstream empty message
  const miss = await toolSearch.execute({ query: 'zzznonexistent' }, fakeApi, BACKGROUND_CONTEXT);
  assert.equal(textOf(miss), 'No matching tools found.');
});

test('tool_search: includes web_search removal hint for web_search / 搜索网页 / 联网搜索 queries', async () => {
  const toolSearch = getTool('tool-search', 'tool_search');
  const bash = getTool('shell', 'bash');
  const read = getTool('coding', 'read');
  const memSearch = getTool('memory', 'memory_search');
  const fakeApi = {
    agent: async () => ({
      tools: [toolSearch, bash, read, memSearch],
      deferred: [],
    }),
  } as never;

  for (const query of ['web_search', 'web search', 'WEB-SEARCH', '搜索网页', '联网搜索']) {
    const res = await toolSearch.execute({ query }, fakeApi, BACKGROUND_CONTEXT);
    const text = textOf(res);
    assert.match(
      text,
      /提示：内置 web_search 已移除；如需联网搜索，请用 tool_search 搜索已接入的联网 MCP 服务（如 exa）。/,
      `query="${query}" should trigger web_search hint`,
    );
  }
});

test('tool_search limit: clampToolSearchLimit 钳到 12，非法值回默认 8；截断提示只在顶满 12 时出现', () => {
  assert.equal(clampToolSearchLimit(undefined), 8, '缺省回默认 8');
  assert.equal(clampToolSearchLimit(null), 8);
  assert.equal(clampToolSearchLimit('12'), 8, '非数字回默认 8');
  assert.equal(clampToolSearchLimit(0), 8);
  assert.equal(clampToolSearchLimit(-3), 8);
  assert.equal(clampToolSearchLimit(1.5), 8, '非整数回默认 8');
  assert.equal(clampToolSearchLimit(Number.NaN), 8);
  assert.equal(clampToolSearchLimit(1), 1);
  assert.equal(clampToolSearchLimit(8), 8);
  assert.equal(clampToolSearchLimit(12), 12);
  assert.equal(clampToolSearchLimit(200), 12, '大于 12 钳到 12');

  const hint = toolSearchTruncationHint(12);
  assert.ok(hint, '顶满 12 需要提示');
  assert.match(hint, /已截断至 12 个/);
  assert.match(hint, /更精确的关键词（换更准的词）再搜/);
  assert.match(hint, /不要据此判断工具不存在/);
  assert.equal(toolSearchTruncationHint(11), null, '11 个不提示');
  assert.equal(toolSearchTruncationHint(8), null, '默认 8 个搜满不提示');
  assert.equal(toolSearchTruncationHint(0), null);
});

test('tool_search limit: 一次最多载入 12 个延迟工具，顶满 12 才追加截断提示', async () => {
  const toolSearch = getTool('tool-search', 'tool_search');
  const fakeTool = (name: string, description: string) => ({ name, description }) as never;
  const manyDeferred = Array.from({ length: 20 }, (_, i) => fakeTool(`alpha_tool_${i}`, `alpha helper tool ${i}`));
  const fakeApi = {
    agent: async () => ({ tools: [toolSearch], deferred: manyDeferred }),
  } as never;
  const loadedOf = (res: Awaited<ReturnType<typeof toolSearch.execute>>) =>
    (res.details as { loaded?: string[] } | undefined)?.loaded ?? [];

  const clamped = await toolSearch.execute({ query: 'alpha', limit: 200 }, fakeApi, BACKGROUND_CONTEXT);
  assert.equal(loadedOf(clamped).length, 12, 'limit 200 只载入 12 个');
  assert.equal(clamped.control?.addTools?.length, 12);
  assert.match(textOf(clamped), /已截断至 12 个/);
  assert.ok(textOf(clamped).endsWith(String(toolSearchTruncationHint(12))), '提示追加在输出末尾');

  const defaulted = await toolSearch.execute({ query: 'alpha' }, fakeApi, BACKGROUND_CONTEXT);
  assert.equal(loadedOf(defaulted).length, 8, '缺省仍是 8');
  assert.equal(textOf(defaulted).includes('已截断至 12 个'), false, '默认 8 个搜满不提示截断');

  for (const badLimit of [0, 1.5]) {
    const res = await toolSearch.execute({ query: 'alpha', limit: badLimit }, fakeApi, BACKGROUND_CONTEXT);
    assert.equal(loadedOf(res).length, 8, `limit ${badLimit} 回默认 8 而不是把上游报错抛给模型`);
  }

  const fewApi = {
    agent: async () => ({ tools: [toolSearch], deferred: manyDeferred.slice(0, 3) }),
  } as never;
  const few = await toolSearch.execute({ query: 'alpha', limit: 200 }, fewApi, BACKGROUND_CONTEXT);
  assert.equal(loadedOf(few).length, 3);
  assert.equal(textOf(few).includes('已截断至 12 个'), false, '要了 200 但总共只有 3 个，没有截断就不提示');
});

test('tool_search limit: 本地已挂工具提示路径同样封顶 12', async () => {
  const toolSearch = getTool('tool-search', 'tool_search');
  const offered = [
    toolSearch,
    ...Array.from({ length: 20 }, (_, i) => ({ name: `alpha_resident_${i}`, description: `alpha resident tool ${i}` }) as never),
  ];
  const fakeApi = {
    agent: async () => ({ tools: offered, deferred: [] }),
  } as never;

  const res = await toolSearch.execute({ query: 'alpha', limit: 200 }, fakeApi, BACKGROUND_CONTEXT);
  const lines = textOf(res)
    .split('\n')
    .filter((line) => line.startsWith('- alpha_resident_'));
  assert.equal(lines.length, 12, '本地 matchOfferedTools 路径也只返回 12 条');
});

test('remote_bash: heuristic validation rejects shell-like machine, empty machine, and empty command', async () => {
  saveEnvironments({
    'dev-vps': {
      id: 'dev-vps',
      name: 'Dev VPS',
      host: '10.0.0.1',
      port: 22,
      user: 'ubuntu',
      cwd: '/srv/app',
    },
    'prod-app': {
      id: 'prod-app',
      name: 'Prod App',
      host: '10.0.0.2',
      port: 22,
      user: 'ubuntu',
      cwd: '/srv/prod',
    },
  });

  let getEnvCalls = 0;
  const fakeServices = {
    botIdOf: () => undefined,
    store: { getBot: () => undefined },
    environmentsPool: {
      getRemoteExecutionEnv: () => {
        getEnvCalls += 1;
        throw new Error('should not reach getRemoteExecutionEnv on invalid args');
      },
    },
  } as never;

  // 1. Shell command passed into `machine`
  for (const badMachine of ['ls -la /tmp', '/usr/bin/uptime', 'echo ok && pwd', 'ps | grep node', 'cd /app; ls']) {
    const res = await executeRemoteBash({
      services: fakeServices,
      conversationId: '1',
      machine: badMachine,
      command: 'uptime',
    });
    assert.equal(res.isError, true, `machine=${JSON.stringify(badMachine)} should fail`);
    assert.match(res.text, /看起来像 Shell 命令，而不是远程机器 ID/);
    assert.match(res.text, /dev-vps, prod-app/);
    assert.match(res.text, /remote_bash\(machine="dev-vps", command="\.\.\."\)/);
  }

  // 2. Empty / whitespace `machine`
  for (const emptyMachine of ['', '   ']) {
    const res = await executeRemoteBash({
      services: fakeServices,
      conversationId: '1',
      machine: emptyMachine,
      command: 'uptime',
    });
    assert.equal(res.isError, true);
    assert.match(res.text, /machine 不能为空/);
    assert.match(res.text, /dev-vps, prod-app/);
    assert.match(res.text, /remote_bash\(machine="dev-vps", command="\.\.\."\)/);
  }

  // 3. Empty / whitespace `command`
  const remoteBash = getTool('remote-tools', 'remote_bash');
  for (const emptyCmd of ['', '   ']) {
    const res = await executeRemoteBash({
      services: fakeServices,
      conversationId: '1',
      machine: 'dev-vps',
      command: emptyCmd,
    });
    assert.equal(res.isError, true);
    assert.match(res.text, /command 不能为空/);

    const toolRes = await remoteBash.execute(
      { machine: 'dev-vps', command: emptyCmd },
      { conversationId: 1 } as never,
      BACKGROUND_CONTEXT,
    );
    assert.equal(toolRes.isError, true);
    assert.match(textOf(toolRes), /command 不能为空/);
  }

  assert.equal(getEnvCalls, 0, 'invalid args must never reach environmentsPool.getRemoteExecutionEnv');
});
