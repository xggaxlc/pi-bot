import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { createRegistry } from '@earendil-works/pi-durable';
import { PATHS } from '../src/config.js';
import { PluginKernel } from '../src/kernel/index.js';
import { registerKernelPlugins } from '../src/routes/kernel-plugins.js';
import { authGuard } from '../src/routes/auth.js';
import { writeGuard } from '../src/routes/write-guard.js';
import { EventBus } from '../src/runtime/events.js';
import { createApprovals } from '../src/runtime/approvals.js';
import { BotDb } from '../src/db.js';
import { DomainStore } from '../src/domain/store.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePlugin(
  pluginsDir: string,
  manifest: Record<string, unknown>,
  entryCode: string,
  entryName?: string,
): string {
  const id = String(manifest.id);
  const dir = path.join(pluginsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  const file = entryName ?? String(manifest.entry ?? 'index.ts');
  fs.writeFileSync(path.join(dir, file), entryCode, 'utf8');
  return dir;
}

function makeKernel(options: { safeMode?: boolean } = {}) {
  const root = makeTempDir('pi-bot-kernel-test-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const dataDir = path.join(root, 'plugin-data');
  const dbFile = path.join(root, 'kernel-plugins.db');
  fs.mkdirSync(pluginsDir, { recursive: true });
  const events = new EventBus();
  const kernel = new PluginKernel({
    pluginsDir,
    dataDir,
    dbFile,
    safeMode: options.safeMode ?? false,
  });
  return { root, pluginsDir, dataDir, dbFile, events, kernel };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PluginKernel (Cordis microkernel)', () => {
  it('Group 1: out-of-order Cordis DI activates consumer when provider loads and cascades teardown on disable', async () => {
    const { pluginsDir, kernel } = makeKernel();
    try {
      // Consumer sorts before provider alphabetically ('alpha-consumer' < 'zebra-provider').
      writePlugin(
        pluginsDir,
        {
          id: 'alpha-consumer',
          name: 'Alpha Consumer',
          version: '1.0.0',
          description: 'Depends on greeter service',
          entry: 'index.ts',
          inject: ['greeter', 'http'],
        },
        `
        import { Hono, defineKernelPlugin } from 'pi-bot/kernel';
        export default defineKernelPlugin({
          apply(ctx) {
            const api = new Hono();
            api.get('/hello', (c) => c.json({ message: ctx.greeter.greet('pi-bot') }));
            ctx.effect(() => ctx.http.mountApi('alpha-consumer', api));
          },
        });
        `,
      );

      await kernel.presetPluginState('alpha-consumer', { enabled: true });
      await kernel.start();

      // Without provider, consumer stays pending and reports missing 'greeter'.
      let consumer = kernel.getPlugin('alpha-consumer');
      assert.ok(consumer);
      assert.equal(consumer.status, 'pending');
      assert.ok(consumer.missingServices.includes('greeter'));

      const app = new Hono();
      registerKernelPlugins(app, { kernel });
      let res = await app.request('/api/p/alpha-consumer/hello');
      assert.equal(res.status, 404);

      // Now add provider and reload it — Cordis automatically wakes alpha-consumer!
      writePlugin(
        pluginsDir,
        {
          id: 'zebra-provider',
          name: 'Zebra Provider',
          version: '1.0.0',
          description: 'Provides greeter service',
          entry: 'index.ts',
          provides: ['greeter'],
        },
        `
        import { defineKernelPlugin } from 'pi-bot/kernel';
        export default defineKernelPlugin({
          apply(ctx) {
            ctx.provide('greeter', { greet: (name) => 'hi ' + name });
          },
        });
        `,
      );

      await kernel.presetPluginState('zebra-provider', { enabled: true });
      await kernel.reloadPlugin('zebra-provider');
      consumer = kernel.getPlugin('alpha-consumer');
      const provider = kernel.getPlugin('zebra-provider');
      assert.equal(provider?.status, 'active');
      assert.equal(consumer?.status, 'active');
      assert.deepEqual(consumer?.missingServices, []);
      assert.ok(kernel.listServices().some((s) => s.name === 'greeter' && s.providerPluginId === 'zebra-provider'));

      res = await app.request('/api/p/alpha-consumer/hello');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { message: 'hi pi-bot' });

      // Disabling provider cascades teardown to consumer and drops the API route.
      await kernel.updatePluginState('zebra-provider', { enabled: false });
      assert.equal(kernel.getPlugin('zebra-provider')?.status, 'disabled');
      assert.equal(kernel.getPlugin('alpha-consumer')?.status, 'pending');
      res = await app.request('/api/p/alpha-consumer/hello');
      assert.equal(res.status, 404);
    } finally {
      await kernel.stop();
    }
  });

  it('Group 2: hot reload updates code and cleans up routes, pi-durable extension, ACP tool, and EventBus listeners', async () => {
    const { pluginsDir, events, kernel } = makeKernel();
    const registry = createRegistry();
    kernel.bindCoreServices({ events } as never);
    kernel.bindHarnessRuntime({ registry });

    const pluginSource = (tag: string) => `
      import { Hono, ToolTask, defineExtension, defineKernelPlugin, defineTool, hook, obj, section } from 'pi-bot/kernel';
      export default defineKernelPlugin({
        inject: ['events', 'http', 'harness', 'acp'],
        apply(ctx) {
          const seen = [];
          const off = ctx.events.subscribe((ev) => {
            if (ev.type === 'notice') seen.push('${tag}:' + ev.data.message);
          });
          ctx.effect(() => off);

          const api = new Hono();
          api.get('/ping', (c) => c.json({ tag: '${tag}', seen }));
          ctx.effect(() => ctx.http.mountApi('demo', api));

          const hookApp = new Hono();
          hookApp.post('/hook', (c) => c.json({ tag: '${tag}', accepted: true }));
          ctx.effect(() => ctx.http.mountWebhook('demo', hookApp));

          const ext = defineExtension({
            name: 'kernel:demo',
            tools: [
              defineTool({
                name: 'demo_echo',
                description: 'Echo tool ${tag}',
                parameters: obj({}),
                execute: async () => ({ output: [{ type: 'text', text: '${tag}' }] }),
              }),
            ],
            sections: [section('demo-sec', () => 'section:${tag}')],
            hooks: [hook(ToolTask, { beforeTool: () => undefined })],
          });
          ctx.effect(() => ctx.harness.registerExtension({
            pluginId: 'demo',
            extension: ext,
            toolRisks: { demo_echo: 'read' },
          }));

          ctx.effect(() => ctx.acp.registerTool({
            pluginId: 'demo',
            name: 'demo_acp_echo',
            description: 'ACP echo ${tag}',
            inputSchema: { type: 'object', properties: {} },
            risk: 'read',
            execute: async () => ({ text: '${tag}' }),
          }));
        },
      });
    `;

    try {
      writePlugin(
        pluginsDir,
        {
          id: 'demo',
          name: 'Demo Plugin',
          version: '1.0.0',
          description: 'Full lifecycle test',
          entry: 'index.ts',
        },
        pluginSource('v1'),
      );

      await kernel.presetPluginState('demo', { enabled: true });
      await kernel.start();
      const app = new Hono();
      registerKernelPlugins(app, { kernel });

      events.publish({ type: 'notice', data: { level: 'info', message: 'first' } });
      let pingRes = await app.request('/api/p/demo/ping');
      assert.equal(pingRes.status, 200);
      assert.deepEqual(await pingRes.json(), { tag: 'v1', seen: ['v1:first'] });

      let hookRes = await app.request('/api/webhooks/p/demo/hook', { method: 'POST' });
      assert.equal(hookRes.status, 200);
      assert.deepEqual(await hookRes.json(), { tag: 'v1', accepted: true });

      assert.equal(kernel.harness.hasTool('demo_echo'), true);
      assert.equal(kernel.acp.hasTool('demo_acp_echo'), true);
      assert.equal(kernel.harness.runtimeExtensionsForBot('bot-a').length, 1);
      assert.equal(kernel.acp.listToolsForContext({ botId: 'bot-a', conversationId: '1', sessionKind: 'dm' }).length, 1);

      // Update file on disk and hot-reload single plugin.
      fs.writeFileSync(path.join(pluginsDir, 'demo', 'index.ts'), pluginSource('v2'), 'utf8');
      const reloaded = await kernel.reloadPlugin('demo');
      assert.equal(reloaded?.status, 'active');

      // Publish again — only v2 listener should fire (no duplicate v1 listener).
      events.publish({ type: 'notice', data: { level: 'info', message: 'second' } });
      pingRes = await app.request('/api/p/demo/ping');
      assert.equal(pingRes.status, 200);
      assert.deepEqual(await pingRes.json(), { tag: 'v2', seen: ['v2:second'] });

      hookRes = await app.request('/api/webhooks/p/demo/hook', { method: 'POST' });
      assert.equal(hookRes.status, 200);
      assert.deepEqual(await hookRes.json(), { tag: 'v2', accepted: true });

      // Disable plugin — routes return 404, tools removed, listeners removed.
      await kernel.updatePluginState('demo', { enabled: false });
      assert.equal((await app.request('/api/p/demo/ping')).status, 404);
      assert.equal((await app.request('/api/webhooks/p/demo/hook', { method: 'POST' })).status, 404);
      assert.equal(kernel.harness.hasTool('demo_echo'), false);
      assert.equal(kernel.acp.hasTool('demo_acp_echo'), false);
      assert.equal(kernel.harness.runtimeExtensionsForBot('bot-a').length, 0);
      assert.equal(kernel.acp.listToolsForContext({ botId: 'bot-a', conversationId: '1', sessionKind: 'dm' }).length, 0);
    } finally {
      await kernel.stop();
    }
  });

  it('Group 3: cross-service composition (feishu + swarms), isolated DB/secrets, and fail-closed approval risks', async () => {
    const { pluginsDir, events, kernel } = makeKernel();
    const registry = createRegistry();
    const botDb = new BotDb(path.join(makeTempDir('pi-bot-db-'), 'bot.db'));
    const store = new DomainStore();
    const fakeFeishu = { service: { tag: 'feishu-svc' }, link: { tag: 'feishu-link' } };
    const fakeSwarms = { tag: 'swarms-svc' };
    kernel.bindCoreServices({
      store,
      db: botDb,
      events,
      feishu: fakeFeishu,
      swarms: fakeSwarms,
    } as never);
    kernel.bindHarnessRuntime({ registry });

    const approvals = createApprovals({
      db: botDb,
      events,
      store,
      whoIs: async () => ({
        bot: { id: 'bot-sec', name: 'SecBot', security: { preset: 'standard' } } as never,
      }),
      extensionToolRisk: (tool) => kernel.harness.toolRiskOf(tool) ?? kernel.acp.toolRiskOf(tool),
      isKernelTool: (tool) => kernel.harness.hasTool(tool) || kernel.acp.hasTool(tool),
    });

    try {
      writePlugin(
        pluginsDir,
        {
          id: 'feishu-swarm',
          name: 'Feishu Swarm Bridge',
          version: '1.0.0',
          description: 'Cross-service composition proof',
          entry: 'index.ts',
          inject: ['feishu', 'swarms', 'http', 'harness', 'acp', 'secrets', 'storage'],
        },
        `
        import { Hono, defineExtension, defineKernelPlugin, defineTool, obj } from 'pi-bot/kernel';
        export default defineKernelPlugin({
          apply(ctx) {
            const db = ctx.storage.openDb('feishu-swarm');
            db.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
            db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run('bridge', ctx.feishu.service.tag + '+' + ctx.swarms.tag);

            const sec = ctx.secrets.scoped('feishu-swarm');
            sec.set('BOT_TOKEN', 'secret-value-12345', 'Test token');

            const api = new Hono();
            api.get('/info', (c) => {
              const row = db.prepare('SELECT v FROM kv WHERE k = ?').get('bridge');
              return c.json({
                bridge: row.v,
                hasSecret: sec.get('BOT_TOKEN') === 'secret-value-12345',
                secretKeys: sec.list().map((s) => s.name),
              });
            });
            ctx.effect(() => ctx.http.mountApi('feishu-swarm', api));

            const ext = defineExtension({
              name: 'kernel:feishu-swarm',
              tools: [
                defineTool({
                  name: 'fs_read_status',
                  description: 'Read status',
                  parameters: obj({}),
                  execute: async () => ({ output: [{ type: 'text', text: 'read-ok' }] }),
                }),
                defineTool({
                  name: 'fs_mutate_room',
                  description: 'Mutate room (risk omitted -> fail-closed write)',
                  parameters: obj({}),
                  execute: async () => ({ output: [{ type: 'text', text: 'write-ok' }] }),
                }),
              ],
            });
            ctx.effect(() => ctx.harness.registerExtension({
              pluginId: 'feishu-swarm',
              extension: ext,
              toolRisks: { fs_read_status: 'read' },
            }));

            ctx.effect(() => ctx.acp.registerTool({
              pluginId: 'feishu-swarm',
              name: 'fs_acp_default_write',
              description: 'ACP tool without explicit risk',
              inputSchema: { type: 'object', properties: {} },
              execute: async () => ({ text: 'ok' }),
            }));
          },
        });
        `,
      );

      await kernel.presetPluginState('feishu-swarm', { enabled: true });
      await kernel.start();
      assert.equal(kernel.getPlugin('feishu-swarm')?.status, 'active');

      const app = new Hono();
      registerKernelPlugins(app, { kernel });
      const res = await app.request('/api/p/feishu-swarm/info');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        bridge: 'feishu-svc+swarms-svc',
        hasSecret: true,
        secretKeys: ['BOT_TOKEN'],
      });

      // Verify secret file lives strictly inside PATHS.secrets/plugins/ with 0600 permissions.
      const secretFile = path.join(PATHS.secrets, 'plugins', 'feishu-swarm.json');
      assert.ok(fs.existsSync(secretFile));
      const mode = fs.statSync(secretFile).mode & 0o777;
      assert.equal(mode, 0o600);

      // Verify unified approval gate classifies read vs fail-closed write correctly.
      const readEval = await approvals.evaluateCall({
        conversationId: '10',
        taskId: 't1',
        tool: 'fs_read_status',
        args: {},
      });
      assert.equal(readEval.capability, 'extension.tool.read');
      assert.equal(readEval.decision, 'allow');

      const writeEval = await approvals.evaluateCall({
        conversationId: '10',
        taskId: 't1',
        tool: 'fs_mutate_room',
        args: {},
      });
      assert.equal(writeEval.capability, 'extension.tool.write');
      assert.equal(writeEval.decision, 'ask');

      const acpWriteEval = await approvals.evaluateCall({
        conversationId: '10',
        taskId: 't1',
        tool: 'fs_acp_default_write',
        args: {},
      });
      assert.equal(acpWriteEval.capability, 'extension.tool.write');
      assert.equal(acpWriteEval.decision, 'ask');

      // Clean up test secret file created inside test PI_BOT_DATA.
      kernel.secrets.delete('feishu-swarm', 'BOT_TOKEN');
      fs.rmSync(secretFile, { force: true });
    } finally {
      await kernel.stop();
      botDb.close();
    }
  });

  it('Group 4: safe mode, fault isolation, symlink containment, per-bot scope, and persistent bot config', async () => {
    // Safe mode skips all plugins.
    const safe = makeKernel({ safeMode: true });
    writePlugin(
      safe.pluginsDir,
      { id: 'skipped', name: 'Skipped', version: '1.0.0', description: 'Should not run', entry: 'index.ts' },
      `throw new Error('must never execute in safe mode');`,
    );
    await safe.kernel.start();
    assert.equal(safe.kernel.isSafeMode(), true);
    assert.deepEqual(safe.kernel.listPlugins(), []);
    await safe.kernel.stop();

    // Fault isolation + symlink escape + scope + botConfig.
    const { root, pluginsDir, kernel } = makeKernel();
    const registry = createRegistry();
    kernel.bindHarnessRuntime({ registry });

    try {
      // Throwing plugin
      writePlugin(
        pluginsDir,
        { id: 'broken-plugin', name: 'Broken', version: '1.0.0', description: 'Throws in apply', entry: 'index.ts' },
        `
        import { defineKernelPlugin } from 'pi-bot/kernel';
        export default defineKernelPlugin({
          apply() {
            throw new Error('boom from broken plugin');
          },
        });
        `,
      );

      // Symlink escaping plugin dir
      const outsideFile = path.join(root, 'outside.ts');
      fs.writeFileSync(outsideFile, `export function apply() {}`, 'utf8');
      const symlinkPluginDir = path.join(pluginsDir, 'symlink-escape');
      fs.mkdirSync(symlinkPluginDir, { recursive: true });
      fs.writeFileSync(
        path.join(symlinkPluginDir, 'plugin.json'),
        JSON.stringify({
          id: 'symlink-escape',
          name: 'Symlink Escape',
          version: '1.0.0',
          description: 'Must be rejected',
          entry: 'index.ts',
        }),
        'utf8',
      );
      fs.symlinkSync(outsideFile, path.join(symlinkPluginDir, 'index.ts'));

      // Healthy scoped plugin
      writePlugin(
        pluginsDir,
        {
          id: 'scoped-ok',
          name: 'Scoped OK',
          version: '1.0.0',
          description: 'Works only for selected bots',
          entry: 'index.ts',
          botConfigSchema: [{ key: 'label', label: 'Label', type: 'string', default: 'default' }],
        },
        `
        import { defineExtension, defineKernelPlugin, defineTool, obj } from 'pi-bot/kernel';
        export default defineKernelPlugin({
          inject: ['harness', 'acp'],
          apply(ctx) {
            ctx.effect(() => ctx.harness.registerExtension({
              pluginId: 'scoped-ok',
              extension: defineExtension({
                name: 'kernel:scoped-ok',
                tools: [defineTool({ name: 'scoped_tool', description: 't', parameters: obj({}), execute: async () => ({ output: [{ type: 'text', text: 'ok' }] }) })],
              }),
              toolRisks: { scoped_tool: 'read' },
            }));
            ctx.effect(() => ctx.acp.registerTool({
              pluginId: 'scoped-ok',
              name: 'scoped_acp_tool',
              description: 't',
              inputSchema: { type: 'object', properties: {} },
              risk: 'read',
              execute: async () => ({ text: 'ok' }),
            }));
          },
        });
        `,
      );

      await kernel.presetPluginState('broken-plugin', { enabled: true });
      await kernel.presetPluginState('symlink-escape', { enabled: true });
      await kernel.presetPluginState('scoped-ok', { enabled: true });
      await kernel.start();
      assert.equal(kernel.getPlugin('broken-plugin')?.status, 'error');
      assert.match(kernel.getPlugin('broken-plugin')?.error ?? '', /boom from broken plugin/);
      assert.equal(kernel.getPlugin('symlink-escape')?.status, 'error');
      assert.match(kernel.getPlugin('symlink-escape')?.error ?? '', /escapes/i);
      assert.equal(kernel.getPlugin('scoped-ok')?.status, 'active');

      // Restrict to bot-allowed only + persist per-bot config.
      await kernel.updatePluginState('scoped-ok', {
        scope: { scope: 'selected', bots: ['bot-allowed'] },
        botId: 'bot-allowed',
        botConfig: { label: 'custom-label' },
      });

      assert.equal(kernel.harness.runtimeExtensionsForBot('bot-allowed').length, 1);
      assert.equal(kernel.harness.runtimeExtensionsForBot('bot-denied').length, 0);
      assert.equal(kernel.acp.listToolsForContext({ botId: 'bot-allowed', conversationId: '1', sessionKind: 'dm' }).length, 1);
      assert.equal(kernel.acp.listToolsForContext({ botId: 'bot-denied', conversationId: '2', sessionKind: 'dm' }).length, 0);

      await kernel.reloadPlugin('scoped-ok');
      assert.deepEqual(kernel.getBotConfig('scoped-ok', 'bot-allowed'), { label: 'custom-label' });
      assert.deepEqual(kernel.getBotConfig('scoped-ok', 'bot-other'), { label: 'default' });
    } finally {
      await kernel.stop();
    }
  });

  it('Group 5: HTTP guards protect /api/p/:id/* while exempting /api/webhooks/p/:id/*', async () => {
    const { pluginsDir, kernel } = makeKernel();
    try {
      writePlugin(
        pluginsDir,
        { id: 'guarded', name: 'Guarded', version: '1.0.0', description: 'Auth test', entry: 'index.ts' },
        `
        import { Hono, defineKernelPlugin } from 'pi-bot/kernel';
        export default defineKernelPlugin({
          inject: ['http'],
          apply(ctx) {
            const api = new Hono();
            api.get('/data', (c) => c.json({ secret: true }));
            api.post('/data', (c) => c.json({ written: true }));
            ctx.effect(() => ctx.http.mountApi('guarded', api));

            const hook = new Hono();
            hook.post('/ingest', (c) => c.json({ hook: 'ok' }));
            ctx.effect(() => ctx.http.mountWebhook('guarded', hook));
          },
        });
        `,
      );

      await kernel.presetPluginState('guarded', { enabled: true });
      await kernel.start();
      const app = new Hono();
      app.use('*', writeGuard());
      app.use('*', authGuard({ password: 'test-password-1234', secret: 'test-secret-key-5678' }));
      registerKernelPlugins(app, { kernel });

      // Protected plugin API rejects unauthenticated GET (401) and cross-origin POST (403).
      assert.equal((await app.request('http://127.0.0.1:3400/api/p/guarded/data')).status, 401);
      assert.equal(
        (
          await app.request('http://127.0.0.1:3400/api/p/guarded/data', {
            method: 'POST',
            headers: {
              host: '127.0.0.1:3400',
              origin: 'https://evil.example',
              'content-type': 'application/json',
            },
            body: '{}',
          })
        ).status,
        403,
      );

      // Mounted webhook accepts unauthenticated cross-origin POST.
      const webhookRes = await app.request('http://127.0.0.1:3400/api/webhooks/p/guarded/ingest', {
        method: 'POST',
        headers: { origin: 'https://webhook.vendor.example', 'content-type': 'application/json' },
        body: '{"ok":true}',
      });
      assert.equal(webhookRes.status, 200);
      assert.deepEqual(await webhookRes.json(), { hook: 'ok' });

      // Unmounted webhook returns 404 (not 401).
      assert.equal(
        (await app.request('http://127.0.0.1:3400/api/webhooks/p/missing/ingest', { method: 'POST' })).status,
        404,
      );
    } finally {
      await kernel.stop();
    }
  });

  it('Group 6: harness/ACP name guards, atomic rollback, RiskClassifier autoMode blocking, and ACP permission-gate wiring', async () => {
    const { kernel, events } = makeKernel();
    const { defineExtension, defineTool } = await import('@earendil-works/pi-durable');
    const { obj } = await import('@earendil-works/pi-schema');
    const { RiskClassifier } = await import('../src/runtime/risk-classifier.js');
    const { extractTrustedPlatformToolName, isOneShotApprovalPlatformTool } = await import('../src/runtime/acp/tool-mapping.js');
    const { createAcpPermissionHandler } = await import('../src/runtime/acp/permission-gate.js');
    const registry = createRegistry();
    kernel.bindHarnessRuntime({ registry, reservedToolNames: ['builtin_reserved_tool'] });

    const makeTool = (name: string) =>
      defineTool({
        name,
        description: `tool ${name}`,
        parameters: obj({}),
        execute: async () => ({ output: [{ type: 'text', text: 'ok' }] }),
      });

    try {
      // Wrong extension name prefix rejected.
      assert.throws(() =>
        kernel.harness.registerExtension({
          pluginId: 'alpha',
          extension: defineExtension({ name: 'wrong-prefix' }),
        }),
      );
      // Reserved / prefixed / built-in tool names rejected.
      for (const bad of ['', '  ', ' spaced ', 'ext__foo__bar', 'mcp_foo', 'pi.read', 'ext_apply']) {
        assert.throws(
          () =>
            kernel.harness.registerExtension({
              pluginId: 'alpha',
              extension: defineExtension({ name: 'kernel:alpha:bad', tools: [makeTool(bad)] }),
            }),
          `harness must reject tool '${bad}'`,
        );
        assert.throws(
          () =>
            kernel.acp.registerTool({
              pluginId: 'alpha',
              name: bad,
              description: 'bad',
              inputSchema: {},
              execute: async () => ({ text: 'no' }),
            }),
          `acp must reject tool '${bad}'`,
        );
      }
      assert.throws(() =>
        kernel.harness.registerExtension({
          pluginId: 'alpha',
          extension: defineExtension({ name: 'kernel:alpha:bad', tools: [makeTool('builtin_reserved_tool')] }),
        }),
      );
      assert.throws(() =>
        kernel.acp.registerTool({
          pluginId: 'alpha',
          name: 'swarm',
          description: 'shadow platform tool',
          inputSchema: {},
          execute: async () => ({ text: 'no' }),
        }),
      );

      // Valid registration works; duplicate extension name & same-plugin duplicate tool rejected.
      const off = kernel.harness.registerExtension({
        pluginId: 'alpha',
        extension: defineExtension({ name: 'kernel:alpha', tools: [makeTool('alpha_unique')] }),
        toolRisks: { alpha_unique: 'read' },
      });
      assert.throws(() =>
        kernel.harness.registerExtension({
          pluginId: 'alpha',
          extension: defineExtension({ name: 'kernel:alpha' }),
        }),
      );
      assert.throws(() =>
        kernel.harness.registerExtension({
          pluginId: 'alpha',
          extension: defineExtension({ name: 'kernel:alpha:dup', tools: [makeTool('alpha_unique')] }),
        }),
      );

      // Atomic rollback when registry.install throws.
      const throwingRegistry = {
        install() {
          throw new Error('registry boom');
        },
        uninstall() {},
      };
      const atomicKernel = makeKernel();
      atomicKernel.kernel.bindHarnessRuntime({ registry: throwingRegistry as never });
      assert.throws(
        () =>
          atomicKernel.kernel.harness.registerExtension({
            pluginId: 'beta',
            extension: defineExtension({ name: 'kernel:beta', tools: [makeTool('beta_ghost')] }),
          }),
        /registry boom/,
      );
      assert.equal(atomicKernel.kernel.harness.hasTool('beta_ghost'), false);
      await atomicKernel.kernel.stop();

      // matchThread / frozenPrompt exceptions are logged and skipped without crashing host.
      const offThrow = kernel.harness.registerExtension({
        pluginId: 'alpha',
        extension: defineExtension({ name: 'kernel:alpha:throw' }),
        matchThread: () => {
          throw new Error('matchThread boom');
        },
        frozenPrompt: () => {
          throw new Error('frozenPrompt boom');
        },
      });
      assert.deepEqual(
        kernel.harness.runtimeExtensionsForThread({ id: 'b1' } as never, { kind: 'dm' }),
        [],
      );
      assert.equal(kernel.harness.renderFrozenPromptForBot('b1', { id: 'b1' } as never), '');
      offThrow();
      off();

      // ACP duplicate rejection & dynamic trusted tool extraction + one-shot approval.
      const offAcp = kernel.acp.registerTool({
        pluginId: 'alpha',
        name: 'alpha_acp_write',
        description: 'write op',
        inputSchema: {},
        risk: 'write',
        execute: async () => ({ text: 'ok' }),
      });
      assert.throws(() =>
        kernel.acp.registerTool({
          pluginId: 'alpha',
          name: 'alpha_acp_write',
          description: 'dup',
          inputSchema: {},
          execute: async () => ({ text: 'no' }),
        }),
      );
      const isKernelAcp = (name: string) => kernel.acp.hasTool(name);
      assert.equal(extractTrustedPlatformToolName('mcp__pibot-platform__alpha_acp_write', isKernelAcp), 'alpha_acp_write');
      assert.equal(extractTrustedPlatformToolName('pibot-platform/alpha_acp_write', isKernelAcp), 'alpha_acp_write');
      assert.equal(extractTrustedPlatformToolName('evil/alpha_acp_write', isKernelAcp), undefined);
      assert.equal(isOneShotApprovalPlatformTool('alpha_acp_write', isKernelAcp), true);
      assert.equal(isOneShotApprovalPlatformTool('other_tool', isKernelAcp), false);

      // RiskClassifier blocks autoMode LLM 'allow' for kernel write tool, permits read capability.
      const classifier = new RiskClassifier({
        isKernelTool: (t) => t === 'alpha_acp_write' || t === 'alpha_read',
        autoClassifier: async () => ({ verdict: 'allow', reason: 'llm says safe' }),
      });
      const blocked = await classifier.classify({
        botId: 'b1',
        preset: 'standard',
        autoMode: true,
        tool: 'alpha_acp_write',
        args: {},
        base: { decision: 'ask', capability: 'extension.tool.write', reason: 'kernel write' },
      });
      assert.equal(blocked.decision.decision, 'ask');
      assert.equal(blocked.analysis.sensitiveTarget, true);

      const readRes = await classifier.classify({
        botId: 'b1',
        preset: 'standard',
        autoMode: true,
        tool: 'alpha_read',
        args: {},
        base: { decision: 'allow', capability: 'extension.tool.read', reason: 'kernel read' },
      });
      assert.equal(readRes.decision.decision, 'allow');
      assert.equal(readRes.analysis.sensitiveTarget, false);

      // ACP permission-gate routes call_mcp_tool(pibot-platform, alpha_acp_write) through evaluateCall as alpha_acp_write.
      const seenEvalTools: string[] = [];
      const botDb = new BotDb(path.join(makeTempDir('pi-bot-perm-'), 'bot.db'));
      try {
        const handler = createAcpPermissionHandler({
          services: {
            db: botDb,
            events,
            kernelAcpTools: kernel.acp,
            evaluateCall: async (req: { tool: string }) => {
              seenEvalTools.push(req.tool);
              return { decision: 'deny', capability: 'extension.tool.write', reason: 'denied', refused: 'denied' };
            },
            requestApproval: async () => false,
          } as never,
          botId: 'b1',
          agentId: 'test-agent',
          conversationId: 'c1',
          cwd: process.cwd(),
          sessionKind: 'dm',
        });
        const resp = await handler({
          sessionId: 's1',
          toolCall: {
            toolCallId: 'tc-1',
            name: 'call_mcp_tool',
            rawInput: { ServerName: 'pibot-platform', ToolName: 'alpha_acp_write', Arguments: {} },
          } as never,
          options: [
            { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
            { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
          ],
        });
        assert.deepEqual(seenEvalTools, ['alpha_acp_write']);
        assert.equal(resp.outcome.outcome, 'selected');
        if (resp.outcome.outcome === 'selected') {
          assert.equal(resp.outcome.optionId, 'reject');
        }
      } finally {
        botDb.close();
      }
      offAcp();
    } finally {
      await kernel.stop();
    }
  });

  it('Group 7: multi-file hot reload, cross-plugin escape block, percent-encoded API, corrupt vault throw, scope=off client skip, Service.init, and config cap', async () => {
    const { pluginsDir, kernel } = makeKernel();
    const { collectAllSecretValuesForRedaction } = await import('../src/domain/secrets.js');
    try {
      // Multi-file plugin with relative helper + clientEntry + async Service.init.
      const dir = writePlugin(
        pluginsDir,
        {
          id: 'demo',
          name: 'Demo',
          version: '1.0.0',
          description: 'Hot reload multi-file',
          entry: 'index.ts',
          clientEntry: 'client.tsx',
          inject: ['http'],
        },
        `
        import { Hono, Service } from 'pi-bot/kernel';
        import { TAG } from './helper.ts';
        export default class DemoService extends Service {
          initialized = false;
          async [Service.init]() {
            await new Promise((r) => setTimeout(r, 15));
            this.initialized = true;
            const api = new Hono();
            api.get('/status', (c) => c.json({ tag: TAG, initialized: this.initialized }));
            this.ctx.effect(() => this.ctx.http.mountApi('demo', api));
          }
          constructor(ctx) {
            super(ctx, 'demoService');
          }
        }
        `,
      );
      fs.writeFileSync(path.join(dir, 'helper.ts'), `export const TAG = 'helper-v1';\n`, 'utf8');
      fs.writeFileSync(
        path.join(dir, 'client.tsx'),
        `import { defineClientPlugin } from 'pi-bot/client'; export default defineClientPlugin({ apply() { return () => {}; } });\n`,
        'utf8',
      );

      // Second plugin attempting relative import escape into 'demo'.
      writePlugin(
        pluginsDir,
        {
          id: 'escape-other',
          name: 'Escape Other',
          version: '1.0.0',
          description: 'Tries to import sibling plugin',
          entry: 'index.ts',
        },
        `
        import { TAG } from '../demo/helper.ts';
        export function apply() { return TAG; }
        `,
      );

      await kernel.presetPluginState('demo', { enabled: true });
      await kernel.presetPluginState('escape-other', { enabled: true });
      await kernel.start();
      assert.equal(kernel.getPlugin('demo')?.status, 'active');
      assert.equal(kernel.getPlugin('escape-other')?.status, 'error');
      assert.match(kernel.getPlugin('escape-other')?.error ?? '', /escapes/i);

      // Percent-encoded plugin ID '/api/p/%64emo/status' routes properly to '/status'.
      const app = new Hono();
      registerKernelPlugins(app, { kernel });
      let statusRes = await app.request('http://127.0.0.1:3400/api/p/%64emo/status');
      assert.equal(statusRes.status, 200);
      assert.deepEqual(await statusRes.json(), { tag: 'helper-v1', initialized: true });

      // Edit ONLY helper.ts and run concurrent reloadPlugin calls — both serialize cleanly and pick up helper-v2.
      fs.writeFileSync(path.join(dir, 'helper.ts'), `export const TAG = 'helper-v2';\n`, 'utf8');
      await Promise.all([kernel.reloadPlugin('demo'), kernel.reloadPlugin('demo')]);
      statusRes = await app.request('/api/p/demo/status');
      assert.equal(statusRes.status, 200);
      assert.deepEqual(await statusRes.json(), { tag: 'helper-v2', initialized: true });

      // scope: 'off' excludes plugin from listClientEntries() and getClientBundle().
      await kernel.updatePluginState('demo', { scope: { scope: 'off' } });
      assert.equal((await kernel.listClientEntries()).clients.some((c) => c.id === 'demo'), false);
      assert.equal(await kernel.getClientBundle('demo'), undefined);

      // MAX_CONFIG_JSON_BYTES enforced in updatePluginState and presetPluginState.
      const huge = { blob: 'x'.repeat(130 * 1024) };
      await assert.rejects(() => kernel.updatePluginState('demo', { config: huge }), /max JSON size/);
      await assert.rejects(() => kernel.presetPluginState('demo', { config: huge }), /max JSON size/);

      // getPluginLocation validates id.
      assert.equal(kernel.getPluginLocation('../evil'), undefined);
      assert.equal(kernel.getPluginLocation('BAD_ID'), undefined);

      // Secrets vault: redaction includes plugins/*.json, rejects prototype keys, throws on corrupt JSON.
      kernel.secrets.set('demo', 'PLUGIN_API_KEY', 'super-secret-plugin-token-9999');
      assert.ok(collectAllSecretValuesForRedaction().includes('super-secret-plugin-token-9999'));
      assert.throws(() => kernel.secrets.set('demo', '__proto__', 'bad'));
      assert.throws(() => kernel.secrets.set('demo', 'constructor', 'bad'));
      assert.throws(() => kernel.secrets.set('demo', 'toString', 'bad'));
      const secretFile = path.join(PATHS.secrets, 'plugins', 'demo.json');
      fs.writeFileSync(secretFile, '{not valid json', 'utf8');
      assert.throws(() => kernel.secrets.get('demo', 'PLUGIN_API_KEY'));
      assert.throws(() => kernel.secrets.set('demo', 'NEW_KEY', 'val-1234'));
      fs.rmSync(secretFile, { force: true });
    } finally {
      await kernel.stop();
    }
  });
});
