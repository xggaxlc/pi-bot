import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkUpdate,
  describeFetchFailure,
  execGitAsync,
  spawnGitAsync,
  type GitCommandOptions,
} from '../src/ops/update-git/index.js';

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      LC_ALL: 'C',
      LANG: 'C',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function makeTempRepoWithRemote(): { tmp: string; bare: string; work: string; upstream: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-update-async-'));
  const bare = path.join(tmp, 'remote.git');
  const work = path.join(tmp, 'work');
  const upstream = path.join(tmp, 'upstream');

  fs.mkdirSync(bare, { recursive: true });
  gitSync(bare, ['init', '--bare', '-b', 'master']);
  gitSync(tmp, ['clone', bare, work]);
  fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ version: '1.0.0' }, null, 2));
  fs.writeFileSync(path.join(work, 'CHANGELOG.md'), '# Changelog\n\n## 1.0.0\n\n- init\n');
  gitSync(work, ['add', '.']);
  gitSync(work, ['commit', '-m', 'init']);
  gitSync(work, ['push', '-u', 'origin', 'master']);

  gitSync(tmp, ['clone', bare, upstream]);
  return { tmp, bare, work, upstream };
}

async function measureEventLoopLag<T>(fn: () => Promise<T>): Promise<{
  result: T;
  elapsedMs: number;
  maxGapMs: number;
  ticks: number;
}> {
  const start = Date.now();
  let last = start;
  let maxGapMs = 0;
  let ticks = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    const gap = now - last;
    if (gap > maxGapMs) maxGapMs = gap;
    last = now;
    ticks += 1;
  }, 10);

  try {
    const result = await fn();
    const end = Date.now();
    const tailGap = end - last;
    if (tailGap > maxGapMs) maxGapMs = tailGap;
    return { result, elapsedMs: end - start, maxGapMs, ticks };
  } finally {
    clearInterval(timer);
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== 'ESRCH';
  }
}

test('checkUpdate: 注入慢 execGitAsync 时不阻塞事件循环，并透传 cwd/timeout 且返回正确更新', async () => {
  const { tmp, work, upstream } = makeTempRepoWithRemote();
  try {
    fs.writeFileSync(path.join(upstream, 'package.json'), JSON.stringify({ version: '1.1.0' }, null, 2));
    fs.writeFileSync(
      path.join(upstream, 'CHANGELOG.md'),
      '# Changelog\n\n## 1.1.0\n\n- async update check\n\n## 1.0.0\n\n- init\n',
    );
    gitSync(upstream, ['add', '.']);
    gitSync(upstream, ['commit', '-m', 'release 1.1.0']);
    gitSync(upstream, ['push', 'origin', 'master']);

    const fetchCalls: Array<{ args: string[]; options?: GitCommandOptions }> = [];
    const slowRunner = async (args: string[], options?: GitCommandOptions) => {
      if (args[0] === 'fetch') {
        fetchCalls.push({ args, options });
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
      return execGitAsync(args, options);
    };

    const { result, maxGapMs, ticks } = await measureEventLoopLag(() =>
      checkUpdate({
        targetDir: work,
        branch: 'master',
        timeoutMs: 12345,
        execGitAsync: slowRunner,
      }),
    );

    assert.equal(result.error, undefined);
    assert.equal(result.hasUpdate, true);
    assert.equal(result.commitsBehind, 1);
    assert.equal(result.latestVersion, '1.1.0');
    assert.ok(result.changelogText?.includes('async update check'));
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0]?.options?.cwd, work);
    assert.equal(fetchCalls[0]?.options?.timeout, 12345);
    assert.ok(ticks >= 5, `预期事件循环至少 tick 5 次，实际 ${ticks}`);
    assert.ok(maxGapMs < 100, `预期最大事件循环间隔 < 100ms，实际 ${maxGapMs}ms`);

    // 省略 timeoutMs 时默认透传 10000ms。
    fetchCalls.length = 0;
    await checkUpdate({ targetDir: work, branch: 'master', execGitAsync: slowRunner });
    assert.equal(fetchCalls[0]?.options?.timeout, 10000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('checkUpdate: 默认 execGitAsync 走真实慢 git 子进程时也不阻塞事件循环', {
  skip: process.platform === 'win32',
}, async () => {
  const { tmp, work } = makeTempRepoWithRemote();
  const prevPath = process.env.PATH;
  try {
    const fakeBin = path.join(tmp, 'bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const wrapper = path.join(fakeBin, 'git');
    fs.writeFileSync(
      wrapper,
      `#!/bin/sh\nif [ "$1" = "fetch" ]; then sleep 0.35; fi\nexec "${realGit}" "$@"\n`,
      'utf8',
    );
    fs.chmodSync(wrapper, 0o755);

    process.env.PATH = `${fakeBin}${path.delimiter}${prevPath ?? ''}`;
    const { result, maxGapMs, ticks } = await measureEventLoopLag(() =>
      checkUpdate({ targetDir: work, branch: 'master' }),
    );

    assert.equal(result.error, undefined);
    assert.equal(result.hasUpdate, false);
    assert.equal(result.isGitRepo, true);
    assert.ok(ticks >= 5, `预期事件循环至少 tick 5 次，实际 ${ticks}`);
    assert.ok(maxGapMs < 100, `预期最大事件循环间隔 < 100ms，实际 ${maxGapMs}ms`);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('spawnGitAsync: 正确解码中文多行输出及跨 chunk 的 UTF-8 多字节字符', async () => {
  const script = [
    "const buf = Buffer.from('中文测试\\n第二行', 'utf8');",
    'process.stdout.write(buf.subarray(0, 2));',
    'setTimeout(() => process.stdout.write(buf.subarray(2)), 20);',
  ].join('\n');
  const res = await spawnGitAsync(process.execPath, ['-e', script]);
  assert.equal(res.code, 0);
  assert.equal(res.stdout, '中文测试\n第二行');
  assert.equal(res.stderr, '');
});

test('spawnGitAsync: 非零退出码透传 stderr', async () => {
  const res = await spawnGitAsync(process.execPath, [
    '-e',
    "process.stderr.write('boom line\\n'); process.exit(7);",
  ]);
  assert.equal(res.code, 7);
  assert.equal(res.stderr, 'boom line');
});

test('spawnGitAsync: 超时时杀掉子进程并迅速返回非 0，不挂起', async () => {
  const start = Date.now();
  const res = await spawnGitAsync(
    process.execPath,
    ['-e', 'console.log(process.pid); setTimeout(() => {}, 10000);'],
    { timeout: 300 },
  );
  const elapsed = Date.now() - start;

  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /timed out/i);
  assert.ok(elapsed < 2000, `预期超时后迅速返回，实际耗时 ${elapsed}ms`);

  const pid = Number.parseInt(res.stdout, 10);
  if (Number.isInteger(pid) && pid > 0) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(isProcessAlive(pid), false, `预期子进程 ${pid} 已被 kill`);
  }
});

test('spawnGitAsync: 可执行文件不存在时返回非 0 和 ENOENT，不抛异常', async () => {
  const res = await spawnGitAsync('definitely-missing-git-bin-xyz', ['--version']);
  assert.notEqual(res.code, 0);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /ENOENT/);

  const failure = describeFetchFailure('spawn git ENOENT', 'origin', 'tags');
  assert.equal(failure.reason, 'git-missing');
});

test('spawnGitAsync: 超出 maxBuffer 时终止子进程并返回非 0', async () => {
  const res = await spawnGitAsync(
    process.execPath,
    ['-e', "process.stdout.write('x'.repeat(4096)); setTimeout(() => {}, 5000);"],
    { maxBuffer: 1024, timeout: 5000 },
  );
  assert.notEqual(res.code, 0);
  assert.ok(res.stdout.length <= 1024, `stdout 应被限制在 maxBuffer 内，实际 ${res.stdout.length}`);
  assert.match(res.stderr, /maxBuffer/i);
});

test('execGitAsync: 将子进程 LC_ALL 与 LANG 固定为 C，不受 zh_CN 环境影响', {
  skip: process.platform === 'win32',
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-execgit-async-locale-'));
  const fakeGit = path.join(dir, 'git');
  const prevPath = process.env.PATH;
  const prevLcAll = process.env.LC_ALL;
  const prevLang = process.env.LANG;
  try {
    fs.writeFileSync(fakeGit, '#!/bin/sh\nprintf "%s|%s" "$LC_ALL" "$LANG"\n', 'utf8');
    fs.chmodSync(fakeGit, 0o755);

    process.env.PATH = `${dir}${path.delimiter}${prevPath ?? ''}`;
    process.env.LC_ALL = 'zh_CN.UTF-8';
    process.env.LANG = 'zh_CN.UTF-8';

    const res = await execGitAsync(['status']);
    assert.equal(res.code, 0, `假 git 应正常执行，stderr=${res.stderr}`);
    assert.equal(res.stdout, 'C|C');
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevLcAll === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = prevLcAll;
    if (prevLang === undefined) delete process.env.LANG;
    else process.env.LANG = prevLang;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
