import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Context } from 'cordis';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-kernel-acp-cfg-'));
const homeDir = path.join(testRoot, 'home');
const dataDir = path.join(testRoot, 'data');
const acpPath = path.join(dataDir, 'acp.json');
fs.mkdirSync(homeDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

const prevEnv = {
  HOME: process.env.HOME,
  PI_BOT_DATA: process.env.PI_BOT_DATA,
  PI_BOT_PORT: process.env.PI_BOT_PORT,
  PI_MODELS_PATH: process.env.PI_MODELS_PATH,
  PI_ACP_CONFIG_PATH: process.env.PI_ACP_CONFIG_PATH,
};
process.env.HOME = homeDir;
process.env.PI_BOT_DATA = dataDir;
delete process.env.PI_BOT_PORT;
delete process.env.PI_MODELS_PATH;
process.env.PI_ACP_CONFIG_PATH = acpPath;

const { Hono } = await import('hono');
const { createGuardedPluginContext } = await import('../src/kernel/lifecycle-guard.js');
const { KernelAcpService } = await import('../src/kernel/acp-registry.js');
const { runKernelDryRunMount } = await import('../src/kernel/loader-utils.js');
const {
  AcpConfigValidationError,
  findBotsBoundToAcpAgent,
  formatBoundAcpBotsError,
  isValidAcpAgentId,
  loadAcpConfig,
} = await import('../src/domain/acp-config.js');
const { listAcpAgentsStatus, removeAcpAgent, upsertAcpAgent } = await import('../src/runtime/acp-manager.js');
const { registerAcp } = await import('../src/routes/acp.js');

test.after(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(testRoot, { recursive: true, force: true });
});

test('ctx.acp agent management: envKeys only, guard checks, dry-run stub, bound-bot refusal, route parity', async () => {
  const settingsMarks: string[] = [];
  const bots: Array<{ id: string; name: string; acpAgentId?: string }> = [];

  const acp = new KernelAcpService();
  acp.bindAgents({
    getAgent: (id) => listAcpAgentsStatus(acpPath).find((a) => a.id === id),
    upsertAgent: (id, input) => {
      if (!isValidAcpAgentId(id)) {
        throw new AcpConfigValidationError(
          '无效的 ACP 智能体 ID，只允许英文字母、数字、点、下划线与连字符（最多 64 位）',
        );
      }
      const agent = upsertAcpAgent(id, input, acpPath);
      settingsMarks.push('settings');
      return agent;
    },
    removeAgent: async (id) => {
      const targetId = id.trim();
      const bound = findBotsBoundToAcpAgent(bots, targetId);
      if (bound.length > 0) {
        return {
          ok: false,
          code: 'bound_by_bots',
          error: formatBoundAcpBotsError(targetId, bound),
          bots: bound,
        };
      }
      const deleted = await removeAcpAgent(targetId, acpPath);
      if (deleted) settingsMarks.push('settings');
      return { ok: true, deleted };
    },
  });

  const root = new Context();
  root.provide('acp', acp);
  let active = true;
  const blocked: string[] = [];
  const guarded = createGuardedPluginContext({
    pluginId: 'plug-a',
    pluginCtx: root,
    isActive: () => active,
    trackDisposer: (fn) => () => fn(),
    onBlocked: (op) => blocked.push(op),
  });

  // bindAgents is host-only.
  assert.throws(() => (guarded.acp as unknown as { bindAgents: () => void }).bindAgents(), /host-only/);

  // Cross-pluginId writes are rejected.
  assert.throws(
    () => guarded.acp.upsertAgent({ pluginId: 'plug-b', id: 'demo-agent', input: { command: '/bin/echo' } }),
    /plug-a/,
  );
  await assert.rejects(
    () => guarded.acp.removeAgent({ pluginId: 'plug-b', id: 'demo-agent' }),
    /plug-a/,
  );

  // Upsert works, marks settings, and getAgent exposes envKeys only (never env values).
  const created = guarded.acp.upsertAgent({
    pluginId: 'plug-a',
    id: 'demo-agent',
    input: {
      name: 'Demo',
      command: '/usr/bin/env',
      args: ['--host', 'devbox'],
      env: { CC_REMOTE_SSH: 'ssh -p 2222', SECRET_TOKEN: 'super-secret-value' },
      permissionMode: 'follow_policy',
    },
  });
  assert.equal(created.id, 'demo-agent');
  assert.deepEqual(created.envKeys, ['CC_REMOTE_SSH', 'SECRET_TOKEN']);
  assert.equal('env' in created, false);
  assert.equal(settingsMarks.length, 1);

  const fetched = guarded.acp.getAgent('demo-agent');
  assert.ok(fetched);
  assert.deepEqual(fetched.envKeys, ['CC_REMOTE_SSH', 'SECRET_TOKEN']);
  assert.equal('env' in fetched, false);
  assert.equal(JSON.stringify(fetched).includes('super-secret-value'), false);

  // Invalid id reuses validation error.
  assert.throws(
    () => guarded.acp.upsertAgent({ pluginId: 'plug-a', id: 'bad/id', input: { command: '/bin/echo' } }),
    AcpConfigValidationError,
  );

  // Removing plugin registrations must NOT remove or disable the ACP agent entry.
  acp.removePlugin('plug-a');
  const afterUnload = loadAcpConfig(acpPath).acpAgents?.['demo-agent'];
  assert.ok(afterUnload, 'agent entry must survive plugin unload');
  assert.equal(afterUnload.enabled, true);

  // Invalidated plugin attempts must be blocked from writing/removing.
  active = false;
  assert.throws(
    () => guarded.acp.upsertAgent({ pluginId: 'plug-a', id: 'demo-agent', input: { command: '/bin/false' } }),
    /no longer active/,
  );
  await assert.rejects(
    () => guarded.acp.removeAgent({ pluginId: 'plug-a', id: 'demo-agent' }),
    /no longer active/,
  );
  assert.ok(blocked.includes('acp.upsertAgent'));
  assert.ok(blocked.includes('acp.removeAgent'));
  assert.equal(loadAcpConfig(acpPath).acpAgents?.['demo-agent']?.command, '/usr/bin/env');

  // Re-activate to verify bound-bot refusal and /api/acp route parity.
  active = true;
  bots.push({ id: 'bot-1', name: '远端助手', acpAgentId: 'demo-agent' });
  const refused = await guarded.acp.removeAgent({ pluginId: 'plug-a', id: 'demo-agent' });
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.equal(refused.code, 'bound_by_bots');
    assert.deepEqual(refused.bots, [{ id: 'bot-1', name: '远端助手' }]);
    assert.equal(
      refused.error,
      'ACP 智能体 "demo-agent" 仍被 1 个智能体直连使用：远端助手。请先在对应智能体的设置里解除绑定，再删除。',
    );
  }

  // Original /api/acp DELETE route shares exact wording and 409 behavior.
  const app = new Hono();
  const routeMarks: string[] = [];
  registerAcp(app, {
    store: { listBots: () => bots },
    markGlobal: (what: string) => routeMarks.push(what),
  } as never);
  const blockedRes = await app.request('http://localhost/api/acp/demo-agent', { method: 'DELETE' });
  assert.equal(blockedRes.status, 409);
  const blockedJson = (await blockedRes.json()) as { error: string; bots: Array<{ id: string; name: string }> };
  assert.equal(
    blockedJson.error,
    'ACP 智能体 "demo-agent" 仍被 1 个智能体直连使用：远端助手。请先在对应智能体的设置里解除绑定，再删除。',
  );
  assert.deepEqual(blockedJson.bots, [{ id: 'bot-1', name: '远端助手' }]);

  bots.length = 0;
  const okRes = await app.request('http://localhost/api/acp/demo-agent', { method: 'DELETE' });
  assert.equal(okRes.status, 200);
  const okJson = (await okRes.json()) as { ok: boolean; deleted: boolean };
  assert.deepEqual(okJson, { ok: true, deleted: true });
  assert.deepEqual(routeMarks, ['settings']);
  assert.equal(loadAcpConfig(acpPath).acpAgents?.['demo-agent'], undefined);

  // Dry-run ACP stub never writes acp.json and rejects write calls.
  const beforeDryRun = fs.existsSync(acpPath) ? fs.readFileSync(acpPath, 'utf8') : null;
  const dryResult: { ok: boolean; id: string; errors: string[]; warnings: string[]; manifest: any; dryRunStatus?: string } = {
    ok: true,
    id: 'dry-acp-check',
    errors: [],
    warnings: [],
    manifest: { id: 'dry-acp-check', name: 'dry', version: '0.0.1', entry: 'index.ts' },
  };
  let sawUndefinedAgent = false;
  let upsertRejected = false;
  let removeRejected = false;
  await runKernelDryRunMount({
    id: 'dry-acp-check',
    manifest: dryResult.manifest,
    inject: ['acp'],
    result: dryResult,
    component: async (ctx: any) => {
      sawUndefinedAgent = ctx.acp.getAgent('demo-agent') === undefined;
      try {
        ctx.acp.upsertAgent({ pluginId: 'dry-acp-check', id: 'nope', input: { command: '/bin/echo' } });
      } catch {
        upsertRejected = true;
      }
      try {
        await ctx.acp.removeAgent({ pluginId: 'dry-acp-check', id: 'nope' });
      } catch {
        removeRejected = true;
      }
    },
  });
  assert.equal(dryResult.dryRunStatus, 'mounted');
  assert.equal(sawUndefinedAgent, true);
  assert.equal(upsertRejected, true);
  assert.equal(removeRejected, true);
  assert.equal(fs.existsSync(acpPath) ? fs.readFileSync(acpPath, 'utf8') : null, beforeDryRun);
});
