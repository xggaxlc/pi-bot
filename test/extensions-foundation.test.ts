import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-foundation-'));
process.env.PI_BOT_DATA = ROOT;
process.env.PI_BOT_NO_SERVE = '1';

const { evalSafeExpr, renderSafeTemplate, validateSafeExpr } = await import('../src/domain/extensions-expr.js');
const {
  extensionToolName,
  extractSecretFieldNames,
  isExtensionEnabledForBot,
  isExtensionToolName,
  parseExtensionToolName,
  validateExtensionManifest,
} = await import('../src/domain/extensions-manifest.js');
const { ExtensionsDb } = await import('../src/db/extensions.js');
const { BACKUP_TARGETS, backupStamp, verifyBackupFile } = await import('../src/cli/upgrade-backup.js');
const { DAILY_BACKUP_TARGETS, MaintenanceService, pruneDailyDir } = await import('../src/runtime/maintenance.js');
const { SECURITY_PRESETS, effectiveRules } = await import('../src/domain/security.js');
const { createApprovals } = await import('../src/runtime/approvals.js');
const { RiskClassifier, analyzeToolCallRisk } = await import('../src/runtime/risk-classifier.js');

after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

test('safe AST expression evaluator handles telemetry formulas and silently skips null/undefined/NaN/Infinity', () => {
  const scope = {
    telemetry: {
      cacheHitRatio: 0.784,
      ttftMs: 412,
      tokensPerSecond: 64.23,
      inputTokens: 12800,
      outputTokens: 512,
    },
    config: { showSpeed: true },
  };

  assert.equal(renderSafeTemplate('缓存 {{ pct(telemetry.cacheHitRatio) }}', scope), '缓存 78%');
  assert.equal(renderSafeTemplate('首字 {{ ms(telemetry.ttftMs) }}', scope), '首字 412ms');
  assert.equal(renderSafeTemplate('{{ fixed(telemetry.tokensPerSecond, 1) }} tok/s', scope), '64.2 tok/s');
  assert.equal(renderSafeTemplate('{{ tok(telemetry.inputTokens) }}', scope), '12.8k');
  assert.equal(evalSafeExpr('config.showSpeed && telemetry.tokensPerSecond > 10', scope).value, true);

  // Silent skip when a referenced field is missing or null (never "undefined ms")
  assert.equal(renderSafeTemplate('首字 {{ ms(telemetry.ttftMs) }}', { telemetry: {} }), null);
  assert.equal(renderSafeTemplate('{{ telemetry.ttftMs / 0 }}', scope), null);

  // coalesce provides explicit fallback
  assert.equal(renderSafeTemplate('{{ coalesce(telemetry.ttftMs, 0) }}ms', { telemetry: {} }), '0ms');

  // Security: disallow prototype traversal, unknown functions, excessive depth
  assert.equal(validateSafeExpr('telemetry.__proto__.polluted').ok, false);
  assert.equal(validateSafeExpr('telemetry.constructor').ok, false);
  assert.equal(validateSafeExpr('eval("1+1")').ok, false);
  assert.equal(validateSafeExpr('((((((((((((((1))))))))))))))').ok, false);
});

test('manifest validation, bijective ext__ tool naming, bot scope, and secret field extraction', () => {
  const validNone = validateExtensionManifest({
    id: 'perf-metrics',
    name: '性能指标条',
    version: '1.0.0',
    description: '在消息下方展示缓存命中率、首字耗时与输出速度',
    runtime: 'none',
    ui: {
      messageFooter: {
        items: [
          { template: '缓存 {{ pct(telemetry.cacheHitRatio) }}', when: 'telemetry.cacheHitRatio > 0' },
          { template: '首字 {{ ms(telemetry.ttftMs) }}' },
          { template: '{{ fixed(telemetry.tokensPerSecond, 1) }} tok/s' },
        ],
      },
    },
  });
  assert.equal(validNone.ok, true);

  // Reject tools on runtime: none and path traversal on entry
  const badNone = validateExtensionManifest({
    id: 'bad-none',
    name: 'Bad',
    version: '0.1.0',
    description: 'Bad',
    runtime: 'none',
    tools: [{ name: 'run', description: 'run', parameters: { type: 'object' } }],
  });
  assert.equal(badNone.ok, false);

  const badEntry = validateExtensionManifest({
    id: 'bad-node',
    name: 'Bad Node',
    version: '0.1.0',
    description: 'Bad',
    runtime: 'node',
    entry: '../escape.mjs',
  });
  assert.equal(badEntry.ok, false);

  const validDeferred = validateExtensionManifest({
    id: 'resident-node',
    name: 'Resident Node',
    version: '1.0.0',
    description: 'Declares resident and deferred tools',
    runtime: 'node',
    entry: 'index.mjs',
    tools: [
      { name: 'todo_write', description: 'write todo', deferred: false, parameters: { type: 'object', properties: {} } },
      { name: 'todo_read', description: 'read todo', deferred: true, parameters: { type: 'object', properties: {} } },
    ],
  });
  assert.equal(validDeferred.ok, true);
  if (validDeferred.ok) {
    assert.equal(validDeferred.manifest.tools?.[0]?.deferred, false);
    assert.equal(validDeferred.manifest.tools?.[1]?.deferred, true);
  }

  const badDeferred = validateExtensionManifest({
    id: 'bad-deferred',
    name: 'Bad Deferred',
    version: '1.0.0',
    description: 'Invalid deferred type',
    runtime: 'node',
    entry: 'index.mjs',
    tools: [
      { name: 'todo_write', description: 'write todo', deferred: 'no', parameters: { type: 'object', properties: {} } },
    ],
  });
  assert.equal(badDeferred.ok, false);
  if (!badDeferred.ok) {
    assert.ok(badDeferred.errors.some((e) => e.includes('deferred must be a boolean')));
  }

  const tooManyResident = validateExtensionManifest({
    id: 'too-many-resident',
    name: 'Too Many Resident',
    version: '1.0.0',
    description: 'Exceeds MAX_RESIDENT_TOOLS_PER_EXTENSION',
    runtime: 'node',
    entry: 'index.mjs',
    tools: Array.from({ length: 7 }, (_, i) => ({
      name: `tool_${i}`,
      description: `Tool ${i}`,
      deferred: false,
      parameters: { type: 'object', properties: {} },
    })),
  });
  assert.equal(tooManyResident.ok, false);
  if (!tooManyResident.ok) {
    assert.ok(tooManyResident.errors.some((e) => e.includes('resident tools (deferred: false) cannot exceed')));
  }

  // Up to 6 resident + additional deferred tools within 24 total is allowed
  const mixedResidentAndDeferred = validateExtensionManifest({
    id: 'mixed-tools',
    name: 'Mixed Tools',
    version: '1.0.0',
    description: '6 resident + 2 deferred',
    runtime: 'node',
    entry: 'index.mjs',
    tools: [
      ...Array.from({ length: 6 }, (_, i) => ({
        name: `res_${i}`,
        description: `Resident ${i}`,
        deferred: false,
        parameters: { type: 'object', properties: {} },
      })),
      { name: 'def_1', description: 'Deferred 1', parameters: { type: 'object', properties: {} } },
      { name: 'def_2', description: 'Deferred 2', deferred: true, parameters: { type: 'object', properties: {} } },
    ],
  });
  assert.equal(mixedResidentAndDeferred.ok, true);

  // Bijective tool naming
  const full = extensionToolName('poll-tool', 'ask_user');
  assert.equal(full, 'ext__poll-tool__ask_user');
  assert.equal(isExtensionToolName(full), true);
  assert.equal(isExtensionToolName('ext_save'), false);
  assert.deepEqual(parseExtensionToolName(full), { extId: 'poll-tool', toolName: 'ask_user' });

  // Bot scope
  assert.equal(isExtensionEnabledForBot(true, { scope: 'global', deny: ['b2'] }, 'b1'), true);
  assert.equal(isExtensionEnabledForBot(true, { scope: 'global', deny: ['b2'] }, 'b2'), false);
  assert.equal(isExtensionEnabledForBot(true, { scope: 'selected', bots: ['b1'] }, 'b1'), true);
  assert.equal(isExtensionEnabledForBot(true, { scope: 'selected', bots: ['b1'] }, 'b2'), false);
  assert.equal(isExtensionEnabledForBot(false, { scope: 'global' }, 'b1'), false);

  // Server-authoritative secret field extraction
  const secrets = extractSecretFieldNames([
    { type: 'markdown', content: 'Enter credentials' },
    {
      type: 'form',
      id: 'auth',
      fields: [
        { name: 'username', label: 'User', type: 'text' },
        { name: 'apiKey', label: 'API Key', type: 'secret' },
      ],
    },
  ]);
  assert.deepEqual([...secrets], ['apiKey']);
});

test('ExtensionsDb manages registry, state, cards, write-through reminders, and entry telemetry via openDb()', () => {
  const dbPath = path.join(ROOT, 'ext-unit', 'extensions.db');
  const db = new ExtensionsDb(dbPath);
  try {
    const reg = db.upsertRegistry({ extId: 'demo-ext', enabled: true, scope: { scope: 'selected', bots: ['b1'] } });
    assert.equal(reg.extId, 'demo-ext');
    assert.deepEqual(reg.scope, { scope: 'selected', bots: ['b1'] });

    db.setState('demo-ext', 'conversation', 'c1', 'todos', [{ id: '1', text: 'Ship MVP', status: 'pending' }]);
    assert.deepEqual(db.getState('demo-ext', 'conversation', 'c1', 'todos')?.value, [
      { id: '1', text: 'Ship MVP', status: 'pending' },
    ]);

    const card = db.upsertCard({
      cardId: 'card-1',
      extId: 'demo-ext',
      conversationId: 'c1',
      title: 'Pick one',
      closeOnUserMessage: true,
      blocks: [{ type: 'choice', id: 'q1', options: [{ id: 'a', label: 'A' }] }],
    });
    assert.equal(card.status, 'active');
    assert.equal(db.listCardsForConversation('c1', true).length, 1);

    const closed = db.closeCardsOnUserMessage('c1');
    assert.equal(closed.length, 1);
    assert.equal(closed[0]!.status, 'closed');
    assert.equal(closed[0]!.closedReason, 'answered_by_text');

    db.setReminder('demo-ext', 'c1', 'Remaining todo: Ship MVP');
    assert.equal(db.getCachedReminders('c1')?.get('demo-ext'), 'Remaining todo: Ship MVP');
    db.clearConversationData('c1');
    assert.equal(db.getCachedReminders('c1'), undefined);
    assert.equal(db.getState('demo-ext', 'conversation', 'c1', 'todos'), undefined);

    db.recordEntryTelemetry({
      entryId: '42',
      conversationId: 'c1',
      ttftMs: 320,
      tokensPerSecond: 58.4,
      toolCallCount: 2,
    });
    assert.deepEqual(db.getEntryTelemetry('42'), {
      ttftMs: 320,
      tokensPerSecond: 58.4,
      toolCallCount: 2,
    });
  } finally {
    db.close();
  }
});

test('extensions.db is included in upgrade & daily backups and pruned by pruneDailyDir', async () => {
  assert.ok((BACKUP_TARGETS as readonly string[]).includes('extensions.db'));
  assert.ok((DAILY_BACKUP_TARGETS as readonly string[]).includes('extensions.db'));

  const dataDir = path.join(ROOT, 'backup-case');
  const extDb = new ExtensionsDb(path.join(dataDir, 'extensions.db'));
  extDb.upsertRegistry({ extId: 'perf-metrics', enabled: true });
  extDb.close();

  const service = new MaintenanceService({ dataDir, botIds: () => [], quotaMb: () => 2048 });
  const result = await service.runOnce({ force: true });
  assert.equal(result.ok, true, result.error);
  const extBackup = result.databases.find((f) => f.target === 'extensions.db');
  assert.ok(extBackup, 'expected extensions.db in daily backup');
  assert.equal(verifyBackupFile(extBackup.file).ok, true);

  // Verify pruneDailyDir removes aged extensions-*.db files
  const now = Date.parse('2026-11-20T00:00:00.000Z');
  const oldStamp = backupStamp(now - 9 * 24 * 60 * 60 * 1000);
  const pruneDir = path.join(ROOT, 'prune-case');
  fs.mkdirSync(pruneDir, { recursive: true });
  fs.writeFileSync(path.join(pruneDir, `extensions-${oldStamp}.db`), 'old');
  const pruned = pruneDailyDir({ dir: pruneDir, keep: 7, keepDays: 7, now: () => now });
  assert.equal(pruned.removed.length, 1);
  assert.equal(pruned.removed[0]!.file, `extensions-${oldStamp}.db`);
});

test('extension security capabilities align with strict/standard/open and fail closed on unknown ext__* tools', async () => {
  assert.equal(SECURITY_PRESETS.strict['extension.manage'], 'ask');
  assert.equal(SECURITY_PRESETS.strict['extension.tool.read'], 'ask');
  assert.equal(SECURITY_PRESETS.strict['extension.tool.write'], 'deny');

  assert.equal(SECURITY_PRESETS.standard['extension.manage'], 'ask');
  assert.equal(SECURITY_PRESETS.standard['extension.tool.read'], 'allow');
  assert.equal(SECURITY_PRESETS.standard['extension.tool.write'], 'ask');

  assert.equal(SECURITY_PRESETS.open['extension.manage'], 'allow');
  assert.equal(SECURITY_PRESETS.open['extension.tool.read'], 'allow');
  assert.equal(SECURITY_PRESETS.open['extension.tool.write'], 'allow');

  const openEffective = effectiveRules({ preset: 'open' });
  assert.equal(openEffective.rules['extension.manage'], 'allow');
  assert.equal(openEffective.rules['extension.tool.write'], 'allow');

  const approvals = createApprovals({
    db: { audit() {} } as never,
    events: { publish() {} } as never,
    store: { resolveCwd: () => ROOT } as never,
    whoIs: async () => ({ bot: { id: 'b1' } as never }),
    extensionToolRisk: (name) => (name === 'ext__demo__read_only' ? 'read' : undefined),
  });

  const readCap = approvals.capabilityOf('ext__demo__read_only', {}, ROOT, ROOT, []);
  assert.equal(readCap.capability, 'extension.tool.read');

  // Unknown ext__* tool must fail closed to extension.tool.write
  const unknownCap = approvals.capabilityOf('ext__demo__unknown_op', {}, ROOT, ROOT, []);
  assert.equal(unknownCap.capability, 'extension.tool.write');

  const mgmtCap = approvals.capabilityOf('ext_apply', { id: 'demo' }, ROOT, ROOT, []);
  assert.equal(mgmtCap.capability, 'extension.manage');

  // standard + autoMode must NOT silently allow ext_test/ext_apply/ext_manage
  const risk = analyzeToolCallRisk({ tool: 'ext_test', args: { id: 'demo' } });
  assert.equal(risk.sensitiveTarget, true);
  const classifier = new RiskClassifier({
    autoClassifier: async () => ({ verdict: 'allow', reason: 'model tried to auto-allow' }),
  });
  const classified = await classifier.classify({
    botId: 'b1',
    preset: 'standard',
    autoMode: true,
    tool: 'ext_test',
    args: { id: 'demo' },
    base: { decision: 'ask', capability: 'extension.manage', reason: 'test' },
  });
  assert.equal(classified.decision.decision, 'ask');
});

test('review regressions: expr hasOwn/null/leaf guards, configSchema prototype keys, durationMs, bounded card replay, purgeBotData', () => {
  // 1) Object.hasOwn blocks inherited Object.prototype properties; == null / != null work
  assert.equal(evalSafeExpr('telemetry.toString', { telemetry: {} }).value, undefined);
  assert.equal(evalSafeExpr('telemetry.valueOf', { telemetry: {} }).value, undefined);
  assert.equal(evalSafeExpr('telemetry.ttftMs == null', { telemetry: {} }).value, true);
  assert.equal(evalSafeExpr('telemetry.ttftMs != null', { telemetry: {} }).value, false);
  assert.equal(evalSafeExpr('telemetry.ttftMs != null', { telemetry: { ttftMs: 120 } }).value, true);
  // Object/function leaves are rejected in template interpolation
  assert.equal(renderSafeTemplate('{{ telemetry }}', { telemetry: { ttftMs: 120 } }), null);
  assert.equal(renderSafeTemplate('{{ fn }}', { fn: () => 'x' }), null);

  // 2) configSchema rejects prototype-pollution keys
  for (const badKey of ['__proto__', 'constructor', 'prototype']) {
    const res = validateExtensionManifest({
      id: 'bad-cfg',
      name: 'Bad Config',
      version: '1.0.0',
      description: 'desc',
      runtime: 'none',
      configSchema: [{ key: badKey, type: 'string', label: 'Bad' }],
    });
    assert.equal(res.ok, false, `expected ${badKey} to be rejected in configSchema`);
  }

  // 3) ExtensionsDb durationMs, bounded recent cards, and purgeBotData
  const dbPath = path.join(ROOT, 'ext-regressions', 'extensions.db');
  const db = new ExtensionsDb(dbPath);
  try {
    db.recordEntryTelemetry({
      entryId: 'e-dur',
      conversationId: 'conv-purge',
      ttftMs: 250,
      tokensPerSecond: 45.5,
      durationMs: 1820,
      toolCallCount: 1,
    });
    assert.deepEqual(db.getEntryTelemetry('e-dur'), {
      ttftMs: 250,
      tokensPerSecond: 45.5,
      durationMs: 1820,
      toolCallCount: 1,
    });

    // Bounded terminal cards + all active cards
    db.upsertCard({
      cardId: 'active-1',
      extId: 'demo',
      conversationId: 'conv-bound',
      blocks: [],
    });
    for (let i = 0; i < 6; i += 1) {
      db.upsertCard({
        cardId: `term-${i}`,
        extId: 'demo',
        conversationId: 'conv-bound',
        status: 'resolved',
        blocks: [],
      });
    }
    const recent = db.listRecentCardsForConversation('conv-bound', { terminalLimit: 3 });
    assert.equal(recent.filter((c) => c.status === 'active').length, 1);
    assert.equal(recent.filter((c) => c.status !== 'active').length, 3);

    // purgeBotData wipes bot-scoped state, conversation state, reminders, cards, and telemetry
    db.setState('demo', 'bot', 'bot-del', 'cfg', { a: 1 });
    db.setState('demo', 'conversation', 'conv-purge', 'todos', [1, 2]);
    db.setReminder('demo', 'conv-purge', 'keep going');
    db.upsertCard({ cardId: 'card-purge', extId: 'demo', conversationId: 'conv-purge', blocks: [] });

    db.purgeBotData('bot-del', ['conv-purge'], { purgeBotScope: true });
    assert.equal(db.getState('demo', 'bot', 'bot-del', 'cfg'), undefined);
    assert.equal(db.getState('demo', 'conversation', 'conv-purge', 'todos'), undefined);
    assert.equal(db.getCachedReminders('conv-purge'), undefined);
    assert.equal(db.getCard('card-purge'), undefined);
    assert.equal(db.getEntryTelemetry('e-dur'), undefined);
  } finally {
    db.close();
  }
});

test('extensions-expr rejects non-finite overflow in sub-expressions, round, and pct', () => {
  const ctx = { x: 1e308 };
  for (const expr of [
    "'v=' + (x * 10)",
    'x + x',
    'round(x, 2)',
    'pct(x)',
  ]) {
    const res = evalSafeExpr(expr, ctx);
    assert.equal(res.ok, false, `expected overflow error for expr: ${expr}`);
    assert.equal(res.value, undefined, `expected undefined value for expr: ${expr}`);
  }
  // Ternary and coalesce intentionally treat invalid sub-expressions as missing and fall back instead of leaking Infinity.
  assert.deepEqual(evalSafeExpr("(x * 10) ? 'yes' : 'no'", ctx), { ok: true, value: 'no' });
  assert.deepEqual(evalSafeExpr('coalesce(x * 10, 0)', ctx), { ok: true, value: 0 });
  assert.equal(evalSafeExpr('round(1.236, 2)').value, 1.24);
  assert.equal(evalSafeExpr('pct(0.256)').value, '26%');
});

