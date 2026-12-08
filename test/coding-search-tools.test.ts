import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import {
  BACKGROUND_CONTEXT,
  createContextKey,
  withAbortSignal,
  withContextValue,
} from '@earendil-works/chord/context';
import { ExecutionError } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-coding-search-test-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { codingTools } = await import('../src/plugins/coding.js');
const { createChildExecContext } = await import('../src/plugins/coding/glob-tool.js');
const { loadSecurityPolicy, saveSecurityPolicy } = await import('../src/domain/security.js');
const { createApprovals } = await import('../src/runtime/approvals.js');
const { analyzeToolCallRisk } = await import('../src/runtime/risk-classifier.js');
const { platform } = await import('../src/server.js');

const ctx = withAbortSignal(new AbortController().signal, BACKGROUND_CONTEXT);

function assertRipgrepPreflight(): void {
  try {
    const stdout = execFileSync("rg", ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const match = stdout.match(/ripgrep\s+(\d+)\.(\d+)/);
    if (!match || parseInt(match[1], 10) < 14) {
      assert.fail(`ripgrep 是部署前置：sudo apt-get install ripgrep（>= 14）。当前版本过低: ${stdout.trim().split("\n")[0]}`);
    }
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ERR_ASSERTION") {
      throw err;
    }
    assert.fail(
      `ripgrep 是部署前置：sudo apt-get install ripgrep（>= 14）。未检测到可用的 ripgrep: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

assertRipgrepPreflight();


function textOf(res: { output: Array<{ type: string; text?: string }> }): string {
  return res.output.map((b) => b.text ?? '').join('\n');
}

function createFixtureRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-search-fixture-'));
  fs.mkdirSync(path.join(dir, 'src', 'utils'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.cache'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'ignored-dir'), { recursive: true });

  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored-dir/\n*.log\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fixture"}\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'config.yaml'), 'mode: fast\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\non: [push]\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'ignored-dir', 'skip.ts'), 'export const SecretNeedle = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'debug.log'), 'Needle in gitignored log\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.ts'), 'export const NeedleInDeps = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.cache', 'tmp.ts'), 'export const NeedleInCache = 1;\n', 'utf8');

  fs.writeFileSync(
    path.join(dir, 'src', 'index.ts'),
    [
      'line 1 header',
      'const alpha = "HelloNeedle";',
      'line 3 middle',
      'line 4 middle',
      'line 5 middle',
      'const literalTarget = foo.bar[0] + 1;',
      'line 7 footer',
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'utils', 'helper.ts'),
    'export function help() {\n  return "helloneedle";\n}\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'long.ts'),
    `const longLine = "${'x'.repeat(650)}_LONG_NEEDLE";\n`,
    'utf8',
  );
  // Binary file with NUL byte
  fs.writeFileSync(path.join(dir, 'src', 'binary.bin'), Buffer.from('HelloNeedle\x00binary\x00data'));

  // Initialize git repo so .gitignore takes effect on rg
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

const tempDirs: string[] = [];

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

function wrapNoExecEnv(base: NodeExecutionEnv, options: { spawnError?: boolean; noLineReader?: boolean } = {}) {
  const wrapped = Object.create(Object.getPrototypeOf(base));
  Object.assign(wrapped, base);
  if (options.spawnError) {
    wrapped.exec = async () => ({
      ok: false as const,
      error: new ExecutionError('spawn_error', 'rg not found'),
    });
  } else {
    wrapped.exec = undefined;
  }
  if (options.noLineReader) {
    wrapped.openTextLineReader = undefined;
    wrapped.openBinaryReader = undefined;
  }
  return wrapped as NodeExecutionEnv;
}

test('glob: matches basename, nested **, braces, dotfiles, skips node_modules/.gitignore, enforces limit & errors', async () => {
  assertRipgrepPreflight();
  const repo = createFixtureRepo();
  tempDirs.push(repo);
  const env = new NodeExecutionEnv({ cwd: repo });

  // Basename glob
  const tsRes = await codingTools.globTool.execute({ pattern: '*.ts' }, { env } as never, ctx);
  assert.equal(tsRes.isError, undefined);
  const tsText = textOf(tsRes);
  assert.ok(tsText.includes('src/index.ts'));
  assert.ok(tsText.includes('src/utils/helper.ts'));
  assert.ok(!tsText.includes('node_modules/'), 'must skip node_modules');
  assert.ok(!tsText.includes('.cache/'), 'must skip .cache');
  assert.ok(!tsText.includes('ignored-dir/'), 'must respect .gitignore');

  // Path glob with **
  const nestedRes = await codingTools.globTool.execute({ pattern: 'src/**/*.ts' }, { env } as never, ctx);
  const nestedText = textOf(nestedRes);
  assert.ok(nestedText.includes('src/index.ts'));
  assert.ok(nestedText.includes('src/utils/helper.ts'));
  assert.ok(!nestedText.includes('package.json'));

  // Brace expansion
  const cfgRes = await codingTools.globTool.execute({ pattern: '*.{json,yaml}' }, { env } as never, ctx);
  const cfgText = textOf(cfgRes);
  assert.ok(cfgText.includes('package.json'));
  assert.ok(cfgText.includes('config.yaml'));

  // Hidden dotfiles
  const ymlRes = await codingTools.globTool.execute({ pattern: '**/*.yml' }, { env } as never, ctx);
  assert.ok(textOf(ymlRes).includes('.github/workflows/ci.yml'));

  // Limit truncation
  const limitedRes = await codingTools.globTool.execute({ pattern: '*.ts', limit: 1 }, { env } as never, ctx);
  const limitedText = textOf(limitedRes);
  assert.match(limitedText, /1 results limit reached/);

  // No match
  const noneRes = await codingTools.globTool.execute({ pattern: '*.nonexistent' }, { env } as never, ctx);
  assert.equal(textOf(noneRes), 'No files found matching pattern');

  // Missing path & non-directory path errors
  const missingRes = await codingTools.globTool.execute({ pattern: '*.ts', path: 'nope-dir' }, { env } as never, ctx);
  assert.equal(missingRes.isError, true);
  const filePathRes = await codingTools.globTool.execute({ pattern: '*.ts', path: 'package.json' }, { env } as never, ctx);
  assert.equal(filePathRes.isError, true);
  assert.match(textOf(filePathRes), /not a directory/);
});

test('glob: works via pure ExecutionEnv fallback (no exec / spawn_error) and env.listFiles', async () => {
  const repo = createFixtureRepo();
  tempDirs.push(repo);
  const baseEnv = new NodeExecutionEnv({ cwd: repo });

  for (const env of [wrapNoExecEnv(baseEnv), wrapNoExecEnv(baseEnv, { spawnError: true })]) {
    const res = await codingTools.globTool.execute({ pattern: 'src/**/*.ts' }, { env } as never, ctx);
    assert.equal(res.isError, undefined);
    const out = textOf(res);
    assert.ok(out.includes('src/index.ts'));
    assert.ok(out.includes('src/utils/helper.ts'));
    assert.ok(!out.includes('node_modules/'));

    const dotRes = await codingTools.globTool.execute({ pattern: '**/*.yml' }, { env } as never, ctx);
    assert.ok(textOf(dotRes).includes('.github/workflows/ci.yml'));
  }

  // env.listFiles path (simulating RemoteExecutionEnv)
  const remoteLikeEnv = wrapNoExecEnv(baseEnv);
  (remoteLikeEnv as unknown as { listFiles: NodeExecutionEnv['listFiles'] }).listFiles = async () => ({
    ok: true as const,
    value: {
      truncated: false,
      entries: [
        { path: 'src/index.ts', kind: 'file' as const },
        { path: 'src/utils/helper.ts', kind: 'file' as const },
        { path: 'src/utils', kind: 'directory' as const },
      ],
    },
  });
  const listFilesRes = await codingTools.globTool.execute({ pattern: 'src/**/*.ts' }, { env: remoteLikeEnv } as never, ctx);
  assert.ok(textOf(listFilesRes).includes('src/index.ts'));
  assert.ok(textOf(listFilesRes).includes('src/utils/helper.ts'));
});

test('grep: supports regex, literal, ignoreCase, glob filter, context, single file, binary skip, long-line & limit truncation', async () => {
  const repo = createFixtureRepo();
  tempDirs.push(repo);
  const env = new NodeExecutionEnv({ cwd: repo });

  // Case-sensitive vs ignoreCase + binary skip + .gitignore
  const caseSensitive = await codingTools.grepTool.execute({ pattern: 'HelloNeedle' }, { env } as never, ctx);
  assert.equal(caseSensitive.isError, undefined);
  const csText = textOf(caseSensitive);
  assert.ok(csText.includes('src/index.ts:2: const alpha = "HelloNeedle";'));
  assert.ok(!csText.includes('helper.ts'));
  assert.ok(!csText.includes('binary.bin'), 'must skip binary file');
  assert.ok(!csText.includes('node_modules'));

  const ignoreCaseRes = await codingTools.grepTool.execute(
    { pattern: 'helloneedle', ignoreCase: true },
    { env } as never,
    ctx,
  );
  const icText = textOf(ignoreCaseRes);
  assert.ok(icText.includes('src/index.ts:2:'));
  assert.ok(icText.includes('src/utils/helper.ts:2:'));

  // Literal mode with regex metacharacters
  const litRes = await codingTools.grepTool.execute(
    { pattern: 'foo.bar[0]', literal: true },
    { env } as never,
    ctx,
  );
  assert.ok(textOf(litRes).includes('src/index.ts:6: const literalTarget = foo.bar[0] + 1;'));

  // Context lines & non-adjacent hunk separator
  const ctxRes = await codingTools.grepTool.execute(
    { pattern: 'HelloNeedle|literalTarget', path: 'src/index.ts', context: 1 },
    { env } as never,
    ctx,
  );
  const ctxText = textOf(ctxRes);
  assert.ok(ctxText.includes('index.ts-1- line 1 header'));
  assert.ok(ctxText.includes('index.ts:2: const alpha = "HelloNeedle";'));
  assert.ok(ctxText.includes('index.ts-3- line 3 middle'));
  assert.ok(ctxText.includes('\n--\n'));
  assert.ok(ctxText.includes('index.ts:6: const literalTarget = foo.bar[0] + 1;'));

  // Glob filter
  const globFiltered = await codingTools.grepTool.execute(
    { pattern: 'helloneedle', ignoreCase: true, glob: 'src/utils/*.ts' },
    { env } as never,
    ctx,
  );
  const gfText = textOf(globFiltered);
  assert.ok(gfText.includes('src/utils/helper.ts:2:'));
  assert.ok(!gfText.includes('src/index.ts'));

  // Long line truncation (> 500 chars)
  const longRes = await codingTools.grepTool.execute({ pattern: 'LONG_NEEDLE' }, { env } as never, ctx);
  const longText = textOf(longRes);
  assert.match(longText, /truncated to 500 chars/);

  // Limit truncation
  const limRes = await codingTools.grepTool.execute(
    { pattern: 'needle', ignoreCase: true, limit: 1 },
    { env } as never,
    ctx,
  );
  assert.match(textOf(limRes), /1 matches limit reached/);

  // No match & invalid regex
  const noMatch = await codingTools.grepTool.execute({ pattern: 'DEFINITELY_NOT_PRESENT_XYZ' }, { env } as never, ctx);
  assert.equal(textOf(noMatch), 'No matches found');

  const badRegex = await codingTools.grepTool.execute({ pattern: '[unclosed' }, { env } as never, ctx);
  assert.equal(badRegex.isError, true);
});

test('grep: pure ExecutionEnv fallback matches rg behavior (with & without openTextLineReader)', async () => {
  const repo = createFixtureRepo();
  tempDirs.push(repo);
  const baseEnv = new NodeExecutionEnv({ cwd: repo });

  for (const env of [
    wrapNoExecEnv(baseEnv, { spawnError: true }),
    wrapNoExecEnv(baseEnv, { noLineReader: true }),
  ]) {
    const icRes = await codingTools.grepTool.execute(
      { pattern: 'helloneedle', ignoreCase: true, glob: 'src/**/*.ts' },
      { env } as never,
      ctx,
    );
    assert.equal(icRes.isError, undefined);
    const icText = textOf(icRes);
    assert.ok(icText.includes('src/index.ts:2:'));
    assert.ok(icText.includes('src/utils/helper.ts:2:'));
    assert.ok(!icText.includes('binary.bin'), 'fallback must skip binary files');

    const ctxRes = await codingTools.grepTool.execute(
      { pattern: 'HelloNeedle|literalTarget', path: 'src/index.ts', context: 1 },
      { env } as never,
      ctx,
    );
    const ctxText = textOf(ctxRes);
    assert.ok(ctxText.includes('index.ts-1- line 1 header'));
    assert.ok(ctxText.includes('index.ts:2: const alpha = "HelloNeedle";'));
    assert.ok(ctxText.includes('\n--\n'));
    assert.ok(ctxText.includes('index.ts:6: const literalTarget = foo.bar[0] + 1;'));

    const litRes = await codingTools.grepTool.execute(
      { pattern: 'foo.bar[0]', literal: true },
      { env } as never,
      ctx,
    );
    assert.ok(textOf(litRes).includes('src/index.ts:6:'));

    const badRegex = await codingTools.grepTool.execute({ pattern: '[unclosed' }, { env } as never, ctx);
    assert.equal(badRegex.isError, true);
  }
});

test('approvals & risk-classifier: classify grep/glob as fs.read.* and allow read-only reviewer bots', async () => {
  const prevPolicy = loadSecurityPolicy();
  saveSecurityPolicy({ preset: 'standard' });
  try {
    const devBot = platform.store.createBot({ name: 'SearchApprovalBot' });
    const cwd = platform.store.resolveCwd(devBot);
    fs.mkdirSync(cwd, { recursive: true });

    const reviewerTpl = platform.store.getTemplate('reviewer');
    assert.ok(reviewerTpl, 'reviewer template should exist');
    const createdReviewer = platform.store.createBot({
      name: 'ReviewerSearchBot',
      plugins: reviewerTpl.plugins,
    });
    const reviewerBot = platform.store.saveBot({
      ...createdReviewer,
      // 模板不再携带安全策略：这条测试显式写入只读规则，保持原测试意图（grep/glob 放行、bash 拒绝）。
      security: { rules: { 'fs.write.inside': 'deny', shell: 'deny' } },
    });

    const approvals = createApprovals({
      db: platform.db,
      events: platform.events,
      store: platform.store,
      whoIs: async (cid) => ({ bot: cid === 'reviewer' ? reviewerBot : devBot }),
    });

    const insideGrep = await approvals.evaluateCall({
      conversationId: 'dev',
      taskId: 't1',
      tool: 'grep',
      args: { pattern: 'foo', path: 'src' },
    });
    assert.equal(insideGrep.capability, 'fs.read.inside');
    assert.equal(insideGrep.decision, 'allow');

    const outsideGlob = await approvals.evaluateCall({
      conversationId: 'dev',
      taskId: 't2',
      tool: 'glob',
      args: { pattern: '*.ts', path: '/tmp' },
    });
    assert.equal(outsideGlob.capability, 'fs.read.outside');
    assert.equal(outsideGlob.decision, 'ask');

    // Reviewer bot denies shell and fs.write.inside, but allows grep and glob inside workspace
    for (const tool of ['grep', 'glob'] as const) {
      const dec = await approvals.evaluateCall({
        conversationId: 'reviewer',
        taskId: 't-rev',
        tool,
        args: { pattern: 'x', path: '.' },
      });
      assert.equal(dec.capability, 'fs.read.inside');
      assert.equal(dec.decision, 'allow');
    }
    const revBash = await approvals.evaluateCall({
      conversationId: 'reviewer',
      taskId: 't-rev-bash',
      tool: 'bash',
      args: { command: 'rg x .' },
    });
    assert.equal(revBash.decision, 'deny');

    // Risk classifier flags sensitive targets on grep/glob
    const sshRisk = analyzeToolCallRisk({ tool: 'grep', args: { pattern: 'KEY', path: '~/.ssh/id_rsa' } });
    assert.equal(sshRisk.sensitiveTarget, true);
    assert.equal(sshRisk.level, 'high');

    const awsRisk = analyzeToolCallRisk({ tool: 'glob', args: { pattern: '*', path: '~/.aws' } });
    assert.equal(awsRisk.sensitiveTarget, true);
    assert.equal(awsRisk.level, 'high');
  } finally {
    saveSecurityPolicy(prevPolicy);
  }
});

test('createChildExecContext: derives child signal from real BaseContext without mutating getter-only abortSignal', () => {
  const customKey = createContextKey<string>('test.custom');
  const parentController = new AbortController();
  const realCtx = withAbortSignal(
    parentController.signal,
    withContextValue(customKey, 'preserved-value', BACKGROUND_CONTEXT),
  );

  // Local cancel does not abort parent and preserves parent context values
  const child1 = createChildExecContext(realCtx);
  assert.equal(child1.execCtx.value(customKey), 'preserved-value');
  assert.equal(child1.execCtx.abortSignal?.aborted, false);
  child1.cancel();
  assert.equal(child1.execCtx.abortSignal?.aborted, true);
  assert.equal(parentController.signal.aborted, false);
  child1.cleanup();

  // cleanup() detaches listener before parent aborts
  const child2 = createChildExecContext(realCtx);
  child2.cleanup();

  // Parent abort propagates with reason to active child
  const child3 = createChildExecContext(realCtx);
  const reason = new Error('parent cancelled');
  parentController.abort(reason);
  assert.equal(child3.execCtx.abortSignal?.aborted, true);
  assert.equal(child3.execCtx.abortSignal?.reason, reason);
  assert.equal(child2.execCtx.abortSignal?.aborted, false);
  child3.cleanup();

  // Already-aborted parent aborts child immediately
  const child4 = createChildExecContext(realCtx);
  assert.equal(child4.execCtx.abortSignal?.aborted, true);
  assert.equal(child4.execCtx.abortSignal?.reason, reason);
  child4.cleanup();

  // Plain mock object without .value() still works safely
  const mockParent = new AbortController();
  const mockChild = createChildExecContext({ abortSignal: mockParent.signal } as never);
  mockParent.abort('mock-abort');
  assert.equal(mockChild.execCtx.abortSignal?.aborted, true);
  assert.equal(mockChild.execCtx.abortSignal?.reason, 'mock-abort');
  mockChild.cleanup();
});
