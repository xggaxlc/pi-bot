import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { createRegistry } from '@earendil-works/pi-durable';
import type { ExtCardView, ExtensionView } from '../src/contracts/extensions.js';
import { h, importWeb, renderUi, repoRoot } from './helpers/web.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-e2e-examples-'));
process.env.PI_BOT_DATA = tmpRoot;

const { EventBus } = await import('../src/runtime/events.js');
const { ExtensionHostService } = await import('../src/runtime/extension-host.js');
const { ExtensionAuthoringService } = await import('../src/runtime/extension-authoring.js');
const { registerExtensions } = await import('../src/routes/extensions.js');
const { writeGuard } = await import('../src/routes/write-guard.js');
const { resolveBotSecretsForExecution } = await import('../src/domain/secrets.js');
const { SECURITY_PRESETS } = await import('../src/domain/security.js');
const { createZip } = await import('../src/util/zip.js');

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function zipDirectory(dirPath: string, prefix: string): Buffer {
  const files: Array<{ path: string; data: Buffer }> = [];
  const walk = (dir: string, relPrefix: string) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, item.name);
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.isDirectory()) walk(full, rel);
      else if (item.isFile()) files.push({ path: `${prefix}/${rel}`, data: fs.readFileSync(full) });
    }
  };
  walk(dirPath, '');
  return createZip(files);
}

test('End-to-end verification of examples/extensions (perf-metrics + interactive-kit) across HTTP routes, Host, Vault, and React SSR', async () => {
  const examplesRoot = path.join(repoRoot, 'examples', 'extensions');
  const perfDir = path.join(examplesRoot, 'perf-metrics');
  const kitDir = path.join(examplesRoot, 'interactive-kit');
  assert.ok(fs.existsSync(path.join(perfDir, 'manifest.json')), 'perf-metrics example exists');
  assert.ok(fs.existsSync(path.join(kitDir, 'manifest.json')), 'interactive-kit example exists');
  assert.ok(fs.existsSync(path.join(kitDir, 'index.mjs')), 'interactive-kit entry script exists');

  const dataDir = fs.mkdtempSync(path.join(tmpRoot, 'run-'));
  const extDir = path.join(dataDir, 'extensions');
  const dbFile = path.join(dataDir, 'extensions.db');
  const events = new EventBus();
  const host = new ExtensionHostService({
    extensionsDir: extDir,
    dbFile,
    events,
    startupTimeoutMs: 5000,
    callTimeoutMs: 5000,
  });
  const authoring = new ExtensionAuthoringService({
    host,
    extensionsDir: extDir,
    draftsDir: path.join(dataDir, 'extensions-drafts'),
    backupsDir: path.join(dataDir, 'extensions-backups'),
    trashDir: path.join(dataDir, 'trash', 'extensions'),
  });

  const writtenEntries: Array<{ conversationId: string; payload: any }> = [];
  const appendedReplies: Array<{ conversationId: string; text: string }> = [];

  await host.start({
    registry: createRegistry(),
    harness: () =>
      ({
        conversation: async (convId: string) => ({
          submit: async (payload: any) => {
            writtenEntries.push({ conversationId: String(convId), payload });
            if (payload?.type === 'input' && typeof payload.content === 'string') {
              appendedReplies.push({ conversationId: String(convId), text: payload.content });
            }
          },
        }),
      }) as never,
    botIdOf: () => 'bot-main',
    whoIs: async () => ({ bot: { id: 'bot-main' } as never }),
  });

  const app = new Hono();
  app.use('*', writeGuard());
  registerExtensions(app, { extensionHost: host, extensionAuthoring: authoring });

  const { MessageFooterSlot } = await importWeb<{ MessageFooterSlot: any }>(
    'features/extensions/MessageFooterSlot',
  );
  const { ExtCardRow } = await importWeb<{ ExtCardRow: any }>('features/extensions/ExtCardRow');
  const { InspectorExtensionsSection } = await importWeb<{ InspectorExtensionsSection: any }>(
    'features/extensions/InspectorExtensionsSection',
  );
  const { extStateCacheKey } = await importWeb<{
    extStateCacheKey: (
      extId: string,
      scopeType: 'global' | 'bot' | 'conversation',
      scopeId: string,
      key: string,
    ) => string;
  }>('lib/extExpr');

  try {
    // ── Install both reference extensions via real .zip multipart upload ────
    for (const [id, dir] of [
      ['perf-metrics', perfDir],
      ['interactive-kit', kitDir],
    ] as const) {
      const zipBuf = zipDirectory(dir, id);
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(zipBuf)], { type: 'application/zip' }), `${id}.zip`);
      const res = await app.request('http://localhost:3400/api/extensions/import', {
        method: 'POST',
        headers: { origin: 'http://localhost:3400', host: 'localhost:3400' },
        body: form,
      });
      assert.equal(res.status, 200, `import ${id} should succeed`);
      const body = (await res.json()) as { ok: boolean; id: string };
      assert.equal(body.ok, true);
      assert.equal(body.id, id);
    }

    const listRes = await app.request('http://localhost:3400/api/extensions');
    const listBody = (await listRes.json()) as { extensions: ExtensionView[] };
    assert.deepEqual(
      listBody.extensions.map((e) => e.id).sort(),
      ['interactive-kit', 'perf-metrics'],
    );

    // ── Example 1: perf-metrics declarative MessageFooterSlot ───────────────
    const footerHtmlDefault = await renderUi(
      h(MessageFooterSlot, {
        extensions: listBody.extensions,
        botId: 'bot-main',
        telemetry: {
          cacheHitRatio: 0.78,
          ttftMs: 360,
          tokensPerSecond: 58.6,
          toolCallCount: 3,
        },
      }),
    );
    assert.match(footerHtmlDefault, /缓存/);
    assert.match(footerHtmlDefault, /78%/);
    assert.match(footerHtmlDefault, /首字/);
    assert.match(footerHtmlDefault, /360ms/);
    assert.match(footerHtmlDefault, /速度/);
    assert.match(footerHtmlDefault, /58\.6 tok\/s/);
    assert.doesNotMatch(footerHtmlDefault, /3 次/, 'showToolCalls defaults to false');

    // Toggle showToolCalls=true via PUT /api/extensions/perf-metrics/state
    const cfgRes = await app.request('http://localhost:3400/api/extensions/perf-metrics/state', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:3400',
        host: 'localhost:3400',
      },
      body: JSON.stringify({ config: { showToolCalls: true } }),
    });
    assert.equal(cfgRes.status, 200);
    const updatedExts = host.listExtensions();
    const footerHtmlWithTools = await renderUi(
      h(MessageFooterSlot, {
        extensions: updatedExts,
        botId: 'bot-main',
        telemetry: {
          cacheHitRatio: 0.78,
          ttftMs: 360,
          tokensPerSecond: 58.6,
          toolCallCount: 3,
        },
      }),
    );
    assert.match(footerHtmlWithTools, /工具/);
    assert.match(footerHtmlWithTools, /3 次/);

    // ── Example 2: interactive-kit ask_choice -> ExtCardRow + action resolve ─
    const choiceRes = await host.invokeTool(
      'interactive-kit',
      'ask_choice',
      {
        title: '选择发布策略',
        prompt: '请选择本次变更的上线方式',
        options: [
          { id: 'canary', label: '灰度发布', description: '先放 10% 流量验证' },
          { id: 'full', label: '全量发布' },
        ],
      },
      { botId: 'bot-main', conversationId: '101' },
    );
    const choiceCardId = (choiceRes.details as { cardId?: string }).cardId!;
    assert.ok(choiceCardId);
    assert.ok(
      writtenEntries.some(
        (e) => e.payload?.type === 'write' && e.payload?.entry?.kind === 'app.ext-card' && e.payload?.entry?.data?.cardId === choiceCardId,
      ),
      'immutable app.ext-card entry written to conversation',
    );
    const activeChoiceCard = host.db.getCard(choiceCardId)!;
    assert.ok(activeChoiceCard);
    const choiceActiveHtml = await renderUi(h(ExtCardRow, { card: activeChoiceCard }));
    assert.match(choiceActiveHtml, /data-ext-card-status="active"/);
    assert.match(choiceActiveHtml, /灰度发布/);

    const pickRes = await app.request(
      `http://localhost:3400/api/ext/interactive-kit/cards/${choiceCardId}/action`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3400',
          host: 'localhost:3400',
        },
        body: JSON.stringify({ actionId: 'choice_pick', selectedIds: ['canary'] }),
      },
    );
    assert.equal(pickRes.status, 200);
    const pickBody = (await pickRes.json()) as { ok: boolean; card: ExtCardView };
    assert.equal(pickBody.card.status, 'resolved');
    assert.match(pickBody.card.resolvedText ?? '', /canary/);
    const choiceResolvedHtml = await renderUi(h(ExtCardRow, { card: pickBody.card }));
    assert.match(choiceResolvedHtml, /data-ext-card-status="resolved"/);
    assert.ok(appendedReplies.some((r) => r.conversationId === '101' && r.text.includes('canary')));

    // ── Example 3: interactive-kit todo_update -> Inspector Panel + Reminder ─
    const todoRes = await host.invokeTool(
      'interactive-kit',
      'todo_update',
      {
        items: [
          { id: 't1', text: '准备发布说明', status: 'completed' },
          { id: 't2', text: '核对回滚预案', status: 'in_progress' },
        ],
      },
      { botId: 'bot-main', conversationId: '101' },
    );
    const todoText = todoRes.output
      .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
      .map((c) => c.text)
      .join('\n');
    assert.match(todoText, /剩余未完成 1 项/);

    // Verify reminder is active
    const remindersBefore = host.db.getCachedReminders('101');
    assert.equal(remindersBefore.size, 1);
    assert.match(remindersBefore.get('interactive-kit') ?? '', /核对回滚预案/);

    // Verify state fetched via GET /api/ext/interactive-kit/state renders in InspectorExtensionsSection
    const stateRes = await app.request(
      'http://localhost:3400/api/ext/interactive-kit/state?scopeType=conversation&scopeId=101&key=todos',
    );
    assert.equal(stateRes.status, 200);
    const stateBody = (await stateRes.json()) as { value: unknown; updatedAt: number };
    const cacheKey = extStateCacheKey('interactive-kit', 'conversation', '101', 'todos');
    const panelHtml = await renderUi(
      h(InspectorExtensionsSection, {
        extensions: updatedExts,
        activeBot: { id: 'bot-main', name: '主力助手' },
        conversationId: '101',
        extStates: { [cacheKey]: { value: stateBody.value, updatedAt: stateBody.updatedAt } },
      }),
    );
    assert.match(panelHtml, /扩展待办/);
    assert.match(panelHtml, /1\/2/);
    assert.match(panelHtml, /准备发布说明/);
    assert.match(panelHtml, /核对回滚预案/);

    // Toggle t2 to completed via panel action -> progress 2/2 AND tail reminder automatically clears!
    const toggleRes = await app.request('http://localhost:3400/api/ext/interactive-kit/panel/action', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:3400',
        host: 'localhost:3400',
      },
      body: JSON.stringify({
        conversationId: '101',
        actionId: 'toggle_todo',
        values: { itemId: 't2' },
      }),
    });
    assert.equal(toggleRes.status, 200);
    const toggleBody = (await toggleRes.json()) as { ok: boolean; result: { openCount: number } };
    assert.equal(toggleBody.ok, true);
    assert.equal(toggleBody.result.openCount, 0);
    assert.equal(host.db.getCachedReminders('101')?.size ?? 0, 0, 'tail reminder auto-clears when all todos complete');

    // ── Example 4: interactive-kit request_credential -> secretRef Vault ────
    const credRes = await host.invokeTool(
      'interactive-kit',
      'request_credential',
      {
        title: '配置 GitHub 访问凭据',
        description: '用于后续拉取私有仓库信息',
        keyName: 'GITHUB_PAT_DEMO',
        label: 'GitHub PAT',
      },
      { botId: 'bot-main', conversationId: '101' },
    );
    const credCardId = (credRes.details as { cardId?: string }).cardId!;
    assert.ok(credCardId);
    const credCard = host.db.getCard(credCardId)!;
    assert.ok(credCard);
    const credCardHtml = await renderUi(h(ExtCardRow, { card: credCard }));
    assert.match(credCardHtml, /type="password"/);
    assert.match(credCardHtml, /GITHUB_PAT_DEMO/);

    const secretPlaintext = 'ghp_super_secret_never_seen_by_plugin_or_llm_999';
    const credSubmitRes = await app.request(
      `http://localhost:3400/api/ext/interactive-kit/cards/${credCardId}/action`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3400',
          host: 'localhost:3400',
        },
        body: JSON.stringify({
          actionId: 'credential_form',
          values: {
            key_name: 'GITHUB_PAT_DEMO',
            label: 'GitHub PAT',
            secret_value: secretPlaintext,
          },
        }),
      },
    );
    assert.equal(credSubmitRes.status, 200);
    const credSubmitBody = (await credSubmitRes.json()) as { ok: boolean; card: ExtCardView };
    assert.equal(credSubmitBody.card.status, 'resolved');
    assert.match(credSubmitBody.card.resolvedText ?? '', /GITHUB_PAT_DEMO/);
    assert.doesNotMatch(credSubmitBody.card.resolvedText ?? '', new RegExp(secretPlaintext));

    // Secret landed in bot-main's vault, and never leaked into bot reply text
    assert.equal(resolveBotSecretsForExecution('bot-main').env.GITHUB_PAT_DEMO, secretPlaintext);
    const replyTexts = appendedReplies.map((r) => r.text).join('\n');
    assert.match(replyTexts, /GITHUB_PAT_DEMO/);
    assert.doesNotMatch(replyTexts, new RegExp(secretPlaintext));

    // ── Security preset alignment check (strict / standard / open YOLO) ─────
    assert.equal(SECURITY_PRESETS.open['extension.manage'], 'allow');
    assert.equal(SECURITY_PRESETS.open['extension.tool.read'], 'allow');
    assert.equal(SECURITY_PRESETS.open['extension.tool.write'], 'allow');
    assert.equal(SECURITY_PRESETS.standard['extension.manage'], 'ask');
    assert.equal(SECURITY_PRESETS.standard['extension.tool.read'], 'allow');
    assert.equal(SECURITY_PRESETS.standard['extension.tool.write'], 'ask');
    assert.equal(SECURITY_PRESETS.strict['extension.manage'], 'ask');
    assert.equal(SECURITY_PRESETS.strict['extension.tool.read'], 'ask');
    assert.equal(SECURITY_PRESETS.strict['extension.tool.write'], 'deny');
  } finally {
    await host.stop();
  }
});
