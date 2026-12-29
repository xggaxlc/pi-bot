import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { OutputBuffer } from '@earendil-works/chord/output';
import { validateToolArguments } from '@earendil-works/pi-ai/utils/validation';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-p0-ergonomics-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const {
  BASH_OUTPUT_MAX_BYTES,
  BASH_OUTPUT_MAX_LINES,
  createShellBashTool,
} = await import('../src/plugins/shell.js');
const { REMOTE_OUTPUT_MAX_BYTES, executeRemoteBash } = await import('../src/plugins/remote-tools.js');
const { saveEnvironments } = await import('../src/domain/environments.js');
const { editTool, findClosestSnippet } = await import('../src/plugins/coding/file-tools.js');

const ownedSpillFiles = new Set<string>();
const cleanupOwnedSpills = () => {
  for (const file of ownedSpillFiles) {
    try {
      fs.rmSync(file, { force: true });
      const dir = path.dirname(file);
      if (path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith('tmp-') && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
      }
    } catch {
      // ignore best-effort temp cleanup
    }
  }
  ownedSpillFiles.clear();
};

after(async () => {
  cleanupOwnedSpills();
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const ctx = BACKGROUND_CONTEXT;

function createBoundedBashApi(env: unknown, limits: { retain: 'tail'; maxLines: number; maxBytes: number }) {
  const buffer = new OutputBuffer(limits);
  const diagnostics: Array<{ severity: string; code?: string; message: string }> = [];
  return {
    api: {
      env,
      outputWindow: { ...limits, minIntervalMs: 100, bytesPerSecond: 1024 * 1024 },
      output: (chunk: string | Uint8Array, skipped?: unknown) => {
        buffer.push(chunk, skipped as never);
      },
      retainedOutput: () => {
        buffer.end();
        const snap = buffer.snapshot();
        return { text: snap.text, truncated: snap.droppedBytes > 0 };
      },
      diagnostic: (diag: { severity: string; code?: string; message: string }) => {
        diagnostics.push(diag);
      },
    } as never,
    diagnostics,
  };
}

// ------------------------------------------------------------------ 1. bash 400L / 16KB

test('bash: outputLimits clamps at 400 lines / 16KB and appends diagnostic when between 16KB and 50KB', async () => {
  assert.equal(BASH_OUTPUT_MAX_LINES, 400);
  assert.equal(BASH_OUTPUT_MAX_BYTES, 16 * 1024);

  const tool = createShellBashTool();
  assert.deepEqual(tool.outputLimits, {
    retain: 'tail',
    maxLines: 400,
    maxBytes: 16 * 1024,
  });

  const env = new NodeExecutionEnv({ cwd: data });

  // 1a. > 400 lines (500 short lines, < 16KB) -> spills to a full file and keeps head + omission note + tail.
  const apiLines = createBoundedBashApi(env, { retain: 'tail', maxLines: BASH_OUTPUT_MAX_LINES, maxBytes: BASH_OUTPUT_MAX_BYTES });
  const resLines = (await (tool as any).execute(
    { command: 'node -e "for (let i = 1; i <= 500; i++) console.log(\'line-\' + i);"' },
    apiLines.api,
    ctx,
  )) as {
    structuredOutput: { output: string; truncated: boolean; fullOutputPath?: string; exitCode: number };
    diagnostics?: Array<{ code?: string; message: string }>;
  };
  assert.equal(resLines.structuredOutput.exitCode, 0);
  assert.equal(resLines.structuredOutput.truncated, true);
  assert.ok(typeof resLines.structuredOutput.fullOutputPath === 'string');
  const spillFileLines = fs.readFileSync(resLines.structuredOutput.fullOutputPath!, 'utf8').trimEnd().split('\n');
  assert.equal(spillFileLines.length, 500);
  assert.equal(spillFileLines[0], 'line-1');
  assert.equal(spillFileLines.at(-1), 'line-500');
  ownedSpillFiles.add(resLines.structuredOutput.fullOutputPath!);
  cleanupOwnedSpills();
  assert.ok(resLines.structuredOutput.output.includes('line-1\n'), 'body keeps the very first line');
  assert.ok(resLines.structuredOutput.output.trimEnd().endsWith('line-500'), 'body keeps the very last line');
  assert.ok(resLines.structuredOutput.output.includes(resLines.structuredOutput.fullOutputPath!), 'body names the full output file');
  assert.ok(
    resLines.diagnostics?.some((d) => d.message.includes('400 行 / 16KB')),
    `expected truncation diagnostic note, got: ${JSON.stringify(resLines.diagnostics)}`,
  );

  // 1b. ~24KB output (between 16KB and 50KB, < 400 lines) -> spills full file, body keeps head (<=16KB total).
  const apiBytes = createBoundedBashApi(env, { retain: 'tail', maxLines: BASH_OUTPUT_MAX_LINES, maxBytes: BASH_OUTPUT_MAX_BYTES });
  const resBytes = (await (tool as any).execute(
    { command: 'node -e "for (let i = 1; i <= 120; i++) console.log(String(i).padStart(3, \'0\') + \'-\' + \'x\'.repeat(200));"' },
    apiBytes.api,
    ctx,
  )) as {
    structuredOutput: { output: string; truncated: boolean; fullOutputPath?: string; exitCode: number };
    diagnostics?: Array<{ code?: string; message: string }>;
  };
  assert.equal(resBytes.structuredOutput.truncated, true);
  assert.ok(typeof resBytes.structuredOutput.fullOutputPath === 'string');
  ownedSpillFiles.add(resBytes.structuredOutput.fullOutputPath!);
  cleanupOwnedSpills();
  assert.ok(Buffer.byteLength(resBytes.structuredOutput.output, 'utf8') <= BASH_OUTPUT_MAX_BYTES);
  assert.ok(resBytes.structuredOutput.output.includes('120-'));
  assert.ok(resBytes.structuredOutput.output.includes('001-'), 'head of a 24KB output is no longer dropped');
  assert.ok(resBytes.diagnostics?.some((d) => d.message.includes('400 行 / 16KB')));

  // 1c. Small output -> not truncated, no output_truncated diagnostic.
  const apiSmall = createBoundedBashApi(env, { retain: 'tail', maxLines: BASH_OUTPUT_MAX_LINES, maxBytes: BASH_OUTPUT_MAX_BYTES });
  const resSmall = (await (tool as any).execute({ command: 'echo hello-ok' }, apiSmall.api, ctx)) as {
    structuredOutput: { output: string; truncated: boolean; exitCode: number };
    diagnostics?: Array<{ code?: string; message: string }>;
  };
  assert.equal(resSmall.structuredOutput.truncated, false);
  assert.deepEqual(resSmall.diagnostics ?? [], []);
});

// ------------------------------------------------------------------ 2. remote_bash 20KB cap

test('remote_bash: REMOTE_OUTPUT_MAX_BYTES is 20KB and truncates larger remote output', async () => {
  assert.equal(REMOTE_OUTPUT_MAX_BYTES, 20 * 1024);

  saveEnvironments({
    'mock-20k': {
      id: 'mock-20k',
      name: 'Mock20K',
      description: 'test',
      host: '127.0.0.1',
      port: 22,
      user: 'test',
      cwd: '/tmp',
    },
  });

  const middleChunk = 'A'.repeat(4 * 1024);
  const mockServices = {
    ...(platform as any).services,
    environmentsPool: {
      getRemoteExecutionEnv: () => ({
        cwd: '/tmp',
        exec: async (_command: string, options: any) => {
          options?.onOutput?.('HEAD_LINE\n'.repeat(10));
          for (let i = 0; i < 8; i += 1) options?.onOutput?.(middleChunk);
          options?.onOutput?.('\nTAIL_LINE\n');
          return { ok: true, value: { exitCode: 0 } };
        },
      }),
    },
  };

  const res = await executeRemoteBash({
    services: mockServices,
    conversationId: 'p0-remote-20k',
    machine: 'mock-20k',
    command: 'cat big.log',
  });
  assert.equal(res.isError, undefined);
  assert.ok(res.text.includes('远端输出已截断'));
  assert.ok(res.text.includes('HEAD_LINE'));
  assert.ok(res.text.includes('TAIL_LINE'));
  assert.ok(Buffer.byteLength(res.text, 'utf8') < 24 * 1024);
});

// ------------------------------------------------------------------ 3. edit fuzzy context hint

test('edit: mismatch throws original error plus closest line snippet, skips >512KB, never swallows original error', async () => {
  const workDir = path.join(data, 'edit-fuzzy');
  fs.mkdirSync(workDir, { recursive: true });
  const sampleFile = path.join(workDir, 'sample.ts');
  const lines = [
    '// header 1',
    '// header 2',
    '// header 3',
    'export function computeTotal(items: number[]) {',
    '  let total = 0;',
    '  for (const item of items) {',
    '    total += item;',
    '  }',
    '  return total;',
    '}',
    '// footer 1',
    '// footer 2',
  ];
  fs.writeFileSync(sampleFile, lines.join('\n'), 'utf8');

  const env = new NodeExecutionEnv({ cwd: workDir });
  const api = { env } as never;

  // 3a. Wrong indentation + slight diff -> closest snippet with line numbers.
  await assert.rejects(
    () =>
      editTool.execute(
        {
          path: 'sample.ts',
          edits: [
            {
              oldText: 'function computeTotal(items: number[]) {\nlet sum = 0;\nfor (const item of items) {\nsum += item;\n}',
              newText: 'replaced',
            },
          ],
        },
        api,
        ctx,
      ),
    (err: Error) => {
      assert.match(err.message, /Could not find the exact text in sample\.ts/);
      assert.match(err.message, /最接近的位置（第 1–11 行，请核对缩进与上下文后重试）：/);
      assert.match(err.message, /4 \| export function computeTotal/);
      return true;
    },
  );

  // 3b. Multi-edit mismatch on edits[1] picks edits[1].oldText.
  await assert.rejects(
    () =>
      editTool.execute(
        {
          path: 'sample.ts',
          edits: [
            { oldText: '// header 1', newText: '// header 1b' },
            { oldText: '  return totals;', newText: '  return 0;' },
          ],
        },
        api,
        ctx,
      ),
    (err: Error) => {
      assert.match(err.message, /Could not find edits\[1\] in sample\.ts/);
      assert.match(err.message, /9 \|   return total;/);
      return true;
    },
  );

  // 3c. Completely unrelated oldText -> no snippet appended.
  await assert.rejects(
    () =>
      editTool.execute(
        {
          path: 'sample.ts',
          edits: [{ oldText: 'zzz_totally_unrelated_identifier_987654321', newText: 'x' }],
        },
        api,
        ctx,
      ),
    (err: Error) => {
      assert.match(err.message, /Could not find the exact text in sample\.ts/);
      assert.doesNotMatch(err.message, /最接近的位置/);
      return true;
    },
  );

  // 3d. File > 512KB -> skips fuzzy read and keeps original error.
  const hugeFile = path.join(workDir, 'huge.ts');
  fs.writeFileSync(hugeFile, `${'export const x = 1;\n'.repeat(30_000)}`, 'utf8');
  assert.ok(fs.statSync(hugeFile).size > 512 * 1024);
  await assert.rejects(
    () =>
      editTool.execute(
        {
          path: 'huge.ts',
          edits: [{ oldText: 'export const x = 2;', newText: 'export const x = 3;' }],
        },
        api,
        ctx,
      ),
    (err: Error) => {
      assert.match(err.message, /Could not find the exact text in huge\.ts/);
      assert.doesNotMatch(err.message, /最接近的位置/);
      return true;
    },
  );

  // 3e. findClosestSnippet caps output to ~25 lines / 2KB.
  const longBlock = Array.from({ length: 40 }, (_, i) => `const line_${i} = ${i};`).join('\n');
  const capped = findClosestSnippet(longBlock, longBlock.replace('const line_20 = 20;', 'const line_20 = 99;'));
  assert.ok(capped);
  assert.ok(capped.snippet.split('\n').length <= 25);
  assert.ok(Buffer.byteLength(capped.snippet, 'utf8') <= 2048);

  // 3f. Read failure during hint lookup never swallows original error.
  let readCalls = 0;
  const flakyEnv = new Proxy(env, {
    get(target, prop, receiver) {
      if (prop === 'readTextFile') {
        return async (p: string, c: unknown) => {
          readCalls += 1;
          if (readCalls === 1) return target.readTextFile(p, c as never);
          throw new Error('simulated readTextFile failure');
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  await assert.rejects(
    () =>
      editTool.execute(
        {
          path: 'sample.ts',
          edits: [{ oldText: '  return totals;', newText: '  return 0;' }],
        },
        { env: flakyEnv } as never,
        ctx,
      ),
    (err: Error) => {
      assert.match(err.message, /Could not find the exact text in sample\.ts/);
      return true;
    },
  );
});

// ------------------------------------------------------------------ 4. report_to_user

test('report_to_user: progress/plan_change auto-truncate >500 code points, decision/result/blocked reject', async () => {
  const bot = platform.store.createBot({ name: 'P0ReportBot', model: { provider: 'nope', modelId: 'nope' } });
  const dmId = String((await platform.ensureDmThread(bot.id)).id);
  const spawned = await platform.work.spawnSubagent({
    conversationId: dmId,
    spec: 'P0 截断测试',
    title: 'P0 截断测试',
  });
  assert.equal(spawned.ok, true, spawned.message);
  let subConv = '';
  for (let i = 0; i < 120; i += 1) {
    const found = platform.db.getSubagent(spawned.runId!)?.subagentConversationId;
    if (found) {
      subConv = found;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(subConv, 'subagent conversation opened');

  const pRes = await platform.reportToUser(
    { fromBotId: bot.id, conversationId: subConv, text: '进'.repeat(505), kind: 'progress' },
    { now: Date.now() },
  );
  assert.equal(pRes.ok, true);
  assert.match(pRes.message, /已写出进展（原长 505 字，已自动截断至 500 字上限，并在卡片上标了「已截断」；长背景请直接写在普通回复里）。/);
  const latest = (await platform.transcript(dmId, 50)).filter((e) => e.role === 'work-progress').at(-1)!;
  assert.equal(Array.from(latest.text).length, 500);
  assert.ok(latest.text.endsWith('…'));

  for (const kind of ['decision', 'result', 'blocked'] as const) {
    const fail = await platform.reportToUser(
      {
        fromBotId: bot.id,
        conversationId: dmId,
        text: 'a'.repeat(501),
        kind,
        ...(kind === 'decision' ? { options: [{ label: 'A' }, { label: 'B' }] } : {}),
      },
      { now: Date.now() },
    );
    assert.equal(fail.ok, false);
    assert.equal(fail.code, 'bad_args');
    assert.match(
      fail.message,
      /text 超出 500 字上限（当前 501 字），请精简至 500 字以内（长背景先发在普通回复里）后重试。这次没有写出。/,
    );
  }
});

// ------------------------------------------------------------------ 5. memory 80% longest-entry suggestion

test('memory: 80% capacity rejection lists top 2 longest non-pinned entries (falling back to pinned if all pinned)', () => {
  const raw = platform.store.createBot({ name: 'MemSuggestBot' });
  platform.store.saveBot({ ...raw, plugins: { config: { memory: { limits: { bot: 500 } } } } });
  const bot = platform.store.getBot(raw.id)!;
  const toolActor = { botId: bot.id, source: 'tool' as const };
  const uiActor = { botId: bot.id, source: 'ui' as const };

  const pinnedLongest = `核心置顶条目：${'P'.repeat(150)}`;
  const nonPinned1 = `第一长非置顶条目：${'A'.repeat(130)}`;
  const nonPinned2 = `第二长非置顶条目：${'B'.repeat(85)}`;
  const nonPinnedShort = '短非置顶条目九个字';

  assert.equal(platform.memory.apply('bot', { action: 'add', content: pinnedLongest }, bot, uiActor).ok, true);
  assert.equal(platform.memory.apply('bot', { action: 'add', content: nonPinned1 }, bot, toolActor).ok, true);
  assert.equal(platform.memory.apply('bot', { action: 'add', content: nonPinned2 }, bot, toolActor).ok, true);
  assert.equal(platform.memory.apply('bot', { action: 'add', content: nonPinnedShort }, bot, toolActor).ok, true);

  const rejected = platform.memory.apply('bot', { action: 'add', content: '新条目' }, bot, toolActor);
  assert.equal(rejected.ok, false);
  assert.match(rejected.message, /≥80%/);
  assert.match(rejected.message, new RegExp(`\\(${nonPinned1.length} 字\\)`));
  assert.match(rejected.message, new RegExp(`\\(${nonPinned2.length} 字\\)`));
  assert.doesNotMatch(rejected.message, /核心置顶条目/, 'pinned entry must be skipped when non-pinned exist');
  assert.doesNotMatch(rejected.message, /短非置顶条目/, 'only top 2 longest non-pinned entries are shown');

  // All-pinned fallback
  const pinRaw = platform.store.createBot({ name: 'AllPinnedBot' });
  platform.store.saveBot({ ...pinRaw, plugins: { config: { memory: { limits: { bot: 200 } } } } });
  const pinBot = platform.store.getBot(pinRaw.id)!;
  const p1 = `置顶甲：${'X'.repeat(90)}`;
  const p2 = `置顶乙：${'Y'.repeat(70)}`;
  assert.equal(platform.memory.apply('bot', { action: 'add', content: p1 }, pinBot, { botId: pinBot.id, source: 'ui' }).ok, true);
  assert.equal(platform.memory.apply('bot', { action: 'add', content: p2 }, pinBot, { botId: pinBot.id, source: 'ui' }).ok, true);
  const pinRejected = platform.memory.apply('bot', { action: 'add', content: '新增' }, pinBot, {
    botId: pinBot.id,
    source: 'tool',
  });
  assert.equal(pinRejected.ok, false);
  assert.match(pinRejected.message, /置顶甲/);
  assert.match(pinRejected.message, /置顶乙/);
});

// ------------------------------------------------------------------ 6. memory_files oldText/newText + 8000-char overflow

test('memory_files: oldText/newText replacement, mismatch hint, reject oldStr/newStr, and 8000-char overflow hint', async () => {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: any[] }> }).extensions;
  const memoryFiles = (extensions.get('memory')?.tools ?? []).find((t) => t.name === 'memory_files');
  assert.ok(memoryFiles);

  assert.throws(
    () =>
      validateToolArguments(memoryFiles, {
        type: 'toolCall',
        id: 'old-param',
        name: 'memory_files',
        arguments: { command: 'str_replace', path: 'topics/x.md', oldStr: 'a', newStr: 'b' },
      } as never),
    /unknown field/,
  );

  const bot = platform.store.createBot({ name: 'MemFilesP0Bot' });
  const dm = await platform.ensureDmThread(bot.id);
  const api = { conversationId: dm.id, snapshot: async () => ({ botId: bot.id }) };

  await memoryFiles.execute({ command: 'create', path: 'topics/p0.md', fileText: 'hello world' }, api, ctx);
  const miss = await memoryFiles.execute(
    { command: 'str_replace', path: 'topics/p0.md', oldText: 'missing', newText: 'x' },
    api,
    ctx,
  );
  assert.equal(miss.isError, true);
  assert.match(miss.output[0].text, /先用 command="view" 核对原文，确认 oldText 精确匹配/);

  const ok = await memoryFiles.execute(
    { command: 'str_replace', path: 'topics/p0.md', oldText: 'world', newText: 'ergonomics' },
    api,
    ctx,
  );
  assert.ok(!ok.isError);
  assert.equal(platform.memory.readTopic('bot', 'topics/p0.md', bot), 'hello ergonomics');

  const overflow = await memoryFiles.execute(
    { command: 'create', path: 'topics/too-long.md', fileText: 'z'.repeat(8123) },
    api,
    ctx,
  );
  assert.equal(overflow.isError, true);
  assert.match(overflow.output[0].text, /超出 123 字符/);
  assert.match(overflow.output[0].text, /请拆分为两个主题文件，或先精简后再写/);
});

// ------------------------------------------------------------------ 7. prompts

test('prompts reflect tightened limits, tool priorities, and parallel read-only guidance', () => {
  const readMd = (rel: string) => fs.readFileSync(path.resolve(rel), 'utf8');
  assert.match(readMd('prompts/tools/bash.md'), /400 行 \/ 16KB/);
  assert.match(readMd('prompts/tools/bash.md'), /read\/glob\/grep\/list_dir/);
  assert.match(readMd('prompts/tools/bash.md'), /超 400 行 \/ 16KB 留首尾/);
  assert.match(readMd('prompts/tools/bash.md'), /改文件不要用它，用 edit/);
  assert.match(readMd('prompts/tools/remote_bash.md'), /返回合并的 stdout\/stderr/);
  assert.match(readMd('prompts/tools/remote_bash.md'), /远程 shell 不带 Bot 凭据，需要时用会话绑定的 bash/);
  assert.match(readMd('prompts/tools/report_to_user.md'), /text 最多 500 字/);
  assert.match(readMd('prompts/tools/memory.md'), /80%/);
  assert.match(readMd('prompts/tools/memory.md'), /replace/);
  assert.match(readMd('prompts/tools/memory_files.md'), /8000/);
  assert.match(readMd('prompts/tools/memory_files.md'), /oldText\/newText/);
  assert.match(readMd('prompts/kernel/rigid.md'), /无依赖的只读工具调用尽量同一轮并发发出/);
});
