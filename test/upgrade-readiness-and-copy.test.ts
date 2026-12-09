import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-upgrade-copy-test-'));
process.env.PI_BOT_DATA = testDataDir;
after(() => {
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const {
  AboutTab,
  evaluateUpgradePoll,
  getUpgradePhaseText,
} = await importWeb<{
  AboutTab: React.FC<{ initialInFlightWarning?: string | null }>;
  evaluateUpgradePoll: (
    deps: {
      preIdentity: { pid: number | null; commit: string | null; uptime: number | null; startedAt: number | null };
      upgradeStartedAt: number;
      fetchUpgradeStatus: () => Promise<{ report: any }>;
      probeHealth: () => Promise<boolean>;
      fetchVersion: () => Promise<any>;
    },
    state: { sawRestart: boolean },
  ) => Promise<{ status: 'pending'; phaseText: string; sawRestart: boolean } | { status: 'ready' } | { status: 'failed'; error: string }>;
  getUpgradePhaseText: (step?: string | null, reconnecting?: boolean) => string;
}>('features/settings/AboutTab');

const { LimitsTab } = await importWeb<{ LimitsTab: React.FC<any> }>('features/settings/modal/LimitsTab');
const { ContextTab } = await importWeb<{ ContextTab: React.FC<any> }>('features/settings/modal/ContextTab');
const { DataTab } = await importWeb<{ DataTab: React.FC<any> }>('features/settings/modal/DataTab');
const { GeneralTab } = await importWeb<{ GeneralTab: React.FC<any> }>('features/settings/modal/GeneralTab');
const { SettingControl, triggerSummary } = await importWeb<{
  SettingControl: React.FC<any>;
  triggerSummary: (triggerTokens: number, windowTokens: number | undefined) => string;
}>('features/settings/SettingControl');
const { MemoryTabView } = await importWeb<{ MemoryTabView: React.FC<any> }>('features/settings/MemoryTab');

const { SETTINGS } = await import('../src/domain/settings.js');
const { runUpgrade } = await import('../src/cli/update.js');
const { readUpgradeReport } = await import('../src/cli/upgrade-guard.js');

const PRE_IDENTITY = { pid: 1001, commit: 'aaaa111', uptime: 500, startedAt: 1_700_000_000_000 };

test('upgrade polling: /health 200 OK while upgrade-status has finished:false stays pending', async () => {
  const outcome = await evaluateUpgradePoll(
    {
      preIdentity: PRE_IDENTITY,
      upgradeStartedAt: 1_700_000_100_000,
      fetchUpgradeStatus: async () => ({
        report: {
          ok: false,
          finished: false,
          startedAt: 1_700_000_100_100,
          current: 'build',
          message: '',
          steps: [],
        },
      }),
      probeHealth: async () => true, // old server still returns 200 OK!
      fetchVersion: async () => ({ ...PRE_IDENTITY, version: '0.8.0' }),
    },
    { sawRestart: false },
  );

  assert.equal(outcome.status, 'pending');
  if (outcome.status === 'pending') {
    assert.equal(outcome.phaseText, getUpgradePhaseText('build'));
    assert.equal(outcome.sawRestart, false);
  }
});

test('upgrade polling: ignores stale finished report from an earlier upgrade run', async () => {
  const outcome = await evaluateUpgradePoll(
    {
      preIdentity: PRE_IDENTITY,
      upgradeStartedAt: 1_700_000_200_000,
      fetchUpgradeStatus: async () => ({
        report: {
          ok: true,
          finished: true,
          startedAt: 1_700_000_050_000, // much older than current trigger
          message: 'old upgrade',
          steps: [],
        },
      }),
      probeHealth: async () => true,
      fetchVersion: async () => ({ ...PRE_IDENTITY, version: '0.8.0' }),
    },
    { sawRestart: false },
  );

  assert.equal(outcome.status, 'pending');
});

test('upgrade polling: transient network error during restart marks sawRestart and waits for new server', async () => {
  const step1 = await evaluateUpgradePoll(
    {
      preIdentity: PRE_IDENTITY,
      upgradeStartedAt: 1_700_000_200_000,
      fetchUpgradeStatus: async () => {
        throw new Error('ECONNREFUSED');
      },
      probeHealth: async () => false,
      fetchVersion: async () => null,
    },
    { sawRestart: false },
  );

  assert.equal(step1.status, 'pending');
  if (step1.status === 'pending') {
    assert.equal(step1.sawRestart, true);
    assert.match(step1.phaseText, /正在重启服务/);
  }

  // Server comes back with finished: true && ok: true + /health 200
  const step2 = await evaluateUpgradePoll(
    {
      preIdentity: PRE_IDENTITY,
      upgradeStartedAt: 1_700_000_200_000,
      fetchUpgradeStatus: async () => ({
        report: {
          ok: true,
          finished: true,
          startedAt: 1_700_000_200_100,
          message: 'ok',
          steps: [],
        },
      }),
      probeHealth: async () => true,
      fetchVersion: async () => ({ pid: 2002, commit: 'bbbb222', uptime: 2, startedAt: 1_700_000_220_000 }),
    },
    { sawRestart: true },
  );

  assert.equal(step2.status, 'ready');
});

test('upgrade polling: new PID + /health 200 when upgrade-status is missing completes after restart', async () => {
  const outcome = await evaluateUpgradePoll(
    {
      preIdentity: PRE_IDENTITY,
      upgradeStartedAt: 1_700_000_200_000,
      fetchUpgradeStatus: async () => ({ report: null }),
      probeHealth: async () => true,
      fetchVersion: async () => ({ pid: 2002, commit: 'bbbb222', uptime: 1, startedAt: 1_700_000_220_000 }),
    },
    { sawRestart: true },
  );

  assert.equal(outcome.status, 'ready');
});

test('upgrade polling: finished && !ok returns failed with rollback/error message', async () => {
  const outcome = await evaluateUpgradePoll(
    {
      preIdentity: PRE_IDENTITY,
      upgradeStartedAt: 1_700_000_200_000,
      fetchUpgradeStatus: async () => ({
        report: {
          ok: false,
          finished: true,
          startedAt: 1_700_000_200_100,
          message: '步骤 probe 探活失败',
          rollback: {
            attempted: true,
            ok: true,
            commit: 'aaaa111',
            restored: [],
            message: '已回滚到 aaaa111（原因：新版本探活失败）',
          },
          steps: [],
        },
      }),
      probeHealth: async () => true,
      fetchVersion: async () => PRE_IDENTITY,
    },
    { sawRestart: true },
  );

  assert.equal(outcome.status, 'failed');
  if (outcome.status === 'failed') {
    assert.match(outcome.error, /已回滚到 aaaa111/);
  }
});

test('runUpgrade detach persists finished:false in upgrade-status.json so polling does not exit early', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-detach-status-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-detach-data-'));
  try {
    fs.mkdirSync(path.join(tempDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'package.json'), JSON.stringify({ name: 'mock', version: '0.8.0' }), 'utf8');
    // Sleep briefly before exiting so we inspect the report persisted by detach launcher itself.
    fs.writeFileSync(path.join(tempDir, 'bin/pi-bot.mjs'), 'process.exit(0);', 'utf8');

    const res = await runUpgrade({
      targetDir: tempDir,
      dataDir,
      detach: true,
      skipPreflight: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.finished, false);
    const persisted = readUpgradeReport(dataDir);
    assert.ok(persisted);
    assert.equal(persisted.finished, false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AboutTab: removes 4-step pipeline cards, shows PID/Commit/PI_BOT_DATA directly without collapsible tech details', async () => {
  const source = readWebSource('features/settings/AboutTab.tsx');
  assert.doesNotMatch(source, /PIPELINE_STEPS/);
  assert.doesNotMatch(source, /类型与质量检查/);
  assert.doesNotMatch(source, /前端生产构建/);
  assert.doesNotMatch(source, /平滑热重载/);
  assert.doesNotMatch(source, /探活重连/);
  assert.match(source, /getUpgradeStatus\(/);

  const html = await renderUi(h(AboutTab));
  assert.ok(!html.includes('about-tech-details'));
  assert.doesNotMatch(html, /<details[\s>]/);
  assert.doesNotMatch(html, /技术详情/);
  assert.ok(html.includes('PID'));
  assert.ok(html.includes('当前提交'));
  assert.ok(html.includes('数据存储目录'));
  assert.doesNotMatch(html, /durable 语义/);
  assert.doesNotMatch(html, /脱钩平滑热重载/);
  assert.doesNotMatch(html, /Vite/);
  assert.doesNotMatch(html, /TypeScript/);
});

test('Copy pass: SETTINGS and settings tabs contain no internal developer jargon', async () => {
  const forbidden = [
    '断路器',
    '工作流预算',
    '服务端 schema',
    '墙钟',
    '并发守卫',
    'bash / remote_bash',
    'timeout',
    'IANA 时区名',
    'uploads 目录',
    '物理删除',
    'durable 语义',
    '脱钩平滑热重载',
    '探活重连',
    'L1',
    'L3',
    'journal',
    'Vite',
    'TypeScript',
  ];

  // Check SETTINGS registry labels & hints
  for (const spec of SETTINGS) {
    for (const term of forbidden) {
      assert.equal(spec.label.includes(term), false, `${spec.key} label contains "${term}": ${spec.label}`);
      assert.equal((spec.hint ?? '').includes(term), false, `${spec.key} hint contains "${term}": ${spec.hint}`);
    }
  }

  // Render all updated settings UI components and verify clean copy
  const limitsHtml = await renderUi(
    h(LimitsTab, { specs: SETTINGS.filter((s) => s.group === 'limits'), drafts: {}, disabled: false, onDraftChange: () => {} }),
  );
  const contextHtml = await renderUi(
    h(ContextTab, {
      specByKey: new Map(SETTINGS.map((s) => [s.key, s])),
      advancedSpecs: SETTINGS.filter((s) => s.group === 'context' && !['compaction.enabled', 'compaction.triggerTokens'].includes(s.key)),
      drafts: {},
      overrideModels: [],
      overrideDrafts: {},
      savedModelCompaction: {},
      triggerTokens: 400000,
      activeWindow: 200000,
      disabled: false,
      onDraftChange: () => {},
      onOverrideChange: () => {},
    }),
  );
  const dataHtml = await renderUi(
    h(DataTab, {
      specs: SETTINGS.filter((s) => s.group === 'data'),
      drafts: {},
      disabled: false,
      onDraftChange: () => {},
      uploadsUsage: { totalBytes: 1024, totalFiles: 2, quotaBytes: 2048 * 1024 * 1024, quotaMb: 2048, retentionDays: 30, trashFiles: 1, trashRetentionDays: 7 },
      uploadsUsageError: '',
      onReloadUploadsUsage: () => {},
      backupState: { at: 1_700_000_000_000, ok: true, retention: { keep: 7, keepDays: 7 }, includesUploads: true },
      backupError: '',
      trash: { entries: [], retentionDays: 7 },
      trashError: '',
      restoring: '',
      onReloadMaintenance: () => {},
      onRestoreFromTrash: () => {},
    }),
  );
  const generalHtml = await renderUi(
    h(GeneralTab, {
      specs: SETTINGS.filter((s) => s.group === 'general'),
      drafts: {},
      models: [],
      disabled: false,
      onDraftChange: () => {},
    }),
  );
  const controlHtml = await renderUi(
    h(SettingControl, {
      spec: SETTINGS[0]!,
      draft: '',
      overridden: true,
      disabled: false,
      onChange: () => {},
    }),
  );
  const memoryHtml = await renderUi(
    h(MemoryTabView, {
      state: {
        status: 'ready',
        profile: { file: '/tmp/MEMORY.md', chars: 0, limit: 4500, entries: [] },
        journal: [],
        journalDir: '/tmp/logs',
      },
      botName: '小助',
    }),
  );

  for (const [name, html] of [
    ['LimitsTab', limitsHtml],
    ['ContextTab', contextHtml],
    ['DataTab', dataHtml],
    ['GeneralTab', generalHtml],
    ['SettingControl', controlHtml],
    ['MemoryTabView', memoryHtml],
  ] as const) {
    const visibleText = html.replace(/<[^>]+>/g, ' ');
    for (const term of forbidden) {
      assert.equal(visibleText.includes(term), false, `${name} rendered forbidden term "${term}"`);
    }
  }

  assert.ok(triggerSummary(400000, 200000).includes('当前模型容量'));
});
