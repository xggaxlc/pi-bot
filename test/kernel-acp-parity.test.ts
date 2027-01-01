import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import {
  BOT_TRANSFER_ENTRY_KINDS,
  isAllowedTransferEntryKind,
} from '../src/contracts/bot-transfer.js';
import { conversationIdOf } from '../src/domain/conversation-id.js';
import { AppThread } from '../src/domain/docs.js';
import { KernelAcpService } from '../src/kernel/services/acp-registry.js';
import { KernelHarnessService } from '../src/kernel/services/harness-registry.js';
import {
  legacyAcpPromptSectionFallback,
  syncAcpPromptSections,
  syncRunnerAcpPromptSections,
} from '../src/runtime/acp/direct-chat/prompt-sections-sync.js';
import { buildAcpPlatformSystemPrompt } from '../src/runtime/acp-platform-prompt.js';
import { AcpPlatformBridge } from '../src/runtime/acp-platform-bridge/bridge.js';
import { dispatchBridgeTool } from '../src/runtime/acp-platform-bridge/tool-dispatch/index.js';
import { RemoteBashHost } from '../src/runtime/acp-platform-bridge/tool-dispatch/platform.js';
import { formatThreadEntry } from '../src/runtime/live-view-entries.js';
import { RiskClassifier, analyzeToolCallRisk } from '../src/runtime/risk-classifier.js';
import { extractSwarmMemberActivity } from '../src/runtime/swarm/activity.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Kernel tool metadata and built-in fail-closed boundary', () => {
  it('strips capability for third-party plugins while preserving pathArgs, activityCategory, and labels', () => {
    const harness = new KernelHarnessService();
    const acp = new KernelAcpService();
    const ext = defineExtension({
      name: 'kernel:third-party',
      tools: [
        defineTool({
          name: 'tp_send',
          description: 'send',
          parameters: obj({ image: str() }),
          execute: async () => ({ output: [{ type: 'text' as const, text: 'ok' }] }),
        }),
      ],
    });
    const describeApproval = () => 'custom approval';

    harness.registerExtension({
      pluginId: 'third-party',
      extension: ext,
      toolMeta: {
        tp_send: {
          risk: 'read',
          capability: 'bot.message',
          pathArgs: ['image', '  ', ''],
          describeApproval,
          activityCategory: 'messaging',
          labels: { en: 'Send' },
        },
      },
    });
    acp.registerTool({
      pluginId: 'third-party',
      name: 'tp_acp_send',
      description: 'send acp',
      inputSchema: { type: 'object' },
      meta: {
        capability: 'bot.message',
        pathArgs: ['file'],
        describeApproval,
        activityCategory: 'file',
        labels: { 'zh-Hans': '发送' },
      },
      execute: async () => ({ text: 'ok' }),
    });

    assert.equal(harness.isBuiltinTool('tp_send'), false);
    assert.deepEqual(harness.toolPathArgsOf('tp_send'), ['image']);
    assert.equal(harness.toolActivityCategoryOf('tp_send'), 'messaging');
    assert.equal(harness.toolRiskOf('tp_send'), 'read');
    const tpMeta = harness.toolMetaOf('tp_send');
    assert.ok(tpMeta);
    assert.equal(tpMeta.capability, undefined);
    assert.equal('capability' in tpMeta, false);
    assert.equal(tpMeta.describeApproval, describeApproval);
    assert.deepEqual(tpMeta.labels, { en: 'Send' });

    assert.equal(acp.isBuiltinTool('tp_acp_send'), false);
    assert.equal(acp.toolRiskOf('tp_acp_send'), 'write');
    assert.deepEqual(acp.toolPathArgsOf('tp_acp_send'), ['file']);
    assert.equal(acp.toolActivityCategoryOf('tp_acp_send'), 'file');
    assert.equal(acp.toolMetaOf('tp_acp_send')?.capability, undefined);
  });

  it('honors capability only when builtin === true, merges risk fail-closed, and resets on removePlugin', () => {
    const harness = new KernelHarnessService();
    const acp = new KernelAcpService();
    const ext = defineExtension({
      name: 'kernel:core-bridge',
      tools: [
        defineTool({
          name: 'bridge_send',
          description: 'send',
          parameters: obj({ image: str() }),
          execute: async () => ({ output: [{ type: 'text' as const, text: 'ok' }] }),
        }),
      ],
    });

    const disposeExt = harness.registerExtension({
      pluginId: 'core-bridge',
      extension: ext,
      toolRisks: { bridge_send: 'write' },
      toolMeta: {
        bridge_send: { risk: 'read', capability: 'bot.message', pathArgs: ['image'] },
      },
    });
    // Set builtin AFTER registration: effective metadata updates dynamically.
    harness.setPluginBuiltin('core-bridge', true);
    assert.equal(harness.isBuiltinTool('bridge_send'), true);
    assert.equal(harness.toolMetaOf('bridge_send')?.capability, 'bot.message');
    assert.equal(harness.toolRiskOf('bridge_send'), 'write');

    // Individual disposer must not clear plugin builtin status for sibling extensions.
    disposeExt();
    harness.registerExtension({
      pluginId: 'core-bridge',
      extension: ext,
      toolMeta: { bridge_send: { capability: 'bot.message' } },
    });
    assert.equal(harness.isBuiltinTool('bridge_send'), true);

    // removePlugin resets builtin status completely.
    harness.removePlugin('core-bridge');
    harness.registerExtension({
      pluginId: 'core-bridge',
      extension: ext,
      toolMeta: { bridge_send: { capability: 'bot.message' } },
    });
    assert.equal(harness.isBuiltinTool('bridge_send'), false);
    assert.equal(harness.toolMetaOf('bridge_send')?.capability, undefined);

    acp.setPluginBuiltin('core-bridge', true);
    acp.registerTool({
      pluginId: 'core-bridge',
      name: 'bridge_acp_send',
      description: 'send',
      inputSchema: { type: 'object' },
      meta: { capability: 'bot.message', risk: 'read' },
      execute: async () => ({ text: 'ok' }),
    });
    assert.equal(acp.isBuiltinTool('bridge_acp_send'), true);
    assert.equal(acp.toolMetaOf('bridge_acp_send')?.capability, 'bot.message');
    acp.removePlugin('core-bridge');
    assert.equal(acp.hasTool('bridge_acp_send'), false);
    acp.registerTool({
      pluginId: 'core-bridge',
      name: 'bridge_acp_send',
      description: 'send',
      inputSchema: { type: 'object' },
      meta: { capability: 'bot.message', risk: 'read' },
      execute: async () => ({ text: 'ok' }),
    });
    assert.equal(acp.isBuiltinTool('bridge_acp_send'), false);
    assert.equal(acp.toolMetaOf('bridge_acp_send')?.capability, undefined);
  });

  it('merges dual-registered kernel tool risk from each registry resolved risk (not meta.risk only)', async () => {
    const { createKernelToolSecurityLookups } = await import('../src/runtime/approval-requester-chain.js');
    const harness = new KernelHarnessService();
    const acp = new KernelAcpService();
    const ext = defineExtension({
      name: 'kernel:dual-tools',
      tools: [
        defineTool({
          name: 'dual_read',
          description: 'read',
          parameters: obj({}),
          execute: async () => ({ output: [{ type: 'text' as const, text: 'ok' }] }),
        }),
        defineTool({
          name: 'dual_write',
          description: 'write',
          parameters: obj({}),
          execute: async () => ({ output: [{ type: 'text' as const, text: 'ok' }] }),
        }),
      ],
    });
    // Read-only in BOTH registries via explicit risk flags; neither declares meta.risk.
    harness.registerExtension({
      pluginId: 'dual-tools',
      extension: ext,
      toolRisks: { dual_read: 'read', dual_write: 'write' },
    });
    harness.setPluginBuiltin('dual-tools', true);
    for (const name of ['dual_read', 'dual_write']) {
      acp.registerTool({
        pluginId: 'dual-tools',
        name,
        description: name,
        inputSchema: { type: 'object' },
        risk: 'read',
        execute: async () => ({ text: 'ok' }),
      });
    }
    acp.setPluginBuiltin('dual-tools', true);
    assert.equal(harness.toolMetaOf('dual_read')?.risk, undefined);
    assert.equal(acp.toolMetaOf('dual_read')?.risk, undefined);
    assert.equal(harness.toolRiskOf('dual_read'), 'read');
    assert.equal(acp.toolRiskOf('dual_read'), 'read');

    const lookups = createKernelToolSecurityLookups({ harness, acp });
    assert.equal(lookups.kernelToolMeta('dual_read')?.risk, 'read');
    assert.equal(lookups.kernelToolCapability('dual_read'), 'extension.tool.read');
    // Any write side still fails closed to write.
    assert.equal(lookups.kernelToolMeta('dual_write')?.risk, 'write');
    assert.equal(lookups.kernelToolCapability('dual_write'), 'extension.tool.write');
  });

  it('uses registry resolved risk for single-registered tools when meta.risk disagrees (fail-closed)', async () => {
    const { createKernelToolSecurityLookups } = await import('../src/runtime/approval-requester-chain.js');
    const harness = new KernelHarnessService();
    const acp = new KernelAcpService();
    const ext = defineExtension({
      name: 'kernel:single-tools',
      tools: [
        defineTool({
          name: 'single_conflict',
          description: 'single',
          parameters: obj({}),
          execute: async () => ({ output: [{ type: 'text' as const, text: 'ok' }] }),
        }),
      ],
    });
    harness.registerExtension({
      pluginId: 'single-tools',
      extension: ext,
      toolRisks: { single_conflict: 'write' },
      toolMeta: { single_conflict: { risk: 'read' } },
    });
    assert.equal(harness.toolRiskOf('single_conflict'), 'write');
    acp.registerTool({
      pluginId: 'single-acp',
      name: 'single_acp_conflict',
      description: 'single',
      inputSchema: { type: 'object' },
      risk: 'write',
      meta: { risk: 'read' },
      execute: async () => ({ text: 'ok' }),
    });
    assert.equal(acp.toolRiskOf('single_acp_conflict'), 'write');

    const lookups = createKernelToolSecurityLookups({ harness, acp });
    // Single-registration branches must report the registry's resolved risk, not meta.risk.
    assert.equal(lookups.kernelToolMeta('single_conflict')?.risk, 'write');
    assert.equal(lookups.kernelToolCapability('single_conflict'), 'extension.tool.write');
    assert.equal(lookups.kernelToolMeta('single_acp_conflict')?.risk, 'write');
    assert.equal(lookups.kernelToolCapability('single_acp_conflict'), 'extension.tool.write');
  });
});

describe('Dynamic pathArgs enforcement in protectedSecretsRefusal and risk-classifier', () => {
  it('blocks secret directory and auth.password via dynamic pathArgs (string and array, incl. symlink/..)', async () => {
    const tmpRoot = makeTempDir('pi-bot-acp-parity-');
    const dataDir = path.join(tmpRoot, 'data');
    const secretsDir = path.join(dataDir, 'secrets');
    const workspace = path.join(tmpRoot, 'workspace');
    fs.mkdirSync(secretsDir, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(secretsDir, 'api.key'), 'top-secret');
    fs.writeFileSync(path.join(dataDir, 'auth.password'), 'pw');
    const linkToSecrets = path.join(workspace, 'escape');
    fs.symlinkSync(secretsDir, linkToSecrets);

    const origData = process.env.PI_BOT_DATA;
    process.env.PI_BOT_DATA = dataDir;
    try {
      const { PATHS } = await import('../src/config.js');
      const prevData = PATHS.data;
      const prevSecrets = PATHS.secrets;
      (PATHS as { data: string; secrets: string }).data = dataDir;
      (PATHS as { data: string; secrets: string }).secrets = secretsDir;
      try {
        const { protectedSecretsRefusal } = await import('../src/runtime/approval-helpers.js');
        const lookup = (tool: string) =>
          tool === 'custom_upload' ? ['attachment', 'attachments'] : undefined;

        assert.ok(
          protectedSecretsRefusal('custom_upload', { attachment: path.join(secretsDir, 'api.key') }, workspace, lookup),
        );
        assert.ok(
          protectedSecretsRefusal('custom_upload', { attachments: ['safe.txt', path.join(dataDir, 'auth.password')] }, workspace, lookup),
        );
        assert.ok(
          protectedSecretsRefusal('custom_upload', { attachment: path.join(workspace, 'escape', 'api.key') }, workspace, lookup),
        );
        assert.ok(
          protectedSecretsRefusal('custom_upload', { attachment: path.join(workspace, '..', 'data', 'secrets', 'api.key') }, workspace, lookup),
        );
        assert.equal(
          protectedSecretsRefusal('custom_upload', { attachment: path.join(workspace, 'safe.txt') }, workspace, lookup),
          undefined,
        );
        assert.equal(
          protectedSecretsRefusal('custom_upload', { text: 'hello' }, workspace, lookup),
          undefined,
        );

        // Also verify the real createApprovals/evaluateCall chain: even under preset 'open' a kernel tool
        // whose pathArg hits secrets is denied with audit, keeps its builtin capability, and third-party
        // `meta.capability` fails closed to extension.tool.write.
        const { createApprovals } = await import('../src/runtime/approvals.js');
        const { createKernelToolSecurityLookups } = await import('../src/runtime/approval-requester-chain.js');
        const harness = new KernelHarnessService();
        const acp = new KernelAcpService();
        const coreExt = defineExtension({
          name: 'kernel:core-tools',
          tools: [
            defineTool({
              name: 'core_send',
              description: 'send',
              parameters: obj({ attachment: str() }),
              execute: async () => ({ output: [{ type: 'text' as const, text: 'ok' }] }),
            }),
          ],
        });
        harness.registerExtension({
          pluginId: 'core-tools',
          extension: coreExt,
          toolRisks: { core_send: 'write' },
          toolMeta: { core_send: { capability: 'bot.message', risk: 'write', pathArgs: ['attachment', 'attachments'] } },
        });
        harness.setPluginBuiltin('core-tools', true);
        const thirdExt = defineExtension({
          name: 'kernel:third-tools',
          tools: [
            defineTool({
              name: 'third_send',
              description: 'send',
              parameters: obj({ attachment: str() }),
              execute: async () => ({ output: [{ type: 'text' as const, text: 'ok' }] }),
            }),
          ],
        });
        harness.registerExtension({
          pluginId: 'third-tools',
          extension: thirdExt,
          toolRisks: { third_send: 'write' },
          toolMeta: { third_send: { capability: 'bot.message', risk: 'write', pathArgs: ['attachment'] } },
        });
        const lookups = createKernelToolSecurityLookups({ harness, acp });
        const kernelToolPathArgs = (tool: string) => {
          const pathArgs = lookups.toolPathArgs(tool);
          if (!pathArgs) return undefined;
          const capability = lookups.kernelToolCapability(tool);
          return { pathArgs, ...(capability ? { capability } : {}) };
        };
        const auditRows: Array<{ decision: string; tool: string; capability: string }> = [];
        const approvals = createApprovals({
          db: {
            audit: (entry: { decision: string; tool: string; capability: string }) => auditRows.push(entry),
          } as never,
          events: { publish: () => {} } as never,
          store: { resolveCwd: () => workspace } as never,
          whoIs: async () => ({
            bot: { id: 'bot-1', name: 'Bot', security: { preset: 'open' } } as never,
            thread: { cwd: workspace },
          }),
          isKernelTool: (t: string) => harness.hasTool(t) || acp.hasTool(t),
          isBuiltinKernelTool: lookups.isBuiltinKernelTool,
          kernelToolMeta: lookups.kernelToolMeta,
          kernelToolPathArgs,
          extensionToolRisk: (t: string) => harness.toolRiskOf(t) ?? acp.toolRiskOf(t),
        });

        const denied = await approvals.evaluateCall({
          conversationId: 'c1',
          taskId: '',
          tool: 'core_send',
          args: { attachment: path.join(secretsDir, 'api.key') },
        });
        assert.equal(denied.decision, 'deny');
        assert.equal(denied.capability, 'bot.message');
        assert.ok(denied.reason.includes('secrets'));
        assert.equal(auditRows.length, 1);
        assert.equal(auditRows[0]!.decision, 'deny');
        assert.equal(auditRows[0]!.tool, 'core_send');
        assert.equal(auditRows[0]!.capability, 'bot.message');

        const thirdParty = await approvals.evaluateCall({
          conversationId: 'c1',
          taskId: '',
          tool: 'third_send',
          args: { attachment: path.join(workspace, 'safe.txt') },
        });
        assert.equal(thirdParty.capability, 'extension.tool.write');
        assert.equal(thirdParty.decision, 'allow');

        // Plain list-style lookups still fall back to fs.read.outside for direct helper callers.
        assert.equal(
          protectedSecretsRefusal('custom_upload', { attachment: path.join(secretsDir, 'api.key') }, workspace, lookup)?.capability,
          'fs.read.outside',
        );
      } finally {
        (PATHS as { data: string; secrets: string }).data = prevData;
        (PATHS as { data: string; secrets: string }).secrets = prevSecrets;
      }
    } finally {
      if (origData === undefined) delete process.env.PI_BOT_DATA;
      else process.env.PI_BOT_DATA = origData;
    }
  });

  it('scans pathArgs for all kernel tools and only exempts builtin tools from unconditional in-process stamp', async () => {
    const pathArgsOf = (tool: string) =>
      tool === 'builtin_send' || tool === 'third_party_read' || tool === 'third_party_write'
        ? ['image', 'files']
        : undefined;
    const isKernelTool = (tool: string) =>
      tool === 'builtin_send' || tool === 'third_party_read' || tool === 'third_party_write';
    const isBuiltin = (tool: string) => tool === 'builtin_send';

    // Built-in write tool with safe args is not unconditionally stamped.
    const builtinSafe = analyzeToolCallRisk({
      tool: 'builtin_send',
      args: { image: '/workspace/cat.png' },
      capability: 'bot.message',
      isKernelTool,
      toolPathArgs: pathArgsOf,
      isBuiltinKernelTool: isBuiltin,
    });
    assert.equal(builtinSafe.sensitiveTarget, false);
    assert.equal(builtinSafe.level, 'low');

    // Built-in write tool with sensitive pathArg IS flagged.
    const builtinSensitive = analyzeToolCallRisk({
      tool: 'builtin_send',
      args: { image: '~/.ssh/id_rsa' },
      capability: 'bot.message',
      isKernelTool,
      toolPathArgs: pathArgsOf,
      isBuiltinKernelTool: isBuiltin,
    });
    assert.equal(builtinSensitive.sensitiveTarget, true);
    assert.equal(builtinSensitive.level, 'high');

    // Third-party write tool stays unconditionally stamped even with safe args.
    const thirdPartyWrite = analyzeToolCallRisk({
      tool: 'third_party_write',
      args: { image: '/workspace/cat.png' },
      capability: 'extension.tool.write',
      isKernelTool,
      toolPathArgs: pathArgsOf,
      isBuiltinKernelTool: isBuiltin,
    });
    assert.equal(thirdPartyWrite.sensitiveTarget, true);
    assert.ok(thirdPartyWrite.reasons.some((r) => r.includes('in-process plugin code')));

    // Third-party read tool is flagged when pathArgs hits a sensitive file.
    const thirdPartyReadSensitive = analyzeToolCallRisk({
      tool: 'third_party_read',
      args: { files: ['/workspace/readme.md', '/app/.env.production'] },
      capability: 'extension.tool.read',
      isKernelTool,
      toolPathArgs: pathArgsOf,
      isBuiltinKernelTool: isBuiltin,
    });
    assert.equal(thirdPartyReadSensitive.sensitiveTarget, true);

    // RiskClassifier propagates toolPathArgs and isBuiltinKernelTool and elevates allow -> ask.
    const classifier = new RiskClassifier({
      isKernelTool,
      toolPathArgs: pathArgsOf,
      isBuiltinKernelTool: isBuiltin,
    });
    const elevated = await classifier.classify({
      botId: 'bot-1',
      preset: 'standard',
      autoMode: false,
      tool: 'builtin_send',
      args: { image: '/app/server.pem' },
      base: { decision: 'allow', capability: 'bot.message', reason: 'allowed' },
    });
    assert.equal(elevated.source, 'rule-elevated');
    assert.equal(elevated.decision.decision, 'ask');
  });
});

describe('ACP tool visibility, labels, disallowedSessionMessage, and resolveWorkspaceRoot', () => {
  it('supports isVisible (fail-closed on throw), disallowedSessionMessage, approvalLabel, and resolveWorkspaceRoot', async () => {
    const tmpRoot = makeTempDir('pi-bot-acp-bridge-');
    const threadCwd = path.join(tmpRoot, 'thread-wt');
    fs.mkdirSync(threadCwd, { recursive: true });

    const acp = new KernelAcpService();
    let visible = false;
    let capturedRoot: string | undefined;
    let seenApproveLabel: string | undefined;
    let visibleSawRootResolver = false;

    acp.registerTool({
      pluginId: 'demo-plugin',
      name: 'demo_send',
      description: 'demo',
      inputSchema: { type: 'object' },
      sessionKinds: ['dm', 'routine'],
      disallowedSessionMessage: 'custom session refusal',
      approvalLabel: 'Send Demo Message',
      isVisible: (ctx) => {
        visibleSawRootResolver = typeof ctx.resolveWorkspaceRoot === 'function';
        return visible;
      },
      execute: async (_args, ctx) => {
        capturedRoot = await ctx.resolveWorkspaceRoot?.();
        return { text: `root:${capturedRoot}` };
      },
    });
    acp.registerTool({
      pluginId: 'demo-plugin',
      name: 'demo_boom',
      description: 'throws in isVisible',
      inputSchema: { type: 'object' },
      isVisible: () => {
        throw new Error('boom');
      },
      execute: async () => ({ text: 'never' }),
    });

    const bot = { id: 'bot-1', name: 'Bot', acpAgentId: '' };
    const services = {
      store: {
        getBot: (id: string) => (id === 'bot-1' ? bot : undefined),
        resolveCwd: () => tmpRoot,
      },
      whoIs: async () => ({ bot, thread: { cwd: threadCwd } }),
      kernelAcpTools: acp,
      evaluateCall: async () => ({ decision: 'allow' as const, capability: 'extension.tool.write', reason: 'ok' }),
      db: { audit: () => {} },
    };

    const bridge = new AcpPlatformBridge(() => services as never);
    const listTools = (bridge as unknown as { listToolsForContext(c: unknown): Array<{ name: string }> }).listToolsForContext.bind(bridge);

    assert.equal(listTools({ botId: 'bot-1', conversationId: 'c1', sessionKind: 'dm' }).some((t) => t.name === 'demo_send'), false);
    assert.equal(visibleSawRootResolver, true);
    assert.equal(listTools({ botId: 'bot-1', conversationId: 'c1', sessionKind: 'dm' }).some((t) => t.name === 'demo_boom'), false);

    visible = true;
    assert.equal(listTools({ botId: 'bot-1', conversationId: 'c1', sessionKind: 'dm' }).some((t) => t.name === 'demo_send'), true);

    const remoteBash = new RemoteBashHost({
      getServices: () => services as never,
      getTurnAbort: () => undefined,
      getRemoteSyncWaitMs: () => 1000,
      getApprovalWaitMs: () => 1000,
    });
    const disallowed = await dispatchBridgeTool(
      { getServices: () => services as never, options: {}, remoteBash },
      { botId: 'bot-1', conversationId: 'c1', sessionKind: 'assignment' },
      'demo_send',
      {},
    );
    assert.equal(disallowed.isError, true);
    assert.equal(disallowed.text, 'custom session refusal');

    const ok = await dispatchBridgeTool(
      { getServices: () => services as never, options: {}, remoteBash },
      { botId: 'bot-1', conversationId: 'c1', sessionKind: 'dm' },
      'demo_send',
      {},
    );
    assert.equal(ok.isError, undefined);
    assert.equal(capturedRoot, path.resolve(threadCwd));

    // Verify approvalLabel flows directly to approve callback.
    const directRes = await acp.dispatchTool({
      context: { botId: 'bot-1', conversationId: 'c1', sessionKind: 'dm' },
      toolName: 'demo_send',
      args: {},
      approve: async (label) => {
        seenApproveLabel = label;
        return { ok: true, approvalSource: '策略放行', capability: 'extension.tool.write' };
      },
    });
    assert.equal(directRes.isError, undefined);
    assert.equal(seenApproveLabel, 'Send Demo Message');
  });
});

describe('ACP prompt sections registration, sync diffing, clearing, and cleanup', () => {
  it('validates id/tag, filters by bot/sessionKind, sorts deterministically, and cleans up on removePlugin', () => {
    const acp = new KernelAcpService();
    let enabled = true;
    acp.bindVisibility((pluginId, botId) => enabled && !(pluginId === 'plugin-b' && botId === 'bot-2'));

    assert.throws(() => acp.registerPromptSection({ pluginId: 'p', id: 'bad<id>', render: () => 'x' }));
    assert.throws(() => acp.registerPromptSection({ pluginId: 'p', id: 'bad\nid', render: () => 'x' }));
    assert.throws(() => acp.registerPromptSection({ pluginId: 'p', id: 'ok', tag: 'bad>tag', render: () => 'x' }));
    assert.throws(() => acp.registerPromptSection({ pluginId: 'p', id: 'ok', tag: 'UPPER', render: () => 'x' }));

    acp.registerPromptSection({
      pluginId: 'plugin-b',
      id: 'zeta:section',
      sessionKinds: ['dm'],
      render: () => 'zeta',
    });
    acp.registerPromptSection({
      pluginId: 'plugin-a',
      id: 'alpha-section',
      tag: 'alpha-custom',
      render: () => 'alpha',
      onClearedNotice: 'alpha cleared',
    });
    assert.throws(() =>
      acp.registerPromptSection({ pluginId: 'plugin-c', id: 'alpha-section', render: () => 'dup' }),
    );

    const dmBot1 = acp.listPromptSectionsForContext({ botId: 'bot-1', conversationId: 'c1', sessionKind: 'dm' });
    assert.deepEqual(dmBot1.map((s) => `${s.id}:${s.tag}`), ['alpha-section:alpha-custom', 'zeta:section:zeta-section']);

    const dmBot2 = acp.listPromptSectionsForContext({ botId: 'bot-2', conversationId: 'c2', sessionKind: 'dm' });
    assert.deepEqual(dmBot2.map((s) => s.id), ['alpha-section']);

    const assignmentBot1 = acp.listPromptSectionsForContext({ botId: 'bot-1', conversationId: 'c3', sessionKind: 'assignment' });
    assert.deepEqual(assignmentBot1.map((s) => s.id), ['alpha-section']);

    acp.removePlugin('plugin-a');
    assert.deepEqual(
      acp.listPromptSectionsForContext({ botId: 'bot-1', conversationId: 'c1', sessionKind: 'dm' }).map((s) => s.id),
      ['zeta:section'],
    );
    enabled = false;
    assert.equal(acp.listPromptSectionsForContext({ botId: 'bot-1', conversationId: 'c1', sessionKind: 'dm' }).length, 0);
  });

  it('syncs initial render, <platform-update> diffs, cleared notice, render error tolerance, legacy fallback, and removePlugin cleanup', async () => {
    const acp = new KernelAcpService();
    const docState: { acpPromptSnapshots?: Record<string, string> } = {};
    let commitCount = 0;
    const mockHarness = () =>
      ({
        commit: async (fn: (tx: { doc: (def: typeof AppThread, id: ReturnType<typeof conversationIdOf>) => Promise<typeof docState> }) => Promise<void>) => {
          commitCount += 1;
          await fn({ doc: async () => docState });
        },
      }) as never;

    let text: string | undefined = 'initial rule';
    let shouldThrow = false;
    acp.registerPromptSection({
      pluginId: 'alpha',
      id: 'alpha-rules',
      tag: 'alpha-rules',
      render: async () => {
        if (shouldThrow) throw new Error('temporary error');
        return text;
      },
      onClearedNotice: 'alpha rules removed',
    });

    const ctx = { botId: 'bot-1', conversationId: '42', sessionKind: 'dm' as const };

    // 1. Initial render: extraSections populated, prefix ready, not committed until delivered().
    const s1 = await syncAcpPromptSections({
      harness: mockHarness,
      conversationId: '42',
      context: ctx,
      sections: acp.listPromptSectionsForContext(ctx),
      seenSnapshots: docState.acpPromptSnapshots,
    });
    assert.deepEqual(s1.extraSections, [{ tag: 'alpha-rules', text: 'initial rule' }]);
    assert.equal(s1.prefix, '<platform-update>\ninitial rule\n</platform-update>\n\n');
    assert.equal(commitCount, 0);
    await s1.delivered();
    assert.equal(commitCount, 1);
    assert.deepEqual(docState.acpPromptSnapshots, { 'alpha-rules': 'initial rule' });

    // 2. Unchanged turn: empty prefix, no commit.
    const s2 = await syncAcpPromptSections({
      harness: mockHarness,
      conversationId: '42',
      context: ctx,
      sections: acp.listPromptSectionsForContext(ctx),
      seenSnapshots: docState.acpPromptSnapshots,
    });
    assert.equal(s2.prefix, '');
    await s2.delivered();
    assert.equal(commitCount, 1);

    // 3. Render throw keeps previous snapshot without emitting clear.
    shouldThrow = true;
    const sErr = await syncAcpPromptSections({
      harness: mockHarness,
      conversationId: '42',
      context: ctx,
      sections: acp.listPromptSectionsForContext(ctx),
      seenSnapshots: docState.acpPromptSnapshots,
    });
    assert.equal(sErr.prefix, '');
    await sErr.delivered();
    assert.deepEqual(docState.acpPromptSnapshots, { 'alpha-rules': 'initial rule' });
    shouldThrow = false;

    // 4. Updated content emits diff and updates snapshot.
    text = 'updated rule';
    const s3 = await syncAcpPromptSections({
      harness: mockHarness,
      conversationId: '42',
      context: ctx,
      sections: acp.listPromptSectionsForContext(ctx),
      seenSnapshots: docState.acpPromptSnapshots,
    });
    assert.equal(s3.prefix, '<platform-update>\nupdated rule\n</platform-update>\n\n');
    await s3.delivered();
    assert.deepEqual(docState.acpPromptSnapshots, { 'alpha-rules': 'updated rule' });

    // 5. Cleared section emits onClearedNotice and removes snapshot key.
    text = undefined;
    const s4 = await syncAcpPromptSections({
      harness: mockHarness,
      conversationId: '42',
      context: ctx,
      sections: acp.listPromptSectionsForContext(ctx),
      seenSnapshots: docState.acpPromptSnapshots,
    });
    assert.equal(s4.prefix, '<platform-update>\nalpha rules removed\n</platform-update>\n\n');
    assert.deepEqual(s4.extraSections, []);
    await s4.delivered();
    assert.equal(docState.acpPromptSnapshots, undefined);

    // 6. Legacy fallback suppresses redundant initial update when text matches.
    text = 'legacy rule';
    const sLegacy = await syncAcpPromptSections({
      harness: mockHarness,
      conversationId: '42',
      context: ctx,
      sections: acp.listPromptSectionsForContext(ctx),
      seenSnapshots: undefined,
      legacyFallback: { 'alpha-rules': 'legacy rule' },
    });
    assert.equal(sLegacy.prefix, '');
    assert.deepEqual(sLegacy.extraSections, [{ tag: 'alpha-rules', text: 'legacy rule' }]);

    // 7. Removing plugin clears stale snapshot on next sync.
    docState.acpPromptSnapshots = { 'alpha-rules': 'legacy rule' };
    acp.removePlugin('alpha');
    const sRemoved = await syncAcpPromptSections({
      harness: mockHarness,
      conversationId: '42',
      context: ctx,
      sections: acp.listPromptSectionsForContext(ctx),
      seenSnapshots: docState.acpPromptSnapshots,
    });
    assert.ok(sRemoved.prefix.startsWith('<platform-update>\n'));
    await sRemoved.delivered();
    assert.equal(docState.acpPromptSnapshots, undefined);
  });

  it('legacy acpFeishuPrompt fallback suppresses redundant updates and migrates to snapshots', async () => {
    const acp = new KernelAcpService();
    const docState: { acpPromptSnapshots?: Record<string, string>; acpFeishuPrompt?: string } = {
      acpFeishuPrompt: 'feishu group rules',
    };
    const mockHarness = () =>
      ({
        commit: async (fn: (tx: { doc: () => Promise<typeof docState> }) => Promise<void>) => {
          await fn({ doc: async () => docState });
        },
      }) as never;
    const ctx = { botId: 'bot-1', conversationId: '42', sessionKind: 'dm' as const };
    const legacyFallback = legacyAcpPromptSectionFallback(docState);
    assert.deepEqual(legacyFallback, { 'feishu:group': 'feishu group rules' });
    assert.equal(legacyAcpPromptSectionFallback({ acpFeishuPrompt: '   ' }), undefined);
    assert.equal(legacyAcpPromptSectionFallback(undefined), undefined);

    acp.registerPromptSection({
      pluginId: 'feishu',
      id: 'feishu:group',
      tag: 'feishu-group',
      render: () => 'feishu group rules',
    });
    // Legacy snapshot matches the rendered section: no duplicate <platform-update> on the first turn after upgrade.
    const unchanged = await syncRunnerAcpPromptSections({
      harness: mockHarness,
      conversationId: '42',
      context: ctx,
      listSections: (c) => acp.listPromptSectionsForContext(c),
      seenSnapshots: docState.acpPromptSnapshots,
      legacyFallback,
    });
    assert.equal(unchanged.prefix, '');
    assert.deepEqual(unchanged.extraSections, [{ tag: 'feishu-group', text: 'feishu group rules' }]);
    await unchanged.delivered();
    // Migrated: snapshot persisted and legacy field removed so later clears do not repeat.
    assert.deepEqual(docState.acpPromptSnapshots, { 'feishu:group': 'feishu group rules' });
    assert.equal('acpFeishuPrompt' in docState, false);

    const steady = await syncRunnerAcpPromptSections({
      harness: mockHarness,
      conversationId: '42',
      context: ctx,
      listSections: (c) => acp.listPromptSectionsForContext(c),
      seenSnapshots: docState.acpPromptSnapshots,
      legacyFallback: legacyAcpPromptSectionFallback(docState),
    });
    assert.equal(steady.prefix, '');

    // Section removed: emit the cleared notice once, then stay quiet on subsequent turns.
    acp.removePlugin('feishu');
    const cleared = await syncRunnerAcpPromptSections({
      harness: mockHarness,
      conversationId: '42',
      context: ctx,
      listSections: (c) => acp.listPromptSectionsForContext(c),
      seenSnapshots: docState.acpPromptSnapshots,
      legacyFallback: legacyAcpPromptSectionFallback(docState),
    });
    assert.equal(
      cleared.prefix,
      '<platform-update>\nfeishu-group 的相关说明已解除，此前内容不再适用。\n</platform-update>\n\n',
    );
    await cleared.delivered();
    assert.equal(docState.acpPromptSnapshots, undefined);

    const afterClear = await syncRunnerAcpPromptSections({
      harness: mockHarness,
      conversationId: '42',
      context: ctx,
      listSections: (c) => acp.listPromptSectionsForContext(c),
      seenSnapshots: docState.acpPromptSnapshots,
      legacyFallback: legacyAcpPromptSectionFallback(docState),
    });
    assert.equal(afterClear.prefix, '');
  });

  it('legacy acpFeishuPrompt still emits a cleared notice when no active section remains', async () => {
    const acp = new KernelAcpService();
    const docState: { acpPromptSnapshots?: Record<string, string>; acpFeishuPrompt?: string } = {
      acpFeishuPrompt: 'feishu group rules',
    };
    const mockHarness = () =>
      ({
        commit: async (fn: (tx: { doc: () => Promise<typeof docState> }) => Promise<void>) => {
          await fn({ doc: async () => docState });
        },
      }) as never;
    const cleared = await syncRunnerAcpPromptSections({
      harness: mockHarness,
      conversationId: '42',
      context: { botId: 'bot-1', conversationId: '42', sessionKind: 'dm' as const },
      listSections: (c) => acp.listPromptSectionsForContext(c),
      seenSnapshots: docState.acpPromptSnapshots,
      legacyFallback: legacyAcpPromptSectionFallback(docState),
    });
    assert.equal(
      cleared.prefix,
      '<platform-update>\nfeishu-group 的相关说明已解除，此前内容不再适用。\n</platform-update>\n\n',
    );
    await cleared.delivered();
    assert.equal(docState.acpPromptSnapshots, undefined);
    assert.equal('acpFeishuPrompt' in docState, false);
  });

  it('sanitizes extraSections tags in buildAcpPlatformSystemPrompt', () => {
    const tmpRoot = makeTempDir('pi-bot-acp-prompt-');
    const prompt = buildAcpPlatformSystemPrompt({
      bot: { id: 'bot-1', name: 'TestBot' } as never,
      store: {
        readSoul: () => 'I am calm.',
        listBots: () => [],
      } as never,
      sessionKind: 'dm',
      extraSections: [
        { tag: 'Plugin<Tag>!', text: 'custom rule body' },
        { tag: '!!!', text: 'skipped' },
        { tag: 'empty-sec', text: '   ' },
      ],
    });
    assert.ok(prompt.includes('<persona>\nI am calm.\n</persona>\n\n<plugin-tag>\ncustom rule body\n</plugin-tag>'));
    assert.ok(!prompt.includes('skipped'));
    assert.ok(!prompt.includes('empty-sec'));
    assert.ok(tmpRoot);
  });
});

describe('Swarm activity, live-view-entries projection, and bot-transfer entry kinds', () => {
  it('supports dynamic activityCategoryOf lookup in extractSwarmMemberActivity', () => {
    const lookup = (tool: string) =>
      tool === 'chat_send' ? 'messaging' : tool === 'runner_exec' ? 'command' : tool === 'doc_put' ? 'file' : undefined;

    assert.deepEqual(
      extractSwarmMemberActivity(
        { conversationId: 'c1', running: true, partial: '', tools: [{ callId: '1', name: 'chat_send', status: 'running' }] },
        100,
        lookup,
      ),
      { kind: 'messaging', at: 100 },
    );
    assert.deepEqual(
      extractSwarmMemberActivity(
        { conversationId: 'c1', running: true, partial: '', tools: [{ callId: '2', name: 'runner_exec', status: 'running', args: { command: 'npm test' } }] },
        200,
        lookup,
      ),
      { kind: 'testing', at: 200 },
    );
    assert.deepEqual(
      extractSwarmMemberActivity(
        { conversationId: 'c1', running: true, partial: '', tools: [{ callId: '3', name: 'doc_put', status: 'running', args: { path: '/tmp/dir/report.md' } }] },
        300,
        lookup,
      ),
      { kind: 'editing', label: 'report.md', at: 300 },
    );
  });

  it('projects app.kernel-channel-message and registered plugin entry kinds with pluginData, attachments, and standalone: true', () => {
    const attachmentsStub = [{ name: 'a.png', kind: 'image' as const, url: '/api/bots/b1/uploads/a.png' }];
    const deps = {
      attachmentsFor: (_cid: string, _eid: string, raw: unknown) =>
        Array.isArray(raw) && raw.length > 0 ? attachmentsStub : undefined,
      markAttachmentHidden: () => {},
      decisionOf: () => undefined,
      dispatchToolName: 'assign_task',
      getEntryKindSpec: (kind: string) => {
        if (kind === 'plugin.demo.card') {
          return {
            immutable: true,
            standalone: true,
            project: (rec: { data?: unknown }) => {
              const d = (rec.data ?? {}) as { body?: string; meta?: Record<string, unknown>; files?: unknown };
              return { text: d.body, pluginData: d.meta, attachments: d.files };
            },
          };
        }
        if (kind === 'plugin.demo.throw') {
          return {
            project: () => {
              throw new Error('bad projector');
            },
          };
        }
        if (kind === 'app.note') {
          return {
            project: () => ({ text: 'shadowed!' }),
          };
        }
        return undefined;
      },
    };

    const channel = formatThreadEntry(
      {
        id: 1 as never,
        conversationId: 1 as never,
        kind: 'app.kernel-channel-message',
        head: 0 as never,
        commitSeq: 1 as never,
        data: { summary: 'hi from slack', pluginData: { threadTs: '123' }, attachments: [{}], at: 1000 },
      } as never,
      deps,
    );
    assert.ok(channel);
    assert.equal(channel.role, 'note');
    assert.equal(channel.standalone, true);
    assert.equal(channel.text, 'hi from slack');
    assert.deepEqual(channel.pluginData, { threadTs: '123' });
    assert.deepEqual(channel.attachments, attachmentsStub);

    const custom = formatThreadEntry(
      {
        id: 2 as never,
        conversationId: 1 as never,
        kind: 'plugin.demo.card',
        head: 0 as never,
        commitSeq: 2 as never,
        data: { body: 'custom body', meta: { sender: 'alice' }, files: [{}], at: 2000 },
      } as never,
      deps,
    );
    assert.ok(custom);
    assert.equal(custom.role, 'note');
    assert.equal(custom.standalone, true);
    assert.equal(custom.text, 'custom body');
    assert.deepEqual(custom.pluginData, { sender: 'alice' });
    assert.deepEqual(custom.attachments, attachmentsStub);

    const thrown = formatThreadEntry(
      {
        id: 3 as never,
        conversationId: 1 as never,
        kind: 'plugin.demo.throw',
        head: 0 as never,
        commitSeq: 3 as never,
        data: { text: 'ignored' },
      } as never,
      deps,
    );
    assert.equal(thrown, undefined);

    const builtInNote = formatThreadEntry(
      {
        id: 4 as never,
        conversationId: 1 as never,
        kind: 'app.note',
        head: 0 as never,
        commitSeq: 4 as never,
        data: { text: 'real note' },
      } as never,
      deps,
    );
    assert.equal(builtInNote?.text, 'real note');
  });

  it('validates allowed bot transfer entry kinds accurately', () => {
    for (const kind of BOT_TRANSFER_ENTRY_KINDS) {
      assert.equal(isAllowedTransferEntryKind(kind), true, kind);
    }
    assert.equal(isAllowedTransferEntryKind('app.kernel-channel-message'), true);
    assert.equal(isAllowedTransferEntryKind('app.slack-message'), true);
    assert.equal(isAllowedTransferEntryKind('app.my-plugin-2-message'), true);
    assert.equal(isAllowedTransferEntryKind('plugin.my-plugin.event'), true);
    assert.equal(isAllowedTransferEntryKind('plugin.my-plugin.chat.msg_1'), true);

    assert.equal(isAllowedTransferEntryKind(''), false);
    assert.equal(isAllowedTransferEntryKind('app.a-message'), false);
    assert.equal(isAllowedTransferEntryKind('app.Bad-message'), false);
    assert.equal(isAllowedTransferEntryKind('app.slack_bridge-message'), false);
    assert.equal(isAllowedTransferEntryKind('plugin.a.event'), false);
    assert.equal(isAllowedTransferEntryKind('plugin.demo..event'), false);
    assert.equal(isAllowedTransferEntryKind('plugin.demo.bad/event'), false);
    assert.equal(isAllowedTransferEntryKind('plugin.demo.bad event'), false);
    assert.equal(isAllowedTransferEntryKind('plugin.demo.bad\nevent'), false);
    assert.equal(isAllowedTransferEntryKind(`plugin.demo.${'a'.repeat(130)}`), false);
    assert.equal(isAllowedTransferEntryKind('evil.kind'), false);
  });
});
