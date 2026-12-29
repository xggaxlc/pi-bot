/**
 * bash 长输出：超过 16KB 或 400 行即落完整文件，正文保留头（约 4KB）尾（约 12KB）+ 省略说明 + 文件路径。
 *
 * 覆盖：20KB / 超 400 行不足 16KB / 超 50KB / 非零退出 / 超时 / 中止（经真实 Harness）/ 中文多字节边界 /
 * 密钥在开头、省略段、跨分块边界的脱敏 / 脱敏失败删文件并隐藏路径（本机与远端）/ 不超限输出逐字不变且不留临时文件。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { boundOutput, OutputBuffer } from '@earendil-works/chord/output';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, Model, Models } from '@earendil-works/pi-ai';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bash-head-tail-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { REDACTED_MARKER } = await import('../src/domain/secrets.js');
const { createShellBashTool, createShellPlugin, BASH_OUTPUT_MAX_BYTES, BASH_OUTPUT_MAX_LINES } = await import(
  '../src/plugins/shell.js'
);
const {
  createStreamMeter,
  liveBashCallCountForTests,
  registerBashCall,
  forgetBashCall,
  scheduleBashCallAfterToolCleanup,
  setBashCallAfterToolGraceMsForTests,
  exceedsBashLimits,
} = await import('../src/plugins/bash-head-tail.js');

const ctx = { abortSignal: new AbortController().signal } as never;

/** Only spill files created by this test run are tracked and cleaned up. */
const ownedSpills = new Set<string>();

function trackSpill(p: string | undefined): string | undefined {
  if (p && path.basename(p).startsWith('pi-output-')) ownedSpills.add(p);
  return p;
}

function cleanupOwnedSpills(): void {
  for (const p of ownedSpills) {
    try {
      fs.rmSync(p, { force: true });
    } catch {
      // ignore
    }
    // Remove the per-spill `/tmp/tmp-*` dir only if it is now empty and directly inside os.tmpdir().
    try {
      const dir = path.dirname(p);
      if (path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith('tmp-')) {
        fs.rmdirSync(dir);
      }
    } catch {
      // ignore (non-empty or already removed)
    }
  }
}

after(() => {
  setBashCallAfterToolGraceMsForTests(undefined);
  cleanupOwnedSpills();
  fs.rmSync(data, { recursive: true, force: true });
});

type Diag = { severity: string; code?: string; message: string };
type ExecResult = {
  isError?: boolean;
  output?: Array<{ type: string; text?: string }>;
  structuredOutput?: { output: string; truncated: boolean; fullOutputPath?: string; exitCode: number };
  diagnostics?: Diag[];
};

function createBoundedBashApi(env: unknown, limits = {
  retain: 'tail' as const,
  maxLines: BASH_OUTPUT_MAX_LINES,
  maxBytes: BASH_OUTPUT_MAX_BYTES,
}) {
  const buffer = new OutputBuffer(limits);
  const diagnostics: Diag[] = [];
  const fullOutputDiags: string[] = [];
  const api = {
    env,
    outputWindow: { ...limits, minIntervalMs: 100, bytesPerSecond: 1024 * 1024 },
    output: (chunk: string | Uint8Array, skipped?: unknown) => {
      buffer.push(chunk, skipped as never);
    },
    retainedOutput: () => {
      const snap = buffer.snapshot();
      return { text: snap.text, truncated: snap.droppedBytes > 0 };
    },
    diagnostic: (diag: Diag) => {
      diagnostics.push(diag);
      if (diag?.code === 'full_output') {
        const m = /^Full output:\s*(.+)$/.exec(diag.message ?? '');
        if (m?.[1]) {
          fullOutputDiags.push(m[1].trim());
          trackSpill(m[1].trim());
        }
      }
    },
  };
  return {
    api: api as never,
    diagnostics,
    fullOutputDiags,
    /** Exactly what the model sees from a settled result: explicit `output` when present, else retained stream. */
    modelText: (res: ExecResult) =>
      res.output !== undefined
        ? res.output.filter((item) => item.type === 'text').map((item) => item.text ?? '').join('')
        : api.retainedOutput().text,
    retainedText: () => api.retainedOutput().text,
  };
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  const newlines = text.split('\n').length - 1;
  return text.endsWith('\n') ? newlines : newlines + 1;
}

function assertWithinLimits(text: string, label: string): void {
  const bytes = Buffer.byteLength(text, 'utf8');
  const lines = countLines(text);
  assert.ok(bytes <= BASH_OUTPUT_MAX_BYTES, `${label}: body bytes ${bytes} must be <= ${BASH_OUTPUT_MAX_BYTES}`);
  assert.ok(lines <= BASH_OUTPUT_MAX_LINES, `${label}: body lines ${lines} must be <= ${BASH_OUTPUT_MAX_LINES}`);
}

function assertHeadTailBody(
  body: string,
  headMarker: string,
  tailMarker: string,
  spillPath: string,
  label: string,
): void {
  assertWithinLimits(body, label);
  assert.ok(body.includes(headMarker), `${label}: body must keep the head marker`);
  assert.ok(body.includes(tailMarker), `${label}: body must keep the tail marker`);
  assert.ok(body.includes(spillPath), `${label}: body must mention the full output path`);
  assert.match(body, /省略|omitted/i, `${label}: body must state how much was omitted in the middle`);
  assert.ok(!body.includes('Full output:'), `${label}: omission note must be inline, not only a diagnostic`);
}

function spillPathOf(res: ExecResult, harness?: { fullOutputDiags: string[] }): string {
  const p = res.structuredOutput?.fullOutputPath ?? harness?.fullOutputDiags.at(-1);
  assert.ok(typeof p === 'string' && p.length > 0, `expected fullOutputPath, got: ${JSON.stringify(res.structuredOutput)}`);
  trackSpill(p);
  return p;
}

function makeScriptedModels(command: { command: string; timeout?: number }): Models {
  const model: Model<'openai-completions'> = {
    id: 'ht-model',
    name: 'HT Model',
    api: 'openai-completions',
    provider: 'fake',
    baseUrl: 'http://127.0.0.1:1/v1',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
  let turns = 0;
  const stream = () => {
    const s = new AssistantMessageEventStream();
    queueMicrotask(() => {
      turns += 1;
      const first = turns === 1;
      const msg: AssistantMessage = {
        role: 'assistant',
        api: 'openai-completions',
        provider: 'fake',
        model: 'ht-model',
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp: Date.now(),
        stopReason: first ? 'toolUse' : 'stop',
        content: first
          ? [{ type: 'toolCall', id: 'ht_call_1', name: 'bash', arguments: command }]
          : [{ type: 'text', text: 'finished' }],
      };
      s.push({ type: 'start', partial: msg });
      s.push({ type: 'done', reason: first ? 'toolUse' : 'stop', message: msg });
      s.end();
    });
    return s;
  };
  return {
    checkAuth: async () => ({ authenticated: true }),
    getAuth: async () => undefined,
    getModel: () => model,
    getModels: () => [model],
    stream,
    streamSimple: stream,
  } as unknown as Models;
}

async function runBashInHarness(command: { command: string; timeout?: number }, abortAfterMs?: number, envFactory?: (cwd: string) => unknown) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ht-cwd-'));
  const shellExt = createShellPlugin();
  const registry = createRegistry();
  registry.install(shellExt as never);
  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models: makeScriptedModels(command),
      registry,
      env: () => (envFactory ? envFactory(cwd) : new NodeExecutionEnv({ cwd })),
    } as never,
    BACKGROUND_CONTEXT,
  );
  try {
    const conv = await harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: { provider: 'fake', modelId: 'ht-model' },
          tools: [shellExt.tools![0] as never],
          extensions: [shellExt as never],
        },
      } as never,
      BACKGROUND_CONTEXT,
    );
    const sub = await conv.submit({ type: 'input', content: 'run' }, BACKGROUND_CONTEXT);
    if (abortAfterMs !== undefined) {
      await new Promise((r) => setTimeout(r, abortAfterMs));
      await conv.abort(BACKGROUND_CONTEXT);
    }
    await sub.wait(BACKGROUND_CONTEXT);
    const page = await conv.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT);
    const entry = page.items.find((e) => e.kind === 'pi.tool-result') as
      | { model: Array<{ content: Array<{ type: string; text?: string }>; isError: boolean }>; data?: { diagnostics?: Diag[] } }
      | undefined;
    assert.ok(entry, 'expected a pi.tool-result transcript entry');
    const msg = entry.model[0]!;
    const rawText = msg.content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
    // Strip only the trailing `<harness>` diagnostic block for body checks; keep fullText for leak checks.
    const body = rawText.replace(/\n?<harness>\n[\s\S]*?\n<\/harness>\s*$/, '');
    const diags = entry.data?.diagnostics ?? [];
    for (const d of diags) {
      const m = /^Full output:\s*(.+)$/.exec(d.message ?? '');
      if (m?.[1]) trackSpill(m[1].trim());
    }
    return { isError: msg.isError, body, fullText: rawText, diagnostics: diags, cwd };
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ byte / line thresholds

function nodeCmd(js: string): string {
  return `node -e "eval(Buffer.from('${Buffer.from(js, 'utf8').toString('base64')}', 'base64').toString('utf8'))"`;
}

test('bash head+tail: 20KB output (>16KB, <50KB) spills full file and body keeps head, tail and omission note', async () => {
  const tool = createShellBashTool();
  const env = new NodeExecutionEnv({ cwd: data });
  const { api, modelText } = createBoundedBashApi(env);
  const res = (await tool.execute(
    { command: nodeCmd("console.log('HEAD_MARK_20K'); for (let i = 1; i <= 210; i++) console.log(String(i).padStart(4, '0') + ':' + '中'.repeat(28)); console.log('TAIL_MARK_20K');") },
    api,
    ctx,
  )) as ExecResult;

  assert.equal(res.isError, undefined);
  assert.equal(res.structuredOutput?.exitCode, 0);
  assert.equal(res.structuredOutput?.truncated, true);
  const spillPath = spillPathOf(res);
  assert.ok(fs.existsSync(spillPath), 'spill file must exist for 20KB output');
  const fileText = fs.readFileSync(spillPath, 'utf8');
  assert.ok(fileText.includes('HEAD_MARK_20K') && fileText.includes('TAIL_MARK_20K'));
  assert.equal(fileText.split('\n').length - 1, 212, 'spill file must hold the complete output');

  const body = modelText(res);
  assertHeadTailBody(body, 'HEAD_MARK_20K', 'TAIL_MARK_20K', spillPath, '20KB');
  // Head ~4KB in UTF-8 bytes (3-byte Chinese chars mean fewer UTF-16 code units).
  const omitIdx = body.search(/省略|omitted/i);
  const omitByteOffset = Buffer.byteLength(body.slice(0, omitIdx), 'utf8');
  assert.ok(omitByteOffset >= 3000 && omitByteOffset <= 4200, `omission marker expected around 4KB (UTF-8 bytes), got byte offset ${omitByteOffset}`);
  assert.equal(res.structuredOutput?.output, body, 'structuredOutput.output must match the body shown to the model');
  assert.doesNotMatch(JSON.stringify(res.diagnostics ?? []), /code":"truncated"/, 'composed body must not be truncated again');
});

test('bash head+tail: >400 lines but <16KB spills file and keeps head + tail within 400 lines', async () => {
  const tool = createShellBashTool();
  const env = new NodeExecutionEnv({ cwd: data });
  const { api, modelText } = createBoundedBashApi(env);
  const res = (await tool.execute(
    { command: nodeCmd("for (let i = 1; i <= 650; i++) console.log('L' + String(i).padStart(4, '0'));") },
    api,
    ctx,
  )) as ExecResult;

  assert.equal(res.structuredOutput?.truncated, true);
  const spillPath = spillPathOf(res);
  const fileLines = fs.readFileSync(spillPath, 'utf8').trimEnd().split('\n');
  assert.equal(fileLines.length, 650, 'file must hold all 650 lines');
  const body = modelText(res);
  assertWithinLimits(body, '650 short lines');
  assert.ok(body.includes('L0001'), 'head line L0001 must be kept');
  assert.ok(body.includes('L0650'), 'tail line L0650 must be kept');
  assert.ok(body.includes(spillPath), 'body must include spill file path');
  assert.match(body, /省略|omitted/);
});

test('bash head+tail: >50KB and >2000 lines output keeps head and tail in body and full output in file', async () => {
  const tool = createShellBashTool();
  const env = new NodeExecutionEnv({ cwd: data });
  const { api, modelText } = createBoundedBashApi(env);
  const res = (await tool.execute(
    { command: nodeCmd("console.log('START_50K'); for (let i = 1; i <= 3000; i++) console.log(i + ':' + 'y'.repeat(20)); console.log('END_50K');") },
    api,
    ctx,
  )) as ExecResult;

  const spillPath = spillPathOf(res);
  const fileText = fs.readFileSync(spillPath, 'utf8');
  assert.ok(fileText.startsWith('START_50K\n') && fileText.trimEnd().endsWith('END_50K'));
  assertHeadTailBody(modelText(res), 'START_50K', 'END_50K', spillPath, '>50KB');
});

test('bash head+tail: exactly 400 lines and exactly 16KB are NOT spilled and stay byte-identical', async () => {
  const tool = createShellBashTool();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ht-boundary-'));
  const env = new NodeExecutionEnv({ cwd });
  let createTempCalls = 0;
  const spyingEnv = new Proxy(env, {
    get(target, prop, receiver) {
      if (prop === 'createTempFile' || prop === 'createTempDir') {
        return (...args: unknown[]) => {
          createTempCalls += 1;
          return Reflect.apply(Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown, target, args);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  try {
    // Exactly 400 lines with trailing newline
    const linesExpected = Array.from({ length: 400 }, (_, i) => `line-${i}`).join('\n') + '\n';
    const a1 = createBoundedBashApi(spyingEnv);
    const r1 = (await tool.execute(
      { command: nodeCmd(`process.stdout.write(${JSON.stringify(linesExpected)})`) },
      a1.api,
      ctx,
    )) as ExecResult;
    assert.equal(r1.structuredOutput?.truncated, false);
    assert.equal(r1.structuredOutput?.fullOutputPath, undefined);
    assert.equal(r1.structuredOutput?.output, linesExpected, '400 lines ending in newline must be byte-identical');
    assert.equal(r1.structuredOutput?.exitCode, 0);
    assert.deepEqual(a1.diagnostics, [], 'no truncation or full_output diagnostic when within limits');

    // Exactly 16384 bytes within 400 lines (no trailing newline)
    const raw16k = 'A'.repeat(16000) + 'B'.repeat(384);
    assert.equal(Buffer.byteLength(raw16k), BASH_OUTPUT_MAX_BYTES);
    const a2 = createBoundedBashApi(spyingEnv);
    const r2 = (await tool.execute(
      { command: nodeCmd(`process.stdout.write(${JSON.stringify(raw16k)})`) },
      a2.api,
      ctx,
    )) as ExecResult;
    assert.equal(r2.structuredOutput?.truncated, false);
    assert.equal(r2.structuredOutput?.fullOutputPath, undefined);
    assert.equal(r2.structuredOutput?.output, raw16k, 'exact 16KB output must be byte-identical');
    assert.equal(createTempCalls, 0, 'no temporary file or temp directory may be created for non-overflowing output');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ non-zero exit, timeout, abort

test('bash head+tail: non-overflowing outputs leave zero new files and zero new directories in TMPDIR', async () => {
  const fakeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ht-tmpdir-check-'));
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = fakeTmp;
  try {
    const tool = createShellBashTool();
    const env = new NodeExecutionEnv({ cwd: data });
    const cases = [
      "process.stdout.write('')",
      "console.log('small output')",
      `process.stdout.write(${JSON.stringify('x'.repeat(16384))})`,
      `process.stdout.write(${JSON.stringify(Array.from({ length: 400 }, (_, i) => `l${i}`).join('\n') + '\n')})`,
    ];
    for (const js of cases) {
      const { api, modelText } = createBoundedBashApi(env);
      const res = (await tool.execute({ command: nodeCmd(js) }, api, ctx)) as ExecResult;
      assert.equal(res.structuredOutput?.truncated, false);
      assert.equal(res.structuredOutput?.fullOutputPath, undefined);
      assert.equal(res.structuredOutput?.output, modelText(res));
    }
    assert.deepEqual(fs.readdirSync(fakeTmp), [], 'TMPDIR must remain completely empty (no files, no empty tmp-* directories)');
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
    fs.rmSync(fakeTmp, { recursive: true, force: true });
  }
});

test('bash head+tail: non-zero exit keeps head, tail, path, exitCode, isError and exit_code diagnostic', async () => {
  const tool = createShellBashTool();
  const env = new NodeExecutionEnv({ cwd: data });
  const { api, modelText, diagnostics } = createBoundedBashApi(env);
  const res = (await tool.execute(
    {
      command: nodeCmd("console.log('HEAD_FAIL_MARK'); for (let i = 0; i < 400; i++) console.log(i + ':' + 'z'.repeat(50)); console.log('TAIL_FAIL_MARK'); process.exitCode = 7;"),
    },
    api,
    ctx,
  )) as ExecResult;

  assert.equal(res.isError, true, 'non-zero exit must remain isError=true');
  assert.equal(res.structuredOutput?.exitCode, 7, 'exitCode must stay 7');
  assert.equal(res.structuredOutput?.truncated, true);
  const spillPath = spillPathOf(res);
  const fileText = fs.readFileSync(spillPath, 'utf8');
  assert.ok(fileText.includes('HEAD_FAIL_MARK') && fileText.includes('TAIL_FAIL_MARK'));
  trackSpill(spillPath);
  assertHeadTailBody(modelText(res), 'HEAD_FAIL_MARK', 'TAIL_FAIL_MARK', spillPath, 'exit 7');
  assert.ok(
    [...(res.diagnostics ?? []), ...diagnostics].some((d) => d.code === 'exit_code' && d.message.includes('7')),
    'exit_code diagnostic must be preserved',
  );
});

test('bash head+tail: direct execute timeout still throws Error with timeoutText and redacts any spill file', async () => {
  process.env.PI_BOT_PASSWORD = 'TimeoutSecretValue_1234567890abcdef';
  try {
    const tool = createShellBashTool();
    const env = new NodeExecutionEnv({ cwd: data });
    const { api, diagnostics, fullOutputDiags } = createBoundedBashApi(env);
    await assert.rejects(
      () =>
        tool.execute(
          {
            timeout: 1,
            command: nodeCmd("console.log(process.env.PI_BOT_PASSWORD); for (let i = 0; i < 1500; i++) console.log(i + ':' + 't'.repeat(20)); setTimeout(() => {}, 5000);"),
          },
          api,
          ctx,
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error, 'timeout must still throw an Error instance');
        assert.match(err.message, /超时 1s，已终止进程组/);
        assert.match(err.message, /需要更长时间请显式传 timeout 参数/);
        return true;
      },
    );
    const paths = fullOutputDiags.length > 0
      ? fullOutputDiags
      : diagnostics.filter((d) => d.code === 'full_output').map((d) => d.message.replace(/^Full output:\s*/, ''));
    for (const p of paths) {
      trackSpill(p);
      if (fs.existsSync(p)) {
        assert.ok(!fs.readFileSync(p, 'utf8').includes('TimeoutSecretValue_1234567890abcdef'), 'timeout spill must be redacted');
      }
    }
    assert.ok(
      !JSON.stringify(diagnostics).includes('TimeoutSecretValue_1234567890abcdef'),
      'timeout diagnostics must not contain secret',
    );
  } finally {
    delete process.env.PI_BOT_PASSWORD;
  }
});

test('bash head+tail: Harness timeout (>16KB before timeout) model result has head, tail, path and timeout error', async () => {
  assert.equal(liveBashCallCountForTests(), 0, 'state table must start empty');
  const r = await runBashInHarness(
    {
      timeout: 1,
      command: nodeCmd("console.log('TIMEOUT_HEAD_MARK'); let i = 0; setInterval(() => { for (let j = 0; j < 20; j++) console.log(++i + ':' + 'q'.repeat(30)); }, 5); setTimeout(() => {}, 10000);"),
    },
    undefined,
  );
  assert.equal(r.isError, true, 'timeout result must keep isError=true');
  assert.ok(
    r.diagnostics.some((d) => d.code === 'tool_error' && d.message.includes('超时 1s，已终止进程组')),
    `timeout diagnostic must be kept, got ${JSON.stringify(r.diagnostics)}`,
  );
  // Baseline timeout results carry no structuredOutput (and must NOT fabricate exitCode).
  assert.ok(!r.fullText.includes('"exitCode":1'), 'timeout must not fabricate exitCode=1');
  const pathMatch = r.fullText.match(/(?:\/tmp\/[^\s\n'"]*pi-output-[^\s\n'"]*\.log)/);
  assert.ok(pathMatch, `timeout body must include the spill file path, got tail of body: ${r.body.slice(-500)}`);
  const spillPath = trackSpill(pathMatch![1] ?? pathMatch![0])!;
  assert.ok(fs.existsSync(spillPath), 'timeout spill file must exist');
  assertHeadTailBody(r.body, 'TIMEOUT_HEAD_MARK', pathMatch![0], spillPath, 'harness timeout');
  assert.match(r.body, /:q{30}/, 'tail of timed-out output must be present');
  assert.equal(liveBashCallCountForTests(), 0, 'state table must be empty after afterTool consumes it');
});

test('bash head+tail: Harness abort after >16KB keeps head, tail, path, isError and aborted diagnostic', async () => {
  const r = await runBashInHarness(
    {
      timeout: 60,
      command: nodeCmd("console.log('ABORT_HEAD_MARK'); for (let i = 1; i <= 2200; i++) console.log(i + ':' + 'a'.repeat(10)); console.log('ABORT_TAIL_MARK'); setInterval(() => {}, 1000);"),
    },
    500,
  );
  assert.equal(r.isError, true, 'aborted result must keep isError=true');
  assert.ok(r.diagnostics.some((d) => d.code === 'aborted'), 'aborted diagnostic must be preserved');
  assert.equal(liveBashCallCountForTests(), 0, 'abort must leave live bash state table empty');
  assertHeadTailBody(r.body, 'ABORT_HEAD_MARK', 'ABORT_TAIL_MARK', r.fullText.match(/(?:\/tmp\/[^\s\n'"]*pi-output-[^\s\n'"]*\.log)/)?.[0] ?? '', 'abort');
  const spillPath = trackSpill(r.fullText.match(/(?:\/tmp\/[^\s\n'"]*pi-output-[^\s\n'"]*\.log)/)?.[0])!;
  assert.ok(fs.existsSync(spillPath), 'abort spill file must be retained on disk');
  const fileText = fs.readFileSync(spillPath, 'utf8');
  assert.ok(fileText.includes('ABORT_HEAD_MARK') && fileText.includes('ABORT_TAIL_MARK'));
});

test('bash head+tail: Harness abort of a nested bash call exposes head+tail+path via details and abort diagnostic', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ht-nested-'));
  process.env.PI_BOT_PASSWORD = 'NestedAbortSecret_998877665544';
  try {
    const shellExt = createShellPlugin();
    const { defineExtension, defineTool } = await import('@earendil-works/pi-durable');
    const { obj, str } = await import('@earendil-works/pi-schema');
    let nestedResult: unknown;
    let nestedBashTaskId: number | undefined;
    const driver = defineTool({
      name: 'nested_runner',
      description: 'nested',
      parameters: obj({ command: str() }),
      execute: async ({ command }, api, context) => {
        const handle = await api.executeTool('bash', { command, timeout: 60 }, context, { wait: false, key: 'nb' });
        nestedBashTaskId = Number(handle.taskId);
        const r = await handle.result(context);
        nestedResult = r;
        return { output: [{ type: 'text', text: 'driver done' }], details: { bash: JSON.parse(JSON.stringify(r)) } };
      },
    });
    const driverExt = defineExtension({ name: 'nested-driver', tools: [driver] });
    const model = {
      id: 'ht-model', name: 'HT', api: 'openai-completions', provider: 'fake', baseUrl: 'http://127.0.0.1:1/v1',
      reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096,
    };
    let turns = 0;
    const stream = () => {
      const s = new AssistantMessageEventStream();
      queueMicrotask(() => {
        turns += 1;
        const msg: AssistantMessage = {
          role: 'assistant', api: 'openai-completions', provider: 'fake', model: 'ht-model',
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          timestamp: Date.now(), stopReason: turns === 1 ? 'toolUse' : 'stop',
          content: turns === 1
            ? [{ type: 'toolCall', id: 'drv_call', name: 'nested_runner', arguments: { command: nodeCmd("console.log('NEST_HEAD', process.env.PI_BOT_PASSWORD); for (let i=0;i<1500;i++) console.log(i + ':xx'); console.log('NEST_TAIL'); setInterval(() => {}, 1000);") } }]
            : [{ type: 'text', text: 'ok' }],
        };
        s.push({ type: 'start', partial: msg });
        s.push({ type: 'done', reason: msg.stopReason === 'toolUse' ? 'toolUse' : 'stop', message: msg });
        s.end();
      });
      return s;
    };
    const models = {
      checkAuth: async () => ({ authenticated: true }), getAuth: async () => undefined,
      getModel: () => model, getModels: () => [model], stream, streamSimple: stream,
    } as unknown as Models;
    const registry = createRegistry();
    registry.install(shellExt as never);
    registry.install(driverExt as never);
    const harness = await Harness.open(new MemoryStorage(), { models, registry, env: () => new NodeExecutionEnv({ cwd }) } as never, BACKGROUND_CONTEXT);
    try {
      const conv = await harness.createConversation({
        ownership: { kind: 'ownerless' },
        agent: { model: { provider: 'fake', modelId: 'ht-model' }, tools: [driver, createShellBashTool()], extensions: [shellExt as never, driverExt as never] },
      } as never, BACKGROUND_CONTEXT);
      const sub = await conv.submit({ type: 'input', content: 'run' }, BACKGROUND_CONTEXT);
      for (let i = 0; i < 100 && nestedBashTaskId === undefined; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(nestedBashTaskId !== undefined, 'nested bash task id must be assigned');
      await new Promise((r) => setTimeout(r, 400));
      await harness.abortTask(nestedBashTaskId as never, BACKGROUND_CONTEXT);
      await sub.wait(BACKGROUND_CONTEXT);

      const nr = nestedResult as {
        isError?: boolean;
        details?: { output?: string; fullOutputPath?: string };
        diagnostics?: Array<{ code?: string; severity?: string; message?: string }>;
      } | undefined;
      assert.ok(nr, 'nested bash result must have settled');
      assert.equal(nr.isError, true, 'nested abort isError stays true');
      assert.ok(nr.diagnostics?.some((d) => d.code === 'aborted'), 'aborted diagnostic code must stay');
      // Harness's afterHarnessResult strips structuredOutput on slot-built abort results by upstream contract;
      // head+tail body, path and diagnostic message carry them instead.
      const details = nr.details;
      assert.ok(details && typeof details.output === 'string' && typeof details.fullOutputPath === 'string', `nested details must carry output and fullOutputPath, got ${JSON.stringify(nr).slice(0, 800)}`);
      const outText: string = details.output;
      const fullPath: string = details.fullOutputPath;
      assert.ok(outText.includes('NEST_HEAD') && outText.includes('NEST_TAIL'), 'nested output must keep head and tail');
      assert.ok(outText.includes(fullPath), 'nested output must include spill path');
      assert.ok(!JSON.stringify(nr).includes('NestedAbortSecret_998877665544'), 'nested result must not leak secret');
      const abortDiag = nr.diagnostics?.find((d) => d.code === 'aborted');
      assert.ok(abortDiag?.message?.includes(fullPath), 'aborted error message also names the file path for scripts');
      trackSpill(fullPath);
      assert.ok(fs.existsSync(fullPath), 'nested abort spill file must exist');
      assert.ok(!fs.readFileSync(fullPath, 'utf8').includes('NestedAbortSecret_998877665544'), 'nested abort file must be redacted');
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  } finally {
    delete process.env.PI_BOT_PASSWORD;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ------------------------------------------------------- lifecycle grace & edge cases

test('bash head+tail: command running LONGER than afterTool grace window still keeps head+tail+path on timeout and abort (no mid-run cleanup)', async () => {
  const shortGraceMs = 80;
  setBashCallAfterToolGraceMsForTests(shortGraceMs);
  try {
    // 1) Timeout after ~1000ms >> 80ms grace window: state must still be intact when afterTool runs.
    assert.equal(liveBashCallCountForTests(), 0);
    const t1 = await runBashInHarness(
      {
        timeout: 1,
        command: nodeCmd("console.log('LONG_TIMEOUT_HEAD'); for (let i=1;i<=600;i++) console.log('L'+i+'_'+'x'.repeat(40)); console.log('LONG_TIMEOUT_END'); setInterval(() => {}, 1000);"),
      },
      undefined,
    );
    assert.equal(t1.isError, true, 'long timeout isError=true');
    assert.ok(!t1.fullText.includes('"exitCode":1'), 'must not synthesize exitCode on timeout');
    assert.ok(t1.body.includes('LONG_TIMEOUT_HEAD') && t1.body.includes('LONG_TIMEOUT_END'), `timeout after >grace window must keep head+tail, got end: ${t1.body.slice(-200)}`);
    const sp1 = t1.fullText.match(/\/tmp\/[^\s\n'"]*pi-output-[^\s\n'"]*\.log/)?.[0];
    assert.ok(sp1 && t1.body.includes(sp1) && fs.existsSync(trackSpill(sp1)!), 'timeout after >grace window must keep spill path');
    assert.equal(liveBashCallCountForTests(), 0, 'state table must be empty after timeout settles');

    // 2) Abort after ~500ms >> 80ms grace window: state must still be intact when afterTool runs.
    const t2 = await runBashInHarness(
      {
        timeout: 60,
        command: nodeCmd("console.log('LONG_ABORT_HEAD'); for (let i=1;i<=600;i++) console.log('M'+i+'_'+'y'.repeat(40)); console.log('LONG_ABORT_END'); setInterval(() => {}, 1000);"),
      },
      500,
    );
    assert.equal(t2.isError, true, 'long abort isError=true');
    assert.ok(t2.diagnostics.some((d) => d.code === 'aborted'), 'aborted diagnostic preserved');
    assert.ok(t2.body.includes('LONG_ABORT_HEAD') && t2.body.includes('LONG_ABORT_END'), `abort after >grace window must keep head+tail, got end: ${t2.body.slice(-200)}`);
    const sp2 = t2.fullText.match(/\/tmp\/[^\s\n'"]*pi-output-[^\s\n'"]*\.log/)?.[0];
    assert.ok(sp2 && t2.body.includes(sp2) && fs.existsSync(trackSpill(sp2)!), 'abort after >grace window must keep spill path');
    assert.equal(liveBashCallCountForTests(), 0, 'state table must be empty after abort settles');
  } finally {
    setBashCallAfterToolGraceMsForTests(undefined);
  }
});

test('bash call state registry: NO timer is created while command runs; safety timer runs ONLY after explicit post-throw scheduling', () => {
  const originalSetTimeout = globalThis.setTimeout;
  let scheduled = 0;
  const fakeTimers: Array<() => void> = [];
  globalThis.setTimeout = ((fn: () => void) => {
    scheduled += 1;
    fakeTimers.push(fn);
    return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  const taskId = 'fake-grace-task-1';
  try {
    const dummyState: never = {} as never;
    registerBashCall(taskId, dummyState);
    assert.equal(scheduled, 0, 'registerBashCall must NEVER start a cleanup timer while command is running');
    assert.equal(liveBashCallCountForTests(), 1);
    // Even advancing hypothetical time cannot drop a running call because no timer exists for it.
    for (const f of fakeTimers) f();
    assert.equal(liveBashCallCountForTests(), 1, 'running call state must survive indefinitely');

    // Normal return forgets immediately with no timer.
    forgetBashCall(taskId);
    assert.equal(liveBashCallCountForTests(), 0);
    assert.equal(scheduled, 0, 'forgetBashCall must not start a timer');

    // Post-throw scheduling starts exactly one safety timer that eventually removes leftover state.
    registerBashCall(taskId, dummyState);
    assert.equal(scheduled, 0);
    scheduleBashCallAfterToolCleanup(taskId, 10_000);
    assert.equal(scheduled, 1, 'only scheduleBashCallAfterToolCleanup may schedule a safety timer');
    assert.equal(liveBashCallCountForTests(), 1);
    for (const f of fakeTimers.splice(0)) f();
    assert.equal(liveBashCallCountForTests(), 0, 'safety timer cleans leftover state if afterTool never runs');

    // forgetBashCall cancels a pending safety timer (no leak, no double delete).
    registerBashCall(taskId, dummyState);
    scheduleBashCallAfterToolCleanup(taskId, 10_000);
    assert.equal(scheduled, 2);
    forgetBashCall(taskId);
    assert.equal(liveBashCallCountForTests(), 0);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    forgetBashCall(taskId);
  }
});

test('bash head+tail: rawMeter counts raw bytes on Uint8Array chunks without UTF-8 replacement-char inflation', () => {
  const m = createStreamMeter();
  // Encode Chinese text and split each 3-byte char across chunk boundaries.
  const full = '中文字符边界测试'.repeat(100);
  const bytes = Buffer.from(full, 'utf8');
  for (let i = 0; i < bytes.length; i += 2) {
    m.push(new Uint8Array(bytes.subarray(i, i + 2)));
  }
  const snap = m.snapshot();
  assert.equal(snap.bytes, bytes.byteLength, `byte count must be exact ${bytes.byteLength}, got ${snap.bytes}`);
  assert.equal(exceedsBashLimits(snap), false);

  // Raw bytes just over 16KB with trailing multibyte char split across chunks are still counted exactly.
  const m2 = createStreamMeter();
  const raw = Buffer.concat([Buffer.from('a'.repeat(16382)), Buffer.from('中', 'utf8')]);
  m2.push(new Uint8Array(raw.subarray(0, 16384)));
  m2.push(new Uint8Array(raw.subarray(16384)));
  assert.equal(m2.snapshot().bytes, 16385);
  assert.equal(exceedsBashLimits(m2.snapshot()), true, '16385 raw bytes exceeds 16KB by exactly 1 byte');
});

test('bash head+tail: raw output <=16KB but redacted placeholders push it over 16KB: no spill file, body keeps head+tail, note never claims file lost', async () => {
  // Raw is 6784 bytes (well under 16KB), redaction expands each 4-char secret to 10-char [REDACTED] -> 16768 bytes.
  const shortSecret = 'q9w8';
  process.env.PI_BOT_PASSWORD = shortSecret;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ht-redexp-'));
  try {
    const env = new NodeExecutionEnv({ cwd });
    const tool = createShellBashTool();
    const { api, modelText } = createBoundedBashApi(env);
    const js = `const line = ${JSON.stringify(shortSecret)}.repeat(13) + '\\n'; process.stdout.write(line.repeat(128));`;
    const res = (await tool.execute({ command: nodeCmd(js) }, api, ctx)) as ExecResult;
    const body = res.structuredOutput?.output ?? modelText(res);
    assert.ok(!body.includes(shortSecret), 'body must not leak the secret');
    assert.equal(res.structuredOutput?.fullOutputPath, undefined, 'no spill file should exist when raw output was <=16KB');
    assert.ok(!res.diagnostics?.some((d) => d.code === 'full_output'), 'no full_output diagnostic when no spill file');
    assert.ok(res.structuredOutput?.truncated === true, 'body is a head+tail truncation of redacted text');
    assert.ok(Buffer.byteLength(body, 'utf8') <= BASH_OUTPUT_MAX_BYTES, 'body within 16KB');
    assert.ok(body.includes('q9w8'.slice(0, 0) + REDACTED_MARKER.repeat(3)), 'head from start kept');
    assert.ok(body.includes(REDACTED_MARKER + '\n') || body.trimEnd().endsWith(REDACTED_MARKER), 'tail from end kept');
    assert.ok(!body.includes('路径已隐藏') && !body.includes('未能安全保留'), `note must NOT claim a file failed to be saved when no file was ever created: ${body.match(/…（[^）]+）…/)?.[0]}`);
    assert.ok(!body.includes('省略 0B'), 'note must never say 省略 0B');
    assert.equal(liveBashCallCountForTests(), 0);
  } finally {
    delete process.env.PI_BOT_PASSWORD;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('bash head+tail: raw output >16KB but redacted text fits within 16KB: spill file kept and body shows COMPLETE redacted content without fake omission', async () => {
  // Raw 28356 bytes (151 lines) -> redacted ~14856 bytes (151 lines), which fits under 16KB / 400 lines.
  const longSecret = 'mySecretTokenValue12';
  process.env.PI_BOT_PASSWORD = longSecret;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ht-redshrink-'));
  try {
    const env = new NodeExecutionEnv({ cwd });
    const tool = createShellBashTool();
    const { api, modelText } = createBoundedBashApi(env);
    const js = `const line = (${JSON.stringify(longSecret)} + ' ').repeat(9).trimEnd() + '\\n'; process.stdout.write(line.repeat(150) + 'END_SHRINK_OK\\n');`;
    const res = (await tool.execute({ command: nodeCmd(js) }, api, ctx)) as ExecResult;
    const body = res.structuredOutput?.output ?? modelText(res);
    const spillPath = spillPathOf(res);
    assert.ok(fs.existsSync(spillPath), 'spill file exists for >16KB raw output');
    trackSpill(spillPath);
    assert.ok(!body.includes(longSecret) && !body.includes('省略'), `body must be complete redacted text with no omission note, got mid: ${body.slice(100, 260)}`);
    assert.ok(!body.includes('省略 0'), 'must never print 省略 0B / 0 行');
    assert.ok(body.trimEnd().endsWith('END_SHRINK_OK'), 'tail end marker present');
    assert.equal(body.trim().split('\n').length, 151, 'all 151 redacted lines present in body');
    assert.equal(res.structuredOutput?.truncated, false, 'truncated=false because nothing was omitted from body');
    assert.equal(res.structuredOutput?.fullOutputPath, spillPath, 'fullOutputPath still points to spill file');
    assert.ok(body.includes(REDACTED_MARKER), 'secret replaced with redaction marker');
    assert.equal(liveBashCallCountForTests(), 0);
  } finally {
    delete process.env.PI_BOT_PASSWORD;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('bash head+tail: non-timeout/non-abort exec failure (code unknown, >16KB, spill file) via Harness keeps short tool_error message and puts head+tail+path in body', async () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ht-ssherr-'));
  const spillFile = path.join(spillDir, 'pi-output-ssherr-sim.log');
  const fakeEnv: any = {
    id: 'pi-env:fake-ssh-box',
    cwd: data,
    exec: async (_command: string, opts: any, ctx: any) => {
      // Simulate remote ssh session dropping after producing >16KB of output.
      // Write a real local spill file (created by our test, tracked & cleaned) as the spill content on that machine.
      const head = 'ERR_REAL_HEAD\n';
      const lines = Array.from({ length: 1600 }, (_, i) => `line_${i}_` + 'z'.repeat(12)).join('\n');
      const tail = 'ERR_REAL_TAIL\n';
      const full = head + lines + '\n' + tail;
      fs.writeFileSync(spillFile, full);
      const chunkSize = 8192;
      for (let off = 0; off < full.length; off += chunkSize) {
        opts.onOutput(full.slice(off, off + chunkSize), ctx, { skipped: { bytes: 0, lines: 0 } });
      }
      const err = Object.assign(new Error('SSH connection closed unexpectedly'), { code: 'unknown', spillPath: spillFile });
      return { ok: false, error: err };
    },
    fileInfo: async (_p: string) => ({
      ok: true,
      value: { name: path.basename(spillFile), path: spillFile, kind: 'file', size: fs.statSync(spillFile).size, mtimeMs: 1 },
    }),
    readTextFile: async (_p: string) => ({ ok: true, value: fs.readFileSync(spillFile, 'utf8') }),
  };
  trackSpill(spillFile);
  assert.equal(liveBashCallCountForTests(), 0, 'state table starts empty');
  try {
    const r = await runBashInHarness({ command: 'ssh remote-big', timeout: 60 }, undefined, () => fakeEnv);
    assert.equal(r.isError, true, 'isError must be true');
    const toolErr = r.diagnostics.find((d) => d.code === 'tool_error');
    assert.ok(toolErr, `expected tool_error diagnostic, got ${JSON.stringify(r.diagnostics)}`);
    assert.ok(toolErr!.message.includes('SSH connection closed unexpectedly'), `tool_error must keep original error text, got: ${toolErr!.message.slice(0, 200)}`);
    assert.ok(toolErr!.message.length < 200, `tool_error message must stay short (only error reason), got length ${toolErr!.message.length}`);
    assert.ok(!toolErr!.message.includes('ERR_REAL_HEAD') && !toolErr!.message.includes('line_800_'), 'tool_error must NOT contain body lines');
    // Body (<harness>) must hold head + tail + spill path and stay within limits.
    assert.ok(r.body.includes('ERR_REAL_HEAD'), 'body before <harness> must keep ERR_REAL_HEAD');
    assert.ok(r.body.includes('ERR_REAL_TAIL'), 'body before <harness> must keep ERR_REAL_TAIL');
    assert.ok(r.body.includes(spillFile) || r.fullText.includes(spillFile), 'spill path must be visible in body/harness info');
    assertWithinLimits(r.body, 'harness ssh error body');
    assert.ok(Buffer.byteLength(r.body, 'utf8') < BASH_OUTPUT_MAX_BYTES, 'body before <harness> fits under 16KB');
    assert.ok(!r.fullText.includes('"exitCode"'), 'no fabricated exitCode in error result');
    assert.equal(liveBashCallCountForTests(), 0, 'live state table must be empty after Harness settles');
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
    cleanupOwnedSpills();
  }
});

// ------------------------------------------------------------------ UTF-8 boundaries

test('bash head+tail: Chinese multibyte characters at cut boundaries are never split into U+FFFD', async () => {
  const tool = createShellBashTool();
  const env = new NodeExecutionEnv({ cwd: data });
  for (const [index, command] of [
    // One giant line of 3-byte characters (>16KB single line)
    nodeCmd("process.stdout.write('开'.repeat(8000) + 'END_MULTIBYTE')"),
    // Lines of varying Chinese lengths crossing 4KB and tail cut points
    nodeCmd("console.log('HEAD_中文行'); for (let i=0;i<900;i++) console.log('第' + i + '行：' + '字'.repeat(i % 23)); console.log('TAIL_中文行')"),
  ].entries()) {
    const { api, modelText } = createBoundedBashApi(env);
    const res = (await tool.execute({ command }, api, ctx)) as ExecResult;
    const body = modelText(res);
    const spillPath = spillPathOf(res);
    assert.ok(!body.includes('\uFFFD'), 'body must never contain U+FFFD from a split UTF-8 character');
    assertWithinLimits(body, 'utf8');
    assert.ok(!fs.readFileSync(spillPath, 'utf8').includes('\uFFFD'), 'file must decode cleanly without U+FFFD');
    if (index === 0) {
      assert.ok(body.startsWith('开'.repeat(10)), 'head must start at the very beginning');
      assert.ok(body.includes('END_MULTIBYTE'), 'tail must include the exact end');
    } else {
      assert.ok(body.includes('HEAD_中文行') && body.includes('TAIL_中文行'));
    }
  }
});

// ------------------------------------------------------------------ secret redaction

test('bash head+tail: secrets in head, omitted middle and across chunk boundaries are redacted in body AND file', async () => {
  const secret = 'CrossChunkSecret_9876543210_ABCDEFGH';
  process.env.PI_BOT_PASSWORD = secret;
  try {
    const tool = createShellBashTool();
    const env = new NodeExecutionEnv({ cwd: data });
    const { api, modelText } = createBoundedBashApi(env);
    const cleanScript = [
      'const s = process.env.PI_BOT_PASSWORD;',
      'process.stdout.write("HEAD_SECRET=" + s + "\\n");',
      'const prefixLen = "HEAD_SECRET=".length + s.length + 1;',
      'process.stdout.write("x".repeat(262144 - prefixLen));',
      'process.stdout.write(s.slice(0, 10));',
      'setTimeout(() => {',
      '  process.stdout.write(s.slice(10) + "\\n");',
      '  process.stdout.write("z".repeat(20000) + "\\n");',
      '  process.stdout.write("END_TAIL_SECRET=" + s + "\\n");',
      '}, 50);',
    ].join('\n');
    const res = (await tool.execute({ command: nodeCmd(cleanScript) }, api, ctx)) as ExecResult;
    const spillPath = spillPathOf(res);
    const fileText = fs.readFileSync(spillPath, 'utf8');
    const body = modelText(res);
    const wholeResult = JSON.stringify(res) + body;

    assert.ok(!wholeResult.includes(secret), 'secret leaked in body / structuredOutput / diagnostics');
    assert.ok(!fileText.includes(secret), 'secret leaked in spill file (including 256KB chunk boundary)');
    assert.ok(body.includes(REDACTED_MARKER) && fileText.includes(REDACTED_MARKER), 'both body and file must contain redaction marker');
    assert.ok(body.includes('HEAD_SECRET=') && body.includes('END_TAIL_SECRET='), 'redacted head and tail context remain');
    assert.ok(fileText.startsWith('HEAD_SECRET=' + REDACTED_MARKER), 'file head redacted');
  } finally {
    delete process.env.PI_BOT_PASSWORD;
  }
});

test('bash head+tail: local redaction failure deletes spill file and hides path everywhere (body still redacted head+tail)', async () => {
  const secret = 'LocalFailClosedSecret_1122334455';
  process.env.PI_BOT_PASSWORD = secret;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-spill-symlink-'));
  const targetFile = path.join(dir, 'real.log');
  const symlinkSpill = path.join(dir, 'pi-output-symlink.log');
  try {
    // A symlink is refused by redactOneSpillFile (lstat.isSymbolicLink) → fail closed.
    fs.writeFileSync(targetFile, 'original');
    fs.symlinkSync(targetFile, symlinkSpill);
    const tool = createShellBashTool();
    const rawOutput = 'H_FAILCLOSED\n' + 'm'.repeat(25000) + '\nT_FAILCLOSED ' + secret + '\n';
    const env = {
      id: 'node:local',
      cwd: dir,
      exec: async (_cmd: string, options?: { onOutput?: (t: string, ctx: unknown, info: { stream: string }) => void }) => {
        options?.onOutput?.(rawOutput, ctx, { stream: 'stdout' });
        return { ok: true as const, value: { exitCode: 0, spillPath: symlinkSpill } };
      },
    };
    const { api, modelText } = createBoundedBashApi(env);
    const res = (await tool.execute({ command: 'fake' }, api, ctx)) as ExecResult;
    const body = modelText(res);
    const combined = JSON.stringify(res) + body + JSON.stringify(res.diagnostics ?? []);

    assert.equal(fs.existsSync(symlinkSpill), false, 'failed symlink spill path must be removed');
    assert.equal(fs.existsSync(targetFile), true, 'symlink target must not be touched');
    assert.equal(res.structuredOutput?.fullOutputPath, undefined, 'fullOutputPath must be hidden on redaction failure');
    assert.ok(!combined.includes(symlinkSpill), 'failed spill path must not appear anywhere in result/diagnostics/body');
    assert.ok(!combined.includes(secret), 'secret must never leak even when redaction fails');
    assert.match(combined, /路径已隐藏|未能安全保留|隐藏路径/, 'must explain that full output path is hidden');
    assert.ok(body.includes('H_FAILCLOSED') && body.includes('T_FAILCLOSED'), 'body must still keep redacted head and tail');
    assertWithinLimits(body, 'fail closed body');
  } finally {
    delete process.env.PI_BOT_PASSWORD;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ remote ExecutionEnv

type RemoteFakeState = {
  content: string;
  sizeOverride?: number;
  failWrite?: boolean;
  failRead?: boolean;
  files: Map<string, string>;
};

function fakeRemoteEnvWithSpill(spillPath: string, rawContent: string, stateOverrides: Partial<RemoteFakeState> = {}) {
  const files = new Map<string, string>(rawContent ? [[spillPath, rawContent]] : []);
  const state: RemoteFakeState = { content: rawContent, files, ...stateOverrides };
  const calls = { writeFile: 0, renameFile: 0, remove: 0, readTextFile: 0, execSpill: undefined as unknown };
  const env = {
    id: 'pi-env:dev-vps',
    cwd: '/srv/app',
    exec: async (_command: string, options?: {
      onOutput?: (text: string, context: unknown, info: { stream: 'stdout' }) => void;
      spill?: unknown;
      window?: unknown;
    }) => {
      calls.execSpill = options?.spill;
      const raw = state.files.get(spillPath) ?? rawContent;
      options?.onOutput?.(raw, ctx, { stream: 'stdout' });
      return { ok: true as const, value: { exitCode: 0, spillPath } };
    },
    fileInfo: async (p: string) => ({
      ok: true as const,
      value: { name: path.basename(p), path: p, kind: 'file', size: state.sizeOverride ?? Buffer.byteLength(files.get(p) ?? '', 'utf8'), mtimeMs: 1 },
    }),
    readTextFile: async (p: string) => {
      calls.readTextFile += 1;
      if (state.failRead) return { ok: false as const, error: { code: 'unknown', message: 'read failed', path: p } };
      return { ok: true as const, value: files.get(p) ?? '' };
    },
    writeFile: async (p: string, content: string) => {
      calls.writeFile += 1;
      if (state.failWrite) return { ok: false as const, error: { code: 'unknown', message: 'write failed', path: p } };
      files.set(p, content);
      return { ok: true as const, value: undefined };
    },
    renameFile: async (from: string, to: string) => {
      calls.renameFile += 1;
      const v = files.get(from);
      if (v === undefined) return { ok: false as const, error: { code: 'unknown', message: 'missing tmp', path: from } };
      files.set(to, v);
      files.delete(from);
      return { ok: true as const, value: undefined };
    },
    remove: async (p: string) => {
      calls.remove += 1;
      files.delete(p);
      return { ok: true as const, value: undefined };
    },
  };
  return { env, calls, files };
}

test('bash head+tail: remote session (>16KB, with secret) spills via env, redacts on remote and body keeps head+tail+path', async () => {
  const secret = 'RemoteHeadTailSecret_5566778899';
  process.env.PI_BOT_PASSWORD = secret;
  const remoteSpill = '/tmp/remote-head-tail-test-spill.log';
  const rawContent = `REMOTE_HEAD\nbefore ${secret} after\n` + 'r'.repeat(25000) + `\nREMOTE_TAIL ${secret}\n`;
  try {
    const { env, calls, files } = fakeRemoteEnvWithSpill(remoteSpill, rawContent);
    assert.equal(fs.existsSync(remoteSpill), false, 'precondition: remote path must not exist locally');
    const tool = createShellBashTool();
    const { api, modelText } = createBoundedBashApi(env);
    const res = (await tool.execute({ command: 'cat big' }, api, ctx)) as ExecResult;

    const body = modelText(res);
    assert.equal(res.structuredOutput?.fullOutputPath, remoteSpill);
    assert.equal(res.structuredOutput?.exitCode, 0);
    assert.ok(res.structuredOutput?.truncated);
    assertHeadTailBody(body, 'REMOTE_HEAD', 'REMOTE_TAIL', remoteSpill, 'remote spill');
    assert.ok(!body.includes(secret), 'secret must not appear in remote body');
    assert.ok(!JSON.stringify(res).includes(secret), 'secret must not appear anywhere in result');
    const finalRemoteFile = files.get(remoteSpill) ?? '';
    assert.ok(finalRemoteFile.length > 0 && !finalRemoteFile.includes(secret), 'remote spill file must be redacted on remote');
    assert.ok(calls.renameFile >= 0);
    assert.ok(!fs.existsSync(remoteSpill), 'remote path must never be written to local fs');
    assert.deepEqual(calls.execSpill, { afterBytes: BASH_OUTPUT_MAX_BYTES, afterLines: BASH_OUTPUT_MAX_LINES });
  } finally {
    delete process.env.PI_BOT_PASSWORD;
  }
});

test('bash head+tail: remote redaction failure removes remote file and hides path from body + structuredOutput', async () => {
  const secret = 'RemoteFailClosedSecret_99887766';
  process.env.PI_BOT_PASSWORD = secret;
  const remoteSpill = '/tmp/remote-failclosed-spill.log';
  const rawContent = `R_HEAD_OK\n${secret}\n` + 'q'.repeat(25000) + `\nR_TAIL_OK\n`;
  const { env, calls, files } = fakeRemoteEnvWithSpill(remoteSpill, rawContent, { failWrite: true });
  const tool = createShellBashTool();
  const { api, modelText, diagnostics } = createBoundedBashApi(env);
  const res = (await tool.execute({ command: 'cat big' }, api, ctx)) as ExecResult;

  const body = modelText(res);
  const combined = JSON.stringify(res) + body + JSON.stringify(diagnostics);
  assert.equal(res.structuredOutput?.fullOutputPath, undefined);
  assert.ok(!combined.includes(remoteSpill), `remote failed spill path must be hidden everywhere: ${combined}`);
  assert.ok(!combined.includes(secret), 'secret must not leak');
  assert.equal(files.has(remoteSpill), false, 'remote spill file must be deleted');
  assert.ok(calls.remove >= 1, 'must call env.remove on remote spill');
  assert.ok(body.includes('R_HEAD_OK') && body.includes('R_TAIL_OK'), 'remote fail-closed body still keeps redacted head+tail');
  assert.match(combined, /路径已隐藏|未能安全保留|隐藏路径/);
});

test('bash head+tail: small remote output creates no file and stays byte-identical', async () => {
  const remoteSpill = '/tmp/should-not-be-created.log';
  const { env, calls, files } = fakeRemoteEnvWithSpill(remoteSpill, '', {});
  const smallEnv = {
    ...env,
    exec: async (_command: string, options?: { onOutput?: (text: string, context: unknown, info: { stream: 'stdout' }) => void }) => {
      options?.onOutput?.('hello remote\n', ctx, { stream: 'stdout' });
      return { ok: true as const, value: { exitCode: 0 } };
    },
  };
  const tool = createShellBashTool();
  const { api, diagnostics } = createBoundedBashApi(smallEnv);
  const res = (await tool.execute({ command: 'echo hello' }, api, ctx)) as ExecResult;
  assert.equal(res.structuredOutput?.output, 'hello remote\n');
  assert.equal(res.structuredOutput?.truncated, false);
  assert.equal(res.structuredOutput?.fullOutputPath, undefined);
  assert.deepEqual(res.diagnostics ?? [], []);
  assert.deepEqual(diagnostics, []);
  assert.equal(calls.fileInfo, undefined);
  assert.equal(files.has(remoteSpill), false);
});

test('bash head+tail: remote session abort via real Harness (pi-env style remote) redacts remote file and model body keeps head, tail and path', async () => {
  const secret = 'NestedAbortSecret_998877665544';
  process.env.PI_BOT_PASSWORD = secret;
  const backing = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-remote-h-abort-'));
  const spillFile = path.join(backing, 'pi-output-sim-abort.log');
  const remotePath = spillFile;
  trackSpill(remotePath);
  const remoteEnv: any = {
    id: 'pi-env:remote-harness-abort-sim',
    cwd: backing,
    exec: async (_cmd: string, opts: any, ctx: any) => {
      const head = `REMOTE_H_ABORT_HEAD\n${secret}\n`;
      const mid = Array.from({ length: 1800 }, (_, i) => `RH_${i}_` + 'm'.repeat(12)).join('\n') + '\n';
      const tail = 'REMOTE_H_ABORT_TAIL';
      fs.writeFileSync(spillFile, head + mid + tail);
      opts.onOutput(head + mid, ctx, { skipped: { bytes: 0, lines: 0 } });
      // Keep running until abort signal fires (like a long-running remote shell command).
      await new Promise<void>((resolve) => {
        if (ctx?.abortSignal?.aborted) return resolve();
        ctx?.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
        setTimeout(resolve, 5000).unref?.();
      });
      opts.onOutput(tail, ctx, { skipped: { bytes: 0, lines: 0 } });
      fs.appendFileSync(spillFile, tail);
      return { ok: false, error: { code: 'aborted', message: 'aborted', spillPath: remotePath } };
    },
    fileInfo: async () => ({ ok: true, value: { name: path.basename(spillFile), path: remotePath, kind: 'file', size: fs.statSync(spillFile).size, mtimeMs: 1 } }),
    readTextFile: async () => ({ ok: true, value: fs.readFileSync(spillFile, 'utf8') }),
    writeFile: async (_p: string, content: string) => {
      fs.writeFileSync(spillFile, content);
      return { ok: true, value: undefined };
    },
    renameFile: async () => ({ ok: true, value: undefined }),
    remove: async () => ({ ok: true, value: undefined }),
  };
  assert.equal(liveBashCallCountForTests(), 0);
  try {
    const r = await runBashInHarness({ command: 'remote-slow', timeout: 60 }, 400, () => remoteEnv);
    assert.equal(r.isError, true, 'aborted remote Harness result isError=true');
    assert.ok(r.diagnostics.some((d) => d.code === 'aborted'), 'aborted diagnostic kept');
    assert.ok(r.body.includes('REMOTE_H_ABORT_HEAD') && r.body.includes('REMOTE_H_ABORT_TAIL'), `model body before <harness> must keep head+tail, got tail: ${r.body.slice(-200)}`);
    assert.ok(r.body.includes(remotePath) || r.fullText.includes(remotePath), 'remote spill path surfaced');
    assert.ok(!r.fullText.includes(secret), 'secret must not appear anywhere in model-visible result');
    const diskText = fs.readFileSync(spillFile, 'utf8');
    assert.ok(!diskText.includes(secret), 'remote spill file redacted on abort');
    assert.equal(liveBashCallCountForTests(), 0, 'state table empty after abort');
  } finally {
    delete process.env.PI_BOT_PASSWORD;
    fs.rmSync(backing, { recursive: true, force: true });
    cleanupOwnedSpills();
  }
});

// Sanity check boundOutput helper itself used in expectations
test('sanity: boundOutput line accounting matches pi-durable limit semantics', () => {
  const r = boundOutput('a\n'.repeat(401), { retain: 'tail', maxLines: 400, maxBytes: 16384 });
  assert.ok(r.droppedBytes > 0);
});

test('bash head+tail: real pi-env daemon environment (RemoteExecutionEnv) 20KB with secret keeps head+tail, redacts remote file, and exact 16KB creates no file', async () => {
  const { Connection, RemoteExecutionEnv, localDaemon } = await import('@earendil-works/pi-env');
  const binary = localDaemon();
  if (!binary || !fs.existsSync(binary)) return;
  const secret = '{{SECRET_m6svzlal}}';
  process.env.PI_BOT_PASSWORD = secret;
  const remoteCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-real-daemon-'));
  const connection = new Connection({ command: [binary] });
  try {
    const realEnv = new RemoteExecutionEnv({ connection, id: 'node:local', cwd: remoteCwd });
    // Use id 'pi-env:...' with matching services so scope resolution passes; node:local also works with default services.
    const tool = createShellBashTool();
    const { api, modelText } = createBoundedBashApi(realEnv);
    const command = nodeCmd("console.log('DAEMON_HEAD'); console.log(process.env.PI_BOT_PASSWORD); for (let i=0;i<1500;i++) console.log(i + ':' + 'w'.repeat(20)); console.log('DAEMON_TAIL')");
    const res = (await tool.execute({ command, timeout: 30 }, api, ctx)) as ExecResult;
    const spillPath = spillPathOf(res);
    assert.ok(fs.existsSync(spillPath), 'daemon spill file exists on same host (loopback daemon)');
    trackSpill(spillPath);
    const body = modelText(res);
    assertHeadTailBody(body, 'DAEMON_HEAD', 'DAEMON_TAIL', spillPath, 'real pi-env daemon');
    const fileText = fs.readFileSync(spillPath, 'utf8');
    assert.ok(!fileText.includes(secret) && !body.includes(secret), 'secret redacted in body and daemon file');

    // Exact 16KB through real daemon: no temp file.
    const { api: api2 } = createBoundedBashApi(realEnv);
    const res2 = (await tool.execute({ command: nodeCmd("process.stdout.write('a'.repeat(16384))") }, api2, ctx)) as ExecResult;
    assert.equal(res2.structuredOutput?.truncated, false);
    assert.equal(res2.structuredOutput?.fullOutputPath, undefined);
  } finally {
    delete process.env.PI_BOT_PASSWORD;
    await connection.close();
    fs.rmSync(remoteCwd, { recursive: true, force: true });
  }
});
