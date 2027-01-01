/**
 * `scripts/release-prepare.sh` 复用 CI 门禁改造与 `.github/workflows/ci.yml` 空 HOME 口径的回归测试。
 *
 * 做法（与 check-arch.test.ts 同源：跑真脚本、看真退出码、查真 git 结果）：
 * - 在临时目录建一个最小 git 种子仓库（含真脚本副本 + 真 changelog-reset-unreleased.mjs + 两版本文件 + CHANGELOG），
 *   clone 出本次演练仓库；所有 worktree、commit、分支只发生在临时目录里，结束整个删掉。
 * - 外部依赖用 PATH 前置的假命令替换：gh / curl（喂假 GitHub API 响应、计数调用次数）、npm（记参数、造门禁日志）、
 *   flock（直接 exec），node 只在参数是 run-test-tier.mjs 时拦截，其余透传给真 node。
 * - 不碰网络、不碰真实 GitHub、不跑 release-publish、不 push。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse as parseYaml } from 'yaml';

const repoRoot = path.resolve(import.meta.dirname, '..');
const realPrepareScript = path.join(repoRoot, 'scripts', 'release-prepare.sh');
const realResetUnreleased = path.join(repoRoot, 'scripts', 'changelog-reset-unreleased.mjs');
const ciWorkflowPath = path.join(repoRoot, '.github', 'workflows', 'ci.yml');

const BASE_VERSION = '0.45.5';
const NEXT_VERSION = '0.45.6';
const RELEASE_BRANCH = `release-v${NEXT_VERSION}`;
const EXPECTED_RELEASE_FILES = ['CHANGELOG.md', 'package.json', 'web/package.json'];
const EXPECTED_META_TESTS = [
  'test/about-changelog.test.ts',
  'test/changelog-sections.test.ts',
  'test/changelog-theme-labels.test.ts',
  'test/changelog-unreleased.test.ts',
  'test/upgrade-guard.test.ts',
];

interface FakeRun {
  id: number;
  event?: string;
  head_branch?: string;
  head_sha?: string;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
}

interface ApiStep {
  runs?: FakeRun[];
  rawBody?: string;
  exitCode?: number;
  stderr?: string;
  httpCode?: number;
}

function makeRun(id: number, sha: string, overrides: Partial<FakeRun> = {}): FakeRun {
  return {
    id,
    event: 'push',
    head_branch: 'master',
    head_sha: sha,
    status: 'completed',
    conclusion: 'success',
    html_url: `https://github.com/xggaxlc/pi-bot/actions/runs/${id}`,
    ...overrides,
  };
}

function writeFakeBin(binDir: string, name: string, content: string): void {
  const file = path.join(binDir, name);
  fs.writeFileSync(file, content, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

/** 假 curl / 假 gh 共用的按次取响应逻辑（超过列表长度后重复最后一项，方便模拟一直 in_progress）。 */
const FAKE_PICK_SNIPPET = `
n=$(cat "$FAKE_DIR/calls" 2>/dev/null || echo 0)
n=$((n + 1))
printf '%s' "$n" > "$FAKE_DIR/calls"
max=$(cat "$FAKE_DIR/max_n")
if [ "$n" -gt "$max" ]; then n=$max; fi
. "$FAKE_DIR/responses/$n.meta"
body_file="$FAKE_DIR/responses/$n.body"
err_file="$FAKE_DIR/responses/$n.err"
`;

function buildFakeTools(binDir: string): void {
  const realNode = `'${process.execPath.replace(/'/g, `'\\''`)}'`;

  writeFakeBin(binDir, 'gh', `#!/usr/bin/env bash
set -u
mkdir -p "$FAKE_DIR"
printf '%s\\n' "$*" >> "$FAKE_DIR/gh.log"
if [ "\${1:-}" = "api" ] && [ "\${2:-}" = "rate_limit" ]; then
  if [ "\${FAKE_GH_AUTH_OK:-0}" = "1" ]; then exit 0; fi
  echo "gh: Bad credentials (HTTP 401)" >&2
  exit 1
fi
if [ "\${1:-}" = "api" ] && printf '%s' "\${2:-}" | grep -q '/actions/workflows/ci.yml/runs'; then
${FAKE_PICK_SNIPPET}
  if [ "$exit_code" -ne 0 ]; then
    [ -f "$err_file" ] && cat "$err_file" >&2
    exit "$exit_code"
  fi
  cat "$body_file"
  exit 0
fi
echo "unexpected gh call: $*" >&2
exit 9
`);

  writeFakeBin(binDir, 'curl', `#!/usr/bin/env bash
set -u
mkdir -p "$FAKE_DIR"
printf '%s\\n' "$*" >> "$FAKE_DIR/curl.log"
out=""
hdr=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -D) hdr="$2"; shift 2 ;;
    -w) shift 2 ;;
    *) shift ;;
  esac
done
${FAKE_PICK_SNIPPET}
if [ "$exit_code" -ne 0 ]; then
  [ -f "$err_file" ] && cat "$err_file" >&2
  exit "$exit_code"
fi
cat "$body_file" > "$out"
printf 'HTTP/1.1 %s OK\\r\\nx-ratelimit-remaining: 50\\r\\nx-ratelimit-reset: 9999999999\\r\\n\\r\\n' "$http_code" > "$hdr"
printf '%s' "$http_code"
exit 0
`);

  writeFakeBin(binDir, 'npm', `#!/usr/bin/env bash
set -u
printf '%s|%s\\n' "$(pwd)" "$*" >> "$FAKE_DIR/npm.log"
if [ "\${1:-}" = "ci" ]; then
  exit 0
fi
sub="\${2:-}"
if [ "\${FAKE_EXTRA_FILES:-0}" = "1" ] && [ "$sub" = "check:static" ]; then
  printf 'dirty tracked\\n' >> README.md
  printf 'dirty untracked\\n' > extra-release-artifact.txt
fi
case "$sub" in
  check)
    echo "# tests 100"
    echo "# pass 100"
    echo "# fail 0"
    echo "# skipped 0"
    ;;
  test:empty-home:all)
    if [ -n "\${FAKE_EMPTY_HOME_OUTPUT:-}" ]; then
      printf '%s\\n' "$FAKE_EMPTY_HOME_OUTPUT"
    else
      echo "# tests 100"
      echo "# pass 100"
      echo "# fail 0"
      echo "# skipped 0"
    fi
    ;;
  prompt:snapshot)
    echo "✓ 42 个场景与快照一致"
    ;;
  check:static)
    echo "fake check:static ok"
    ;;
esac
if [ -n "\${FAKE_FAIL_NPM:-}" ] && [ "$sub" = "$FAKE_FAIL_NPM" ]; then
  echo "fake npm $sub failed" >&2
  exit 1
fi
exit 0
`);

  writeFakeBin(binDir, 'flock', `#!/usr/bin/env bash
set -u
if [ -n "\${FAKE_DIR:-}" ]; then
  printf '%s\\n' "$*" >> "$FAKE_DIR/flock.log"
fi
shift
exec "$@"
`);

  writeFakeBin(binDir, 'node', `#!/usr/bin/env bash
set -u
for a in "$@"; do
  case "$a" in
    scripts/run-test-tier.mjs|*/scripts/run-test-tier.mjs)
      printf '%s|%s\\n' "$(pwd)" "$*" >> "$FAKE_DIR/tier.log"
      if [ "\${FAKE_TIER_FAIL:-0}" = "1" ]; then
        echo "fake tier failure" >&2
        exit 1
      fi
      echo "\${FAKE_TIER_SUMMARY:-[run-test-tier] Done: 5/5 passed (timedOut=false, interrupted=no)}"
      exit 0
      ;;
  esac
done
exec ${realNode} "$@"
`);
}

interface CaseContext {
  root: string;
  clone: string;
  binDir: string;
  fakeDir: string;
  tmpDir: string;
  homeDir: string;
  notesFile: string;
  baseSha: string;
  wtPath: string;
}

function git(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000 });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function writeSteps(fakeDir: string, steps: ApiStep[]): void {
  fs.writeFileSync(path.join(fakeDir, 'max_n'), String(Math.max(1, steps.length)));
  const effective = steps.length > 0 ? steps : [{ runs: [] }];
  effective.forEach((step, index) => {
    const n = index + 1;
    fs.writeFileSync(path.join(fakeDir, 'responses', `${n}.meta`), `exit_code=${step.exitCode ?? 0}\nhttp_code=${step.httpCode ?? 200}\n`);
    const body = step.rawBody !== undefined
      ? step.rawBody
      : JSON.stringify({ total_count: step.runs?.length ?? 0, workflow_runs: step.runs ?? [] });
    fs.writeFileSync(path.join(fakeDir, 'responses', `${n}.body`), body);
    if (step.stderr !== undefined) {
      fs.writeFileSync(path.join(fakeDir, 'responses', `${n}.err`), step.stderr);
    }
  });
}

function setupCase(steps: ApiStep[]): CaseContext {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-prepare-test-'));
  const seed = path.join(root, 'seed');
  const clone = path.join(root, 'clone');
  const binDir = path.join(root, 'bin');
  const fakeDir = path.join(root, 'fake');
  const tmpDir = path.join(root, 'tmp');
  const homeDir = path.join(root, 'home');
  for (const d of [seed, binDir, fakeDir, tmpDir, homeDir, path.join(fakeDir, 'responses'), path.join(seed, 'scripts'), path.join(seed, 'web')]) {
    fs.mkdirSync(d, { recursive: true });
  }

  buildFakeTools(binDir);
  writeSteps(fakeDir, steps);

  fs.writeFileSync(path.join(seed, 'package.json'), `${JSON.stringify({ name: 'fixture-pi-bot', version: BASE_VERSION, private: true }, null, 2)}\n`);
  fs.writeFileSync(path.join(seed, 'web', 'package.json'), `${JSON.stringify({ name: 'fixture-web', version: BASE_VERSION, private: true }, null, 2)}\n`);
  fs.writeFileSync(path.join(seed, 'README.md'), '# fixture\n');
  fs.writeFileSync(
    path.join(seed, 'CHANGELOG.md'),
    `# CHANGELOG\n\n## 未发布\n\n### 更新内容\n\n- in-flight item\n\n## v${BASE_VERSION} — 2026-12-27\n\n### 更新内容\n\n- baseline change\n`,
  );
  fs.copyFileSync(realPrepareScript, path.join(seed, 'scripts', 'release-prepare.sh'));
  fs.chmodSync(path.join(seed, 'scripts', 'release-prepare.sh'), 0o755);
  fs.copyFileSync(realResetUnreleased, path.join(seed, 'scripts', 'changelog-reset-unreleased.mjs'));

  git(seed, ['init', '-q', '-b', 'master']);
  git(seed, ['add', '-A']);
  git(seed, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base']);
  git(seed, ['branch', '-M', 'master']);
  git(root, ['clone', '-q', seed, clone]);

  const baseSha = git(clone, ['rev-parse', 'origin/master']);
  const notesFile = path.join(root, 'notes.md');
  fs.writeFileSync(notesFile, `### 更新内容\n\n- **测试版本** 发版演练条目\n`);

  return {
    root,
    clone,
    binDir,
    fakeDir,
    tmpDir,
    homeDir,
    notesFile,
    baseSha,
    wtPath: path.join(clone, '.worktrees', RELEASE_BRANCH),
  };
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  all: string;
  durationMs: number;
}

function runPrepare(ctx: CaseContext, extraArgs: string[] = [], envOverrides: Record<string, string> = {}): RunResult {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: ctx.homeDir,
    PATH: `${ctx.binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    TMPDIR: ctx.tmpDir,
    FAKE_DIR: ctx.fakeDir,
    PI_BOT_RELEASE_CI_POLL_SECONDS: '0.2',
    PI_BOT_RELEASE_CI_TIMEOUT_SECONDS: '10',
    ...envOverrides,
  };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;

  const started = Date.now();
  const res = spawnSync('bash', ['scripts/release-prepare.sh', '--version', NEXT_VERSION, '--notes', ctx.notesFile, '--no-fetch', ...extraArgs], {
    cwd: ctx.clone,
    env,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(res.error, undefined, `release-prepare spawn error: ${res.error?.message}`);
  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  return { status: res.status, stdout, stderr, all: `${stdout}\n${stderr}`, durationMs: Date.now() - started };
}

function cleanupCase(ctx: CaseContext): void {
  fs.rmSync(ctx.root, { recursive: true, force: true });
}

function readLogLines(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
}

function npmArgsCalls(ctx: CaseContext): string[] {
  return readLogLines(path.join(ctx.fakeDir, 'npm.log')).map((line) => line.split('|')[1]);
}

function assertNoReleaseCommit(ctx: CaseContext): void {
  assert.equal(git(ctx.clone, ['branch', '--list', RELEASE_BRANCH]), '', '失败时不应创建 release 分支');
  assert.equal(git(ctx.clone, ['rev-parse', 'origin/master']), ctx.baseSha, 'origin/master 不应变化');
  assert.ok(!fs.existsSync(ctx.wtPath), `不应留下已改动的 release worktree：${ctx.wtPath}`);
}

function assertCiRejected(ctx: CaseContext, res: RunResult, reasonPattern: RegExp): void {
  assert.notEqual(res.status, 0, `应非零退出，输出：\n${res.all}`);
  assert.equal(res.status, 1, `应以 die 的 exit 1 退出（而非超时/崩溃）：\n${res.all}`);
  assert.match(res.all, reasonPattern, `错误信息应说明原因：\n${res.all}`);
  assert.match(res.all, /--full-gate/, `错误信息应提示手动全量选项 --full-gate：\n${res.all}`);
  assertNoReleaseCommit(ctx);
  assert.deepEqual(npmArgsCalls(ctx), [], 'CI 未放行前绝不能跑 npm ci 或任何 npm 命令');
}

function assertOnlyThreeFilesCommitted(ctx: CaseContext): void {
  const diffFiles = git(ctx.clone, ['diff', '--name-only', `origin/master..${RELEASE_BRANCH}`])
    .split('\n').filter(Boolean).sort();
  assert.deepEqual(diffFiles, [...EXPECTED_RELEASE_FILES].sort());
  const pkg = JSON.parse(git(ctx.clone, ['show', `${RELEASE_BRANCH}:package.json`]));
  assert.equal(pkg.version, NEXT_VERSION);
  const cl = git(ctx.clone, ['show', `${RELEASE_BRANCH}:CHANGELOG.md`]);
  assert.ok(cl.includes(`## v${NEXT_VERSION} —`), 'CHANGELOG 应有新版本段');
  assert.ok(cl.indexOf(`## v${NEXT_VERSION} —`) < cl.indexOf(`## v${BASE_VERSION} —`), '新版本段应在旧版本段之前');
  assert.ok(!cl.includes('## 未发布'), '未发布段应已清理');
}

test('ci.yml：只在跑测试步骤设置全新空 HOME、独立 PI_BOT_DATA 和 PI_BOT_TEST=1，不影响 npm ci 与缓存', () => {
  const doc = parseYaml(fs.readFileSync(ciWorkflowPath, 'utf8'));
  const testJob = doc.jobs.test;
  assert.ok(testJob, 'ci.yml 缺 test job');
  assert.equal(testJob.env?.HOME, undefined, 'test job 级 env 不能改 HOME（会影响 npm ci / setup-node）');
  assert.equal(testJob.env?.PI_BOT_DATA, undefined);

  const steps: Array<{ name?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> }> = testJob.steps;
  const idxSetupNode = steps.findIndex((s) => s.with && s.with.cache === 'npm');
  const idxRootCi = steps.findIndex((s) => s.name === 'Install dependencies (root)');
  const idxWebCi = steps.findIndex((s) => s.name === 'Install dependencies (web)');
  const idxRunTests = steps.findIndex((s) => (s.name ?? '').startsWith('Run test shard'));

  assert.ok(idxSetupNode >= 0, 'setup-node 缓存配置应保留');
  assert.ok(idxRootCi > idxSetupNode && idxWebCi > idxRootCi && idxRunTests > idxWebCi, '步骤顺序应为先 setup-node / npm ci 后跑测试');
  for (const idx of [idxSetupNode, idxRootCi, idxWebCi]) {
    assert.equal(steps[idx].env?.HOME, undefined, `${steps[idx].name} 不应改 HOME`);
  }

  const runScript = steps[idxRunTests].run ?? '';
  assert.ok(runScript.includes('export HOME="$(mktemp -d)"'), '跑测试步骤应 export 全新 mktemp HOME');
  assert.ok(runScript.includes('export PI_BOT_DATA="$(mktemp -d)"'), '跑测试步骤应 export 独立 PI_BOT_DATA');
  assert.ok(runScript.includes('export PI_BOT_TEST=1'), '跑测试步骤应 export PI_BOT_TEST=1');
  const firstExport = runScript.indexOf('export HOME=');
  const firstTier = runScript.indexOf('run-test-tier.mjs');
  assert.ok(firstExport >= 0 && firstTier > firstExport, '必须先设置 HOME/PI_BOT_DATA 再调用 run-test-tier.mjs');
  assert.ok(runScript.includes('entries=$(ls -A "$HOME"'), '应打印空 HOME 初始条目数便于 CI 日志核验');
});

test('--help 说明三种门禁模式、--full-gate 和 gate 字段取值', () => {
  const res = spawnSync('bash', [realPrepareScript, '--help'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(res.status, 0, res.stderr);
  for (const needle of ['--full-gate', '--skip-gate', '--dry-run', 'gate=ci-<runId>', 'full-<t>/<p>/<f>/<s>', '--files=']) {
    assert.ok(res.stdout.includes(needle), `--help 缺少 ${needle}`);
  }
});

test('--dry-run（默认与 --full-gate）：只打印步骤，不查 CI、不建 worktree、不 commit', () => {
  const ctx = setupCase([{ runs: [makeRun(1, 'unused')] }]);
  try {
    const r1 = runPrepare(ctx, ['--dry-run']);
    assert.equal(r1.status, 0, r1.all);
    assert.match(r1.stdout, /在 npm ci \/ 建 worktree 之前查 GitHub CI/);
    assert.ok(r1.stdout.includes(ctx.baseSha));
    assert.ok(r1.stdout.includes('npm run check:static') && r1.stdout.includes('npm run prompt:snapshot'));
    assert.ok(r1.stdout.includes('run-test-tier.mjs --files=test/about-changelog.test.ts'));
    assert.ok(r1.stdout.includes('gate=ci-<runId>'));
    assert.ok(!fs.existsSync(ctx.wtPath));

    const r2 = runPrepare(ctx, ['--dry-run', '--full-gate']);
    assert.equal(r2.status, 0, r2.all);
    assert.match(r2.stdout, /--full-gate 模式：不查 CI/);
    assert.ok(r2.stdout.includes('npm run test:empty-home:all') && r2.stdout.includes('npm run check'));
    assert.ok(r2.stdout.includes('gate=full-'));

    assert.equal(readLogLines(path.join(ctx.fakeDir, 'calls')).length, 0);
    assert.ok(!fs.existsSync(path.join(ctx.fakeDir, 'npm.log')));
    assert.equal(git(ctx.clone, ['branch', '--list', RELEASE_BRANCH]), '');
  } finally {
    cleanupCase(ctx);
  }
});

test('默认复用 CI：立即 success 放行，忽略更高 id 的 PR run 与其它 sha run，gate=ci-<id>，只提交三个文件', () => {
  const ctx = setupCase([]);
  writeSteps(ctx.fakeDir, [{
    runs: [
      makeRun(999999999, ctx.baseSha, { event: 'pull_request', head_branch: 'feat/pr' }),
      makeRun(999999998, 'f'.repeat(40)),
      makeRun(424242, ctx.baseSha),
    ],
  }]);
  const fakeToken = 'ghp_thisTokenMustNeverBePrinted123';
  try {
    const res = runPrepare(ctx, [], { GH_TOKEN: fakeToken });
    assert.equal(res.status, 0, res.all);
    assert.ok(res.stdout.includes(`PREPARE_OK version=${NEXT_VERSION} sha=`), res.stdout);
    assert.match(res.stdout, new RegExp(`PREPARE_OK version=${NEXT_VERSION} sha=[0-9a-f]{40} branch=${RELEASE_BRANCH} gate=ci-424242`));
    assert.ok(res.stdout.includes('https://github.com/xggaxlc/pi-bot/actions/runs/424242'));
    assert.match(res.stderr, /gh 已安装但未通过 gh api rate_limit 校验/);
    assert.ok(!res.all.includes(fakeToken), '任何输出都不得包含令牌');

    const curlLog = readLogLines(path.join(ctx.fakeDir, 'curl.log')).join('\n');
    assert.ok(curlLog.includes('/actions/workflows/ci.yml/runs'), '应通过 curl 查询 ci.yml runs');
    assert.ok(!/authorization/i.test(curlLog), '匿名 curl 不得发送 Authorization 头');

    // 顺序：npm ci（根、web）→ check:static → prompt:snapshot；绝不跑全量 check / test:empty-home
    assert.deepEqual(npmArgsCalls(ctx), ['ci', 'ci', 'run check:static', 'run prompt:snapshot']);
    const tierLines = readLogLines(path.join(ctx.fakeDir, 'tier.log'));
    assert.equal(tierLines.length, 1, '应只调用一次 run-test-tier.mjs --files');
    const tierFiles = (tierLines[0].match(/--files=([^ ]+)/)?.[1] ?? '').split(',');
    assert.deepEqual([...tierFiles].sort(), [...EXPECTED_META_TESTS].sort());

    const ciDoneIdx = res.stdout.indexOf('基线 CI 已通过');
    const npmCiIdx = res.stdout.indexOf('npm ci（根 + web');
    assert.ok(ciDoneIdx >= 0 && npmCiIdx > ciDoneIdx, 'CI 查询必须在 npm ci 之前完成');
    assertOnlyThreeFilesCommitted(ctx);
  } finally {
    cleanupCase(ctx);
  }
});

test('复用 CI：运行中（in_progress / queued）定期打印进度并等待，转 success 后放行', () => {
  const ctx = setupCase([]);
  try {
    writeSteps(ctx.fakeDir, [
      { runs: [makeRun(555, ctx.baseSha, { status: 'in_progress', conclusion: null })] },
      { runs: [makeRun(555, ctx.baseSha, { status: 'queued', conclusion: null })] },
      { runs: [makeRun(555, ctx.baseSha, { status: 'completed', conclusion: 'success' })] },
    ]);
    const res = runPrepare(ctx);
    assert.equal(res.status, 0, res.all);
    assert.match(res.stdout, /gate=ci-555(\s|$)/);
    assert.ok(fs.readFileSync(path.join(ctx.fakeDir, 'calls'), 'utf8') === '3', '应恰好查询 3 次');
    const progressCount = (res.stdout.match(/仍在进行（status=/g) ?? []).length;
    assert.equal(progressCount, 2, `等待期间应定期打印进度：\n${res.stdout}`);
    assert.ok(res.stdout.includes('status=in_progress') && res.stdout.includes('status=queued'));
    assertOnlyThreeFilesCommitted(ctx);
  } finally {
    cleanupCase(ctx);
  }
});

test('复用 CI：先运行中后变 failure → 非零退出、不 commit、不跑 npm ci', () => {
  const ctx = setupCase([]);
  try {
    writeSteps(ctx.fakeDir, [
      { runs: [makeRun(777, ctx.baseSha, { status: 'in_progress', conclusion: null })] },
      { runs: [makeRun(777, ctx.baseSha, { status: 'completed', conclusion: 'failure' })] },
    ]);
    const res = runPrepare(ctx);
    assertCiRejected(ctx, res, /conclusion=failure/);
  } finally {
    cleanupCase(ctx);
  }
});

test('复用 CI：cancelled（被取消的 master push run）→ 立即停下，不等待也不放行', () => {
  const ctx = setupCase([]);
  try {
    writeSteps(ctx.fakeDir, [
      { runs: [makeRun(888, ctx.baseSha, { status: 'in_progress', conclusion: null })] },
      { runs: [makeRun(888, ctx.baseSha, { status: 'completed', conclusion: 'cancelled' })] },
    ]);
    const res = runPrepare(ctx);
    assertCiRejected(ctx, res, /conclusion=cancelled/);
    assert.equal(fs.readFileSync(path.join(ctx.fakeDir, 'calls'), 'utf8'), '2', '确认 cancelled 后应立即停止，不再轮询');
  } finally {
    cleanupCase(ctx);
  }
});

test('复用 CI：查不到任何运行（workflow_runs 为空）→ 非零退出且不空等', () => {
  const ctx = setupCase([{ runs: [] }]);
  try {
    const res = runPrepare(ctx);
    assertCiRejected(ctx, res, /找不到基线 .* 的 ci\.yml push 运行/);
    assert.equal(fs.readFileSync(path.join(ctx.fakeDir, 'calls'), 'utf8'), '1', '找不到运行应立即报错而不是反复轮询');
  } finally {
    cleanupCase(ctx);
  }
});

test('复用 CI：head_sha 不一致 → 即使 event=push/conclusion=success 也拒绝', () => {
  const ctx = setupCase([]);
  try {
    writeSteps(ctx.fakeDir, [{ runs: [makeRun(901, '1'.repeat(40))] }]);
    const res = runPrepare(ctx);
    assertCiRejected(ctx, res, /head_sha/);
  } finally {
    cleanupCase(ctx);
  }
});

test('复用 CI：只有 PR 运行（或非 master 分支 push）→ 一律拒绝', () => {
  for (const runs of [
    [makeRun(1001, 'SHA', { event: 'pull_request', head_branch: 'feat/pr' })],
    [makeRun(1002, 'SHA', { event: 'pull_request', head_branch: 'master' })],
    [makeRun(1003, 'SHA', { event: 'push', head_branch: 'some-other-branch' })],
  ]) {
    const ctx = setupCase([]);
    try {
      const filled = runs.map((r) => ({ ...r, head_sha: ctx.baseSha }));
      writeSteps(ctx.fakeDir, [{ runs: filled }]);
      const res = runPrepare(ctx);
      assertCiRejected(ctx, res, /找不到基线[\s\S]*按条件筛后 0 条/);
    } finally {
      cleanupCase(ctx);
    }
  }
});

test('复用 CI：网络失败（curl exit 6）→ 非零退出且不自动改跑其它命令', () => {
  const ctx = setupCase([{ exitCode: 6, stderr: 'curl: (6) Could not resolve host: api.github.com\n' }]);
  try {
    const res = runPrepare(ctx);
    assertCiRejected(ctx, res, /网络请求失败.*Could not resolve host/s);
  } finally {
    cleanupCase(ctx);
  }
});

test('复用 CI：GitHub API 返回 503 → 非零退出并说明 HTTP 状态', () => {
  const ctx = setupCase([{ httpCode: 503, rawBody: '{"message":"Service Unavailable"}' }]);
  try {
    const res = runPrepare(ctx);
    assertCiRejected(ctx, res, /HTTP 503/);
  } finally {
    cleanupCase(ctx);
  }
});

test('复用 CI：gh 鉴权可用时走 gh api，gh 查询网络失败直接停下（不静默切换 curl）且脱敏令牌', () => {
  const secretToken = 'ghp_supersecret999999999999';
  const ctx = setupCase([{ exitCode: 1, stderr: `error connecting to api.github.com (token=${secretToken})\n` }]);
  try {
    const res = runPrepare(ctx, [], { GH_TOKEN: secretToken, FAKE_GH_AUTH_OK: '1' });
    assertCiRejected(ctx, res, /gh api 查询失败/);
    assert.ok(!res.all.includes(secretToken), 'stderr 里的令牌必须被脱敏');
    assert.ok(res.all.includes('<redacted>'), '脱敏占位符应出现');
    assert.ok(!fs.existsSync(path.join(ctx.fakeDir, 'curl.log')), 'gh 查询失败后不得静默切换 curl 重试');
  } finally {
    cleanupCase(ctx);
  }
});

test('复用 CI：gh 鉴权可用且 gh api 成功 → 直接使用 gh 结果、不调用 curl', () => {
  const ctx = setupCase([]);
  try {
    writeSteps(ctx.fakeDir, [{ runs: [makeRun(606060, ctx.baseSha)] }]);
    const res = runPrepare(ctx, [], { FAKE_GH_AUTH_OK: '1' });
    assert.equal(res.status, 0, res.all);
    assert.match(res.stdout, /gate=ci-606060(\s|$)/);
    assert.ok(!fs.existsSync(path.join(ctx.fakeDir, 'curl.log')));
    assertOnlyThreeFilesCommitted(ctx);
  } finally {
    cleanupCase(ctx);
  }
});

test('复用 CI：一直 in_progress 到超时上限 → 非零退出、报超时原因', () => {
  const ctx = setupCase([]);
  try {
    writeSteps(ctx.fakeDir, [{ runs: [makeRun(333, ctx.baseSha, { status: 'in_progress', conclusion: null })] }]);
    const res = runPrepare(ctx, [], {
      PI_BOT_RELEASE_CI_TIMEOUT_SECONDS: '2',
      PI_BOT_RELEASE_CI_POLL_SECONDS: '0.3',
    });
    assertCiRejected(ctx, res, /等待基线 CI 超时/);
    // 下限推导：脚本用 bash SECONDS 整秒计时（start_sec = floor(t0)，elapsed = floor(t) - floor(t0)），
    // 超时判断为 poll_no > 0 且 elapsed >= 2。floor(t) - floor(t0) >= 2 最早在真实经过时间 > (2 - 1) = 1s 时
    // 就可能成立（t0 小数部分趋近 1），与单次轮询步进（0.3s + 查询开销）对齐后退出，再加上 t0 之前的启动开销。
    // 因此真实墙钟下界严格大于 1000ms（默认上限 1800s 时同样误差 < 1s）；上界仍远小于 20000ms。
    assert.ok(res.durationMs >= 1000 && res.durationMs < 20000, `超时时长应在合理范围（整秒计时理论下界 >1000ms），实测 ${res.durationMs}ms`);
    const progressCount = (res.stdout.match(/仍在进行（status=/g) ?? []).length;
    assert.ok(progressCount >= 2, `超时前应多次打印进度，实际 ${progressCount} 次`);
  } finally {
    cleanupCase(ctx);
  }
});

test('改动文件超出三个（含未跟踪新文件与额外已跟踪文件改动）→ commit 前停下', () => {
  const ctx = setupCase([]);
  try {
    writeSteps(ctx.fakeDir, [{ runs: [makeRun(7001, ctx.baseSha)] }]);
    const res = runPrepare(ctx, [], { FAKE_EXTRA_FILES: '1' });
    assert.notEqual(res.status, 0, `应非零退出：\n${res.all}`);
    assert.match(res.all, /相对基线的改动超出允许范围/);
    assert.ok(res.all.includes('extra-release-artifact.txt') && res.all.includes('README.md'));
    assert.equal(git(ctx.clone, ['branch', '--list', RELEASE_BRANCH]), '', '超出三个文件时不得建 release 分支');
    assert.equal(git(ctx.wtPath, ['rev-parse', 'HEAD']), ctx.baseSha, '超出三个文件时 worktree HEAD 不得前进（未产生 commit）');
  } finally {
    cleanupCase(ctx);
  }
});

test('--full-gate：跑与旧版一致的三条全量门禁、完全不查 CI、gate 标明本机全量', () => {
  // 故意让 CI 接口全坏：--full-gate 绝不能去碰它
  const ctx = setupCase([{ exitCode: 6, stderr: 'should not be called\n' }]);
  try {
    const res = runPrepare(ctx, ['--full-gate'], {
      FAKE_EMPTY_HOME_OUTPUT: [
        'ℹ tests 120',
        'ℹ pass 118',
        'ℹ fail 0',
        'ℹ skipped 2',
        'ℹ tests 30',
        'ℹ pass 29',
        'ℹ fail 0',
        'ℹ skipped 1',
      ].join('\n'),
    });
    assert.equal(res.status, 0, res.all);
    assert.match(res.stdout, new RegExp(`gate=full-100/100/0/0`));
    assert.match(res.stdout, /empty-home 150\/147\/0\/3/, `多批 test:empty-home:all 统计应累加：\n${res.stdout}`);
    assert.ok(!fs.existsSync(path.join(ctx.fakeDir, 'calls')), '--full-gate 不得查询 CI runs');
    assert.ok(!fs.existsSync(path.join(ctx.fakeDir, 'gh.log')), '--full-gate 不得探测 gh');
    assert.ok(!fs.existsSync(path.join(ctx.fakeDir, 'curl.log')), '--full-gate 不得调用 curl 查 CI');
    assert.deepEqual(npmArgsCalls(ctx), ['ci', 'ci', 'run check', 'run test:empty-home:all', 'run prompt:snapshot']);
    assert.equal(readLogLines(path.join(ctx.fakeDir, 'tier.log')).length, 0, '--full-gate 不跑增量 --files 代替全量');
    assertOnlyThreeFilesCommitted(ctx);

    const conflict = runPrepare(ctx, ['--full-gate', '--skip-gate']);
    assert.notEqual(conflict.status, 0);
    assert.match(conflict.all, /不能同时使用/);
  } finally {
    cleanupCase(ctx);
  }
});

test('--skip-gate：演练 bump / CHANGELOG / commit 链路仍可用，且同样校验三文件与 gate=skipped', () => {
  const ctx = setupCase([]);
  try {
    const res = runPrepare(ctx, ['--skip-gate']);
    assert.equal(res.status, 0, res.all);
    assert.match(res.stdout, /gate=skipped(\s|$)/);
    assert.ok(!fs.existsSync(path.join(ctx.fakeDir, 'calls')));
    assert.deepEqual(npmArgsCalls(ctx), []);
    assertOnlyThreeFilesCommitted(ctx);
  } finally {
    cleanupCase(ctx);
  }
});

test('复用 CI 放行后本地门禁失败或通过数不足也不会产生发版提交', () => {
  for (const [envOverrides, pattern] of [
    [{ FAKE_FAIL_NPM: 'check:static' }, /npm run check:static 失败/],
    [{ FAKE_TIER_FAIL: '1' }, /CHANGELOG\/版本一致性测试失败/],
    [{ FAKE_TIER_SUMMARY: '[run-test-tier] Done: 4/5 passed (timedOut=false, interrupted=no)' }, /通过数不是 5\/5/],
  ] as Array<[Record<string, string>, RegExp]>) {
    const ctx = setupCase([]);
    try {
      writeSteps(ctx.fakeDir, [{ runs: [makeRun(8008, ctx.baseSha)] }]);
      const res = runPrepare(ctx, [], envOverrides);
      assert.notEqual(res.status, 0, `本地门禁不达标应非零退出：\n${res.all}`);
      assert.match(res.all, pattern);
      assert.equal(git(ctx.clone, ['branch', '--list', RELEASE_BRANCH]), '');
      assert.equal(git(ctx.wtPath, ['rev-parse', 'HEAD']), ctx.baseSha, '失败时不得产生新 commit');
    } finally {
      cleanupCase(ctx);
    }
  }
});
