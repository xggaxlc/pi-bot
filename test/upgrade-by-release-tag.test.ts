import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import {
  checkUpdate,
  runUpgrade,
  validateUpgradeTarget,
  type RunUpgradeOptions,
} from '../src/cli/update.js';
import { detachedUpgradeCliArgs } from '../src/ops/upgrade/runner.js';
import {
  isStableReleaseTag,
  joinChangelogRange,
  MISSING_CHANGELOG_MESSAGE,
  selectChangelogRange,
  sortStableReleaseTagsNewestFirst,
  splitChangelogSections,
  versionFromChangelogHeading,
} from '../src/ops/changelog-notes.js';
import { createUpgradeHandler, parseUpgradeRequestTarget } from '../src/routes/system-upgrade.js';
import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

const i18n = await importWeb<{ setLocalePreference: (pref: string) => void }>('lib/i18n');

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function changelogFor(...versions: Array<[string, { user?: string[]; upgrade?: string[]; internal?: string[] }]>): string {
  return versions
    .map(([version, sections]) => {
      const user = (sections.user ?? []).map((line) => `- ${line}`).join('\n');
      const upgrade = (sections.upgrade ?? []).map((line) => `- ${line}`).join('\n');
      const internal = (sections.internal ?? []).map((line) => `- ${line}`).join('\n');
      return `## v${version.replace(/^v/, '')} — 2026-01-01\n\n### 更新内容\n\n${user}\n\n### 升级须知\n\n${upgrade}\n\n### 技术细节\n\n${internal}\n`;
    })
    .join('\n');
}

function makeTaggedRepo(root: string): { remoteDir: string; seed: string; clone: string } {
  const remoteDir = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'clone');
  gitIn(root, 'init', '--bare', '--initial-branch=master', remoteDir);
  fs.mkdirSync(seed);
  gitIn(seed, 'init', '--initial-branch=master');
  gitIn(seed, 'config', 'user.name', 'Test');
  gitIn(seed, 'config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(seed, 'package.json'), '{"version":"1.0.0"}');
  fs.writeFileSync(
    path.join(seed, 'CHANGELOG.md'),
    changelogFor(['1.0.0', { user: ['first release'], upgrade: ['stop running work'], internal: ['tag v1.0.0'] }]),
  );
  gitIn(seed, 'add', '.');
  gitIn(seed, 'commit', '-m', 'v1.0.0');
  gitIn(seed, 'tag', 'v1.0.0');
  gitIn(seed, 'remote', 'add', 'origin', remoteDir);
  gitIn(seed, 'push', 'origin', 'master');
  gitIn(seed, 'push', 'origin', 'v1.0.0');
  gitIn(root, 'clone', remoteDir, clone);
  gitIn(clone, 'config', 'user.name', 'Test');
  gitIn(clone, 'config', 'user.email', 'test@example.com');
  return { remoteDir, seed, clone };
}

function publishRelease(
  seed: string,
  version: string,
  files: Record<string, string>,
  sections: { user?: string[]; upgrade?: string[]; internal?: string[] },
): void {
  const current = fs.existsSync(path.join(seed, 'CHANGELOG.md'))
    ? fs.readFileSync(path.join(seed, 'CHANGELOG.md'), 'utf8')
    : '';
  fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ version }));
  fs.writeFileSync(path.join(seed, 'CHANGELOG.md'), `${changelogFor([version, sections])}\n${current}`);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(seed, name), content);
  }
  gitIn(seed, 'add', '.');
  gitIn(seed, 'commit', '-m', `release v${version}`);
  gitIn(seed, 'tag', `v${version}`);
  gitIn(seed, 'push', 'origin', 'master');
  gitIn(seed, 'push', 'origin', `v${version}`);
}

function upgradeOptions(targetDir: string, extra: Partial<RunUpgradeOptions> = {}): RunUpgradeOptions {
  return {
    targetDir,
    dataDir: path.join(targetDir, '..', 'data'),
    skipPreflight: true,
    skipBackup: true,
    skipTypecheck: true,
    skipBuild: true,
    skipRestart: true,
    skipHealthProbe: true,
    writeStatus: false,
    ...extra,
  };
}

// ---------------------------------------------------------------- changelog range

test('isStableReleaseTag: 只认 vMAJOR.MINOR.PATCH，忽略 pre-release 与多余后缀', () => {
  assert.equal(isStableReleaseTag('v1.2.3'), true);
  assert.equal(isStableReleaseTag('v0.38.16'), true);
  assert.equal(isStableReleaseTag('v1.2.3-rc.1'), false);
  assert.equal(isStableReleaseTag('v1.2.3.1'), false);
  assert.equal(isStableReleaseTag('1.2.3'), false);
  assert.equal(isStableReleaseTag('release-1.2.3'), false);
});

test('selectChangelogRange: 左开右闭，按版本升序拼接原文，不拆三段', () => {
  const markdown = changelogFor(
    ['1.2.0', { user: ['feature two'], upgrade: ['breaking two'], internal: ['impl two'] }],
    ['1.1.0', { user: ['feature one'], upgrade: ['note one'], internal: ['impl one'] }],
    ['1.0.0', { user: ['initial'], upgrade: ['first note'], internal: ['impl zero'] }],
  );
  const range = selectChangelogRange(markdown, '1.0.0', '1.2.0');
  assert.deepEqual(
    range.map((entry) => entry.version),
    ['1.1.0', '1.2.0'],
  );
  const joined = joinChangelogRange(markdown, '1.0.0', '1.2.0');
  assert.match(joined, /^## v1\.1\.0 — 2026-01-01/m);
  assert.match(joined, /## v1\.2\.0 — 2026-01-01/);
  assert.ok(joined.includes('feature one'));
  assert.ok(joined.includes('breaking two'));
  assert.ok(joined.includes('impl two'), '内部说明也要原文保留，不能丢掉');
  assert.equal(joined.includes('initial'), false, '当前版本（左开）不应包含在区间里');
  assert.equal(joinChangelogRange(markdown, '1.2.0', '1.2.0'), '');
  assert.equal(joinChangelogRange(markdown, '1.2.0', '9.9.9'), '');
  assert.equal(splitChangelogSections(markdown).length, 3);

  const fullWidth = '## v1.2.0（2026-11-20）\n\n- kept intact\n';
  assert.equal(versionFromChangelogHeading('## v1.2.0（2026-11-20）'), '1.2.0');
  assert.equal(versionFromChangelogHeading('## v0.38.15 — 2026-11-27'), '0.38.15');
  const selected = joinChangelogRange(`## v1.0.0\n\nold\n\n${fullWidth}`, '1.0.0', '1.2.0');
  assert.ok(selected.includes('## v1.2.0（2026-11-20）'));
  assert.ok(selected.includes('- kept intact'));
});

test('sortStableReleaseTagsNewestFirst: 按数值比较，v0.38.100 新于 v0.38.10 与 v0.38.9', () => {
  assert.deepEqual(sortStableReleaseTagsNewestFirst(['v0.38.9', 'v0.38.10', 'v0.38.100']), [
    'v0.38.100',
    'v0.38.10',
    'v0.38.9',
  ]);
  assert.deepEqual(sortStableReleaseTagsNewestFirst(['v0.38.10', 'v1.0.0', 'v0.99.0']), [
    'v1.0.0',
    'v0.99.0',
    'v0.38.10',
  ]);
});

test('validateUpgradeTarget: 只放行 latest / master / 稳定 tag', () => {
  assert.equal(validateUpgradeTarget('latest'), undefined);
  assert.equal(validateUpgradeTarget('master'), undefined);
  assert.equal(validateUpgradeTarget('v0.38.16'), undefined);
  assert.match(validateUpgradeTarget('HEAD') ?? '', /不合法/);
  assert.match(validateUpgradeTarget('v0.38.16-rc.1') ?? '', /不合法/);
  assert.match(validateUpgradeTarget('../evil') ?? '', /不合法/);
  assert.match(validateUpgradeTarget('origin/master') ?? '', /不合法/);
});

// ---------------------------------------------------------------- checkUpdate / runUpgrade

test('checkUpdate: 有更新的稳定 tag 时 hasUpdate=true，changelog 来自 CHANGELOG 而不是 git log', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-tag-newer-'));
  try {
    const { seed, clone } = makeTaggedRepo(root);
    publishRelease(
      seed,
      '1.1.0',
      { 'feature.txt': 'new' },
      { user: ['awesome feature'], upgrade: ['read this first'], internal: ['#999'] },
    );
    const check = await checkUpdate({ targetDir: clone });
    assert.equal(check.hasUpdate, true);
    assert.equal(check.channel, 'stable');
    assert.equal(check.targetRef, 'v1.1.0');
    assert.equal(check.latestVersion, '1.1.0');
    assert.equal(check.aheadOfLatestRelease, false);
    assert.ok(check.commitsBehind > 0);
    assert.ok(check.changelogText?.includes('## v1.1.0 — 2026-01-01'));
    assert.ok(check.changelogText?.includes('awesome feature'));
    assert.ok(check.changelogText?.includes('read this first'));
    assert.ok(check.changelogText?.includes('#999'), '原文应保留内部说明，不再折叠或丢掉');
    assert.ok(check.changelog.some((line) => line.includes('awesome feature')));
    assert.equal(check.changelog.some((line) => line.includes('release v1.1.0')), false, '不能再用原始 git log 当主 changelog');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkUpdate: 已在最新 tag 上时没有更新；HEAD 超前最新 tag 时也不回退', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-tag-ahead-'));
  try {
    const { seed, clone } = makeTaggedRepo(root);
    const onTag = await checkUpdate({ targetDir: clone });
    assert.equal(onTag.hasUpdate, false);
    assert.equal(onTag.aheadOfLatestRelease, false);
    assert.equal(onTag.latestVersion, '1.0.0');
    assert.equal(onTag.targetRef, 'v1.0.0');
    assert.equal(onTag.error, undefined);

    fs.writeFileSync(path.join(seed, 'local-work.txt'), 'unpublished');
    gitIn(seed, 'add', '.');
    gitIn(seed, 'commit', '-m', 'unreleased work');
    gitIn(seed, 'push', 'origin', 'master');
    gitIn(clone, 'pull', '--ff-only', 'origin', 'master');

    const ahead = await checkUpdate({ targetDir: clone });
    assert.equal(ahead.hasUpdate, false, '同一版本号、master 多几个提交不能当成发现新版本');
    assert.equal(ahead.aheadOfLatestRelease, true);
    assert.equal(ahead.latestVersion, '1.0.0');
    assert.equal(ahead.unpublishedMaster?.available, false, 'HEAD 已在 master 尖时不要提供无意义的升级');
    assert.equal(ahead.error, undefined);

    const before = gitIn(clone, 'rev-parse', 'HEAD');
    const res = await runUpgrade(upgradeOptions(clone));
    assert.equal(res.ok, true, res.message);
    assert.equal(gitIn(clone, 'rev-parse', 'HEAD'), before, '已超前最新 tag 时快进是空操作，不能回退');
    assert.match(res.steps.find((step) => step.step === 'pull')?.message ?? '', /未回退/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkUpdate: 不能快进到新 tag 时拒绝；没有稳定 tag 时说明缺失', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-tag-diverge-'));
  try {
    const { seed, clone } = makeTaggedRepo(root);
    fs.writeFileSync(path.join(clone, 'local.txt'), 'custom');
    gitIn(clone, 'add', '.');
    gitIn(clone, 'commit', '-m', 'local only');
    publishRelease(seed, '1.1.0', { 'upstream.txt': 'yes' }, { user: ['upstream feature'] });

    const check = await checkUpdate({ targetDir: clone });
    assert.equal(check.hasUpdate, false);
    assert.match(check.error ?? '', /无法安全快进.*v1\.1\.0/);
    const before = gitIn(clone, 'rev-parse', 'HEAD');
    const rejected = await runUpgrade(upgradeOptions(clone));
    assert.equal(rejected.ok, false);
    assert.match(rejected.message, /无法安全快进/);
    assert.equal(gitIn(clone, 'rev-parse', 'HEAD'), before);

    const untaggedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-no-tag-'));
    try {
      const remote = path.join(untaggedRoot, 'remote.git');
      const seed = path.join(untaggedRoot, 'seed');
      const untagged = path.join(untaggedRoot, 'clone');
      gitIn(untaggedRoot, 'init', '--bare', '--initial-branch=master', remote);
      fs.mkdirSync(seed);
      gitIn(seed, 'init', '--initial-branch=master');
      gitIn(seed, 'config', 'user.name', 'Test');
      gitIn(seed, 'config', 'user.email', 'test@example.com');
      fs.writeFileSync(path.join(seed, 'package.json'), '{"version":"1.0.0"}');
      gitIn(seed, 'add', '.');
      gitIn(seed, 'commit', '-m', 'base');
      gitIn(seed, 'remote', 'add', 'origin', remote);
      gitIn(seed, 'push', 'origin', 'master');
      gitIn(untaggedRoot, 'clone', remote, untagged);
      const missing = await checkUpdate({ targetDir: untagged });
      assert.equal(missing.hasUpdate, false);
      assert.match(missing.error ?? '', /未找到稳定发版 tag/);
    } finally {
      fs.rmSync(untaggedRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkUpdate: 忽略 pre-release tag；稳定通道不把未发版 master 当成新版本', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-tag-prerelease-'));
  try {
    const { seed, clone } = makeTaggedRepo(root);
    fs.writeFileSync(path.join(seed, 'rc.txt'), 'rc only');
    gitIn(seed, 'add', '.');
    gitIn(seed, 'commit', '-m', 'rc');
    gitIn(seed, 'tag', 'v1.1.0-rc.1');
    gitIn(seed, 'push', 'origin', 'master');
    gitIn(seed, 'push', 'origin', 'v1.1.0-rc.1');

    const check = await checkUpdate({ targetDir: clone });
    assert.equal(check.hasUpdate, false, 'pre-release tag 不能当成稳定更新');
    assert.equal(check.latestTag, 'v1.0.0');
    assert.equal(check.unpublishedMaster?.available, true);
    assert.ok((check.unpublishedMaster?.commitsBehind ?? 0) > 0);
    assert.equal(check.unpublishedMaster?.version, '1.0.0');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runUpgrade: 默认 pull 目标是最新稳定 tag，不是分支尖；--target master 才跟未发布提交', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-tag-pull-'));
  try {
    const { seed, clone } = makeTaggedRepo(root);
    publishRelease(
      seed,
      '1.1.0',
      { 'released.txt': 'in tag' },
      { user: ['released change'], upgrade: ['please confirm'] },
    );
    fs.writeFileSync(path.join(seed, 'unpublished.txt'), 'master only');
    gitIn(seed, 'add', '.');
    gitIn(seed, 'commit', '-m', 'unreleased');
    gitIn(seed, 'push', 'origin', 'master');

    const res = await runUpgrade(upgradeOptions(clone));
    assert.equal(res.ok, true, res.message);
    assert.equal(fs.readFileSync(path.join(clone, 'released.txt'), 'utf8'), 'in tag');
    assert.equal(fs.existsSync(path.join(clone, 'unpublished.txt')), false);
    assert.match(res.steps.find((step) => step.step === 'pull')?.message ?? '', /v1\.1\.0/);

    const master = await runUpgrade(upgradeOptions(clone, { target: 'master' }));
    assert.equal(master.ok, true, master.message);
    assert.equal(fs.readFileSync(path.join(clone, 'unpublished.txt'), 'utf8'), 'master only');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkUpdate --target master / 指定 tag：高级路径与钉死 tag 都要校验', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-tag-target-'));
  try {
    const { seed, clone } = makeTaggedRepo(root);
    publishRelease(seed, '1.1.0', { 'a.txt': 'a' }, { user: ['second'] });
    const pinned = await checkUpdate({ targetDir: clone, target: 'v1.1.0' });
    assert.equal(pinned.hasUpdate, true);
    assert.equal(pinned.targetRef, 'v1.1.0');
    const missing = await checkUpdate({ targetDir: clone, target: 'v9.9.9' });
    assert.equal(missing.hasUpdate, false);
    assert.match(missing.error ?? '', /不存在稳定发版 tag v9\.9\.9/);
    const master = await checkUpdate({ targetDir: clone, target: 'master' });
    assert.equal(master.hasUpdate, true);
    assert.equal(master.channel, 'branch');
    assert.equal(master.targetRef, 'origin/master');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});



test('checkUpdate: tag 有但 CHANGELOG 没写这一版时标明没有更新说明，不猜测', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-tag-no-notes-'));
  try {
    const { seed, clone } = makeTaggedRepo(root);
    fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ version: '1.1.0' }));
    fs.writeFileSync(path.join(seed, 'only.txt'), 'no section');
    // Keep the old v1.0.0 changelog only; do not add a v1.1.0 section.
    gitIn(seed, 'add', '.');
    gitIn(seed, 'commit', '-m', 'release v1.1.0 without notes');
    gitIn(seed, 'tag', 'v1.1.0');
    gitIn(seed, 'push', 'origin', 'master');
    gitIn(seed, 'push', 'origin', 'v1.1.0');
    const check = await checkUpdate({ targetDir: clone });
    assert.equal(check.hasUpdate, true);
    assert.equal(check.targetRef, 'v1.1.0');
    assert.equal(check.changelogText || '', '');
    assert.deepEqual(check.changelog, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkUpdate: 本地残留、远端不存在的 tag 不能冒充最新发版', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-tag-stale-local-'));
  try {
    const { seed, clone } = makeTaggedRepo(root);
    publishRelease(seed, '1.1.0', { 'newer.txt': 'yes' }, { user: ['real update'] });
    // Hand-made local-only tag that must not win over the real remote latest.
    gitIn(clone, 'tag', 'v9.9.9');
    const check = await checkUpdate({ targetDir: clone });
    assert.equal(check.hasUpdate, true, '远端真实的 v1.1.0 必须仍被发现');
    assert.equal(check.targetRef, 'v1.1.0');
    assert.equal(check.latestTag, 'v1.1.0');
    assert.notEqual(check.targetRef, 'v9.9.9');
    assert.equal(check.error, undefined);
    assert.ok(gitIn(clone, 'tag', '-l', 'v9.9.9'), '本机残留 tag 应仍在，不能用 --prune-tags 删掉');

    const staleOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-tag-stale-only-'));
    try {
      const { clone: onLatest } = makeTaggedRepo(staleOnly);
      gitIn(onLatest, 'tag', 'v9.9.9');
      const noUpdate = await checkUpdate({ targetDir: onLatest });
      assert.equal(noUpdate.hasUpdate, false);
      assert.equal(noUpdate.targetRef, 'v1.0.0', '只能采用远端仍存在的最新稳定 tag');
      assert.notEqual(noUpdate.latestTag, 'v9.9.9');
      assert.equal(noUpdate.error, undefined);
    } finally {
      fs.rmSync(staleOnly, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkUpdate: 远端 tag 按数值排序，v0.38.100 新于 v0.38.10', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-tag-semver-sort-'));
  try {
    const remoteDir = path.join(root, 'remote.git');
    const seed = path.join(root, 'seed');
    const clone = path.join(root, 'clone');
    gitIn(root, 'init', '--bare', '--initial-branch=master', remoteDir);
    fs.mkdirSync(seed);
    gitIn(seed, 'init', '--initial-branch=master');
    gitIn(seed, 'config', 'user.name', 'Test');
    gitIn(seed, 'config', 'user.email', 'test@example.com');
    fs.writeFileSync(path.join(seed, 'package.json'), '{"version":"0.38.9"}');
    fs.writeFileSync(
      path.join(seed, 'CHANGELOG.md'),
      changelogFor(['0.38.9', { user: ['nine'] }]),
    );
    gitIn(seed, 'add', '.');
    gitIn(seed, 'commit', '-m', 'v0.38.9');
    gitIn(seed, 'tag', 'v0.38.9');
    gitIn(seed, 'remote', 'add', 'origin', remoteDir);
    gitIn(seed, 'push', 'origin', 'master');
    gitIn(seed, 'push', 'origin', 'v0.38.9');
    gitIn(root, 'clone', remoteDir, clone);
    gitIn(clone, 'config', 'user.name', 'Test');
    gitIn(clone, 'config', 'user.email', 'test@example.com');
    publishRelease(seed, '0.38.10', { 'b.txt': 'b' }, { user: ['ten'] });
    publishRelease(seed, '0.38.100', { 'c.txt': 'c' }, { user: ['one hundred'] });
    const check = await checkUpdate({ targetDir: clone });
    assert.equal(check.hasUpdate, true);
    assert.equal(check.targetRef, 'v0.38.100');
    assert.equal(check.latestTag, 'v0.38.100');
    assert.ok(check.changelogText?.includes('one hundred'));
    assert.ok(check.changelogText?.includes('ten'));
    assert.equal(check.changelogText?.includes('nine'), false, '当前版本 0.38.9 是左开起点，不应出现');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- detach args / HTTP

test('detachedUpgradeCliArgs: 默认钉 --target latest，不暗中改写成 --branch master，也不再依赖 --yes', () => {
  assert.deepEqual(detachedUpgradeCliArgs({ target: 'latest' }), ['--target', 'latest']);
  assert.deepEqual(detachedUpgradeCliArgs({ target: 'master' }), ['--target', 'master']);
  assert.deepEqual(detachedUpgradeCliArgs({ target: 'v0.38.16' }), ['--target', 'v0.38.16']);
  assert.deepEqual(detachedUpgradeCliArgs({ remote: 'origin', branch: 'release/1' }), [
    '--remote',
    'origin',
    '--branch',
    'release/1',
  ]);
});

test('POST /api/system/upgrade: 默认 latest，校验 target，非法值 400', async () => {
  const seen: unknown[] = [];
  const app = new Hono();
  app.post(
    '/api/system/upgrade',
    createUpgradeHandler(async (options) => {
      seen.push({ target: options.target, detach: options.detach });
      return { ok: true, message: 'mock', steps: [], startedAt: 0, finished: true };
    }),
  );

  const defaultRes = await app.request('/api/system/upgrade', { method: 'POST' });
  assert.equal(defaultRes.status, 200);
  const masterRes = await app.request('/api/system/upgrade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'master' }),
  });
  assert.equal(masterRes.status, 200);
  const tagRes = await app.request('/api/system/upgrade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'v0.38.16' }),
  });
  assert.equal(tagRes.status, 200);
  const bad = await app.request('/api/system/upgrade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'HEAD' }),
  });
  assert.equal(bad.status, 400);
  const badBody = (await bad.json()) as { ok: boolean; message: string };
  assert.equal(badBody.ok, false);
  assert.match(badBody.message, /不合法/);
  assert.deepEqual(seen, [
    { target: undefined, detach: true },
    { target: 'master', detach: true },
    { target: 'v0.38.16', detach: true },
  ]);
});

test('parseUpgradeRequestTarget: 空正文是 latest，拒绝任意 checkout', async () => {
  const empty = await parseUpgradeRequestTarget({ req: { text: async () => '' } } as never);
  assert.deepEqual(empty, {});
  const latest = await parseUpgradeRequestTarget({ req: { text: async () => '{"target":"latest"}' } } as never);
  assert.deepEqual(latest, { target: 'latest' });
  const evil = await parseUpgradeRequestTarget({ req: { text: async () => '{"target":"refs/heads/master"}' } } as never);
  assert.ok('error' in evil);
});

// ---------------------------------------------------------------- 前端展示与确认流

test('ChangelogDialog / VersionStatusCard: 更新说明渲染成 Markdown 标题与列表，超前发版时说清未发布提交', async () => {
  installSsrDialogPortal();
  const { ChangelogDialog } = await importWeb<{ ChangelogDialog: React.FC<any> }>('features/settings/about/ChangelogDialog');
  const openProps = { open: true, onOpenChange: () => {} };
  const { VersionStatusCard } = await importWeb<{ VersionStatusCard: React.FC<any> }>(
    'features/settings/about/VersionStatusCard',
  );
  const raw = '## v1.1.0 — 2026-01-01\n\n### 更新内容\n\n- **awesome** feature\n\n### 升级须知\n\n- read this first\n\n### 技术细节\n\n- should stay visible\n';
  const changelogHtml = await renderUi(h(ChangelogDialog, { ...openProps, changelogText: raw, hasUpdate: true }));
  // 真标题：版本行是 h2，三段小标题是 h3（InlineMarkdown 会把标题降成行内加粗，满足不了这里）。
  assert.match(changelogHtml, /<h2>v1\.1\.0 — 2026-01-01<\/h2>/);
  assert.match(changelogHtml, /<h3>更新内容<\/h3>/);
  assert.match(changelogHtml, /<h3>升级须知<\/h3>/);
  assert.match(changelogHtml, /<h3>技术细节<\/h3>/);
  // 条目渲染成列表项，粗体真的生效。
  assert.match(changelogHtml, /<li><strong>awesome<\/strong> feature<\/li>/);
  assert.match(changelogHtml, /<li>read this first<\/li>/);
  assert.match(changelogHtml, /<li>should stay visible<\/li>/, '内部说明要原文可见，不能折叠丢掉');
  // 不能再把 Markdown 标记当纯文本漏出来。
  assert.equal(changelogHtml.includes('## '), false, '标题不该以字面量 ## 出现在页面里');
  assert.equal(changelogHtml.includes('### '), false, '小标题不该以字面量 ### 出现在页面里');
  assert.equal(changelogHtml.includes('**'), false, '粗体标记不该当纯文本漏出来');
  assert.ok(changelogHtml.includes('data-testid="changelog-text"'), '滚动容器仍是 changelog-text 锚点');

  // 更新说明是外部文本：脚本与 javascript: 链接必须被清掉（不开 raw HTML，走默认 urlTransform）。
  const unsafeHtml = await renderUi(
    h(ChangelogDialog, {
      ...openProps,
      changelogText: '## v2.0.0\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1))\n',
      hasUpdate: true,
    }),
  );
  assert.equal(unsafeHtml.includes('<script>'), false, '更新说明不得输出原生 <script> 标签');
  assert.equal(unsafeHtml.includes('javascript:alert'), false, '更新说明不得保留 javascript: 链接');

  const emptyHtml = await renderUi(h(ChangelogDialog, { ...openProps, hasUpdate: true }));
  assert.ok(emptyHtml.includes(MISSING_CHANGELOG_MESSAGE), '空内容仍显示「该版本没有更新说明」');
  assert.equal(emptyHtml.includes('data-testid="changelog-text"'), false, '空内容不渲染空 markdown');

  const aheadResult = {
    currentVersion: '1.0.0',
    currentCommit: 'abc1234',
    latestVersion: '1.0.0',
    latestCommit: 'def5678',
    hasUpdate: false,
    commitsBehind: 0,
    changelog: [],
    aheadOfLatestRelease: true,
    channel: 'stable' as const,
    targetRef: 'v1.0.0',
    notice: '服务端 notice 不应直出',
  };
  i18n.setLocalePreference('zh-Hans');
  const aheadHtml = await renderUi(
    h(VersionStatusCard, {
      statusKind: 'up-to-date',
      updateResult: aheadResult,
      checkingUpdate: false,
      upgrading: false,
      onCheckUpdate: () => {},
      onStartUpgrade: () => {},
    }),
  );
  assert.ok(aheadHtml.includes('已是最新发版 v1.0.0（当前还含未发布提交）'));
  assert.equal(aheadHtml.includes('服务端 notice 不应直出'), false, '网页不再原样打印服务端 notice');
  assert.equal(aheadHtml.includes('立即更新'), false);

  i18n.setLocalePreference('en');
  const aheadHtmlEn = await renderUi(
    h(VersionStatusCard, {
      statusKind: 'up-to-date',
      updateResult: aheadResult,
      checkingUpdate: false,
      upgrading: false,
      onCheckUpdate: () => {},
      onStartUpgrade: () => {},
    }),
  );
  assert.ok(aheadHtmlEn.includes('Latest release v1.0.0 (includes unreleased commits)'));
  assert.equal(aheadHtmlEn.includes('已是最新发版'), false);
  assert.equal(aheadHtmlEn.includes('服务端 notice 不应直出'), false);
  i18n.setLocalePreference('zh-Hans');
});

test('AboutTab: 点一次立即更新就发 POST；高级选项单独放，且不与正式按钮并排', () => {
  const about = readWebSource('features/settings/AboutTab.tsx');
  assert.match(about, /onStartUpgrade=\{\(\) => void handleStartUpgrade\('latest'\)\}/);
  assert.doesNotMatch(about, /UpgradeConfirmDialog|setConfirmTarget|confirm-upgrade/);
  assert.match(about, /triggerUpgrade\(target === 'latest' \? \{\} : \{ target \}\)/);
  assert.match(about, /ChangelogDialog/);
  assert.match(about, /t\('settings\.about\.upgradeMaster'\)/);
  assert.match(about, /data-testid="upgrade-to-master"/);
  assert.match(about, /t\('settings\.about\.masterNote1'\)/);
  // 「检查更新」按钮在窄宽度下不能被左侧说明挤到折行（「检查更」/「新」）：按钮不许收缩、不许折行；
  // 区块头 flex-wrap + 标题区 basis-52：放不下时按钮组整行落到标题下面，标题不被压扁。
  const checkBtnStart = about.indexOf('onClick={() => void handleCheckUpdate()}');
  assert.ok(checkBtnStart > 0, '找不到「检查更新」按钮');
  const checkBtn = about.slice(checkBtnStart, about.indexOf('</button>', checkBtnStart));
  assert.match(checkBtn, /whitespace-nowrap/, '「检查更新」/「检查中...」必须单行');
  assert.match(checkBtn, /\bshrink-0\b/, '按钮不能是会被左侧说明挤窄的弹性项');
  const versionHeader = about.slice(
    about.indexOf('pb-3 border-b border-[var(--border-subtle)]'),
    checkBtnStart,
  );
  assert.match(versionHeader, /flex-wrap/, '区块头要能换行：按钮组放不下时整行落到标题下面');
  assert.match(versionHeader, /min-w-0 grow basis-52/, '左侧标题区先占一截、过窄时整组换行，不去挤按钮');

  const officialBtn = about.indexOf("handleStartUpgrade('latest')");
  const advanced = about.indexOf('upgrade-to-master');
  assert.ok(officialBtn >= 0 && advanced > officialBtn, '高级选项必须在正式更新按钮之后单独出现');
  const versionCard = about.slice(about.indexOf('<VersionStatusCard'), about.indexOf('</VersionStatusCard>') + 20);
  assert.doesNotMatch(versionCard, /更新到 master/);
});

// ---------------------------------------------------------------- #542 遗留：区间起点与分支通道结论

test('checkUpdate: 区间起点取 HEAD 的最近发版 tag，工作树里改过的版本号不能当起点', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-start-tag-'));
  try {
    const { seed, clone } = makeTaggedRepo(root);
    publishRelease(
      seed,
      '1.1.0',
      { 'feature.txt': 'new' },
      { user: ['awesome feature'], upgrade: ['read this first'] },
    );
    // 带定制提交的部署：工作树 package.json 被改成下一版号（未提交），HEAD 其实还在 v1.0.0 上。
    fs.writeFileSync(path.join(clone, 'package.json'), JSON.stringify({ version: '1.1.0' }));

    const check = await checkUpdate({ targetDir: clone });
    assert.equal(check.currentVersion, '1.0.0', '当前版本必须取 HEAD 的最近发版 tag，不是工作树 package.json');
    assert.equal(check.targetRef, 'v1.1.0');
    assert.equal(check.hasUpdate, true);
    assert.ok(
      check.changelogText?.includes('## v1.1.0 — 2026-01-01'),
      '起点用错会把整段须知过滤掉，只剩「该版本没有更新说明」',
    );
    assert.ok(check.changelogText?.includes('read this first'));
    assert.equal(check.changelogText?.includes('stop running work'), false, 'v1.0.0 已经包含，不该出现在区间里');

  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runUpgrade: 升级须知同样从 HEAD 的最近发版 tag 起算，工作树版本号不参与', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-start-tag-pull-'));
  try {
    const { seed, clone } = makeTaggedRepo(root);
    publishRelease(seed, '1.1.0', { 'one.txt': 'one' }, { user: ['feature 1.1'], upgrade: ['note 1.1'] });
    // 上游在 v1.1.0 之后、发版之前把 package.json 提前 bump 成 1.2.0（未发版提交）。
    fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ version: '1.2.0' }));
    gitIn(seed, 'add', '.'); gitIn(seed, 'commit', '-m', 'bump to 1.2.0');
    gitIn(seed, 'push', 'origin', 'master');
    gitIn(clone, 'pull', '--ff-only', 'origin', 'master');
    assert.equal(JSON.parse(fs.readFileSync(path.join(clone, 'package.json'), 'utf8')).version, '1.2.0');
    // 再过一会儿 1.2.0 才真正发版（tag），部署此刻在 bump 提交上，最近的 tag 仍是 v1.1.0。
    publishRelease(seed, '1.2.0', { 'two.txt': 'two' }, { user: ['feature 1.2'], upgrade: ['note 1.2'] });

    let shown = '';
    const res = await runUpgrade(
      upgradeOptions(clone, {
        onChangelog: (text) => {
          shown = text;
        },
      }),
    );
    assert.equal(res.ok, true, res.message);
    assert.ok(shown.includes('## v1.2.0 — 2026-01-01'), '工作树版本 1.2.0 当起点会把这一整段须知过滤掉');
    assert.ok(shown.includes('note 1.2'));
    assert.equal(shown.includes('note 1.1'), false, 'v1.1.0 已经包含，不该出现在区间里');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkUpdate/runUpgrade: HEAD 超前分支尖时两边结论一致（无更新、不报错）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-branch-ahead-'));
  try {
    const { clone } = makeTaggedRepo(root);
    // 部署带着本地定制提交，远端分支尖没动：ff-only 无事可做。
    fs.writeFileSync(path.join(clone, 'custom.txt'), 'local customization');
    gitIn(clone, 'add', '.');
    gitIn(clone, 'commit', '-m', 'local customization');

    const check = await checkUpdate({ targetDir: clone, branch: 'master' });
    assert.equal(check.channel, 'branch');
    assert.equal(check.hasUpdate, false);
    assert.equal(check.error, undefined, 'HEAD 超前分支尖不是错误：runUpgrade 在同一输入上返回成功');
    assert.equal(check.aheadOfTarget, true);
    assert.equal(check.notice, '已是最新 origin/master（当前还含未发布提交）');
    assert.equal(check.notice?.includes('发版'), false, '分支不是发版，措辞里不能出现「发版」');

    const before = gitIn(clone, 'rev-parse', 'HEAD');
    const res = await runUpgrade(upgradeOptions(clone, { branch: 'master' }));
    assert.equal(res.ok, true, res.message);
    assert.equal(gitIn(clone, 'rev-parse', 'HEAD'), before, '不能回退到分支尖');
    const pull = res.steps.find((step) => step.step === 'pull')?.message ?? '';
    assert.equal(res.ok, !check.error, '同一输入不能一边报错一边说成功');
    assert.equal(pull, '已是最新 origin/master（当前还含未发布提交），未回退');
    assert.equal(pull.includes('发版'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('checkUpdate/runUpgrade: 真分叉（两边各有独有提交）仍然报「无法安全快进」', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-branch-diverge-'));
  try {
    const { seed, clone } = makeTaggedRepo(root);
    fs.writeFileSync(path.join(clone, 'local.txt'), 'local only');
    gitIn(clone, 'add', '.'); gitIn(clone, 'commit', '-m', 'local only');
    fs.writeFileSync(path.join(seed, 'upstream.txt'), 'upstream');
    gitIn(seed, 'add', '.'); gitIn(seed, 'commit', '-m', 'upstream only');
    gitIn(seed, 'push', 'origin', 'master');

    const check = await checkUpdate({ targetDir: clone, branch: 'master' });
    assert.equal(check.hasUpdate, false);
    assert.match(check.error ?? '', /无法安全快进.*origin\/master/);
    assert.equal(check.notice, undefined);
    const res = await runUpgrade(upgradeOptions(clone, { branch: 'master' }));
    assert.equal(res.ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('splitChangelogSections: 围栏里的 `## ` 不是标题，围栏后面的正文不能丢', () => {
  const markdown = [
    '## v1.2.0 — 2026-01-01',
    '',
    '### 升级须知',
    '',
    '- 示例：',
    '',
    '```md',
    '## 这不是段落标题',
    '### 也不是小标题',
    '```',
    '',
    '- 这一段在围栏后面，必须保留',
    '',
    '## v1.1.0 — 2025-12-01',
    '',
    '- older note',
  ].join('\n');
  const sections = splitChangelogSections(markdown);
  assert.deepEqual(sections.map((section) => section.version), ['1.2.0', '1.1.0'], '围栏里的 ## 不能切出新段');
  assert.ok(sections[0]!.raw.includes('## 这不是段落标题'), '围栏里的行是正文，要原文保留');
  assert.ok(sections[0]!.raw.includes('这一段在围栏后面，必须保留'), '切错段会把围栏后面的正文整段丢掉');
  assert.ok(joinChangelogRange(markdown, '1.0.0', '1.2.0').includes('older note'), '围栏后的正文还在同一段里');
});

test('VersionStatusCard: 分支通道无更新时按结构化字段取词，不直出服务端 notice', async () => {
  const { VersionStatusCard } = await importWeb<{ VersionStatusCard: React.FC<any> }>(
    'features/settings/about/VersionStatusCard',
  );
  const branchResult = {
    currentVersion: '1.0.0',
    currentCommit: 'abc1234',
    latestVersion: '1.0.0',
    latestCommit: 'def5678',
    hasUpdate: false,
    commitsBehind: 0,
    changelog: [],
    channel: 'branch' as const,
    targetRef: 'origin/master',
    aheadOfTarget: true,
    notice: '服务端 notice 不应直出',
  };
  i18n.setLocalePreference('zh-Hans');
  const html = await renderUi(
    h(VersionStatusCard, {
      statusKind: 'up-to-date',
      updateResult: branchResult,
      checkingUpdate: false,
      upgrading: false,
      onCheckUpdate: () => {},
      onStartUpgrade: () => {},
    }),
  );
  assert.ok(html.includes('已是最新 origin/master（当前还含未发布提交）'));
  assert.equal(html.includes('服务端 notice 不应直出'), false, '网页不再原样打印服务端 notice');
  assert.equal(html.includes('发版'), false, '分支通道的卡片里不能出现「发版」');
  assert.equal(html.includes('立即更新'), false);

  i18n.setLocalePreference('en');
  const htmlEn = await renderUi(
    h(VersionStatusCard, {
      statusKind: 'up-to-date',
      updateResult: branchResult,
      checkingUpdate: false,
      upgrading: false,
      onCheckUpdate: () => {},
      onStartUpgrade: () => {},
    }),
  );
  assert.ok(htmlEn.includes('Latest origin/master (includes unreleased commits)'));
  assert.equal(htmlEn.includes('已是最新'), false);
  assert.equal(htmlEn.includes('服务端 notice 不应直出'), false);
  i18n.setLocalePreference('zh-Hans');
});

test('SystemVersionGrid: 运行时间按 uptime 秒数与当前语言重算，不用服务端中文 uptimeFormatted', async () => {
  const { SystemVersionGrid } = await importWeb<{ SystemVersionGrid: React.FC<any> }>(
    'features/settings/about/SystemVersionGrid',
  );
  const versionInfo = {
    version: '1.0.0',
    commit: 'abc1234',
    nodeVersion: 'v24.0.0',
    uptime: 415,
    uptimeFormatted: '服务端中文旧值',
    dataDir: '/tmp/pi-bot',
    platform: 'darwin',
    arch: 'arm64',
    pid: 1234,
    port: 3210,
  };
  const renderGrid = () =>
    renderUi(h(SystemVersionGrid, { versionInfo, copiedKey: null, onCopy: () => {} }));

  i18n.setLocalePreference('zh-Hans');
  const htmlZh = await renderGrid();
  assert.ok(htmlZh.includes('6 分钟 55 秒'));
  assert.equal(htmlZh.includes('服务端中文旧值'), false, '网页不再显示服务端拼好的中文运行时间');

  i18n.setLocalePreference('en');
  const htmlEn = await renderGrid();
  assert.ok(htmlEn.includes('6m 55s'));
  assert.equal(htmlEn.includes('分钟'), false);
  assert.equal(htmlEn.includes('服务端中文旧值'), false);
  i18n.setLocalePreference('zh-Hans');
});

test('AboutTab: 升级进度在更新说明弹窗之前，长须知不能把进度条挤出视口', () => {
  const about = readWebSource('features/settings/AboutTab.tsx');
  const progress = about.indexOf('data-testid="upgrade-progress"');
  const changelog = about.indexOf('<ChangelogDialog');
  assert.ok(progress >= 0, '必须有升级进度块');
  assert.ok(changelog > progress, '进度条要排在更新说明弹窗之前（390 宽度下长内容不能顶掉它）');
});
