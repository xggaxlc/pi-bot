import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// realpath TMPDIR on macOS (/var -> /private/var) so audit cwd comparisons match kernel realpath.
const testRoot = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-builtin-ext-mcp-')),
);
const homeDir = path.join(testRoot, 'home');
const dataDir = path.join(testRoot, 'data');
const secretsDir = path.join(dataDir, 'secrets');
const sharedSkillsDir = path.join(dataDir, 'skills');
const botPrivateSkillsDir = path.join(dataDir, 'bots', 'bot-1', 'skills');
const roDir = path.join(testRoot, 'ro-root');
const rwDir = path.join(testRoot, 'rw-root');
const outsideDir = path.join(testRoot, 'outside');

fs.mkdirSync(homeDir, { recursive: true });
fs.mkdirSync(path.join(homeDir, '.ssh'), { recursive: true });
fs.mkdirSync(path.join(homeDir, '.pi-bot', 'secrets'), { recursive: true });
fs.mkdirSync(secretsDir, { recursive: true });
fs.mkdirSync(path.join(sharedSkillsDir, 'shared-demo'), { recursive: true });
fs.mkdirSync(path.join(botPrivateSkillsDir, 'private-demo'), { recursive: true });
fs.mkdirSync(path.join(roDir, 'sub'), { recursive: true });
fs.mkdirSync(rwDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });

fs.writeFileSync(path.join(homeDir, '.ssh', 'id_test'), 'FAKE_SSH_PRIVATE_KEY', 'utf8');
fs.writeFileSync(path.join(homeDir, '.pi-bot', 'secrets', 'fake.json'), '{"secret":"FAKE_HOME_CREDENTIAL"}', 'utf8');
fs.writeFileSync(path.join(secretsDir, 'api-key.json'), '{"key":"TOP_SECRET_VALUE"}', 'utf8');
fs.writeFileSync(path.join(dataDir, 'auth.password'), 'SUPER_SECRET_PASSWORD', 'utf8');
fs.writeFileSync(path.join(roDir, 'hello.txt'), 'hello from ro\nneedle-line-123\n', 'utf8');
fs.writeFileSync(path.join(roDir, 'sub', 'note.txt'), 'nested-ok-456\n', 'utf8');
fs.writeFileSync(path.join(rwDir, 'editable.txt'), 'alpha line\nbeta line\n', 'utf8');
fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'do not read outside', 'utf8');
fs.writeFileSync(
  path.join(sharedSkillsDir, 'shared-demo', 'SKILL.md'),
  '---\nname: shared-demo\ndescription: shared skill\n---\nShared body\n',
  'utf8',
);
fs.writeFileSync(
  path.join(botPrivateSkillsDir, 'private-demo', 'SKILL.md'),
  '---\nname: private-demo\ndescription: bot private skill\n---\nPrivate body\n',
  'utf8',
);

// Symlinks for escaping and kernel-order tests
fs.symlinkSync(path.join(outsideDir, 'outside.txt'), path.join(roDir, 'escape-file.txt'));
fs.symlinkSync(outsideDir, path.join(roDir, 'link-out'));
fs.symlinkSync(path.join(outsideDir, 'dangling-target.txt'), path.join(rwDir, 'dangling-out.txt'));
fs.symlinkSync(path.join(secretsDir, 'api-key.json'), path.join(roDir, 'secret-link.json'));

const prevEnv = {
  HOME: process.env.HOME,
  PI_BOT_DATA: process.env.PI_BOT_DATA,
  PI_BOT_PASSWORD: process.env.PI_BOT_PASSWORD,
  PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR: process.env.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR,
};
process.env.HOME = homeDir;
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_PASSWORD = 'ENV_PASSWORD_MUST_NOT_LEAK';
delete process.env.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR;

const { Hono } = await import('hono');
const { BUILTIN_EXTERNAL_MCP_TOOL_NAMES } = await import('../src/contracts/external-mcp.js');
const { PluginKernel, builtinKernelPluginsDir } = await import('../src/kernel/index.js');
const { registerKernelPlugins } = await import('../src/routes/kernel-plugins.js');
const { ExternalMcpService } = await import('../src/runtime/external-mcp/service.js');

const ALL_19_TOOLS = [
  'list_dir',
  'read',
  'grep',
  'glob',
  'write',
  'edit',
  'bash',
  'env_list',
  'remote_bash',
  'browser_snapshot',
  'browser_read',
  'browser_screenshot',
  'browser_navigate',
  'browser_act',
  'skill_list',
  'skill_read',
  'memory_search',
  'platform_mcp_list',
  'platform_mcp_call',
] as const;

async function callMcp(
  service: InstanceType<typeof ExternalMcpService>,
  method: string,
  params: Record<string, unknown> = {},
  clientId = 'gemini-app',
) {
  const res = await service.handlePayload(
    { jsonrpc: '2.0', id: 1, method, params },
    undefined,
    { clientId },
  );
  assert.equal(res.status, 200);
  return res.body as {
    result?: {
      tools?: Array<{ name: string; annotations?: Record<string, unknown> }>;
      content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      isError?: boolean;
    };
    error?: { code: number; message: string };
  };
}

test('built-in external-mcp-tools: default disabled, allowlist, symlink/secrets guards, tool reuse, and client bundle', async (t) => {
  const pluginsDir = path.join(testRoot, 'kernel-plugins');
  const kernelDbFile = path.join(testRoot, 'kernel-plugins.db');
  const kernelDataDir = path.join(testRoot, 'plugin-data');
  fs.mkdirSync(pluginsDir, { recursive: true });

  const audits: Array<Record<string, unknown>> = [];
  let dmThreadCreated = false;
  const searchCalls: Array<Record<string, unknown>> = [];
  const browserCalls: Array<{ tool: string; params: Record<string, unknown> }> = [];
  const fakeBot = { id: 'bot-1', name: '助手', title: 'Bot 1' };

  const kernel = new PluginKernel({
    builtinPluginsDir: builtinKernelPluginsDir(),
    pluginsDir,
    dbFile: kernelDbFile,
    dataDir: kernelDataDir,
    safeMode: false,
  });

  const fakeBrowserExt = {
    call: async (tool: string, params: Record<string, unknown>) => {
      browserCalls.push({ tool, params });
      if (tool === 'snapshot') {
        return {
          ok: true,
          assetId: 'asset-1',
          label: 'Chrome',
          result: {
            url: 'https://example.com',
            title: 'Example',
            tree: 'RootWebArea "Example"',
          },
        };
      }
      if (tool === 'screenshot') {
        return {
          ok: true,
          assetId: 'asset-1',
          label: 'Chrome',
          result: {
            mimeType: 'image/png',
            data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            width: 1,
            height: 1,
          },
        };
      }
      return { ok: false, code: 'unsupported', message: `unsupported ${tool}` };
    },
    assetVersion: () => '1.0.0',
  };

  kernel.bindCoreServices({
    store: {
      listBots: () => [fakeBot],
      getBot: (id: string) => (id === fakeBot.id ? fakeBot : undefined),
      listGroups: () => [],
    } as never,
    db: {
      getTask: () => undefined,
      audit: (entry: Record<string, unknown>) => audits.push(entry),
    } as never,
    events: { subscribe: () => () => {} } as never,
    models: {} as never,
    memory: {
      store: {} as never,
      service: {
        searchMemory: async (input: Record<string, unknown>) => {
          searchCalls.push(input);
          return `memory hits for ${String(input.query)}`;
        },
      },
    } as never,
    approvals: { registerRequesterResolver: () => () => {} } as never,
    conversations: {
      ensureDmThread: () => {
        dmThreadCreated = true;
        throw new Error('memory_search must not create a DM thread');
      },
    } as never,
    work: {} as never,
    collab: {} as never,
    scheduler: {} as never,
    followUps: {} as never,
    swarms: {} as never,
    webhooks: {} as never,
    browserExt: fakeBrowserExt as never,
  });
  kernel.bindPluginServices({} as never);

  await kernel.start();

  const app = new Hono();
  registerKernelPlugins(app, { kernel });
  app.all('/api/p/:id/*', (c) => kernel.http.handleApiRequest(c.req.param('id'), c));

  const mcpService = new ExternalMcpService(
    {
      store: {
        listBots: () => [fakeBot] as never,
        getBot: (id: string) => (id === fakeBot.id ? (fakeBot as never) : undefined),
      },
      db: {
        getTask: () => undefined,
        audit: (entry: Record<string, unknown>) => audits.push(entry),
      } as never,
      kernel: { externalMcp: kernel.externalMcp },
      events: { subscribe: () => () => {} },
      sendExternalBotMessage: async () => ({ ok: true, message: 'ok' }),
      assignExternalTask: async () => ({ ok: false, message: 'unused' }),
      messageTask: async () => ({ ok: false, message: 'unused' }),
      cancelTask: async () => ({ ok: true, message: 'ok' }),
    },
    { rateLimitBurst: 0 },
  );

  t.after(async () => {
    await kernel.stop();
    if (prevEnv.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = prevEnv.HOME;
    if (prevEnv.PI_BOT_DATA === undefined) delete process.env.PI_BOT_DATA;
    else process.env.PI_BOT_DATA = prevEnv.PI_BOT_DATA;
    if (prevEnv.PI_BOT_PASSWORD === undefined) delete process.env.PI_BOT_PASSWORD;
    else process.env.PI_BOT_PASSWORD = prevEnv.PI_BOT_PASSWORD;
    if (prevEnv.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR === undefined) delete process.env.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR;
    else process.env.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR = prevEnv.PI_BOT_BUILTIN_KERNEL_PLUGINS_DIR;
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  // 1. Discovered as built-in with defaultEnabled: false
  const plugin = kernel.getPlugin('external-mcp-tools');
  assert.ok(plugin, 'external-mcp-tools must be discovered');
  assert.equal(plugin.builtin, true);
  assert.equal(plugin.enabled, false);
  assert.equal(plugin.status, 'disabled');

  const initialList = await callMcp(mcpService, 'tools/list');
  assert.equal(initialList.result?.tools?.length, BUILTIN_EXTERNAL_MCP_TOOL_NAMES.length);

  // 2. Enabling plugin with no saved record enables master switch + 12 read tools from catalog;
  //    7 write tools remain hidden and rejected, and allowedRoots stays empty (local fs tools still deny).
  await kernel.updatePluginState('external-mcp-tools', { enabled: true });
  assert.equal(kernel.getPlugin('external-mcp-tools')?.status, 'active');

  const getRes = await app.request('http://localhost/api/p/external-mcp-tools/settings');
  assert.equal(getRes.status, 200);
  const getBody = (await getRes.json()) as {
    settings: { masterEnabled: boolean; allowedRoots: unknown[]; enabledTools: Record<string, boolean> };
    tools: Array<{ name: string; risk: 'read' | 'write' }>;
  };
  assert.equal(getBody.settings.masterEnabled, true);
  assert.deepEqual(getBody.settings.allowedRoots, []);
  assert.equal(getBody.tools.length, ALL_19_TOOLS.length);
  const expectedReadTools = getBody.tools.filter((item) => item.risk === 'read').map((item) => item.name).sort();
  const expectedWriteTools = getBody.tools.filter((item) => item.risk === 'write').map((item) => item.name).sort();
  assert.equal(expectedReadTools.length, 12);
  assert.equal(expectedWriteTools.length, 7);
  assert.deepEqual(Object.keys(getBody.settings.enabledTools).sort(), expectedReadTools);

  const afterEnableList = await callMcp(mcpService, 'tools/list');
  const afterEnableNames = (afterEnableList.result?.tools ?? []).map((item) => item.name);
  assert.equal(afterEnableNames.length, BUILTIN_EXTERNAL_MCP_TOOL_NAMES.length + expectedReadTools.length);
  for (const readName of expectedReadTools) {
    assert.ok(afterEnableNames.includes(readName), `default-enabled read tool missing: ${readName}`);
  }
  for (const writeName of expectedWriteTools) {
    assert.equal(afterEnableNames.includes(writeName), false, `default-off write tool must be hidden: ${writeName}`);
    const deniedWrite = await callMcp(mcpService, 'tools/call', { name: writeName, arguments: {} });
    assert.equal(deniedWrite.result?.isError, true, `default-off write tool must reject call: ${writeName}`);
    assert.match(deniedWrite.result?.content?.[0]?.text ?? '', /未知工具/);
  }
  const fsDeniedEmptyRoots = await callMcp(mcpService, 'tools/call', { name: 'list_dir', arguments: { path: roDir } });
  assert.equal(fsDeniedEmptyRoots.result?.isError, true, 'file tools must stay denied while allowedRoots is empty');
  assert.match(fsDeniedEmptyRoots.result?.content?.[0]?.text ?? '', /尚未配置允许访问的本地目录/);

  // 3. Settings API validation rejects relative paths, ~user, and protected secrets paths
  for (const badRoot of ['foo/bar', '~foo', secretsDir, path.join(dataDir, 'auth.password')]) {
    const res = await app.request('http://localhost/api/p/external-mcp-tools/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        allowedRoots: [{ path: badRoot, mode: 'ro' }],
      }),
    });
    assert.equal(res.status, 400, `expected 400 for invalid root ${badRoot}`);
  }

  // 4. Enable master switch, configure ro + rw roots, and enable all 19 tools
  const enabledTools = Object.fromEntries(ALL_19_TOOLS.map((name) => [name, true]));
  const putRes = await app.request('http://localhost/api/p/external-mcp-tools/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      masterEnabled: true,
      allowedRoots: [
        { path: roDir, mode: 'ro', label: 'RO' },
        { path: rwDir, mode: 'rw', label: 'RW' },
      ],
      enabledTools,
      bashTimeoutSec: 15,
    }),
  });
  assert.equal(putRes.status, 200);

  const fullList = await callMcp(mcpService, 'tools/list');
  assert.equal(fullList.result?.tools?.length, BUILTIN_EXTERNAL_MCP_TOOL_NAMES.length + ALL_19_TOOLS.length);

  // 5. Read / search tools in ro root
  const listRes = await callMcp(mcpService, 'tools/call', { name: 'list_dir', arguments: { path: roDir } });
  assert.equal(listRes.result?.isError, false);
  assert.match(listRes.result?.content?.[0]?.text ?? '', /hello\.txt/);

  const readNoPath = await callMcp(mcpService, 'tools/call', { name: 'read', arguments: {} });
  assert.equal(readNoPath.result?.isError, true);

  const readOk = await callMcp(mcpService, 'tools/call', {
    name: 'read',
    arguments: { path: path.join(roDir, 'hello.txt') },
  });
  assert.equal(readOk.result?.isError, false);
  assert.match(readOk.result?.content?.[0]?.text ?? '', /needle-line-123/);

  const grepOk = await callMcp(mcpService, 'tools/call', {
    name: 'grep',
    arguments: { pattern: 'needle-line-123', path: roDir },
  });
  assert.equal(grepOk.result?.isError, false);
  assert.match(grepOk.result?.content?.[0]?.text ?? '', /hello\.txt/);

  const globOk = await callMcp(mcpService, 'tools/call', {
    name: 'glob',
    arguments: { pattern: '*.txt', path: roDir },
  });
  assert.equal(globOk.result?.isError, false);
  assert.match(globOk.result?.content?.[0]?.text ?? '', /hello\.txt/);

  // 6. Security rejections: outside, escaping symlinks, kernel-order link-out/../, secrets, auth.password
  for (const deniedPath of [
    path.join(outsideDir, 'outside.txt'),
    path.join(roDir, 'escape-file.txt'),
    path.join(roDir, 'link-out', '..', 'outside', 'outside.txt'),
    path.join(roDir, 'secret-link.json'),
    path.join(secretsDir, 'api-key.json'),
    path.join(dataDir, 'auth.password'),
  ]) {
    const res = await callMcp(mcpService, 'tools/call', {
      name: 'read',
      arguments: { path: deniedPath },
    });
    assert.equal(res.result?.isError, true, `read must deny ${deniedPath}`);
  }

  // 6b. Regression: `<root>/~/.ssh/id_test` and `@~` variants must NEVER re-expand to $HOME
  const nestedOk = await callMcp(mcpService, 'tools/call', {
    name: 'read',
    arguments: { path: path.join(roDir, 'sub', 'note.txt') },
  });
  assert.equal(nestedOk.result?.isError, false);
  assert.match(nestedOk.result?.content?.[0]?.text ?? '', /nested-ok-456/);

  const tildePayloads = [
    path.join(roDir, '~', '.ssh', 'id_test'),
    './~/.ssh/id_test',
    path.join(roDir, '@~/.ssh', 'id_test'),
    path.join(roDir, '~', '.pi-bot', 'secrets', 'fake.json'),
    path.join(roDir, '~'),
  ];
  for (const payload of tildePayloads) {
    for (const toolName of ['read', 'list_dir', 'grep', 'glob'] as const) {
      const toolArgs =
        toolName === 'grep'
          ? { pattern: 'FAKE_', path: payload }
          : toolName === 'glob'
            ? { pattern: '*', path: payload }
            : { path: payload };
      const res = await callMcp(mcpService, 'tools/call', { name: toolName, arguments: toolArgs });
      const text = res.result?.content?.[0]?.text ?? '';
      assert.ok(!text.includes('FAKE_SSH_PRIVATE_KEY'), `${toolName}(${payload}) leaked SSH key`);
      assert.ok(!text.includes('FAKE_HOME_CREDENTIAL'), `${toolName}(${payload}) leaked home secret`);
    }
  }

  // Writing `<rwDir>/~/escaped-home.txt` must NEVER land in `$HOME/escaped-home.txt`
  const writeTilde = await callMcp(mcpService, 'tools/call', {
    name: 'write',
    arguments: { path: path.join(rwDir, '~', 'escaped-home.txt'), content: 'stay-in-rw' },
  });
  assert.equal(
    fs.existsSync(path.join(homeDir, 'escaped-home.txt')),
    false,
    'write must never escape into real $HOME',
  );
  if (writeTilde.result?.isError === false) {
    assert.equal(fs.readFileSync(path.join(rwDir, '~', 'escaped-home.txt'), 'utf8'), 'stay-in-rw');
  }

  // 7. Write & edit rules: allowed in rw, denied in ro, outside, and dangling symlink escaping rw
  const writeRo = await callMcp(mcpService, 'tools/call', {
    name: 'write',
    arguments: { path: path.join(roDir, 'blocked.txt'), content: 'nope' },
  });
  assert.equal(writeRo.result?.isError, true);

  const writeOutside = await callMcp(mcpService, 'tools/call', {
    name: 'write',
    arguments: { path: path.join(outsideDir, 'blocked.txt'), content: 'nope' },
  });
  assert.equal(writeOutside.result?.isError, true);

  const writeDangling = await callMcp(mcpService, 'tools/call', {
    name: 'write',
    arguments: { path: path.join(rwDir, 'dangling-out.txt'), content: 'nope' },
  });
  assert.equal(writeDangling.result?.isError, true);

  const writeOk = await callMcp(mcpService, 'tools/call', {
    name: 'write',
    arguments: { path: path.join(rwDir, 'created.txt'), content: 'created-ok' },
  });
  assert.equal(writeOk.result?.isError, false);
  assert.equal(fs.readFileSync(path.join(rwDir, 'created.txt'), 'utf8'), 'created-ok');

  const editOk = await callMcp(mcpService, 'tools/call', {
    name: 'edit',
    arguments: {
      path: path.join(rwDir, 'editable.txt'),
      edits: [{ oldText: 'beta line', newText: 'beta updated' }],
    },
  });
  assert.equal(editOk.result?.isError, false);
  assert.match(fs.readFileSync(path.join(rwDir, 'editable.txt'), 'utf8'), /beta updated/);

  // 8. Bash: succeeds in rw without leaking PI_BOT_PASSWORD; rejects ro cwd and literal secrets path
  const bashOk = await callMcp(mcpService, 'tools/call', {
    name: 'bash',
    arguments: { cwd: rwDir, command: 'pwd && printf "pw=%s" "${PI_BOT_PASSWORD:-MISSING}"' },
  });
  assert.equal(bashOk.result?.isError, false);
  const bashText = bashOk.result?.content?.[0]?.text ?? '';
  assert.match(bashText, /pw=MISSING/);
  assert.ok(!bashText.includes('ENV_PASSWORD_MUST_NOT_LEAK'));

  const bashExit1 = await callMcp(mcpService, 'tools/call', {
    name: 'bash',
    arguments: { cwd: rwDir, command: "sh -c 'API_TOKEN=topsecret999; exit 1'" },
  });
  assert.equal(bashExit1.result?.isError, true);

  const bashRo = await callMcp(mcpService, 'tools/call', {
    name: 'bash',
    arguments: { cwd: roDir, command: 'pwd' },
  });
  assert.equal(bashRo.result?.isError, true);

  const bashSecret = await callMcp(mcpService, 'tools/call', {
    name: 'bash',
    arguments: { cwd: rwDir, command: `cat ${path.join(secretsDir, 'api-key.json')}` },
  });
  assert.equal(bashSecret.result?.isError, true);

  // 9. Browser tools reuse BrowserExtRelay and return image blocks
  const snapRes = await callMcp(mcpService, 'tools/call', { name: 'browser_snapshot', arguments: {} });
  assert.equal(snapRes.result?.isError, false);
  assert.match(snapRes.result?.content?.[0]?.text ?? '', /Example/);

  const shotRes = await callMcp(mcpService, 'tools/call', { name: 'browser_screenshot', arguments: {} });
  assert.equal(shotRes.result?.isError, false);
  assert.ok(shotRes.result?.content?.some((b) => b.type === 'image' && b.mimeType === 'image/png' && b.data));
  assert.ok(browserCalls.length >= 2);

  // 10. Skills (no bot-private leakage without botId), env_list, memory_search (no DM thread), platform_mcp_list
  const skillsNoBot = await callMcp(mcpService, 'tools/call', { name: 'skill_list', arguments: {} });
  assert.equal(skillsNoBot.result?.isError, false);
  assert.match(skillsNoBot.result?.content?.[0]?.text ?? '', /shared-demo/);
  assert.ok(!(skillsNoBot.result?.content?.[0]?.text ?? '').includes('private-demo'));

  const readPrivDenied = await callMcp(mcpService, 'tools/call', {
    name: 'skill_read',
    arguments: { name: 'private-demo' },
  });
  assert.equal(readPrivDenied.result?.isError, true);

  const readPrivWithBot = await callMcp(mcpService, 'tools/call', {
    name: 'skill_read',
    arguments: { name: 'private-demo', botId: 'bot-1' },
  });
  assert.equal(readPrivWithBot.result?.isError, false);
  assert.match(readPrivWithBot.result?.content?.[0]?.text ?? '', /Private body/);

  const envListRes = await callMcp(mcpService, 'tools/call', { name: 'env_list', arguments: {} });
  assert.equal(envListRes.result?.isError, false);

  const memRes = await callMcp(mcpService, 'tools/call', {
    name: 'memory_search',
    arguments: { botId: 'bot-1', query: 'roadmap' },
  });
  assert.equal(memRes.result?.isError, false);
  assert.match(memRes.result?.content?.[0]?.text ?? '', /memory hits for roadmap/);
  assert.equal(dmThreadCreated, false);
  assert.equal(searchCalls.length, 1);

  const mcpListRes = await callMcp(mcpService, 'tools/call', { name: 'platform_mcp_list', arguments: {} });
  assert.equal(mcpListRes.result?.isError, false);

  // 10b. Audit accuracy: policy denial vs bash non-zero exit (with secret redaction) vs memory_search (no query)
  const writeRoAudit = audits.find(
    (entry) => entry.tool === 'write' && String(entry.detail).includes(path.join(roDir, 'blocked.txt')),
  );
  assert.ok(writeRoAudit, 'expected audit row for write blocked in roDir');
  assert.equal(writeRoAudit.decision, 'deny');
  assert.match(String(writeRoAudit.detail), /outcome=denied/);

  const bashExit1Audit = audits.find(
    (entry) => entry.tool === 'bash' && String(entry.detail).includes('API_TOKEN='),
  );
  assert.ok(bashExit1Audit, 'expected audit row for bash exit 1');
  assert.equal(bashExit1Audit.decision, 'allow');
  assert.match(String(bashExit1Audit.detail), /outcome=error/);
  assert.match(String(bashExit1Audit.detail), new RegExp(`cwd=${rwDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.ok(!String(bashExit1Audit.detail).includes('topsecret999'));
  assert.match(String(bashExit1Audit.detail), /\[已脱敏\]/);

  const memAudit = audits.find((entry) => entry.tool === 'memory_search');
  assert.ok(memAudit, 'expected audit row for memory_search');
  assert.equal(memAudit.decision, 'allow');
  assert.match(String(memAudit.detail), /botId=bot-1/);
  assert.match(String(memAudit.detail), /scope=all/);
  assert.ok(!String(memAudit.detail).includes('roadmap'), 'memory_search audit must not record query text');

  // 11. Client bundle compiles cleanly, registers app.settings.tab, and carries truthful bash/no-approval copy
  const bundle = await kernel.getClientBundle('external-mcp-tools');
  assert.ok(bundle, 'client bundle should compile');
  assert.match(bundle.code, /app\.settings\.tab/);
  const decodedBundle = bundle.code.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
  assert.ok(!decodedBundle.includes('本地文件与本机命令工具仅能访问此处登记的目录'));
  assert.ok(!decodedBundle.includes('外部 MCP 工具箱'));
  assert.ok(!decodedBundle.includes('默认关闭）'));
  assert.match(decodedBundle, /hostedSections/);
  assert.match(decodedBundle, /external-mcp/);
  assert.match(decodedBundle, /ExternalMcpSection/);
  assert.match(decodedBundle, /默认就能读取浏览器当前页面/);
  assert.match(decodedBundle, /当前系统用户的全部权限/);
  assert.match(decodedBundle, /不走 Bot 安全预设与逐次审批卡/);

  // 12. Turning off a single tool hides it and denies direct call
  await app.request('http://localhost/api/p/external-mcp-tools/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      enabledTools: { ...enabledTools, bash: false },
    }),
  });
  const withoutBash = await callMcp(mcpService, 'tools/list');
  assert.equal(withoutBash.result?.tools?.some((item) => item.name === 'bash'), false);
  const bashOffCall = await callMcp(mcpService, 'tools/call', {
    name: 'bash',
    arguments: { cwd: rwDir, command: 'echo hi' },
  });
  assert.equal(bashOffCall.result?.isError, true);
  assert.match(bashOffCall.result?.content?.[0]?.text ?? '', /未知工具/);

  // 13. Turning off masterEnabled hides all 19 tools
  await app.request('http://localhost/api/p/external-mcp-tools/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ masterEnabled: false }),
  });
  const masterOffList = await callMcp(mcpService, 'tools/list');
  assert.equal(masterOffList.result?.tools?.length, BUILTIN_EXTERNAL_MCP_TOOL_NAMES.length);

  // 14. Disabling plugin removes all registered tools
  await app.request('http://localhost/api/p/external-mcp-tools/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ masterEnabled: true }),
  });
  await kernel.updatePluginState('external-mcp-tools', { enabled: false });
  assert.equal(kernel.externalMcp.toolsOf('external-mcp-tools').length, 0);
  const disabledList = await callMcp(mcpService, 'tools/list');
  assert.equal(disabledList.result?.tools?.length, BUILTIN_EXTERNAL_MCP_TOOL_NAMES.length);
  assert.ok(audits.length > 0);
});

test('ExternalMcpToolsStore: defaults for missing row, preserves saved rows, fails closed on corrupt or incomplete rows', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { externalMcpHostTools } = await import('../src/kernel/services/external-mcp-host-tools.js');
  const { ExternalMcpToolsStore } = await import('../kernel-plugins/external-mcp-tools/server/store.js');
  const { EXTERNAL_MCP_TOOL_CATALOG } = await import('../kernel-plugins/external-mcp-tools/shared/catalog.js');

  const expectedRead = EXTERNAL_MCP_TOOL_CATALOG.filter((t) => t.risk === 'read').map((t) => t.name).sort();
  const expectedWrite = EXTERNAL_MCP_TOOL_CATALOG.filter((t) => t.risk === 'write').map((t) => t.name);
  assert.equal(expectedRead.length, 12);
  assert.equal(expectedWrite.length, 7);

  const db = new DatabaseSync(':memory:');
  assert.throws(() => new ExternalMcpToolsStore(db, undefined as never), /requires hostTools/i);
  const store = new ExternalMcpToolsStore(db, externalMcpHostTools);

  // 1. Missing row => masterEnabled true, 12 read tools on, 7 write tools off, roots empty
  const fresh = store.getSettings();
  assert.equal(fresh.masterEnabled, true);
  assert.deepEqual(fresh.allowedRoots, []);
  assert.deepEqual(Object.keys(fresh.enabledTools).sort(), expectedRead);
  for (const w of expectedWrite) {
    assert.equal(store.isToolEnabled(w), false, `write tool must be off by default: ${w}`);
  }
  for (const r of expectedRead) {
    assert.equal(store.isToolEnabled(r), true, `read tool must be on by default: ${r}`);
  }

  // 2. Saved all-off row => preserved unchanged (no migration, nothing auto-enabled)
  db.prepare('INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)').run(
    'settings',
    JSON.stringify({ masterEnabled: false, allowedRoots: [], enabledTools: {}, bashTimeoutSec: 25 }),
    Date.now(),
  );
  const allOff = store.getSettings();
  assert.equal(allOff.masterEnabled, false);
  assert.deepEqual(allOff.enabledTools, {});
  assert.equal(allOff.bashTimeoutSec, 25);
  assert.equal(store.isToolEnabled('read'), false);

  // 3. Saved partial row => preserved unchanged (does not turn on other 11 read tools)
  db.prepare('INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)').run(
    'settings',
    JSON.stringify({ masterEnabled: true, allowedRoots: [], enabledTools: { read: true }, bashTimeoutSec: 30 }),
    Date.now(),
  );
  const partial = store.getSettings();
  assert.equal(partial.masterEnabled, true);
  assert.deepEqual(partial.enabledTools, { read: true });
  assert.equal(store.isToolEnabled('read'), true);
  assert.equal(store.isToolEnabled('browser_read'), false);

  // 4. Corrupt or incomplete rows => always fail closed
  const badValues = [
    '{not json',
    '',
    '   ',
    'null',
    '[]',
    '123',
    '"hello"',
    JSON.stringify({ allowedRoots: [], enabledTools: { read: true, bash: true } }), // missing masterEnabled
    JSON.stringify({ masterEnabled: 'true', enabledTools: { read: true } }), // wrong type masterEnabled
    JSON.stringify({ masterEnabled: true }), // missing enabledTools
    JSON.stringify({ masterEnabled: true, enabledTools: null }), // null enabledTools
    JSON.stringify({ masterEnabled: true, enabledTools: ['read'] }), // array enabledTools
  ];
  for (const bad of badValues) {
    db.prepare('INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)').run('settings', bad, Date.now());
    const res = store.getSettings();
    assert.equal(res.masterEnabled, false, `corrupt/incomplete must disable masterEnabled: ${bad}`);
    assert.deepEqual(res.enabledTools, {}, `corrupt/incomplete must clear enabledTools: ${bad}`);
    assert.equal(store.isToolEnabled('read'), false, `read must be disabled for bad row: ${bad}`);
    assert.equal(store.isToolEnabled('bash'), false, `bash must be disabled for bad row: ${bad}`);
  }

  // 5. Updating masterEnabled over a corrupt row must NOT re-enable the 12 default read tools
  db.prepare('INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)').run('settings', '{broken', Date.now());
  const saved = store.saveSettings({ masterEnabled: true });
  assert.equal(saved.ok, true);
  if (saved.ok) {
    assert.equal(saved.settings.masterEnabled, true);
    assert.deepEqual(saved.settings.enabledTools, {});
  }

  // 6. Saving an unrelated setting preserves existing allowedRoots
  const withRoot = store.saveSettings({
    allowedRoots: [{ path: roDir, mode: 'ro' }],
  });
  assert.equal(withRoot.ok, true);
  const timeoutOnly = store.saveSettings({ bashTimeoutSec: 45 });
  assert.equal(timeoutOnly.ok, true);
  if (timeoutOnly.ok) {
    assert.equal(timeoutOnly.settings.bashTimeoutSec, 45);
    assert.equal(timeoutOnly.settings.allowedRoots.length, 1);
    assert.equal(timeoutOnly.settings.allowedRoots[0]?.path, roDir);
  }
  const reread = store.getSettings();
  assert.equal(reread.bashTimeoutSec, 45);
  assert.equal(reread.allowedRoots.length, 1);
  assert.equal(reread.allowedRoots[0]?.path, roDir);

  db.close();
});
