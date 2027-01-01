import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PATHS } from '../src/config.js';
import { listTrash } from '../src/domain/trash.js';
import { KernelPluginCreatorService } from '../src/kernel/creator/creator.js';
import { PluginKernel } from '../src/kernel/host/host.js';
import {
  KERNEL_PLUGINS_TRASH_DIRNAME,
  migrateLegacyKernelPluginsTrash,
  pruneKernelPluginsTrash,
} from '../src/kernel/host/plugin-trash.js';
import { MaintenanceService } from '../src/runtime/maintenance.js';
import { fsStamp } from '../src/util/files.js';
import { importWeb } from './helpers/web.js';

const { enSettingsIntegrations: enSettings } = await importWeb<{ enSettingsIntegrations: Record<string, string> }>('lib/i18n/locales/en/settingsIntegrations');
const { zhHansSettingsIntegrations: zhHansSettings } = await importWeb<{ zhHansSettingsIntegrations: Record<string, string> }>('lib/i18n/locales/zh-Hans/settingsIntegrations');
const { zhHantSettingsIntegrations: zhHantSettings } = await importWeb<{ zhHantSettingsIntegrations: Record<string, string> }>('lib/i18n/locales/zh-Hant/settingsIntegrations');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writePluginMarker(root: string, rel: string, content = 'ok'): string {
  const dir = path.join(root, rel);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), content, 'utf8');
  return dir;
}

test('PATHS.kernelPluginsTrash lives outside DATA_DIR/trash', () => {
  const botTrashDir = path.join(PATHS.data, 'trash');
  assert.equal(PATHS.kernelPluginsTrash, path.join(PATHS.data, KERNEL_PLUGINS_TRASH_DIRNAME));
  const rel = path.relative(botTrashDir, PATHS.kernelPluginsTrash);
  assert.ok(rel.startsWith('..'), `expected kernelPluginsTrash outside bot trash, got rel=${rel}`);
});

test('migrateLegacyKernelPluginsTrash merges date dirs, preserves bot trash, and removes empty legacy dir', () => {
  const dataDir = makeTempDir('pi-bot-kplug-trash-mig-');
  const botEntry = 'bot-alpha--2026-12-20T01-02-03-000Z';
  const botDir = path.join(dataDir, 'trash', botEntry);
  fs.mkdirSync(botDir, { recursive: true });
  fs.writeFileSync(path.join(botDir, 'SOUL.md'), 'persona', 'utf8');

  const legacyRoot = path.join(dataDir, 'trash', 'kernel-plugins');
  const targetRoot = path.join(dataDir, KERNEL_PLUGINS_TRASH_DIRNAME);

  const legacyItemSameDate = `app-skins-${fsStamp(Date.UTC(2026, 11, 26, 1, 0, 0))}`;
  const existingTargetSameDate = `other-plugin-${fsStamp(Date.UTC(2026, 11, 26, 2, 0, 0))}`;
  const legacyItemOldDate = `demo-old-${fsStamp(Date.UTC(2026, 11, 10, 3, 0, 0))}`;
  writePluginMarker(legacyRoot, path.join('2026-12-26', legacyItemSameDate), 'legacy-same');
  writePluginMarker(targetRoot, path.join('2026-12-26', existingTargetSameDate), 'target-same');
  writePluginMarker(legacyRoot, path.join('2026-12-10', legacyItemOldDate), 'legacy-old');

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    const res = migrateLegacyKernelPluginsTrash({ dataDir });
    assert.equal(res.migrated, 2);
    assert.equal(res.skipped, 0);
    assert.equal(res.removedLegacyDir, true);
    assert.equal(fs.existsSync(legacyRoot), false);
    assert.equal(
      fs.readFileSync(path.join(targetRoot, '2026-12-26', legacyItemSameDate, 'plugin.json'), 'utf8'),
      'legacy-same',
    );
    assert.equal(
      fs.readFileSync(path.join(targetRoot, '2026-12-26', existingTargetSameDate, 'plugin.json'), 'utf8'),
      'target-same',
    );
    assert.equal(
      fs.readFileSync(path.join(targetRoot, '2026-12-10', legacyItemOldDate, 'plugin.json'), 'utf8'),
      'legacy-old',
    );

    // Bot trash directory stays intact and listTrash no longer warns on kernel-plugins.
    assert.equal(fs.readFileSync(path.join(botDir, 'SOUL.md'), 'utf8'), 'persona');
    const bots = listTrash({ dataDir });
    assert.deepEqual(bots.map((e) => e.botId), ['bot-alpha']);
    assert.equal(warnings.some((w) => w.includes('kernel-plugins')), false);

    // Idempotent second call.
    const second = migrateLegacyKernelPluginsTrash({ dataDir });
    assert.deepEqual(second, { migrated: 0, skipped: 0, removedLegacyDir: false });
  } finally {
    console.warn = origWarn;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('migrateLegacyKernelPluginsTrash skips conflicts and symlinks without deleting non-empty legacy dir', () => {
  const dataDir = makeTempDir('pi-bot-kplug-trash-conflict-');
  const legacyRoot = path.join(dataDir, 'trash', 'kernel-plugins');
  const targetRoot = path.join(dataDir, KERNEL_PLUGINS_TRASH_DIRNAME);
  const conflictName = `dup-${fsStamp(Date.UTC(2026, 11, 20, 1, 0, 0))}`;
  const externalDir = makeTempDir('pi-bot-kplug-trash-ext-');
  try {
    writePluginMarker(legacyRoot, path.join('2026-12-20', conflictName), 'old');
    writePluginMarker(targetRoot, path.join('2026-12-20', conflictName), 'new');
    fs.symlinkSync(externalDir, path.join(legacyRoot, '2026-12-20', 'sym-link'));

    const res = migrateLegacyKernelPluginsTrash({ dataDir });
    assert.equal(res.migrated, 0);
    assert.equal(res.skipped, 2);
    assert.equal(res.removedLegacyDir, false);
    assert.equal(fs.existsSync(legacyRoot), true);
    assert.equal(
      fs.readFileSync(path.join(targetRoot, '2026-12-20', conflictName, 'plugin.json'), 'utf8'),
      'new',
    );
    assert.equal(
      fs.readFileSync(path.join(legacyRoot, '2026-12-20', conflictName, 'plugin.json'), 'utf8'),
      'old',
    );
    assert.equal(fs.existsSync(externalDir), true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(externalDir, { recursive: true, force: true });
  }
});

test('pruneKernelPluginsTrash removes only items older than 7 days and leaves unrecognized entries untouched', () => {
  const dataDir = makeTempDir('pi-bot-kplug-trash-prune-');
  const trashDir = path.join(dataDir, KERNEL_PLUGINS_TRASH_DIRNAME);
  const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
  try {
    const oldItem = `old-plugin-${fsStamp(Date.UTC(2026, 11, 18, 10, 0, 0))}`;
    const boundaryExpired = `boundary-old-${fsStamp(Date.UTC(2026, 11, 19, 11, 59, 59))}`;
    const boundaryKeep = `boundary-new-${fsStamp(Date.UTC(2026, 11, 19, 12, 0, 1))}`;
    const recentItem = `recent-plugin-${fsStamp(Date.UTC(2026, 11, 25, 8, 0, 0))}`;

    writePluginMarker(trashDir, path.join('2026-12-18', oldItem));
    writePluginMarker(trashDir, path.join('2026-12-19', boundaryExpired));
    writePluginMarker(trashDir, path.join('2026-12-19', boundaryKeep));
    writePluginMarker(trashDir, path.join('2026-12-25', recentItem));
    // Empty expired date dir should be removed.
    fs.mkdirSync(path.join(trashDir, '2026-12-10'), { recursive: true });
    // Unrecognized entries must never be removed.
    writePluginMarker(trashDir, path.join('manual-notes', 'keep-me'));
    writePluginMarker(trashDir, path.join('2026-99-99', oldItem));
    writePluginMarker(trashDir, path.join('2026-12-17', 'no-timestamp-subdir'));

    const res = pruneKernelPluginsTrash({ dataDir, now: () => nowMs });
    assert.deepEqual(res.removed.sort(), [
      `2026-12-18/${oldItem}`,
      `2026-12-19/${boundaryExpired}`,
    ]);
    assert.equal(fs.existsSync(path.join(trashDir, '2026-12-18')), false);
    assert.equal(fs.existsSync(path.join(trashDir, '2026-12-10')), false);
    assert.equal(fs.existsSync(path.join(trashDir, '2026-12-19', boundaryExpired)), false);
    assert.equal(fs.existsSync(path.join(trashDir, '2026-12-19', boundaryKeep)), true);
    assert.equal(fs.existsSync(path.join(trashDir, '2026-12-25', recentItem)), true);
    assert.equal(fs.existsSync(path.join(trashDir, 'manual-notes', 'keep-me')), true);
    assert.equal(fs.existsSync(path.join(trashDir, '2026-99-99', oldItem)), true);
    assert.equal(fs.existsSync(path.join(trashDir, '2026-12-17', 'no-timestamp-subdir')), true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('MaintenanceService prunes expired kernel plugin trash on both success and failure rounds', async () => {
  const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
  const oldItem = `expired-${fsStamp(Date.UTC(2026, 11, 15, 0, 0, 0))}`;
  const recentItem = `recent-${fsStamp(Date.UTC(2026, 11, 24, 0, 0, 0))}`;

  for (const shouldFail of [false, true]) {
    const dataDir = makeTempDir(`pi-bot-maint-kplug-${shouldFail ? 'fail' : 'ok'}-`);
    const trashDir = path.join(dataDir, KERNEL_PLUGINS_TRASH_DIRNAME);
    try {
      fs.mkdirSync(path.join(dataDir, 'bots'), { recursive: true });
      writePluginMarker(trashDir, path.join('2026-12-15', oldItem));
      writePluginMarker(trashDir, path.join('2026-12-24', recentItem));
      const service = new MaintenanceService({
        dataDir,
        now: () => nowMs,
        botIds: () => [],
        backup: async () => {
          if (shouldFail) throw new Error('simulated backup failure');
          return { dir: path.join(dataDir, 'backups', 'daily'), stamp: fsStamp(nowMs), files: [], removed: [], kept: 0 };
        },
      });
      const out = await service.runOnce({ force: true });
      assert.equal(out.ok, !shouldFail);
      assert.deepEqual(out.kernelPluginsTrashRemoved, [`2026-12-15/${oldItem}`]);
      assert.equal(fs.existsSync(path.join(trashDir, '2026-12-15')), false);
      assert.equal(fs.existsSync(path.join(trashDir, '2026-12-24', recentItem)), true);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
});

test('KernelPluginCreatorService with explicit trashDir does not touch PATHS.data legacy trash', async () => {
  const root = makeTempDir('pi-bot-kplug-creator-isolated-');
  const legacyDir = path.join(PATHS.data, 'trash', 'kernel-plugins');
  const existedBefore = fs.existsSync(legacyDir);
  const kernel = new PluginKernel({
    pluginsDir: path.join(root, 'kernel-plugins'),
    builtinPluginsDir: path.join(root, 'builtin'),
    dataDir: path.join(root, 'plugin-data'),
    dbFile: path.join(root, 'kernel-plugins.db'),
    safeMode: true,
  });
  try {
    new KernelPluginCreatorService({
      kernel,
      pluginsDir: path.join(root, 'kernel-plugins'),
      draftsDir: path.join(root, 'drafts'),
      backupsDir: path.join(root, 'backups'),
      trashDir: path.join(root, 'custom-trash'),
    });
    assert.equal(fs.existsSync(legacyDir), existedBefore);
  } finally {
    await kernel.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('kplug.uninstallDesc stays accurate across all 3 locales without false recovery promises', () => {
  const zhHans = zhHansSettings['kplug.uninstallDesc'];
  const zhHant = zhHantSettings['kplug.uninstallDesc'];
  const en = enSettings['kplug.uninstallDesc'];

  for (const [locale, text] of [
    ['zh-Hans', zhHans],
    ['zh-Hant', zhHant],
    ['en', en],
  ] as const) {
    assert.ok(text.includes('{name}') && text.includes('{id}') && text.includes('{version}'), `${locale} placeholders`);
    assert.ok(text.includes('plugin-data'), `${locale} mentions plugin-data retention`);
  }
  assert.ok(zhHans.includes('7 天') && !zhHans.includes('可恢复') && !zhHans.includes('清除其存储的数据'));
  assert.ok(zhHant.includes('7 天') && !zhHant.includes('可恢復') && !zhHant.includes('清除其儲存的資料'));
  assert.ok(en.includes('7 days') && !en.toLowerCase().includes('can be restored') && !en.includes('deletes its stored data'));
});
