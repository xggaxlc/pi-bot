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
import { detachedUpgradeCliArgs } from '../src/cli/update-runner.js';
import {
  isStableReleaseTag,
  parseChangelog,
  readUpgradeNotesFromText,
  readUpgradeNotesRange,
} from '../src/cli/changelog-notes.js';
import { createUpgradeHandler, parseUpgradeRequestTarget } from '../src/routes/system-upgrade.js';
import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function changelogFor(...versions: Array<[string, { user?: string[]; upgrade?: string[]; internal?: string[] }]>): string {
  return versions
    .map(([version, sections]) => {
      const user = (sections.user ?? []).map((line) => `- ${line}`).join('\n');
      const upgrade = (sections.upgrade ?? []).map((line) => `- ${line}`).join('\n');
      const internal = (sections.internal ?? []).map((line) => `- ${line}`).join('\n');
      return `## v${version.replace(/^v/, '')} — 2026-01-01\n\n### 用户可见\n\n${user}\n\n### 升级须知\n\n${upgrade}\n\n### 内部\n\n${internal}\n`;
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

test('readUpgradeNotesRange: 左开右闭，按版本升序返回用户可见 / 升级须知', () => {
  const markdown = changelogFor(
    ['1.2.0', { user: ['feature two'], upgrade: ['breaking two'], internal: ['impl two'] }],
    ['1.1.0', { user: ['feature one'], upgrade: ['note one'], internal: ['impl one'] }],
    ['1.0.0', { user: ['initial'], upgrade: ['first note'], internal: ['impl zero'] }],
  );
  const range = readUpgradeNotesRange(markdown, '1.0.0', '1.2.0');
  assert.deepEqual(
    range.map((entry) => ({ version: entry.version, user: entry.user, upgrade: entry.upgrade })),
    [
      { version: '1.1.0', user: ['feature one'], upgrade: ['note one'] },
      { version: '1.2.0', user: ['feature two'], upgrade: ['breaking two'] },
    ],
  );
  assert.deepEqual(readUpgradeNotesRange(markdown, '1.2.0', '1.2.0'), []);
  assert.equal(readUpgradeNotesFromText(markdown, '9.9.9').found, false);
  assert.equal(parseChangelog(markdown).length, 3);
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
    assert.ok(check.releaseNotes?.some((entry) => entry.version === '1.1.0' && entry.user.includes('awesome feature')));
    assert.ok(check.releaseNotes?.some((entry) => entry.upgrade.includes('read this first')));
    assert.ok(check.changelog.some((line) => line.includes('awesome feature')));
    assert.equal(check.changelog.some((line) => line.includes('#999')), false, '内部说明不应作为默认 changelog');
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

// ---------------------------------------------------------------- detach args / HTTP

test('detachedUpgradeCliArgs: 默认钉 --target latest --yes，不暗中改写成 --branch master', () => {
  assert.deepEqual(detachedUpgradeCliArgs({ target: 'latest' }), ['--yes', '--target', 'latest']);
  assert.deepEqual(detachedUpgradeCliArgs({ target: 'master' }), ['--yes', '--target', 'master']);
  assert.deepEqual(detachedUpgradeCliArgs({ target: 'v0.38.16' }), ['--yes', '--target', 'v0.38.16']);
  assert.deepEqual(detachedUpgradeCliArgs({ remote: 'origin', branch: 'release/1' }), [
    '--yes',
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

test('ChangelogCard / VersionStatusCard: 展示用户可见与升级须知，超前发版时说清未发布提交', async () => {
  const { ChangelogCard } = await importWeb<{ ChangelogCard: React.FC<any> }>('features/settings/about/ChangelogCard');
  const { VersionStatusCard } = await importWeb<{ VersionStatusCard: React.FC<any> }>(
    'features/settings/about/VersionStatusCard',
  );
  const notes = [
    {
      version: '1.1.0',
      found: true,
      user: ['awesome feature'],
      upgrade: ['read this first'],
      internal: ['should stay folded'],
    },
  ];
  const changelogHtml = await renderUi(h(ChangelogCard, { releaseNotes: notes }));
  assert.ok(changelogHtml.includes('awesome feature'));
  assert.ok(changelogHtml.includes('升级须知'));
  assert.ok(changelogHtml.includes('read this first'));
  assert.ok(changelogHtml.includes('data-testid="upgrade-notes"'));
  assert.equal(changelogHtml.includes('should stay folded'), false);

  const aheadHtml = await renderUi(
    h(VersionStatusCard, {
      statusKind: 'up-to-date',
      updateResult: {
        currentVersion: '1.0.0',
        currentCommit: 'abc1234',
        latestVersion: '1.0.0',
        latestCommit: 'def5678',
        hasUpdate: false,
        commitsBehind: 0,
        changelog: [],
        aheadOfLatestRelease: true,
      },
      checkingUpdate: false,
      upgrading: false,
      onCheckUpdate: () => {},
      onStartUpgrade: () => {},
    }),
  );
  assert.ok(aheadHtml.includes('已是最新发版 v1.0.0（当前还含未发布提交）'));
  assert.equal(aheadHtml.includes('立即更新'), false);
});

test('AboutTab: 立即更新先确认；高级选项单独放，且不与正式按钮并排', () => {
  const about = readWebSource('features/settings/AboutTab.tsx');
  assert.match(about, /onStartUpgrade=\{\(\) => setConfirmTarget\('latest'\)\}/);
  assert.match(about, /UpgradeConfirmDialog/);
  assert.match(about, /triggerUpgrade\(target === 'latest' \? \{\} : \{ target \}\)/);
  assert.match(about, /更新到 master（未发布）/);
  assert.match(about, /data-testid="upgrade-to-master"/);
  assert.match(about, /尚未发版的提交/);
  const officialBtn = about.indexOf("setConfirmTarget('latest')");
  const advanced = about.indexOf('upgrade-to-master');
  assert.ok(officialBtn >= 0 && advanced > officialBtn, '高级选项必须在正式更新按钮之后单独出现');
  const versionCard = about.slice(about.indexOf('<VersionStatusCard'), about.indexOf('</VersionStatusCard>') + 20);
  assert.doesNotMatch(versionCard, /更新到 master/);
});
