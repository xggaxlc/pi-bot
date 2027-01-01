import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import type { EntryRecord } from '@earendil-works/pi-durable';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-v1-removed-'));
process.env.PI_BOT_DATA = tmpRoot;
process.env.PI_BOT_NO_SERVE = '1';

const { BACKUP_TARGETS, backupDatabases, backupStamp, verifyBackupFile } = await import('../src/cli/upgrade-backup.js');
const { EntryTelemetryDb } = await import('../src/db/entry-telemetry.js');
const { KernelPluginsDb } = await import('../src/db/kernel-plugins.js');
const { SECURITY_PRESETS, effectiveRules } = await import('../src/domain/security.js');
const { REPO_BUILTIN_SKILLS_DIR, discoverSkills, skillFileListing } = await import('../src/domain/skills.js');
const { createExtensionsMgmtPlugin } = await import('../src/plugins/extensions-mgmt.js');
const { createApprovals } = await import('../src/runtime/approvals.js');
const { migrateLegacyPerfMetricsState, warnLegacyV1Extensions } = await import(
  '../src/runtime/legacy-extensions-migration.js'
);
const { createLiveView } = await import('../src/runtime/live-view.js');
const { isHiddenInternalEntry } = await import('../src/runtime/live-view/entries.js');
const { DAILY_BACKUP_TARGETS, MaintenanceService, pruneDailyDir } = await import('../src/runtime/maintenance.js');
const { RiskClassifier, analyzeToolCallRisk } = await import('../src/runtime/risk-classifier.js');
const { openDb } = await import('../src/util/db.js');
const { h, importWeb, renderUi } = await import('./helpers/web.js');

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function makeFakeCreator() {
  const calls: Array<{ method: string; args: unknown }> = [];
  const creator = {
    inspect: async (args: unknown) => {
      calls.push({ method: 'inspect', args });
      return { kind: 'list', safeMode: false, plugins: [], draftsOnly: [], services: [], slots: [] };
    },
    saveDraft: async (args: unknown) => {
      calls.push({ method: 'saveDraft', args });
      return { ok: true, id: (args as { id: string }).id, errors: [], warnings: [], files: [] };
    },
    testDraft: async (args: unknown) => {
      calls.push({ method: 'testDraft', args });
      return { ok: true, id: (args as { id: string }).id, errors: [], warnings: [] };
    },
    applyDraft: async (args: unknown) => {
      calls.push({ method: 'applyDraft', args });
      return { ok: true, id: (args as { id: string }).id, errors: [] };
    },
    rollback: async (id: string, stamp?: string) => {
      calls.push({ method: 'rollback', args: { id, stamp } });
      return { ok: true, id, restoredFrom: stamp ?? 'latest' };
    },
    manage: async (args: unknown) => {
      calls.push({ method: 'manage', args });
      return { ok: true, id: (args as { id: string }).id };
    },
  };
  return { calls, creator };
}

test('Req 1: ext_* tools default to kernel, accept kind:"kernel", reject kind:"extension", and drop v1-only params', async () => {
  const { calls, creator } = makeFakeCreator();
  const plugin = createExtensionsMgmtPlugin({ kernelCreator: creator } as never);
  const tools = new Map((plugin.tools ?? []).map((t) => [t.name, t]));
  assert.deepEqual([...tools.keys()].sort(), ['ext_apply', 'ext_inspect', 'ext_manage', 'ext_save', 'ext_test']);

  // v1-only params are removed from tool schemas
  const inspectProps = Object.keys((tools.get('ext_inspect')!.parameters as { properties: Record<string, unknown> }).properties);
  assert.equal(inspectProps.includes('includeLogs'), false);
  const testProps = Object.keys((tools.get('ext_test')!.parameters as { properties: Record<string, unknown> }).properties);
  for (const removed of ['installDeps', 'toolCalls', 'cardActions', 'sampleTelemetry']) {
    assert.equal(testProps.includes(removed), false, `ext_test must drop ${removed}`);
  }
  assert.ok(testProps.includes('dryRunMount'));

  // Omitted kind and kind:"kernel" both route to kernelCreator
  const sampleArgs: Record<string, Record<string, unknown>> = {
    ext_inspect: {},
    ext_save: { id: 'demo-plugin', files: { 'plugin.json': '{}' } },
    ext_test: { id: 'demo-plugin', dryRunMount: true },
    ext_apply: { id: 'demo-plugin' },
    ext_manage: { id: 'demo-plugin', enabled: true },
  };
  for (const [name, args] of Object.entries(sampleArgs)) {
    const tool = tools.get(name)!;
    const omitted = await tool.execute(args as never, {} as never, {} as never);
    assert.equal(omitted.isError, undefined, `${name} with omitted kind must succeed`);
    const explicit = await tool.execute({ ...args, kind: 'kernel' } as never, {} as never, {} as never);
    assert.equal(explicit.isError, undefined, `${name} with kind:"kernel" must succeed`);

    const rejected = await tool.execute({ ...args, kind: 'extension' } as never, {} as never, {} as never);
    assert.equal(rejected.isError, true, `${name} with kind:"extension" must error`);
    const msg = (rejected.output?.[0] as { text?: string } | undefined)?.text ?? '';
    assert.match(msg, /v1 功能扩展已下线/);
  }
  assert.equal(calls.length, 10);
});

test('Req 2: security capability names and approval behavior remain intact for kernel and browser tools', async () => {
  assert.equal(SECURITY_PRESETS.strict['extension.manage'], 'ask');
  assert.equal(SECURITY_PRESETS.strict['extension.tool.read'], 'ask');
  assert.equal(SECURITY_PRESETS.strict['extension.tool.write'], 'deny');
  assert.equal(SECURITY_PRESETS.standard['extension.manage'], 'ask');
  assert.equal(SECURITY_PRESETS.standard['extension.tool.read'], 'allow');
  assert.equal(SECURITY_PRESETS.standard['extension.tool.write'], 'ask');
  assert.equal(SECURITY_PRESETS.open['extension.manage'], 'allow');
  assert.equal(SECURITY_PRESETS.open['extension.tool.read'], 'allow');
  assert.equal(SECURITY_PRESETS.open['extension.tool.write'], 'allow');
  assert.equal(effectiveRules({ preset: 'open' }).rules['extension.manage'], 'allow');

  const approvals = createApprovals({
    db: { audit() {} } as never,
    events: { publish() {} } as never,
    store: { resolveCwd: () => tmpRoot } as never,
    whoIs: async () => ({ bot: { id: 'b1' } as never }),
    isKernelTool: (name) => name === 'k_read' || name === 'k_write',
    extensionToolRisk: (name) => (name === 'k_read' ? 'read' : undefined),
  });

  assert.equal(approvals.capabilityOf('k_read', {}, tmpRoot, tmpRoot, []).capability, 'extension.tool.read');
  assert.equal(approvals.capabilityOf('k_write', {}, tmpRoot, tmpRoot, []).capability, 'extension.tool.write');
  assert.equal(approvals.capabilityOf('browser_click', { uid: 'btn-1' }, tmpRoot, tmpRoot, []).capability, 'extension.tool.write');
  // Removed v1 ext__* tools are no longer routed through extensionToolRisk
  assert.equal(approvals.capabilityOf('ext__legacy__foo', {}, tmpRoot, tmpRoot, []).capability, undefined);

  for (const tool of ['ext_test', 'ext_apply', 'ext_manage']) {
    assert.equal(approvals.capabilityOf(tool, { id: 'demo' }, tmpRoot, tmpRoot, []).capability, 'extension.manage');
    assert.equal(analyzeToolCallRisk({ tool, args: { id: 'demo' } }).sensitiveTarget, true);
    const classifier = new RiskClassifier({
      autoClassifier: async () => ({ verdict: 'allow', reason: 'try auto-approve' }),
    });
    const out = await classifier.classify({
      botId: 'b1',
      preset: 'standard',
      autoMode: true,
      tool,
      args: { id: 'demo' },
      base: { decision: 'ask', capability: 'extension.manage', reason: 'test' },
    });
    assert.equal(out.decision.decision, 'ask', `${tool} must not be auto-approved under standard+autoMode`);
  }
});

test('Req 3: EntryTelemetryDb persists across reopen, deletes by conversation, and integrates with backups & pruning', async () => {
  assert.ok((BACKUP_TARGETS as readonly string[]).includes('entry-telemetry.db'));
  assert.ok(!(BACKUP_TARGETS as readonly string[]).includes('extensions.db'));
  assert.ok((DAILY_BACKUP_TARGETS as readonly string[]).includes('entry-telemetry.db'));
  assert.ok(!(DAILY_BACKUP_TARGETS as readonly string[]).includes('extensions.db'));

  const dataDir = fs.mkdtempSync(path.join(tmpRoot, 'tel-backup-'));
  const file = path.join(dataDir, 'entry-telemetry.db');
  const db1 = new EntryTelemetryDb(file);
  db1.record({ entryId: 'e1', conversationId: 'c1', ttftMs: 120, tokensPerSecond: 44.5, durationMs: 1200, toolCallCount: 2 });
  db1.record({ entryId: 'e2', conversationId: 'c2', ttftMs: 220 });
  db1.close();

  const db2 = new EntryTelemetryDb(file);
  assert.deepEqual(db2.get('e1'), { ttftMs: 120, tokensPerSecond: 44.5, durationMs: 1200, toolCallCount: 2 });
  db2.clearConversation('c1');
  assert.equal(db2.get('e1'), undefined);
  assert.deepEqual(db2.get('e2'), { ttftMs: 220 });
  db2.deleteForConversations(['c2']);
  assert.equal(db2.get('e2'), undefined);
  db2.record({ entryId: 'e3', conversationId: 'c3', ttftMs: 99 });
  db2.close();

  const service = new MaintenanceService({ dataDir, botIds: () => [], quotaMb: () => 2048 });
  const result = await service.runOnce({ force: true });
  assert.equal(result.ok, true, result.error);
  const telBackup = result.databases.find((f) => f.target === 'entry-telemetry.db');
  assert.ok(telBackup);
  assert.equal(verifyBackupFile(telBackup.file).ok, true);

  // Pruner cleans both new entry-telemetry-*.db and any historical extensions-*.db backups
  const now = Date.parse('2026-11-20T00:00:00.000Z');
  const oldStamp = backupStamp(now - 9 * 24 * 60 * 60 * 1000);
  const pruneDir = fs.mkdtempSync(path.join(tmpRoot, 'tel-prune-'));
  fs.writeFileSync(path.join(pruneDir, `entry-telemetry-${oldStamp}.db`), 'old');
  fs.writeFileSync(path.join(pruneDir, `extensions-${oldStamp}.db`), 'legacy');
  const freshStamp = backupStamp(now - 1 * 24 * 60 * 60 * 1000);
  fs.writeFileSync(path.join(pruneDir, `entry-telemetry-${freshStamp}.db`), 'fresh');
  const pruned = pruneDailyDir({ dir: pruneDir, keep: 1 });
  assert.deepEqual(
    pruned.removed.map((r) => r.file).sort(),
    [`entry-telemetry-${oldStamp}.db`, `extensions-${oldStamp}.db`],
  );
});

test('Req 4 & 5: read-only legacy perf-metrics migration never modifies extensions.db or creates WAL sidecars, and handles bad states', () => {
  // 1) Clean WAL legacy DB: migrates enabled/scope/config with identical hash and zero -wal/-shm sidecars
  const okDir = fs.mkdtempSync(path.join(tmpRoot, 'legacy-ok-'));
  const okLegacyDbPath = path.join(okDir, 'extensions.db');
  const seed = openDb(okLegacyDbPath);
  seed.exec(`
    CREATE TABLE ext_registry (
      ext_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL,
      scope_json TEXT NOT NULL,
      config_json TEXT NOT NULL
    );
  `);
  seed
    .prepare('INSERT INTO ext_registry (ext_id, enabled, scope_json, config_json) VALUES (?, ?, ?, ?)')
    .run('perf-metrics', 1, JSON.stringify({ scope: 'selected', bots: ['b1'] }), JSON.stringify({ showMessageFooter: true, showToolCalls: true }));
  seed.close();
  const hashBefore = sha256(okLegacyDbPath);
  const filesBefore = fs.readdirSync(okDir).sort();

  const kDb = new KernelPluginsDb(path.join(okDir, 'kernel-plugins.db'));
  try {
    assert.equal(migrateLegacyPerfMetricsState(okDir, kDb), true);
    assert.deepEqual(fs.readdirSync(okDir).filter((f) => f.startsWith('extensions.db')).sort(), filesBefore);
    assert.equal(sha256(okLegacyDbPath), hashBefore);
    const migrated = kDb.getRegistry('perf-metrics');
    assert.ok(migrated);
    assert.equal(migrated.enabled, true);
    assert.deepEqual(migrated.scope, { scope: 'selected', bots: ['b1'] });
    assert.deepEqual(migrated.config, { showMessageFooter: true, showToolCalls: true });
    // Idempotent
    kDb.upsertRegistry({ pluginId: 'perf-metrics', enabled: false, config: { showMessageFooter: false } });
    assert.equal(migrateLegacyPerfMetricsState(okDir, kDb), false);
    assert.equal(kDb.getRegistry('perf-metrics')?.enabled, false);
  } finally {
    kDb.close();
  }

  // 2) Corrupt file -> returns false, leaves file untouched
  const corruptDir = fs.mkdtempSync(path.join(tmpRoot, 'legacy-corrupt-'));
  const corruptFile = path.join(corruptDir, 'extensions.db');
  fs.writeFileSync(corruptFile, 'corrupted-not-sqlite');
  const corruptHash = sha256(corruptFile);
  const kCorrupt = new KernelPluginsDb(path.join(corruptDir, 'kernel-plugins.db'));
  try {
    assert.equal(migrateLegacyPerfMetricsState(corruptDir, kCorrupt), false);
    assert.equal(kCorrupt.getRegistry('perf-metrics'), undefined);
    assert.equal(sha256(corruptFile), corruptHash);
  } finally {
    kCorrupt.close();
  }

  // 3) Missing ext_registry table -> returns false
  const emptyDir = fs.mkdtempSync(path.join(tmpRoot, 'legacy-empty-'));
  const emptySeed = openDb(path.join(emptyDir, 'extensions.db'));
  emptySeed.exec('CREATE TABLE other (id TEXT PRIMARY KEY)');
  emptySeed.close();
  const kEmpty = new KernelPluginsDb(path.join(emptyDir, 'kernel-plugins.db'));
  try {
    assert.equal(migrateLegacyPerfMetricsState(emptyDir, kEmpty), false);
    assert.equal(kEmpty.getRegistry('perf-metrics'), undefined);
  } finally {
    kEmpty.close();
  }

  // 4) warnLegacyV1Extensions detects manifest dirs without touching disk
  const warnDir = fs.mkdtempSync(path.join(tmpRoot, 'legacy-warn-'));
  const extSub = path.join(warnDir, 'extensions', 'old-ext');
  fs.mkdirSync(extSub, { recursive: true });
  fs.writeFileSync(path.join(extSub, 'manifest.json'), '{"id":"old-ext"}');
  const found = warnLegacyV1Extensions(warnDir);
  assert.deepEqual(found, ['old-ext']);
  assert.equal(fs.existsSync(path.join(extSub, 'manifest.json')), true);
});

test('Req 6: historical app.ext-card renders as plain-text note, app.ext-action-reply stays hidden, telemetry survives restart', () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'live-view-'));
  const telDb = new EntryTelemetryDb(path.join(dir, 'entry-telemetry.db'));
  const indexed: Array<{ entryId: string; kind: string }> = [];
  try {
    let timingOn = true;
    const live = createLiveView({
      store: {} as never,
      models: {} as never,
      threads: { botIdOf: () => 'bot-1' },
      memoryDb: {
        indexChunk: (c) => indexed.push({ entryId: c.entryId, kind: c.kind }),
        indexChunksBatch: (cs) => {
          for (const c of cs) indexed.push({ entryId: c.entryId, kind: c.kind });
        },
      },
      decisionOf: () => undefined,
      entryTelemetryOf: (id) => telDb.get(id),
      recordEntryTelemetry: (input) => telDb.record(input),
      decodeTiming: () => (timingOn ? { ttftMs: 420, decodeDurationMs: 2000, firstTokenAt: 1000, lastTokenAt: 3000 } : undefined),
    });

    const assistantRecord = {
      id: 42,
      conversationId: 7,
      kind: 'pi.assistant',
      model: [
        {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4',
          stopReason: 'stop',
          usage: { input: 2000, output: 100, cacheRead: 8000, cacheWrite: 0 },
          content: [
            { type: 'toolCall', id: 'tc1', name: 'bash', arguments: {} },
            { type: 'text', text: 'Done!' },
          ],
        },
      ],
      data: { at: Date.now() },
    } as unknown as EntryRecord;
    live.indexEntry('7', assistantRecord);
    timingOn = false;
    const reprojected = live.toThreadEntry(assistantRecord);
    assert.equal(reprojected?.telemetry?.ttftMs, 420);
    assert.equal(reprojected?.telemetry?.tokensPerSecond, 50);
    assert.equal(reprojected?.telemetry?.toolCallCount, 1);

    const cardRecord = {
      id: 43,
      conversationId: 7,
      kind: 'app.ext-card',
      data: { cardId: 'c1', extId: 'demo', title: 'Legacy Approval', at: 1000 },
    } as unknown as EntryRecord;
    const cardEntry = live.toThreadEntry(cardRecord);
    assert.equal(cardEntry?.role, 'note');
    assert.equal(cardEntry?.text, 'Legacy Approval');
    assert.equal(live.indexEntry('7', cardRecord), 'skipped');

    const fallbackCard = live.toThreadEntry({
      id: 44,
      conversationId: 7,
      kind: 'app.ext-card',
      data: { cardId: 'c2', extId: 'demo', at: 1000 },
    } as unknown as EntryRecord);
    assert.equal(fallbackCard?.role, 'note');
    assert.match(fallbackCard?.text ?? '', /demo/);

    assert.equal(isHiddenInternalEntry({ kind: 'app.ext-action-reply' }), true);
    assert.equal(
      live.toThreadEntry({
        id: 45,
        conversationId: 7,
        kind: 'app.ext-action-reply',
        data: { extId: 'demo' },
      } as unknown as EntryRecord),
      undefined,
    );
  } finally {
    telDb.close();
  }
});

test('plugin-author skill ships kernel references without removed host-protocol.md, and ExtensionsTab renders KernelPluginsSection', async () => {
  const skills = discoverSkills([{ source: 'builtin', dir: REPO_BUILTIN_SKILLS_DIR }]);
  const authorSkill = skills.find((s) => s.name === 'plugin-author');
  assert.ok(authorSkill);
  assert.deepEqual(
    skillFileListing(authorSkill).files.map((f) => f.path),
    ['references/examples.md', 'references/kernel-plugins.md'],
  );

  const { ExtensionsTab } = await importWeb<{ ExtensionsTab: any }>('features/settings/ExtensionsTab');
  const { parseHash, formatHash } = await importWeb<{
    parseHash: (hash: string) => { botId: string | null; settingsTab: string | null; workId: string | null };
    formatHash: (route: { botId: string | null; settingsTab: string | null; workId: string | null }) => string;
  }>('store/route');

  const parsed = parseHash('#/b/bot-1/settings/extensions');
  assert.deepEqual(parsed, { botId: 'bot-1', settingsTab: 'extensions', workId: null });
  assert.equal(formatHash(parsed), '#/b/bot-1/settings/extensions');

  const html = await renderUi(h(ExtensionsTab, { bots: [{ id: 'bot-1', name: 'ALPHA' }] }));
  assert.match(html, /data-kernel-plugins-section/);
  assert.equal(html.includes('导入 .zip'), false);
});

test('kernel-plugins.db is backed up by both daily and upgrade backups, skips when missing, and prunes expired daily copies', async () => {
  assert.ok((BACKUP_TARGETS as readonly string[]).includes('kernel-plugins.db'));
  assert.ok((BACKUP_TARGETS as readonly string[]).includes('entry-telemetry.db'));
  assert.ok(!(BACKUP_TARGETS as readonly string[]).includes('extensions.db'));
  assert.ok((DAILY_BACKUP_TARGETS as readonly string[]).includes('kernel-plugins.db'));
  assert.ok((DAILY_BACKUP_TARGETS as readonly string[]).includes('entry-telemetry.db'));
  assert.ok(!(DAILY_BACKUP_TARGETS as readonly string[]).includes('extensions.db'));

  const seedBasicDb = (file: string) => {
    const db = openDb(file);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY)');
      db.prepare('INSERT INTO t (id) VALUES (1)').run();
    } finally {
      db.close();
    }
  };

  const assertKernelSettingsReadable = (backupFile: string) => {
    assert.equal(verifyBackupFile(backupFile).ok, true, `${backupFile} failed integrity_check`);
    const ro = new DatabaseSync(backupFile, { readOnly: true });
    try {
      const reg = ro
        .prepare('SELECT enabled, scope_json, config_json FROM kernel_plugin_registry WHERE plugin_id = ?')
        .get('perf-metrics') as { enabled: number; scope_json: string; config_json: string } | undefined;
      assert.ok(reg, 'expected perf-metrics row in kernel_plugin_registry');
      assert.equal(reg.enabled, 1);
      assert.deepEqual(JSON.parse(reg.scope_json), { scope: 'selected', bots: ['bot-a'] });
      assert.deepEqual(JSON.parse(reg.config_json), { showTokens: true, threshold: 42 });

      const botCfg = ro
        .prepare('SELECT config_json FROM kernel_plugin_bot_config WHERE plugin_id = ? AND bot_id = ?')
        .get('perf-metrics', 'bot-a') as { config_json: string } | undefined;
      assert.ok(botCfg, 'expected per-bot config row in kernel_plugin_bot_config');
      assert.deepEqual(JSON.parse(botCfg.config_json), { compact: true });
    } finally {
      ro.close();
    }
  };

  // 1) Both daily and upgrade backups copy kernel-plugins.db with readable settings
  const dataDir = fs.mkdtempSync(path.join(tmpRoot, 'kp-backup-'));
  seedBasicDb(path.join(dataDir, 'bot.db'));
  seedBasicDb(path.join(dataDir, 'runtime.db'));
  const kpDb = new KernelPluginsDb(path.join(dataDir, 'kernel-plugins.db'));
  kpDb.upsertRegistry({
    pluginId: 'perf-metrics',
    enabled: true,
    scope: { scope: 'selected', bots: ['bot-a'] },
    config: { showTokens: true, threshold: 42 },
  });
  kpDb.setBotConfig('perf-metrics', 'bot-a', { compact: true });
  kpDb.close();

  const dailyService = new MaintenanceService({ dataDir, botIds: () => [], quotaMb: () => 2048 });
  const dailyResult = await dailyService.runOnce({ force: true });
  assert.equal(dailyResult.ok, true, dailyResult.error);
  const kpDaily = dailyResult.databases.find((f) => f.target === 'kernel-plugins.db');
  assert.ok(kpDaily, 'daily backup must include kernel-plugins.db');
  assertKernelSettingsReadable(kpDaily.file);

  const t1 = Date.parse('2026-11-18T00:00:00.000Z');
  const t2 = Date.parse('2026-11-19T00:00:00.000Z');
  const upgrade1 = await backupDatabases({ dataDir, keep: 1, now: () => t1 });
  const kpUpgrade = upgrade1.files.find((f) => f.target === 'kernel-plugins.db');
  assert.ok(kpUpgrade, 'upgrade backup must include kernel-plugins.db');
  assertKernelSettingsReadable(kpUpgrade.file);

  // Upgrade backup retention removes older kernel-plugins-<stamp>.db together with its set
  const upgrade2 = await backupDatabases({ dataDir, keep: 1, now: () => t2 });
  assert.ok(upgrade2.removed.includes(kpUpgrade.file), 'older upgrade kernel-plugins backup must be pruned');
  assert.equal(fs.existsSync(kpUpgrade.file), false);

  // 2) Missing kernel-plugins.db (e.g. first upgrade from v0.41.0) is skipped cleanly in both paths
  const missingDir = fs.mkdtempSync(path.join(tmpRoot, 'kp-missing-'));
  seedBasicDb(path.join(missingDir, 'bot.db'));
  seedBasicDb(path.join(missingDir, 'runtime.db'));

  const missingUpgrade = await backupDatabases({ dataDir: missingDir, now: () => t1 });
  assert.deepEqual(
    missingUpgrade.files.map((f) => f.target),
    ['bot.db', 'runtime.db'],
  );
  const missingDailyService = new MaintenanceService({ dataDir: missingDir, botIds: () => [], quotaMb: () => 2048 });
  const missingDaily = await missingDailyService.runOnce({ force: true });
  assert.equal(missingDaily.ok, true, missingDaily.error);
  assert.deepEqual(
    missingDaily.databases.map((f) => f.target),
    ['bot.db', 'runtime.db'],
  );

  // 3) Daily pruner removes expired kernel-plugins-*.db and keeps fresh copies
  const now = Date.parse('2026-11-20T00:00:00.000Z');
  const oldStamp = backupStamp(now - 9 * 24 * 60 * 60 * 1000);
  const freshStamp = backupStamp(now - 1 * 24 * 60 * 60 * 1000);
  const pruneDir = fs.mkdtempSync(path.join(tmpRoot, 'kp-prune-'));
  fs.writeFileSync(path.join(pruneDir, `kernel-plugins-${oldStamp}.db`), 'old');
  fs.writeFileSync(path.join(pruneDir, `kernel-plugins-${freshStamp}.db`), 'fresh');
  const pruned = pruneDailyDir({ dir: pruneDir, keep: 1 });
  assert.deepEqual(
    pruned.removed.map((r) => r.file),
    [`kernel-plugins-${oldStamp}.db`],
  );
  assert.equal(fs.existsSync(path.join(pruneDir, `kernel-plugins-${oldStamp}.db`)), false);
  assert.equal(fs.existsSync(path.join(pruneDir, `kernel-plugins-${freshStamp}.db`)), true);
});
