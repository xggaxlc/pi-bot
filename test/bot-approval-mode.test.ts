import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Physical isolation: `config.ts` reads `PI_BOT_DATA` at module load and refuses to boot under
// `PI_BOT_TEST=1` unless it points at a throwaway dir, so this must run before any business import.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-approval-mode-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { migrateLegacyApprovalMode } = await import('../src/domain/migrate-approval-mode.js');
const { effectiveRules } = await import('../src/domain/security.js');
const { readYaml } = await import('../src/util/files.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

async function call(method: 'GET' | 'POST' | 'PATCH', endpoint: string, body?: unknown) {
  return app.request(`http://localhost${endpoint}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

/** `bot.yaml` is the source of truth: the UI reads the field back from the file, not from a cache. */
const botYaml = (id: string) => fs.readFileSync(path.join(data, 'bots', id, 'bot.yaml'), 'utf8');

const createBot = async (name: string): Promise<string> => {
  const res = await call('POST', '/api/bots', { name });
  assert.equal(res.status, 200);
  return ((await res.json()) as { id: string }).id;
};

/** The effective decisions a migrated bot would get under a global preset. */
type Rules = ReturnType<typeof effectiveRules>['rules'];
const effectiveFor = (preset: 'strict' | 'standard' | 'open', security: unknown): Rules =>
  effectiveRules({ preset, backgroundApproval: 'auto_allow' }, security as never).rules;

interface MigrateFixture {
  root: string;
  botsDir: string;
  backupsDir: string;
  write(id: string, yaml: string): void;
  read(id: string): string;
  security(id: string): unknown;
}

function fixture(): MigrateFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-migrate-approval-'));
  const botsDir = path.join(root, 'bots');
  const backupsDir = path.join(root, 'backups', 'migrations', 'approval-mode');
  fs.mkdirSync(botsDir, { recursive: true });
  return {
    root,
    botsDir,
    backupsDir,
    write(id, yaml) {
      fs.mkdirSync(path.join(botsDir, id), { recursive: true });
      fs.writeFileSync(path.join(botsDir, id, 'bot.yaml'), yaml, 'utf8');
    },
    read(id) {
      return fs.readFileSync(path.join(botsDir, id, 'bot.yaml'), 'utf8');
    },
    security(id) {
      return readYaml<{ security?: unknown }>(path.join(botsDir, id, 'bot.yaml'), {}).security;
    },
  };
}

test('a new bot follows the global policy: no security override is written', async () => {
  const id = await createBot('SecurityDefault');
  const payload = (await (await call('GET', `/api/bots/${id}`)).json()) as { security?: unknown };
  assert.equal(payload.security, undefined);
  assert.ok(!botYaml(id).includes('security:'), 'bot.yaml must not carry a security override by default');
  assert.ok(!botYaml(id).includes('approvalMode'), 'bot.yaml must never carry legacy approvalMode');
});

test('PATCH /api/bots/:id persists unified security preset & rules, clears with null, and validates', async () => {
  const id = await createBot('SecurityOverride');

  const strictRes = await call('PATCH', `/api/bots/${id}`, { security: { preset: 'strict' } });
  assert.equal(strictRes.status, 200);
  assert.deepEqual(((await strictRes.json()) as { security?: unknown }).security, { preset: 'strict' });
  assert.match(botYaml(id), /preset: strict/);

  const customRes = await call('PATCH', `/api/bots/${id}`, {
    security: { preset: 'open', rules: { 'fs.write.outside': 'deny' } },
  });
  assert.equal(customRes.status, 200);
  assert.deepEqual(((await customRes.json()) as { security?: unknown }).security, {
    preset: 'open',
    rules: { 'fs.write.outside': 'deny' },
  });

  // Unrelated patch leaves security intact
  const titleRes = await call('PATCH', `/api/bots/${id}`, { title: 'renamed' });
  assert.equal(titleRes.status, 200);
  assert.deepEqual(((await titleRes.json()) as { security?: unknown }).security, {
    preset: 'open',
    rules: { 'fs.write.outside': 'deny' },
  });

  // Clearing back to inherit removes `security` from bot.yaml
  const clearRes = await call('PATCH', `/api/bots/${id}`, { security: null });
  assert.equal(clearRes.status, 200);
  assert.equal(((await clearRes.json()) as { security?: unknown }).security, undefined);
  assert.ok(!botYaml(id).includes('security:'), 'clearing security override must delete it from bot.yaml');

  // Invalid preset or rules returns 400
  const badPreset = await call('PATCH', `/api/bots/${id}`, { security: { preset: 'invalid' } });
  assert.equal(badPreset.status, 400);

  const badRule = await call('PATCH', `/api/bots/${id}`, { security: { rules: { 'fs.read.inside': 'bogus' } } });
  assert.equal(badRule.status, 400);
});

test('legacy approvalMode in PATCH is silently ignored and never persisted', async () => {
  const id = await createBot('LegacyApprovalIgnored');
  const res = await call('PATCH', `/api/bots/${id}`, { approvalMode: 'off', title: 'updated' });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.approvalMode, undefined);
  assert.equal(body.title, 'updated');
  assert.ok(!botYaml(id).includes('approvalMode'));
});

test('approvalMode: off under a strict global keeps every deny (dangerous shell included)', () => {
  const f = fixture();
  try {
    const original = 'id: off-bot\nname: OffBot\napprovalMode: off\n';
    f.write('off-bot', original);

    const summary = migrateLegacyApprovalMode(f.botsDir, f.backupsDir, 'strict');
    assert.equal(summary.migrated, 1);
    assert.equal(fs.readFileSync(path.join(f.backupsDir, 'off-bot-bot.yaml'), 'utf8'), original);

    const security = f.security('off-bot');
    assert.ok(!f.read('off-bot').includes('approvalMode'));
    assert.equal((security as { preset?: unknown }).preset, undefined, 'no preset: the bot keeps following global');

    const rules = effectiveFor('strict', security);
    assert.equal(rules['shell.dangerous'], 'deny', 'dangerous shell was deny and must stay deny');
    assert.equal(rules['fs.write.outside'], 'deny', 'outside-workspace write was deny and must stay deny');
    assert.equal(rules['platform.write'], 'deny');
    assert.equal(rules['extension.tool.write'], 'deny');
    // The point of `off`: the old `ask`s no longer prompt.
    assert.equal(rules.shell, 'allow');
    assert.equal(rules.network, 'allow');
    assert.equal(rules['fs.read.outside'], 'allow');
    assert.equal(rules['extension.manage'], 'allow');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('approvalMode: off under a standard global keeps fs.write.outside deny', () => {
  const f = fixture();
  try {
    f.write('off-bot', 'id: off-bot\nname: OffBot\napprovalMode: off\n');

    const summary = migrateLegacyApprovalMode(f.botsDir, f.backupsDir, 'standard');
    assert.equal(summary.migrated, 1);

    const rules = effectiveFor('standard', f.security('off-bot'));
    assert.equal(rules['fs.write.outside'], 'deny', 'outside-workspace write was deny and must stay deny');
    assert.equal(rules['shell.dangerous'], 'allow', 'the old ask no longer prompts');
    assert.equal(rules['platform.write'], 'allow');
    assert.equal(rules['extension.tool.write'], 'allow');
    assert.equal(rules.shell, 'allow');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('approvalMode: off turns ask into allow, never touching an explicit deny', () => {
  const f = fixture();
  try {
    // A bot that had already tightened two capabilities: `off` used to skip only the `ask`.
    f.write(
      'off-bot',
      'id: off-bot\nname: OffBot\napprovalMode: off\nsecurity:\n  rules:\n    network: deny\n    shell: ask\n',
    );

    const summary = migrateLegacyApprovalMode(f.botsDir, f.backupsDir, 'standard');
    assert.equal(summary.migrated, 1);

    const rules = effectiveFor('standard', f.security('off-bot'));
    assert.equal(rules.network, 'deny', 'explicit bot deny survives');
    assert.equal(rules.shell, 'allow', 'an explicit bot ask is still promoted to allow');
    assert.equal(rules['fs.read.outside'], 'allow');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('approvalMode: off treats skill.promote and acp.delegate like normal capabilities', () => {
  for (const preset of ['strict', 'standard', 'open'] as const) {
    const f = fixture();
    try {
      f.write(
        'off-bot',
        'id: off-bot\nname: OffBot\napprovalMode: off\nsecurity:\n  rules:\n    skill.promote: allow\n    acp.delegate: allow\n',
      );
      migrateLegacyApprovalMode(f.botsDir, f.backupsDir, preset);
      const security = f.security('off-bot') as { rules?: Record<string, string> };
      assert.equal(security.rules?.['skill.promote'], 'allow', `skill.promote must be persisted as allow under ${preset}`);
      assert.equal(security.rules?.['acp.delegate'], 'allow', `acp.delegate must be persisted as allow under ${preset}`);
      const rules = effectiveFor(preset, security);
      assert.equal(rules['skill.promote'], 'allow', `skill.promote must resolve to allow under ${preset}`);
      assert.equal(rules['acp.delegate'], 'allow', `acp.delegate must resolve to allow under ${preset}`);
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
  for (const preset of ['strict', 'standard'] as const) {
    const f = fixture();
    try {
      f.write(
        'off-deny',
        'id: off-deny\nname: OffDeny\napprovalMode: off\nsecurity:\n  rules:\n    skill.promote: deny\n    acp.delegate: deny\n',
      );
      migrateLegacyApprovalMode(f.botsDir, f.backupsDir, preset);
      const rules = effectiveFor(preset, f.security('off-deny'));
      assert.equal(rules['skill.promote'], 'deny');
      assert.equal(rules['acp.delegate'], 'deny');
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test('approvalMode: off under a global open follows the legacy open short-circuit uniformly', () => {
  const f = fixture();
  try {
    // D79: under a global `open` the legacy evaluator short-circuited bot overrides uniformly.
    f.write(
      'off-bot',
      'id: off-bot\nname: OffBot\napprovalMode: off\nsecurity:\n  rules:\n    fs.write.outside: deny\n    acp.delegate: deny\n',
    );
    migrateLegacyApprovalMode(f.botsDir, f.backupsDir, 'open');
    const rules = effectiveFor('open', f.security('off-bot'));
    assert.equal(rules['fs.write.outside'], 'allow', 'under global open the old override was short-circuited');
    assert.equal(rules['acp.delegate'], 'allow', 'acp.delegate follows the same short-circuit as normal capabilities');
    assert.equal(rules['skill.promote'], 'allow');
    assert.equal(rules['shell.dangerous'], 'allow');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a bot with its own security.preset only loses approvalMode; security is untouched', () => {
  const f = fixture();
  try {
    const original = 'id: strict-bot\nname: StrictBot\napprovalMode: off\nsecurity:\n  preset: strict\n';
    f.write('strict-bot', original);

    const summary = migrateLegacyApprovalMode(f.botsDir, f.backupsDir, 'open');
    assert.deepEqual(summary, { scanned: 1, migrated: 0, removedFieldOnly: 1, backedUp: 1 });
    assert.equal(fs.readFileSync(path.join(f.backupsDir, 'strict-bot-bot.yaml'), 'utf8'), original);

    const after = f.read('strict-bot');
    assert.ok(!after.includes('approvalMode'));
    assert.deepEqual(f.security('strict-bot'), { preset: 'strict' });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('migration is idempotent and never rewrites a bot without approvalMode', () => {
  const f = fixture();
  try {
    const cleanOriginal = 'id: clean-bot\nname: CleanBot\n';
    f.write('off-bot', 'id: off-bot\nname: OffBot\napprovalMode: off\n');
    f.write('clean-bot', cleanOriginal);

    const first = migrateLegacyApprovalMode(f.botsDir, f.backupsDir, 'strict');
    assert.deepEqual(first, { scanned: 2, migrated: 1, removedFieldOnly: 0, backedUp: 1 });

    const migratedOnce = f.read('off-bot');
    const second = migrateLegacyApprovalMode(f.botsDir, f.backupsDir, 'standard');
    assert.deepEqual(second, { scanned: 2, migrated: 0, removedFieldOnly: 0, backedUp: 0 });
    assert.equal(f.read('off-bot'), migratedOnce, 'an already-migrated bot keeps its pinned rules');
    assert.equal(f.read('clean-bot'), cleanOriginal, 'a clean bot file is never rewritten');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('the global security policy is readable for the dialog hint', async () => {
  const res = await call('GET', '/api/security');
  assert.equal(res.status, 200);
  const payload = (await res.json()) as { policy?: { preset?: string; backgroundApproval?: string } };
  assert.ok(payload.policy?.preset, 'the edit dialog renders "follow global (current: …)" from this field');
  assert.ok(payload.policy?.backgroundApproval, 'global security policy includes backgroundApproval');
});
