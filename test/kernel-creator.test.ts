import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { BotDb } from '../src/db.js';
import { DomainStore } from '../src/domain/store.js';
import { AppThread } from '../src/domain/docs.js';
import {
  KERNEL_UI_SLOT_CATALOG,
  KernelPluginCreatorService,
  PluginKernel,
} from '../src/kernel/index.js';
import { createExtensionsMgmtPlugin } from '../src/plugins/extensions-mgmt.js';
import { registerKernelPlugins } from '../src/routes/kernel-plugins.js';
import { createApprovals } from '../src/runtime/approvals.js';
import { EventBus } from '../src/runtime/events.js';
import { analyzeToolCallRisk } from '../src/runtime/risk-classifier.js';
import type { PluginServices } from '../src/runtime/services.js';
import {
  SWARM_COORDINATOR_EXT_REFUSAL,
  SWARM_EXT_REFUSAL,
  formatSwarmCoordinatorTaskId,
  formatSwarmTaskId,
} from '../src/runtime/session-kind.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEnv(options: { safeMode?: boolean; withBuiltin?: boolean } = {}) {
  const root = makeTempDir('pi-bot-kernel-creator-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const builtinPluginsDir = path.join(root, 'builtin-kernel-plugins');
  const draftsDir = path.join(root, 'kernel-plugin-drafts');
  const backupsDir = path.join(root, 'kernel-plugin-backups');
  const trashDir = path.join(root, 'kernel-plugins-trash');
  const dataDir = path.join(root, 'plugin-data');
  const dbFile = path.join(root, 'kernel-plugins.db');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(builtinPluginsDir, { recursive: true });

  if (options.withBuiltin) {
    const builtinDir = path.join(builtinPluginsDir, 'builtin-sample');
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.writeFileSync(
      path.join(builtinDir, 'plugin.json'),
      JSON.stringify({
        id: 'builtin-sample',
        name: 'Builtin Sample',
        version: '1.0.0',
        description: 'Read-only built-in sample kernel plugin.',
        entry: 'index.ts',
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(builtinDir, 'index.ts'),
      `import { defineKernelPlugin } from 'pi-bot/kernel'; export default defineKernelPlugin({ apply() {} });`,
      'utf8',
    );
  }

  let tick = Date.UTC(2026, 11, 25, 12, 0, 0);
  const now = () => {
    tick += 1000;
    return tick;
  };

  const events = new EventBus();
  const kernel = new PluginKernel({
    pluginsDir,
    builtinPluginsDir,
    dataDir,
    dbFile,
    safeMode: options.safeMode ?? false,
  });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir,
    backupsDir,
    trashDir,
    now,
  });

  const fakeServices = { kernelCreator: creator } as unknown as PluginServices;

  const ext = createExtensionsMgmtPlugin(fakeServices);
  const tools = new Map((ext.tools ?? []).map((t) => [t.name, t]));

  const app = new Hono();
  registerKernelPlugins(app, { kernel, kernelCreator: creator });

  return {
    root,
    pluginsDir,
    builtinPluginsDir,
    draftsDir,
    backupsDir,
    trashDir,
    dataDir,
    dbFile,
    events,
    kernel,
    creator,
    tools,
    app,
  };
}

function makeFakeApi(threadDoc?: Record<string, unknown>) {
  return {
    conversationId: 'conv-1',
    snapshot: async (docType: unknown) => {
      if (docType === AppThread) return threadDoc;
      return undefined;
    },
  } as never;
}

function getText(res: { output?: Array<{ type: string; text?: string }> }): string {
  return (res.output ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Kernel Plugin Creator Mode', () => {
  it('Scenario 1: ext_inspect({ kind: "kernel" }) returns catalog, 8 UI slots, live plugins, and drafts', async () => {
    const env = makeEnv({ withBuiltin: true });
    try {
      await env.kernel.start();

      // Save an unapplied draft so draftsOnly is populated.
      const saveRes = await env.creator.saveDraft({
        id: 'draft-only',
        files: {
          'plugin.json': JSON.stringify({
            id: 'draft-only',
            name: 'Draft Only',
            version: '0.1.0',
            description: 'A draft plugin not yet applied.',
            entry: 'index.ts',
          }),
          'index.ts': `import { defineKernelPlugin } from 'pi-bot/kernel'; export default defineKernelPlugin({ apply() {} });`,
        },
      });
      assert.equal(saveRes.ok, true);

      const inspectTool = env.tools.get('ext_inspect')!;
      const res = await inspectTool.execute({ kind: 'kernel' } as never, makeFakeApi(), {} as never);
      assert.equal(Boolean(res.isError), false);
      const data = res.details as {
        kind: string;
        plugins: Array<{ id: string; builtin?: boolean }>;
        draftsOnly: Array<{ id: string; valid: boolean }>;
        services: Array<{ name: string }>;
        slots: Array<{ name: string; shape: string; props: string }>;
      };

      assert.equal(data.kind, 'list');
      assert.ok(data.plugins.some((p) => p.id === 'builtin-sample' && p.builtin === true));
      assert.ok(data.draftsOnly.some((d) => d.id === 'draft-only' && d.valid === true));
      assert.ok(data.services.some((s) => s.name === 'http'));
      assert.ok(data.services.some((s) => s.name === 'channels'));
      assert.equal(data.slots.length, 8);
      assert.deepEqual(
        data.slots.map((s) => s.name).sort(),
        KERNEL_UI_SLOT_CATALOG.map((s) => s.name).sort(),
      );

      // Detail & file inspection
      const detail = await env.creator.inspect({ id: 'draft-only' });
      assert.equal(detail.kind, 'detail');
      if (detail.kind === 'detail') {
        assert.equal(detail.hasDraft, true);
        assert.equal(detail.draftValidation?.ok, true);
      }
      const file = await env.creator.inspect({ id: 'draft-only', file: 'plugin.json', source: 'draft' });
      assert.equal(file.kind, 'file');
      if (file.kind === 'file') {
        assert.ok(file.content.includes('"draft-only"'));
        assert.equal(file.truncated, false);
      }

      // Built-in detail flag
      const builtinDetail = await env.creator.inspect({ id: 'builtin-sample' });
      assert.equal(builtinDetail.kind, 'detail');
      if (builtinDetail.kind === 'detail') {
        assert.equal(builtinDetail.builtin, true);
      }
    } finally {
      await env.kernel.stop();
    }
  });

  it('Scenario 2: ext_save({ kind: "kernel" }) static checks, client bundle, escapes, built-in refusal, zero execution', async () => {
    const env = makeEnv({ withBuiltin: true });
    try {
      await env.kernel.start();
      const saveTool = env.tools.get('ext_save')!;
      const sideEffectMarker = path.join(env.root, 'should-not-exist.txt');

      // Valid TS + TSX client.tsx MUST NOT execute backend code during save!
      const okRes = await saveTool.execute(
        {
          kind: 'kernel',
          id: 'static-demo',
          files: {
            'plugin.json': JSON.stringify({
              id: 'static-demo',
              name: 'Static Demo',
              version: '1.0.0',
              description: 'Valid TS + TSX plugin',
              entry: 'index.ts',
              clientEntry: 'client.tsx',
              inject: ['nonexistent-service'],
            }),
            'index.ts': `
              import fs from 'node:fs';
              fs.writeFileSync(${JSON.stringify(sideEffectMarker)}, 'EXECUTED');
              export default { apply() {} };
            `,
            'client.tsx': `
              import { defineClientPlugin } from 'pi-bot/client';
              function Badge() { return <span>Hi</span>; }
              export default defineClientPlugin({
                apply(ctx) {
                  return ctx.slots.registerList('sidebar.section', Badge);
                },
              });
            `,
          },
        } as never,
        makeFakeApi(),
        {} as never,
      );
      const okDetails = okRes.details as {
        ok: boolean;
        missingServices?: string[];
        warnings: string[];
        clientBundleBytes?: number;
        clientBundleHash?: string;
      };
      assert.equal(okDetails.ok, true);
      assert.equal(fs.existsSync(sideEffectMarker), false, 'saveDraft must NEVER execute plugin code');
      assert.ok((okDetails.clientBundleBytes ?? 0) > 0);
      assert.equal(typeof okDetails.clientBundleHash, 'string');
      assert.deepEqual(okDetails.missingServices, ['nonexistent-service']);
      assert.ok(okDetails.warnings.length > 0);

      // Syntax error rejection
      const syntaxRes = await env.creator.saveDraft({
        id: 'bad-syntax',
        files: {
          'plugin.json': JSON.stringify({
            id: 'bad-syntax',
            name: 'Bad Syntax',
            version: '1.0.0',
            description: 'Broken TS',
            entry: 'index.ts',
          }),
          'index.ts': `export function apply(ctx { return;`,
        },
      });
      assert.equal(syntaxRes.ok, false);
      assert.ok(syntaxRes.errors.some((e) => e.includes('Syntax error')));

      // Bare-import rejection in client.tsx
      const bareImportRes = await env.creator.saveDraft({
        id: 'bad-client',
        files: {
          'plugin.json': JSON.stringify({
            id: 'bad-client',
            name: 'Bad Client',
            version: '1.0.0',
            description: 'Bare import in TSX',
            entry: 'index.ts',
            clientEntry: 'client.tsx',
          }),
          'index.ts': `export default { apply() {} };`,
          'client.tsx': `import lodash from 'lodash'; export default { apply() { return lodash; } };`,
        },
      });
      assert.equal(bareImportRes.ok, false);
      assert.ok(bareImportRes.errors.some((e) => e.includes('bare import') || e.includes('lodash')));

      // ID mismatch rejection
      const mismatchRes = await env.creator.saveDraft({
        id: 'expected-id',
        files: {
          'plugin.json': JSON.stringify({
            id: 'other-id',
            name: 'Mismatch',
            version: '1.0.0',
            description: 'Mismatched id',
            entry: 'index.ts',
          }),
          'index.ts': `export default { apply() {} };`,
        },
      });
      assert.equal(mismatchRes.ok, false);
      assert.ok(mismatchRes.errors.some((e) => e.includes('must match')));

      // Path traversal rejection
      await assert.rejects(
        () => env.creator.saveDraft({ id: 'trav-demo', files: { '../escape.ts': 'export default 1;' } }),
        /not allowed/i,
      );

      // Built-in id refusal
      await assert.rejects(
        () => env.creator.saveDraft({ id: 'builtin-sample', files: { 'plugin.json': '{}' } }),
        /built-in/i,
      );

      // Symlink escape rejection during validateDirectory
      const outsideFile = path.join(env.root, 'outside.ts');
      fs.writeFileSync(outsideFile, 'export default { apply() {} };', 'utf8');
      const symDraftDir = path.join(env.draftsDir, 'sym-demo');
      fs.mkdirSync(symDraftDir, { recursive: true });
      fs.writeFileSync(
        path.join(symDraftDir, 'plugin.json'),
        JSON.stringify({
          id: 'sym-demo',
          name: 'Sym Demo',
          version: '1.0.0',
          description: 'Symlink escape test',
          entry: 'index.ts',
        }),
        'utf8',
      );
      fs.symlinkSync(outsideFile, path.join(symDraftDir, 'index.ts'));
      const symReport = await env.creator.validateDirectory(symDraftDir, 'sym-demo');
      assert.equal(symReport.ok, false);
      assert.ok(symReport.errors.some((e) => /symlink/i.test(e)));

      // Omitted kind defaults to kernel; explicit kind: "extension" returns a clear v1-removed error
      const defaultKindRes = await saveTool.execute(
        {
          id: 'default-kind-demo',
          files: {
            'plugin.json': JSON.stringify({
              id: 'default-kind-demo',
              name: 'Default Kind',
              version: '1.0.0',
              description: 'Created without kind',
              entry: 'index.ts',
            }),
            'index.ts': 'export default { name: "default-kind-demo", apply() {} };',
          },
        } as never,
        makeFakeApi(),
        {} as never,
      );
      assert.equal(defaultKindRes.isError, undefined);
      assert.ok(getText(defaultKindRes).includes('default-kind-demo'));

      const v1RejectedRes = await saveTool.execute(
        {
          kind: 'extension',
          id: 'legacy-demo',
          files: { 'manifest.json': '{"id":"legacy-demo"}' },
        } as never,
        makeFakeApi(),
        {} as never,
      );
      assert.equal(v1RejectedRes.isError, true);
      assert.ok(getText(v1RejectedRes).includes('v1 功能扩展已下线'));
    } finally {
      await env.kernel.stop();
    }
  });

  it('Scenario 3: ext_test({ kind: "kernel", dryRunMount: true }) verifies exports, spies, pending services, and teardown', async () => {
    const env = makeEnv();
    try {
      await env.kernel.start();
      const testTool = env.tools.get('ext_test')!;

      // Plugin using stubbed services -> mounted cleanly with spy metrics
      await env.creator.saveDraft({
        id: 'dryrun-ok',
        files: {
          'plugin.json': JSON.stringify({
            id: 'dryrun-ok',
            name: 'Dryrun OK',
            version: '1.0.0',
            description: 'Tests dry-run spy mount',
            entry: 'index.ts',
            clientEntry: 'client.tsx',
            inject: ['http', 'harness', 'acp', 'channels', 'storage', 'secrets', 'events', 'plugins'],
          }),
          'index.ts': `
            import { Hono, defineExtension, defineKernelPlugin, defineTool, obj } from 'pi-bot/kernel';
            export default defineKernelPlugin({
              apply(ctx) {
                const db = ctx.storage.openDb('dryrun-ok');
                db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY)');
                const s = ctx.secrets.scoped('dryrun-ok');
                s.set('API_KEY', 'secret-val');
                const api = new Hono();
                api.get('/ping', (c) => c.json({ ok: true }));
                ctx.effect(() => ctx.http.mountApi('dryrun-ok', api));
                ctx.effect(() => ctx.channels.registerAdapter('dryrun-ok', { channelId: 'demo-chan' }));
                ctx.effect(() => ctx.harness.registerExtension({
                  pluginId: 'dryrun-ok',
                  extension: defineExtension({
                    name: 'kernel:dryrun-ok',
                    tools: [defineTool({ name: 'dryrun_ping', description: 'ping', parameters: obj({}), execute: async () => ({ output: [{ type: 'text', text: 'ok' }] }) })],
                  }),
                  toolRisks: { dryrun_ping: 'read' },
                }));
                ctx.effect(() => ctx.acp.registerTool({
                  pluginId: 'dryrun-ok',
                  name: 'dryrun_ping',
                  description: 'ping',
                  inputSchema: { type: 'object', properties: {} },
                  risk: 'read',
                  execute: async () => ({ text: 'ok' }),
                }));
              },
            });
          `,
          'client.tsx': `
            import { defineClientPlugin } from 'pi-bot/client';
            export default defineClientPlugin({ apply() { return () => {}; } });
          `,
        },
      });

      const okRes = await testTool.execute(
        { kind: 'kernel', id: 'dryrun-ok', dryRunMount: true } as never,
        makeFakeApi(),
        {} as never,
      );
      assert.equal(Boolean(okRes.isError), false);
      const okData = okRes.details as {
        ok: boolean;
        dryRunStatus: string;
        registeredRoutes: Array<{ kind: string; prefix: string }>;
        registeredTools: Array<{ name: string; risk: string; native: boolean; acp: boolean }>;
        registeredChannels: string[];
        registeredExtensions: number;
        clientBundleBytes: number;
        clientBundleHash: string;
      };
      assert.equal(okData.ok, true);
      assert.equal(okData.dryRunStatus, 'mounted');
      assert.deepEqual(okData.registeredRoutes, [{ kind: 'api', prefix: '/api/p/dryrun-ok' }]);
      assert.deepEqual(okData.registeredTools, [{ name: 'dryrun_ping', risk: 'read', native: true, acp: true }]);
      assert.deepEqual(okData.registeredChannels, ['demo-chan']);
      assert.equal(okData.registeredExtensions, 1);
      assert.ok(okData.clientBundleBytes > 0);
      assert.ok(okData.clientBundleHash.length === 12);

      // Verify dry-run mount left NO state on live kernel!
      assert.equal(env.kernel.http.hasApi('dryrun-ok'), false);
      assert.equal(env.kernel.harness.hasTool('dryrun_ping'), false);
      assert.equal(env.kernel.acp.hasTool('dryrun_ping'), false);
      assert.equal(env.kernel.channels.listAdapters().length, 0);

      // Plugin requiring a non-stub custom service -> pending without crash
      await env.creator.saveDraft({
        id: 'dryrun-host-tools',
        files: {
          'plugin.json': JSON.stringify({
            id: 'dryrun-host-tools',
            name: 'Dryrun HostTools',
            version: '1.0.0',
            description: 'Uses ctx.externalMcp.hostTools during dry-run',
            entry: 'index.ts',
            inject: ['externalMcp'],
          }),
          'index.ts': `
            export default {
              inject: ['externalMcp'],
              apply(ctx) {
                const defs = ctx.externalMcp.hostTools.getCodingToolDefinitions();
                if (!defs.read) throw new Error('missing read coding tool def');
              },
            };
          `,
        },
      });
      const hostToolsRes = await env.creator.testDraft({ id: 'dryrun-host-tools', dryRunMount: true });
      assert.equal(hostToolsRes.ok, true, hostToolsRes.errors.join('; '));
      assert.equal(hostToolsRes.dryRunStatus, 'mounted');

      await env.creator.saveDraft({
        id: 'dryrun-pending',
        files: {
          'plugin.json': JSON.stringify({
            id: 'dryrun-pending',
            name: 'Dryrun Pending',
            version: '1.0.0',
            description: 'Requires non-stub service',
            entry: 'index.ts',
            inject: ['futureService'],
          }),
          'index.ts': `export default { apply() {} };`,
        },
      });
      const pendingRes = await env.creator.testDraft({ id: 'dryrun-pending', dryRunMount: true });
      assert.equal(pendingRes.ok, true);
      assert.equal(pendingRes.dryRunStatus, 'pending');
      assert.deepEqual(pendingRes.missingServices, ['futureService']);
      assert.ok(pendingRes.dryRunSkippedReason?.includes('futureService'));
    } finally {
      await env.kernel.stop();
    }
  });

  it('Scenario 4: full lifecycle V1 -> apply -> V2 -> apply (backup) -> rollback -> uninstall + HTTP routes', async () => {
    const env = makeEnv({ withBuiltin: true });
    try {
      await env.kernel.start();
      const saveTool = env.tools.get('ext_save')!;
      const applyTool = env.tools.get('ext_apply')!;
      const manageTool = env.tools.get('ext_manage')!;

      const makePluginFiles = (id: string, ver: string, label: string) => ({
        'plugin.json': JSON.stringify({
          id,
          name: 'Lifecycle Demo',
          version: ver,
          description: `Lifecycle version ${ver}`,
          entry: 'index.ts',
          clientEntry: 'client.tsx',
          inject: ['http'],
        }),
        'index.ts': `
          import { Hono, defineKernelPlugin } from 'pi-bot/kernel';
          export default defineKernelPlugin({
            apply(ctx) {
              const api = new Hono();
              api.get('/version', (c) => c.json({ version: ${JSON.stringify(ver)}, label: ${JSON.stringify(label)} }));
              ctx.effect(() => ctx.http.mountApi(${JSON.stringify(id)}, api));
            },
          });
        `,
        'client.tsx': `
          import { defineClientPlugin } from 'pi-bot/client';
          export const LABEL = ${JSON.stringify(label)};
          export default defineClientPlugin({
            apply() {
              console.log(LABEL);
              return () => {};
            },
          });
        `,
      });

      // Save & apply V1 via tools
      await saveTool.execute({ kind: 'kernel', id: 'lifecycle-demo', files: makePluginFiles('lifecycle-demo', '1.0.0', 'v1-badge') } as never, makeFakeApi(), {} as never);
      const applyV1 = await applyTool.execute({ kind: 'kernel', id: 'lifecycle-demo' } as never, makeFakeApi(), {} as never);
      assert.equal(Boolean(applyV1.isError), false);

      const v1ApiResp = await env.app.request('/api/p/lifecycle-demo/version');
      assert.equal(v1ApiResp.status, 200);
      assert.deepEqual(await v1ApiResp.json(), { version: '1.0.0', label: 'v1-badge' });

      const v1ClientResp = await env.app.request('/api/kernel-plugins/lifecycle-demo/client.js');
      assert.equal(v1ClientResp.status, 200);
      const v1ClientCode = await v1ClientResp.text();
      assert.ok(v1ClientCode.includes('v1-badge'));
      const v1Clients = (await (await env.app.request('/api/kernel-plugins/clients')).json()) as {
        clients: Array<{ id: string; bundleHash: string }>;
      };
      const v1Hash = v1Clients.clients.find((c) => c.id === 'lifecycle-demo')?.bundleHash;
      assert.ok(v1Hash);

      // Save & apply V2 -> creates backup of V1
      await saveTool.execute({ kind: 'kernel', id: 'lifecycle-demo', files: makePluginFiles('lifecycle-demo', '2.0.0', 'v2-badge') } as never, makeFakeApi(), {} as never);
      const applyV2 = await applyTool.execute({ kind: 'kernel', id: 'lifecycle-demo' } as never, makeFakeApi(), {} as never);
      assert.equal(Boolean(applyV2.isError), false);
      assert.ok((applyV2.details as { backupId?: string }).backupId);

      const v2ApiResp = await env.app.request('/api/p/lifecycle-demo/version');
      assert.equal(v2ApiResp.status, 200);
      assert.deepEqual(await v2ApiResp.json(), { version: '2.0.0', label: 'v2-badge' });

      const v2Clients = (await (await env.app.request('/api/kernel-plugins/clients')).json()) as {
        clients: Array<{ id: string; bundleHash: string }>;
      };
      const v2Hash = v2Clients.clients.find((c) => c.id === 'lifecycle-demo')?.bundleHash;
      assert.ok(v2Hash);
      assert.notEqual(v2Hash, v1Hash);

      // HTTP route: GET /api/kernel-plugins/catalog
      const catalogResp = await env.app.request('/api/kernel-plugins/catalog');
      assert.equal(catalogResp.status, 200);
      const catalogBody = (await catalogResp.json()) as { slots: unknown[]; services: unknown[] };
      assert.equal(catalogBody.slots.length, 8);
      assert.ok(catalogBody.services.length > 0);

      // HTTP route: GET /api/kernel-plugins/:id/backups
      const backupsResp = await env.app.request('/api/kernel-plugins/lifecycle-demo/backups');
      assert.equal(backupsResp.status, 200);
      const backupsBody = (await backupsResp.json()) as { backups: Array<{ stamp: string; version?: string }> };
      assert.equal(backupsBody.backups.length, 1);
      assert.equal(backupsBody.backups[0]?.version, '1.0.0');

      // Rollback via ext_apply({ rollbackTo: 'latest' })
      const rbRes = await applyTool.execute(
        { kind: 'kernel', id: 'lifecycle-demo', rollbackTo: 'latest' } as never,
        makeFakeApi(),
        {} as never,
      );
      assert.equal(Boolean(rbRes.isError), false);
      // No dependency mismatch on plain code-only rollback -> no warning appended to summary
      assert.match(rbRes.output.map((o) => o.type === 'text' ? o.text : '').join('\n'), /已回滚至备份 .* 并完成热重载。\n\n\{/);
      const restoredApiResp = await env.app.request('/api/p/lifecycle-demo/version');
      assert.deepEqual(await restoredApiResp.json(), { version: '1.0.0', label: 'v1-badge' });
      const restoredClients = (await (await env.app.request('/api/kernel-plugins/clients')).json()) as {
        clients: Array<{ id: string; bundleHash: string }>;
      };
      assert.equal(restoredClients.clients.find((c) => c.id === 'lifecycle-demo')?.bundleHash, v1Hash);

      // When rollback succeeds with mismatched declared deps, ext_apply must surface warning in summary text
      // Exercise through real rollback by adding a package.json with a dependency to the V1 backup on disk:
      const backupsNow = env.creator.listBackups('lifecycle-demo');
      const latestBak = backupsNow[0];
      assert.ok(latestBak);
      const bakDir = path.join(env.backupsDir, 'lifecycle-demo', latestBak.stamp);
      // Write package.json with declared deps into the V1 backup (live plugin.json/package.json has none) -> rollback ok with warning
      fs.writeFileSync(path.join(bakDir, 'package.json'), JSON.stringify({ name: 'lifecycle-demo', private: true, dependencies: { 'lazy-dep': '1.0.0' } }));
      const rbWarnRes = await applyTool.execute(
        { kind: 'kernel', id: 'lifecycle-demo', rollbackTo: 'latest' } as never,
        makeFakeApi(),
        {} as never,
      );
      assert.equal(Boolean(rbWarnRes.isError), false);
      const rbWarnText = rbWarnRes.output.map((o) => o.type === 'text' ? o.text : '').join('\n');
      assert.match(rbWarnText, /已回滚至备份 .* 并完成热重载。 Dependencies in this backup do not match the previous node_modules; run install-deps/);
      assert.equal((rbWarnRes.details as { warning?: string }).warning?.includes('install-deps'), true);


      // Manage botConfig via ext_manage
      const cfgRes = await manageTool.execute(
        { kind: 'kernel', id: 'lifecycle-demo', botId: 'bot-a', botConfig: { theme: 'dark' } } as never,
        makeFakeApi(),
        {} as never,
      );
      assert.equal(Boolean(cfgRes.isError), false);
      assert.equal(env.kernel.getBotConfig('lifecycle-demo', 'bot-a').theme, 'dark');

      // Uninstall via ext_manage
      const delRes = await manageTool.execute(
        { kind: 'kernel', id: 'lifecycle-demo', uninstall: true } as never,
        makeFakeApi(),
        {} as never,
      );
      assert.equal(Boolean(delRes.isError), false);
      assert.equal((await env.app.request('/api/p/lifecycle-demo/version')).status, 404);
      assert.equal(fs.existsSync(path.join(env.pluginsDir, 'lifecycle-demo')), false);
      assert.equal(fs.existsSync(env.trashDir), true);

      // HTTP route: DELETE built-in -> 400; DELETE missing -> 404
      assert.equal((await env.app.request('/api/kernel-plugins/builtin-sample', { method: 'DELETE' })).status, 400);
      assert.equal((await env.app.request('/api/kernel-plugins/no-such-plugin', { method: 'DELETE' })).status, 404);

      // HTTP route: creator/save -> creator/test -> creator/apply -> rollback -> DELETE
      const httpSave = await env.app.request('/api/kernel-plugins/creator/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'http-demo', files: makePluginFiles('http-demo', '1.0.0', 'http-v1') }),
      });
      assert.equal(httpSave.status, 200);
      assert.equal(((await httpSave.json()) as { ok: boolean }).ok, true);

      const httpTest = await env.app.request('/api/kernel-plugins/creator/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'http-demo', dryRunMount: true }),
      });
      assert.equal(httpTest.status, 200);
      assert.equal(((await httpTest.json()) as { dryRunStatus?: string }).dryRunStatus, 'mounted');

      const httpApply = await env.app.request('/api/kernel-plugins/creator/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'http-demo' }),
      });
      assert.equal(httpApply.status, 200);
      assert.equal((await env.app.request('/api/p/http-demo/version')).status, 200);

      const httpDel = await env.app.request('/api/kernel-plugins/http-demo', { method: 'DELETE' });
      assert.equal(httpDel.status, 200);
      assert.equal((await env.app.request('/api/p/http-demo/version')).status, 404);

      // Built-in rollback via HTTP -> 400
      assert.equal(
        (await env.app.request('/api/kernel-plugins/builtin-sample/rollback', { method: 'POST' })).status,
        400,
      );
    } finally {
      await env.kernel.stop();
    }
  });

  it('Scenario 5: real E2E load of examples/kernel-plugins/feishu-swarm-bridge with channel routing, dedup, client bundle & disposal', async () => {
    const env = makeEnv();
    const exampleSrc = path.resolve(import.meta.dirname, '..', 'examples', 'kernel-plugins', 'feishu-swarm-bridge');
    const targetDir = path.join(env.pluginsDir, 'feishu-swarm-bridge');
    fs.cpSync(exampleSrc, targetDir, { recursive: true });

    const sentNative: Array<{ botId: string; requestId: string; content: string }> = [];
    const sentFeishu: Array<{ botId: string; text: string }> = [];

    env.kernel.channels.bindRuntime({
      store: {
        getBot: (botId: string) =>
          botId === 'bot-1'
            ? ({ id: 'bot-1', name: 'Bot One' } as never)
            : undefined,
      },
      ensureDmThread: async () => ({ id: 'dm-1' } as never),
      sendNative: async (input) => {
        sentNative.push({ botId: input.bot.id, requestId: input.requestId, content: input.content });
      },
      isEnabledForBot: (pluginId, botId) => env.kernel.isEnabledForBot(pluginId, botId),
    });

    env.kernel.bindCoreServices({
      events: env.events,
      swarms: {
        listSwarms: () => [
          {
            id: 'sw-1',
            botId: 'bot-1',
            title: 'Demo Swarm',
            status: 'active',
            memberCounts: { total: 2, working: 1, waiting: 1, stopped: 0, killed: 0 },
            boardSeq: 3,
          },
        ],
      } as never,
      feishu: {
        link: {
          state: () => ({
            binding: { status: 'active', connection: 'connected', chatName: 'Test Group' },
          }),
        } as never,
        service: {
          sendToGroup: async (input: { botId: string; text: string }) => {
            sentFeishu.push({ botId: input.botId, text: input.text });
            return { ok: true, message: 'sent' };
          },
        } as never,
      },
    } as never);

    try {
      await env.kernel.presetPluginState('feishu-swarm-bridge', { enabled: true });
      await env.kernel.start();

      const view = env.kernel.getPlugin('feishu-swarm-bridge');
      assert.ok(view);
      assert.equal(view.status, 'active', `expected active, got ${view.status} (error=${view.error}, missing=${view.missingServices})`);
      assert.ok(view.registeredTools.some((t) => t.name === 'feishu_swarm_overview' && t.native && t.acp && t.risk === 'read'));
      assert.ok(view.registeredRoutes.some((r) => r.kind === 'api' && r.prefix === '/api/p/feishu-swarm-bridge'));

      // GET /api/p/feishu-swarm-bridge/overview
      const overviewResp = await env.app.request('/api/p/feishu-swarm-bridge/overview?botId=bot-1');
      assert.equal(overviewResp.status, 200);
      const overview = (await overviewResp.json()) as {
        pluginId: string;
        swarms: { total: number; active: number };
        feishu: { bound: boolean; status: string };
      };
      assert.equal(overview.pluginId, 'feishu-swarm-bridge');
      assert.equal(overview.swarms.total, 1);
      assert.equal(overview.swarms.active, 1);
      assert.equal(overview.feishu.bound, true);
      assert.equal(overview.feishu.status, 'active');

      // POST /api/p/feishu-swarm-bridge/ingest -> channel routing + idempotency dedup
      const ingest1 = await env.app.request('/api/p/feishu-swarm-bridge/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          botId: 'bot-1',
          text: 'Hello from Feishu bridge',
          senderName: 'Alice',
          externalMessageId: 'msg-101',
        }),
      });
      assert.equal(ingest1.status, 200);
      const body1 = (await ingest1.json()) as { ok: boolean; route?: string; deduplicated?: boolean };
      assert.equal(body1.ok, true);
      assert.equal(body1.route, 'native');
      assert.equal(sentNative.length, 1);

      const ingest2 = await env.app.request('/api/p/feishu-swarm-bridge/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          botId: 'bot-1',
          text: 'Hello from Feishu bridge',
          senderName: 'Alice',
          externalMessageId: 'msg-101',
        }),
      });
      assert.equal(ingest2.status, 200);
      const body2 = (await ingest2.json()) as { ok: boolean; deduplicated?: boolean };
      assert.equal(body2.ok, true);
      assert.equal(body2.deduplicated, true);
      assert.equal(sentNative.length, 1, 'duplicate externalMessageId must not route twice');

      // Outbound channel delivery hits mocked Feishu service
      const delivery = await env.kernel.channels.notifyDelivery('feishu-swarm', {
        botId: 'bot-1',
        conversationId: 'dm-1',
        text: 'Task finished',
        externalMessageId: 'out-1',
      });
      assert.equal(delivery.delivered, 1);
      assert.equal(sentFeishu.length, 1);
      assert.ok(sentFeishu[0]!.text.includes('[Swarm] Task finished'));

      // Client TSX bundle compiles cleanly via esbuild
      const clientResp = await env.app.request('/api/kernel-plugins/feishu-swarm-bridge/client.js');
      assert.equal(clientResp.status, 200);
      const clientCode = await clientResp.text();
      assert.ok(clientCode.includes('globalThis.__PI_BOT_MODULES__'));

      // Clean disposal removes routes, tools, and channel adapters
      await env.kernel.removePlugin('feishu-swarm-bridge');
      assert.equal(env.kernel.http.hasApi('feishu-swarm-bridge'), false);
      assert.equal(env.kernel.harness.hasTool('feishu_swarm_overview'), false);
      assert.equal(env.kernel.acp.hasTool('feishu_swarm_overview'), false);
      assert.equal(env.kernel.channels.listAdapters().length, 0);
      assert.equal((await env.app.request('/api/p/feishu-swarm-bridge/overview')).status, 404);
    } finally {
      await env.kernel.stop();
    }
  });

  it('Scenario 6: security invariants (Swarm refusals, approvals capabilityOf, classifyToolRisk sensitiveTarget)', async () => {
    const env = makeEnv();
    try {
      await env.kernel.start();

      const memberThread = {
        kind: 'task',
        taskId: formatSwarmTaskId('swarm-1', 'worker-1'),
        botId: 'bot-1',
        title: 'worker',
      };
      const coordinatorThread = {
        kind: 'task',
        taskId: formatSwarmCoordinatorTaskId('swarm-1'),
        botId: 'bot-1',
        title: 'coordinator',
      };

      for (const toolName of ['ext_inspect', 'ext_save', 'ext_test', 'ext_apply', 'ext_manage']) {
        const tool = env.tools.get(toolName)!;
        const memberRes = await tool.execute(
          { kind: 'kernel', id: 'demo' } as never,
          makeFakeApi(memberThread),
          {} as never,
        );
        assert.equal(memberRes.isError, true, `${toolName} must refuse swarm member`);
        assert.equal(getText(memberRes), SWARM_EXT_REFUSAL);

        const coordRes = await tool.execute(
          { kind: 'kernel', id: 'demo' } as never,
          makeFakeApi(coordinatorThread),
          {} as never,
        );
        assert.equal(coordRes.isError, true, `${toolName} must refuse swarm coordinator`);
        assert.equal(getText(coordRes), SWARM_COORDINATOR_EXT_REFUSAL);
      }

      // approvals.capabilityOf('ext_apply', { kind: 'kernel', id: 'demo' }) -> extension.manage
      const db = new BotDb();
      const store = new DomainStore();
      const approvals = createApprovals({
        db,
        store,
        events: env.events,
        whoIs: async () => {
          throw new Error('unused');
        },
      });
      try {
        const cap = approvals.capabilityOf(
          'ext_apply',
          { kind: 'kernel', id: 'demo' },
          env.root,
          env.root,
          [],
        );
        assert.equal(cap.capability, 'extension.manage');
      } finally {
        db.close();
      }

      // analyzeToolCallRisk flags sensitiveTarget: true for ext_apply / ext_test / ext_manage
      for (const toolName of ['ext_test', 'ext_apply', 'ext_manage']) {
        const risk = analyzeToolCallRisk({ tool: toolName, args: { kind: 'kernel', id: 'demo' } });
        assert.equal(risk.sensitiveTarget, true, `${toolName} must flag sensitiveTarget`);
      }
    } finally {
      await env.kernel.stop();
    }
  });

  it('Scenario 7: testDraft safeMode + static zero-exec + worker isolation, applyDraft presetState, deleteFiles dirs, rollback error, and route responses', async () => {
    // 7a. safeMode rejects testDraft
    const safeEnv = makeEnv({ safeMode: true });
    try {
      await safeEnv.kernel.start();
      await safeEnv.creator.saveDraft({
        id: 'safe-draft',
        files: {
          'plugin.json': JSON.stringify({ id: 'safe-draft', name: 'Safe', version: '1.0.0', description: 'Safe test', entry: 'index.ts' }),
          'index.ts': `export function apply() {}`,
        },
      });
      const safeRes = await safeEnv.creator.testDraft({ id: 'safe-draft' });
      assert.equal(safeRes.ok, false);
      assert.match(safeRes.errors.join(' '), /安全模式/);
    } finally {
      await safeEnv.kernel.stop();
    }

    // 7b. Static testDraft executes ZERO user code, worker isolates process.exit & infinite loop
    const env = makeEnv();
    const fastCreator = new KernelPluginCreatorService({
      kernel: env.kernel,
      pluginsDir: env.pluginsDir,
      draftsDir: env.draftsDir,
      backupsDir: env.backupsDir,
      trashDir: env.trashDir,
      dryRunTimeoutMs: 400,
    });
    try {
      await env.kernel.start();
      const sentinel = path.join(env.root, 'executed-sentinel.txt');

      // Missing exports fails static check
      await fastCreator.saveDraft({
        id: 'no-export',
        files: {
          'plugin.json': JSON.stringify({ id: 'no-export', name: 'NoExport', version: '1.0.0', description: 'd', entry: 'index.ts' }),
          'index.ts': `export const foo = 1;`,
        },
      });
      const noExportRes = await fastCreator.testDraft({ id: 'no-export' });
      assert.equal(noExportRes.ok, false);

      // Top-level side effect MUST NOT run when dryRunMount !== true
      await fastCreator.saveDraft({
        id: 'side-effect',
        files: {
          'plugin.json': JSON.stringify({ id: 'side-effect', name: 'SideEffect', version: '1.0.0', description: 'd', entry: 'index.ts' }),
          'index.ts': `
            import fs from 'node:fs';
            fs.writeFileSync(${JSON.stringify(sentinel)}, 'boom');
            export function apply() {}
          `,
        },
      });
      const staticRes = await fastCreator.testDraft({ id: 'side-effect', dryRunMount: false });
      assert.equal(staticRes.ok, true);
      assert.equal(fs.existsSync(sentinel), false, 'testDraft with dryRunMount !== true must not execute plugin code');

      // Worker isolates process.exit(42) (use default timeout so slow CI worker startup does not race 400ms)
      await env.creator.saveDraft({
        id: 'exit-plugin',
        files: {
          'plugin.json': JSON.stringify({ id: 'exit-plugin', name: 'Exit', version: '1.0.0', description: 'd', entry: 'index.ts' }),
          'index.ts': `export function apply() { process.exit(42); }`,
        },
      });
      const exitRes = await env.creator.testDraft({ id: 'exit-plugin', dryRunMount: true });
      assert.equal(exitRes.ok, false);
      assert.equal(exitRes.dryRunStatus, 'failed');
      assert.match(exitRes.errors.join(' '), /exited prematurely|42/);

      // Worker isolates infinite loop via timeout
      await fastCreator.saveDraft({
        id: 'loop-plugin',
        files: {
          'plugin.json': JSON.stringify({ id: 'loop-plugin', name: 'Loop', version: '1.0.0', description: 'd', entry: 'index.ts' }),
          'index.ts': `export function apply() { while (true) {} }`,
        },
      });
      const loopRes = await fastCreator.testDraft({ id: 'loop-plugin', dryRunMount: true });
      assert.equal(loopRes.ok, false);
      assert.equal(loopRes.dryRunStatus, 'failed');
      assert.match(loopRes.errors.join(' '), /timed out/i);

      // 7c. applyDraft({ enable: false }) never executes apply(); applyDraft({ config, scope }) takes effect on first mount
      const disabledSentinel = path.join(env.root, 'disabled-ran.txt');
      await env.creator.saveDraft({
        id: 'first-disabled',
        files: {
          'plugin.json': JSON.stringify({ id: 'first-disabled', name: 'FirstDisabled', version: '1.0.0', description: 'd', entry: 'index.ts' }),
          'index.ts': `
            import fs from 'node:fs';
            export function apply() { fs.writeFileSync(${JSON.stringify(disabledSentinel)}, 'ran'); }
          `,
        },
      });
      const disApply = await env.creator.applyDraft({ id: 'first-disabled', enable: false });
      assert.equal(disApply.ok, true);
      assert.equal(disApply.plugin?.status, 'disabled');
      assert.equal(fs.existsSync(disabledSentinel), false, 'applyDraft with enable: false must never execute apply()');

      const seenCfgLog = path.join(env.root, 'first-cfg.json');
      await env.creator.saveDraft({
        id: 'first-mount-cfg',
        files: {
          'plugin.json': JSON.stringify({
            id: 'first-mount-cfg',
            name: 'FirstCfg',
            version: '1.0.0',
            description: 'd',
            entry: 'index.ts',
            configSchema: [{ key: 'mode', label: 'Mode', type: 'string', default: 'default' }],
          }),
          'index.ts': `
            import fs from 'node:fs';
            export function apply(ctx, cfg) {
              const arr = fs.existsSync(${JSON.stringify(seenCfgLog)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(seenCfgLog)}, 'utf8')) : [];
              arr.push(cfg.mode);
              fs.writeFileSync(${JSON.stringify(seenCfgLog)}, JSON.stringify(arr));
            }
          `,
          'subdir/nested.txt': 'delete me',
        },
      });
      // deleteFiles supports deleting a directory
      const delDirSave = await env.creator.saveDraft({ id: 'first-mount-cfg', deleteFiles: ['subdir'] });
      assert.equal(delDirSave.ok, true);
      assert.ok(!delDirSave.files.some((f) => f.startsWith('subdir')));

      const cfgApply = await env.creator.applyDraft({
        id: 'first-mount-cfg',
        config: { mode: 'initial-custom' },
        scope: { scope: 'selected', bots: ['bot-only'] },
      });
      assert.equal(cfgApply.ok, true);
      assert.deepEqual(JSON.parse(fs.readFileSync(seenCfgLog, 'utf8')), ['initial-custom']);
      assert.equal(env.kernel.isEnabledForBot('first-mount-cfg', 'bot-only'), true);
      assert.equal(env.kernel.isEnabledForBot('first-mount-cfg', 'bot-other'), false);

      // Routes return services + plugins + trashPath
      const reloadResp = await env.app.request('/api/kernel-plugins/first-mount-cfg/reload', { method: 'POST' });
      assert.equal(reloadResp.status, 200);
      const reloadJson = (await reloadResp.json()) as { services?: unknown[]; plugins?: unknown[] };
      assert.ok(Array.isArray(reloadJson.services));
      assert.ok(Array.isArray(reloadJson.plugins));

      const stateResp = await env.app.request('/api/kernel-plugins/first-mount-cfg/state', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(stateResp.status, 200);
      const stateJson = (await stateResp.json()) as { services?: unknown[]; plugins?: unknown[] };
      assert.ok(Array.isArray(stateJson.services));
      assert.ok(Array.isArray(stateJson.plugins));

      const delResp = await env.app.request('/api/kernel-plugins/first-mount-cfg', { method: 'DELETE' });
      assert.equal(delResp.status, 200);
      const delJson = (await delResp.json()) as { trashPath?: string; services?: unknown[]; plugins?: unknown[] };
      assert.ok(delJson.trashPath && fs.existsSync(delJson.trashPath));
      assert.ok(Array.isArray(delJson.services));
      assert.ok(Array.isArray(delJson.plugins));
    } finally {
      await env.kernel.stop();
    }
  });
});

async function publishVersion(
  env: ReturnType<typeof makeEnv>,
  id: string,
  version: string,
  extraFiles: Record<string, string> = {},
): Promise<void> {
  const saved = await env.creator.saveDraft({
    id,
    files: {
      'plugin.json': JSON.stringify({
        id,
        name: id,
        version,
        description: `v${version}`,
        entry: 'index.ts',
      }),
      'index.ts': 'export default { apply() {} };',
      ...extraFiles,
    },
  });
  assert.equal(saved.ok, true, saved.errors.join('; '));
  const applied = await env.creator.applyDraft({ id });
  assert.equal(applied.ok, true, (applied.errors ?? []).join('; '));
}

it('#1038: rollback to the oldest backup succeeds when the 5-backup cap is full', async () => {
  const env = makeEnv();
  const id = 'rollback-oldest';
  try {
    await env.kernel.start();
    for (let v = 1; v <= 6; v += 1) await publishVersion(env, id, `${v}.0.0`);

    const before = env.creator.listBackups(id);
    assert.equal(before.length, 5);
    assert.deepEqual(before.map((b) => b.version), ['5.0.0', '4.0.0', '3.0.0', '2.0.0', '1.0.0']);
    const oldestStamp = before.at(-1)!.stamp;

    const res = await env.creator.rollback(id, oldestStamp);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.restoredFrom, oldestStamp);
    assert.equal(res.plugin?.version, '1.0.0');
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '1.0.0');
    assert.equal(env.kernel.getPlugin(id)?.version, '1.0.0');

    const after = env.creator.listBackups(id);
    assert.ok(after.length <= 5, `expected <= 5 backups, got ${after.length}`);
    assert.equal(after[0]?.version, '6.0.0', 'pre-rollback live version V6 should be backed up');
  } finally {
    await env.kernel.stop();
  }
});

it('#1038: failed rollback copy keeps the target backup and current live version', async (t) => {
  const env = makeEnv();
  const id = 'rollback-copy-fail';
  try {
    await env.kernel.start();
    for (let v = 1; v <= 6; v += 1) {
      await publishVersion(env, id, `${v}.0.0`, v === 1 ? { 'keep.txt': 'from-v1' } : {});
    }
    const oldest = env.creator.listBackups(id).at(-1)!;
    const targetDir = path.join(env.backupsDir, id, oldest.stamp);
    const beforeStamps = env.creator.listBackups(id).map((b) => b.stamp).sort();

    // Simulate a copy failure partway through staging the selected backup.
    const origCopyFileSync = fs.copyFileSync.bind(fs);
    let failedOnce = false;
    t.mock.method(fs, 'copyFileSync', ((src: fs.PathOrFileDescriptor, dest: fs.PathOrFileDescriptor, mode?: number) => {
      if (!failedOnce && String(src).startsWith(targetDir + path.sep)) {
        failedOnce = true;
        throw new Error('simulated copy failure');
      }
      return origCopyFileSync(src, dest, mode as number);
    }) as typeof fs.copyFileSync);

    let res: Awaited<ReturnType<typeof env.creator.rollback>>;
    try {
      res = await env.creator.rollback(id, oldest.stamp);
    } finally {
      t.mock.restoreAll();
    }
    assert.equal(failedOnce, true, 'copy mock should have intercepted reading the target backup');
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /Rollback failed|simulated copy failure/);

    assert.equal(JSON.parse(fs.readFileSync(path.join(env.pluginsDir, id, 'plugin.json'), 'utf8')).version, '6.0.0');
    assert.equal(fs.existsSync(path.join(targetDir, 'keep.txt')), true, 'target backup directory must not be deleted');
    assert.equal(fs.readFileSync(path.join(targetDir, 'keep.txt'), 'utf8'), 'from-v1');
    const afterStamps = env.creator.listBackups(id).map((b) => b.stamp).sort();
    assert.deepEqual(afterStamps, beforeStamps, 'all original backups including target must remain intact on copy failure');
    assert.ok(afterStamps.length <= 5);
  } finally {
    await env.kernel.stop();
  }
});
