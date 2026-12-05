import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRegistry, type Harness } from '@earendil-works/pi-durable';
import type {
  EntryTelemetry,
  ExtensionActionPayload,
  ExtensionManifest,
} from '../../contracts/extensions.js';
import { evalSafeExpr, renderSafeTemplate } from '../../domain/extensions-expr.js';
import { EventBus } from '../events.js';
import { ExtensionHostService } from '../extension-host.js';
import { copyDirectoryTree, runCommandWithTimeout } from './fs-ops.js';
import type { TestDraftInput, TestDraftResult } from './types.js';

const NPM_INSTALL_TIMEOUT_MS = 60_000;
const TEST_STARTUP_TIMEOUT_MS = 8_000;
const TEST_CALL_TIMEOUT_MS = 15_000;
const TEST_SHUTDOWN_TIMEOUT_MS = 2_000;

const DEFAULT_SAMPLE_TELEMETRY: EntryTelemetry = {
  inputTokens: 12_000,
  outputTokens: 480,
  cacheReadTokens: 9_600,
  cacheHitRatio: 0.8,
  ttftMs: 620,
  tokensPerSecond: 60,
  durationMs: 8_620,
  toolCallCount: 1,
  provider: 'anthropic',
  model: 'claude-sonnet',
};

export async function executeDraftTest(options: {
  id: string;
  draftDir: string;
  manifest: ExtensionManifest;
  warnings: string[];
  input: TestDraftInput;
}): Promise<TestDraftResult> {
  const { id, draftDir, manifest, warnings, input } = options;

  if (manifest.runtime === 'none') {
    const telemetry: EntryTelemetry = {
      ...DEFAULT_SAMPLE_TELEMETRY,
      ...input.sampleTelemetry,
    };
    const config: Record<string, unknown> = {};
    for (const field of manifest.configSchema ?? []) {
      if (field.default !== undefined) config[field.key] = field.default;
    }
    Object.assign(config, input.config ?? {});
    const scope = { telemetry, config };
    const footerRule = manifest.ui?.messageFooter;
    const footerGuardedOut =
      footerRule?.when !== undefined &&
      (() => {
        const g = evalSafeExpr(footerRule.when!, scope);
        return !g.ok || !g.value;
      })();

    const renderedFooter = (footerRule?.items ?? []).map((item, index) => {
      if (footerGuardedOut) {
        return { index, label: item.label, text: null, skipped: true };
      }
      if (item.when) {
        const cond = evalSafeExpr(item.when, scope);
        if (!cond.ok || !cond.value) {
          return { index, label: item.label, text: null, skipped: true };
        }
      }
      const text = renderSafeTemplate(item.template, scope);
      return { index, label: item.label, text, skipped: text === null };
    });
    return {
      ok: true,
      id,
      runtime: 'none',
      errors: [],
      warnings,
      renderedFooter,
    };
  }

  // runtime === 'node'
  if (input.installDeps && fs.existsSync(path.join(draftDir, 'package.json'))) {
    const install = await runCommandWithTimeout(
      'npm',
      ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
      { cwd: draftDir, timeoutMs: NPM_INSTALL_TIMEOUT_MS },
    );
    if (install.timedOut) {
      return {
        ok: false,
        id,
        runtime: 'node',
        errors: [`npm install 超时（>${NPM_INSTALL_TIMEOUT_MS}ms）`],
        warnings,
      };
    }
    if (install.code !== 0) {
      return {
        ok: false,
        id,
        runtime: 'node',
        errors: [`npm install 失败（exit ${install.code}）：${install.stderr || install.stdout}`],
        warnings,
      };
    }
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `pi-bot-ext-test-${id}-`));
  const tmpExtensionsDir = path.join(tmpRoot, 'extensions');
  const tmpExtDir = path.join(tmpExtensionsDir, id);
  const replies: Array<{ text: string; mode?: string }> = [];
  const testBotId = 'ext-test-bot';
  const testConvId = 'ext-test-conv';

  const testSecrets = new Map<string, { value: string; label?: string; createdAt: number; updatedAt: number }>();
  const testHost = new ExtensionHostService({
    extensionsDir: tmpExtensionsDir,
    dbFile: path.join(tmpRoot, 'extensions.db'),
    events: new EventBus(),
    startupTimeoutMs: TEST_STARTUP_TIMEOUT_MS,
    callTimeoutMs: TEST_CALL_TIMEOUT_MS,
    shutdownTimeoutMs: TEST_SHUTDOWN_TIMEOUT_MS,
    safeMode: false,
    saveBotSecret: ({ botId, name, value, label, now }) => {
      const key = `${botId}:${name}`;
      const prev = testSecrets.get(key);
      const ts = now ?? Date.now();
      const createdAt = prev?.createdAt ?? ts;
      testSecrets.set(key, { value, label, createdAt, updatedAt: ts });
      return {
        meta: {
          name,
          label,
          createdAt,
          updatedAt: ts,
        },
        undo: () => {
          if (prev) testSecrets.set(key, prev);
          else testSecrets.delete(key);
        },
      };
    },
    listBotSecrets: (botId) => {
      const prefix = `${botId}:`;
      const out = [];
      for (const [k, v] of testSecrets.entries()) {
        if (!k.startsWith(prefix)) continue;
        const name = k.slice(prefix.length);
        out.push({
          name,
          ...(v.label ? { label: v.label } : {}),
          createdAt: v.createdAt,
          updatedAt: v.updatedAt,
        });
      }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    },
  });

  try {
    copyDirectoryTree(draftDir, tmpExtDir, {
      excludeTopDirs: new Set(['node_modules', '.git']),
    });
    const draftNodeModules = path.join(draftDir, 'node_modules');
    if (fs.existsSync(draftNodeModules)) {
      fs.symlinkSync(draftNodeModules, path.join(tmpExtDir, 'node_modules'), 'dir');
    }

    const fakeHarness = {
      conversation: async () => ({
        appendEntry: async () => {},
        submit: async (payload: { type?: string; content?: string; whenBusy?: string }) => {
          if (payload?.type === 'input') {
            replies.push({ text: String(payload.content ?? ''), mode: payload.whenBusy });
          }
        },
      }),
    } as unknown as Harness;

    await testHost.start({
      registry: createRegistry(),
      harness: () => fakeHarness,
      botIdOf: () => testBotId,
      botExists: (botId) => botId === testBotId,
      whoIs: async () => ({ bot: { id: testBotId, name: 'Test Bot' } as never }),
      conversationContextOf: async () => ({
        threadKind: 'dm',
        envId: 'local',
        isLocalEnv: true,
      }),
    });

    if (input.config && Object.keys(input.config).length > 0) {
      await testHost.updateExtensionState(id, { config: input.config });
    }

    const probe = await testHost.probeExtension(id);
    if (!probe.ok) {
      return {
        ok: false,
        id,
        runtime: 'node',
        health: 'failed',
        errors: [probe.error ?? '扩展子进程启动或 /health 检查失败'],
        warnings,
        logs: testHost.getLogs(id),
      };
    }

    const toolResults: Array<{ tool: string; isError: boolean; text: string; terminate?: boolean; details?: unknown }> = [];
    for (const call of input.toolCalls ?? []) {
      const res = await testHost.invokeTool(id, call.tool, call.args ?? {}, {
        botId: testBotId,
        conversationId: testConvId,
      });
      const text = (res.output ?? [])
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      toolResults.push({
        tool: call.tool,
        isError: res.isError === true,
        text,
        ...(res.control?.terminate === true ? { terminate: true } : {}),
        details: res.details,
      });
    }

    const actionResults: Array<{ cardId: string; actionId: string; ok: boolean; error?: string; status?: string }> =
      [];
    for (const act of input.cardActions ?? []) {
      const cardsNow = testHost.db
        .listCardsForConversation(testConvId)
        .filter((c) => c.extId === id);
      const targetCardId =
        act.cardId ?? (act.cardIndex !== undefined ? cardsNow[act.cardIndex]?.cardId : cardsNow[0]?.cardId);
      if (!targetCardId) {
        actionResults.push({
          cardId: act.cardId ?? '(none)',
          actionId: act.actionId,
          ok: false,
          error: '未找到可供测试的卡片',
        });
        continue;
      }
      const payload: ExtensionActionPayload = {
        actionId: act.actionId,
        values: act.values,
        selectedIds: act.selectedIds,
        customText: act.customText,
      };
      const actRes = await testHost.invokeCardAction(id, targetCardId, payload);
      actionResults.push({
        cardId: targetCardId,
        actionId: act.actionId,
        ok: actRes.ok,
        error: actRes.error,
        status: actRes.card?.status,
      });
    }

    const cards = testHost.db.listCardsForConversation(testConvId).filter((c) => c.extId === id);
    const reminder = testHost.db.getCachedReminders(testConvId)?.get(id) ?? null;
    const stateEntries = testHost.db.listState(id, 'conversation', testConvId);
    const state: Record<string, unknown> = {};
    for (const [k, entry] of Object.entries(stateEntries)) {
      state[k] = entry.value;
    }

    const anyFailed =
      toolResults.some((r) => r.isError) || actionResults.some((a) => !a.ok);

    return {
      ok: !anyFailed,
      id,
      runtime: 'node',
      health: 'ok',
      errors: anyFailed ? ['部分工具调用或卡片交互返回错误，请查看 toolResults / actionResults'] : [],
      warnings,
      toolResults,
      actionResults,
      cards,
      reminder,
      state,
      replies,
      logs: testHost.getLogs(id),
    };
  } finally {
    await testHost.stop().catch(() => {});
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
