import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-legacy-data-'));
process.env.PI_BOT_DATA = data;

const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { NodeExecutionEnv } = await import('@earendil-works/pi-durable/env/node');
const { readTool, editTool } = await import('../src/plugins/coding/file-tools.js');
const { grepTool } = await import('../src/plugins/coding/grep-tool.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-legacy-work-'));
const env = new NodeExecutionEnv({ cwd: dir });
const api = { env, diagnostic: () => {}, output: () => {} } as never;
const ctx = BACKGROUND_CONTEXT;
/** A newline, spelled without a literal escape so the file stays ASCII-safe. */
const NL = String.fromCharCode(10);
// Every case here needs a Windows console code page: on POSIX `legacyEncoding()` is `undefined`, the probe reads the
// file lossily and the adapter steps aside — that fallback is covered in `text-encoding.test.ts`, so these are skipped
// rather than left to fail on the Ubuntu CI (review §2-5).
const noLegacyCodePage = process.platform === 'win32' ? false : 'needs a Windows console code page (gb18030)';
const GBK = (text: string): Buffer => {
  // Only the characters this test needs, decoded from their GBK bytes.
  const table: Record<string, number[]> = {
    中: [0xd6, 0xd0],
    文: [0xce, 0xc4],
    第: [0xb5, 0xda],
    行: [0xd0, 0xd0],
    三: [0xc8, 0xfd],
    你: [0xc4, 0xe3],
    好: [0xba, 0xc3],
  };
  return Buffer.from(
    [...text].flatMap((char) => table[char] ?? (char.charCodeAt(0) < 0x80 ? [char.charCodeAt(0)] : [0x3f])),
  );
};

after(() => {
  for (const target of [dir, data]) fs.rmSync(target, { recursive: true, force: true });
});

const textOf = (result: unknown): string =>
  (result as { output: Array<{ text: string }> }).output.map((item) => item.text).join('');

test('read: a GBK file shows the characters, with a diagnostic naming the encoding', { skip: noLegacyCodePage }, async () => {
  fs.writeFileSync(path.join(dir, 'gbk.txt'), GBK('中文\nabc\n'));
  const result = await readTool.execute({ path: 'gbk.txt' }, api, ctx);
  assert.equal(textOf(result), '中文\nabc\n');
  const diagnostics = (result as { diagnostics?: Array<{ message: string }> }).diagnostics ?? [];
  assert.ok(diagnostics.some((item) => /Decoded as gb18030/.test(item.message)), JSON.stringify(diagnostics));
});

test('read: a UTF-8 file is unchanged and gets no legacy diagnostic', { skip: noLegacyCodePage }, async () => {
  fs.writeFileSync(path.join(dir, 'utf8.txt'), '第一行\n第二行\n');
  const result = await readTool.execute({ path: 'utf8.txt' }, api, ctx);
  assert.equal(textOf(result), '第一行\n第二行\n');
  const diagnostics = (result as { diagnostics?: Array<{ message: string }> }).diagnostics ?? [];
  assert.equal(diagnostics.some((item) => /Decoded as/.test(item.message)), false);
});

test('read: a mixed file keeps UTF-8 lines and fixes the GBK line', { skip: noLegacyCodePage }, async () => {
  const mixed = Buffer.concat([Buffer.from('第一行 UTF-8\n', 'utf8'), GBK('第三行\n')]);
  fs.writeFileSync(path.join(dir, 'mixed.txt'), mixed);
  const result = await readTool.execute({ path: 'mixed.txt' }, api, ctx);
  assert.equal(textOf(result), '第一行 UTF-8\n第三行\n');
});

test('read: a binary file is not decoded as text (upstream behaviour preserved)', { skip: noLegacyCodePage }, async () => {
  fs.writeFileSync(path.join(dir, 'blob.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x00]));
  const result = await readTool.execute({ path: 'blob.zip' }, api, ctx);
  const diagnostics = (result as { diagnostics?: Array<{ message: string }> }).diagnostics ?? [];
  assert.equal(diagnostics.some((item) => /Decoded as/.test(item.message)), false);
});

test('read: offset/limit still work on a decoded file', { skip: noLegacyCodePage }, async () => {
  fs.writeFileSync(path.join(dir, 'lines.txt'), GBK('中文\n中文\n中文\n'));
  const result = await readTool.execute({ path: 'lines.txt', offset: 2, limit: 1 }, api, ctx);
  assert.equal(textOf(result), '中文');
});

test('edit: an ASCII replacement in a GBK file leaves the Chinese bytes intact', { skip: noLegacyCodePage }, async () => {
  const target = path.join(dir, 'editable.txt');
  fs.writeFileSync(target, GBK('中文 abc 中文\n'));
  const result = await editTool.execute({ path: 'editable.txt', edits: [{ oldText: 'abc', newText: 'xyz' }] }, api, ctx);
  assert.match(textOf(result), /Successfully replaced/);
  assert.deepEqual([...fs.readFileSync(target)], [...GBK('中文 xyz 中文\n')]);
});

test('edit: new non-ASCII text is written in the same GBK encoding', { skip: noLegacyCodePage }, async () => {
  const target = path.join(dir, 'editable2.txt');
  fs.writeFileSync(target, GBK('你好 abc\n'));
  await editTool.execute({ path: 'editable2.txt', edits: [{ oldText: 'abc', newText: '中文' }] }, api, ctx);
  assert.deepEqual([...fs.readFileSync(target)], [...GBK('你好 中文\n')]);
});

test('edit: a character GBK cannot represent refuses the write and leaves the file alone', { skip: noLegacyCodePage }, async () => {
  const target = path.join(dir, 'editable3.txt');
  const original = GBK('中文 abc\n');
  fs.writeFileSync(target, original);
  await assert.rejects(
    () => editTool.execute({ path: 'editable3.txt', edits: [{ oldText: 'abc', newText: 'emoji 😀' }] }, api, ctx),
    /cannot represent|could not/i,
  );
  assert.deepEqual([...fs.readFileSync(target)], [...original], 'the file must be byte-identical');
});

test('edit: a mixed-encoding file is refused explicitly instead of being rewritten', { skip: noLegacyCodePage }, async () => {
  const target = path.join(dir, 'mixed-edit.txt');
  fs.writeFileSync(target, Buffer.concat([Buffer.from('第一行 UTF-8\n', 'utf8'), GBK('第三行\n')]));
  await assert.rejects(
    () => editTool.execute({ path: 'mixed-edit.txt', edits: [{ oldText: '第一行', newText: 'x' }] }, api, ctx),
    /mixes UTF-8/,
  );
});

test('read: an `@`-prefixed path is probed as the file the tool actually reads (review §2-1)', { skip: noLegacyCodePage }, async () => {
  fs.writeFileSync(path.join(dir, 'at-read.txt'), GBK('中文' + NL + 'abc' + NL));
  const result = await readTool.execute({ path: '@at-read.txt' }, api, ctx);
  assert.equal(textOf(result), '中文' + NL + 'abc' + NL);
  const diagnostics = (result as { diagnostics?: Array<{ message: string }> }).diagnostics ?? [];
  assert.ok(
    diagnostics.some((item) => /Decoded as gb18030/.test(item.message)),
    `the encoding diagnostic must appear: ${JSON.stringify(diagnostics)}`,
  );
});

test('edit: an `@`-prefixed path writes GBK back instead of U+FFFD (review §2-1)', { skip: noLegacyCodePage }, async () => {
  const target = path.join(dir, 'at-edit.txt');
  fs.writeFileSync(target, GBK('中文 abc 中文' + NL));
  const result = await editTool.execute(
    { path: '@at-edit.txt', edits: [{ oldText: 'abc', newText: 'xyz' }] },
    api,
    ctx,
  );
  assert.match(textOf(result), /Successfully replaced/);
  assert.deepEqual(
    [...fs.readFileSync(target)],
    [...GBK('中文 xyz 中文' + NL)],
    'the Chinese bytes must be re-encoded as GBK, not replaced by U+FFFD',
  );
});

test('edit: a UTF-16LE file keeps its BOM after the edit (review §2-6)', async () => {
  const target = path.join(dir, 'utf16.txt');
  const bytesFor = (text: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  fs.writeFileSync(target, bytesFor('中文 ab' + NL));
  await editTool.execute({ path: 'utf16.txt', edits: [{ oldText: 'ab', newText: 'xy' }] }, api, ctx);
  assert.deepEqual(
    [...fs.readFileSync(target)],
    [...bytesFor('中文 xy' + NL)],
    'the BOM must survive an edit: without it the file no longer declares its encoding',
  );
});



test('grep: skipping the legacy probe keeps an ASCII match in a GBK file', async () => {
  fs.writeFileSync(path.join(dir, 'grep-gbk.txt'), GBK('中文 abc' + NL));
  const result = (await grepTool.execute({ pattern: 'abc', path: 'grep-gbk.txt' }, api, ctx)) as {
    output: Array<{ text: string }>;
  };
  assert.match(result.output.map((item) => item.text).join('\n'), /abc/);
});
/**
 * The same env, with `readBinaryFile` counted.
 *
 * The probe used to open-and-read **every** file `read`/`edit` touched, on every platform, to decide whether the file
 * might be in a legacy code page. On POSIX that decision cannot change anything (there is no code page), so the cost
 * has to be observable in a test: a whole-file read is what made `read limit=1` on a 1 MB log as slow as `cat`
 * (review §2-2).
 */
function countingEnv(): { env: unknown; seen: { calls: number; bytes: number } } {
  const seen = { calls: 0, bytes: 0 };
  const wrapped = new Proxy(env, {
    get(target, prop, receiver) {
      if (prop === 'readBinaryFile') {
        return async (pathArg: string, argCtx: unknown) => {
          const res = await (target as unknown as {
            readBinaryFile: (pathArg: string, argCtx: unknown) => Promise<{ ok: boolean; value?: Uint8Array }>;
          }).readBinaryFile(pathArg, argCtx);
          seen.calls += 1;
          if (res.ok && res.value) seen.bytes += res.value.length;
          return res;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { env: wrapped, seen };
}

const apiFor = (target: unknown): never => ({ env: target, diagnostic: () => {}, output: () => {} }) as never;

test('read: a plain UTF-8 file is not read whole just to probe it (POSIX, review §2-2)', async () => {
  // On Windows the probe legitimately reads the file: without a code page we cannot tell GBK from UTF-8.
  if (process.platform === 'win32') return;
  fs.writeFileSync(path.join(dir, 'big-utf8.txt'), 'line' + NL + 'x'.repeat(200_000) + NL);
  const counted = countingEnv();
  const result = await readTool.execute({ path: 'big-utf8.txt', limit: 1 }, apiFor(counted.env), ctx);
  assert.equal(textOf(result), 'line', 'the tool still reads the file; only the probe must not');
  assert.deepEqual(
    counted.seen,
    { calls: 0, bytes: 0 },
    `the probe must cost at most the 4 BOM bytes, not the whole file: ${JSON.stringify(counted.seen)}`,
  );
});

test('read: a UTF-16LE file with a BOM is decoded, and says it was identified by the BOM (review §2-6)', async () => {
  const bytesFor = (text: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  fs.writeFileSync(path.join(dir, 'utf16-read.txt'), bytesFor('中文 abc' + NL));
  const counted = countingEnv();
  const result = await readTool.execute({ path: 'utf16-read.txt' }, apiFor(counted.env), ctx);
  assert.equal(textOf(result), '中文 abc' + NL);
  assert.equal(counted.seen.calls, 1, 'a BOM file is the case the probe exists for: it may read it');
  const diagnostics = (result as { diagnostics?: Array<{ message: string }> }).diagnostics ?? [];
  assert.ok(
    diagnostics.some((item) => /Decoded as utf-16le/.test(item.message) && /字节序标记/.test(item.message)),
    JSON.stringify(diagnostics),
  );
});

// ---- Linux 下也能真实执行的 GBK 路径：注入代码页 gb18030，直接驱动 legacy-text 适配层 ----
// 上面的平台条件用例保持原样；下面这些不依赖系统代码页，在 Ubuntu/CI 上同样跑适配层的读、写回与拒绝逻辑。
const { createEditTool, createReadTool } = await import('@earendil-works/pi-durable/tools');
const { executeEditWithLegacyText, executeReadWithLegacyText } = await import('../src/plugins/coding/legacy-text.js');
const upstreamReadForLegacy = createReadTool({}) as unknown as {
  execute: (args: { path: string }, api: never, ctx: unknown) => Promise<unknown>;
};
const upstreamEditForLegacy = createEditTool() as unknown as {
  execute: (args: { path: string }, api: never, ctx: unknown) => Promise<unknown>;
};
const GB18030 = { legacy: 'gb18030' } as const;

test('injected gb18030 read: a GBK file shows the characters, with a diagnostic naming the encoding', async () => {
  fs.writeFileSync(path.join(dir, 'inj-gbk.txt'), GBK('中文\nabc\n'));
  const result = await executeReadWithLegacyText(upstreamReadForLegacy, { path: 'inj-gbk.txt' }, api, ctx, GB18030);
  assert.notEqual(result, undefined);
  assert.equal(textOf(result), '中文\nabc\n');
  const diagnostics = (result as { diagnostics?: Array<{ message: string }> }).diagnostics ?? [];
  assert.ok(diagnostics.some((item) => /Decoded as gb18030/.test(item.message)), JSON.stringify(diagnostics));
});

test('injected gb18030 read: a UTF-8 file is left to the upstream tool', async () => {
  fs.writeFileSync(path.join(dir, 'inj-utf8.txt'), '第一行\n第二行\n');
  const result = await executeReadWithLegacyText(upstreamReadForLegacy, { path: 'inj-utf8.txt' }, api, ctx, GB18030);
  assert.equal(result, undefined);
});

test('injected gb18030 read: a mixed file keeps UTF-8 lines and fixes the GBK line', async () => {
  fs.writeFileSync(path.join(dir, 'inj-mixed.txt'), Buffer.concat([Buffer.from('第一行 UTF-8\n', 'utf8'), GBK('第三行\n')]));
  const result = await executeReadWithLegacyText(upstreamReadForLegacy, { path: 'inj-mixed.txt' }, api, ctx, GB18030);
  assert.equal(textOf(result), '第一行 UTF-8\n第三行\n');
  const diagnostics = (result as { diagnostics?: Array<{ message: string }> }).diagnostics ?? [];
  assert.ok(diagnostics.some((item) => /混合编码/.test(item.message)), JSON.stringify(diagnostics));
});

test('injected gb18030 read: a binary file is not decoded as text', async () => {
  fs.writeFileSync(path.join(dir, 'inj-blob.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x00]));
  const result = await executeReadWithLegacyText(upstreamReadForLegacy, { path: 'inj-blob.zip' }, api, ctx, GB18030);
  assert.equal(result, undefined);
});

test('injected gb18030 read: offset/limit still work on a decoded file', async () => {
  fs.writeFileSync(path.join(dir, 'inj-lines.txt'), GBK('中文\n中文\n中文\n'));
  const result = await executeReadWithLegacyText(
    upstreamReadForLegacy,
    { path: 'inj-lines.txt', offset: 2, limit: 1 } as { path: string },
    api,
    ctx,
    GB18030,
  );
  assert.equal(textOf(result), '中文');
});

test('injected gb18030 read: an `@`-prefixed path is probed as the file the tool actually reads', async () => {
  fs.writeFileSync(path.join(dir, 'inj-at-read.txt'), GBK('中文' + NL + 'abc' + NL));
  const result = await executeReadWithLegacyText(upstreamReadForLegacy, { path: '@inj-at-read.txt' }, api, ctx, GB18030);
  assert.equal(textOf(result), '中文' + NL + 'abc' + NL);
});

test('injected gb18030 edit: an ASCII replacement in a GBK file leaves the Chinese bytes intact', async () => {
  const target = path.join(dir, 'inj-editable.txt');
  fs.writeFileSync(target, GBK('中文 abc 中文\n'));
  const result = await executeEditWithLegacyText(
    upstreamEditForLegacy,
    { path: 'inj-editable.txt', edits: [{ oldText: 'abc', newText: 'xyz' }] } as { path: string },
    api,
    ctx,
    GB18030,
  );
  assert.match(textOf(result), /Successfully replaced/);
  assert.deepEqual([...fs.readFileSync(target)], [...GBK('中文 xyz 中文\n')]);
});

test('injected gb18030 edit: new non-ASCII text is written in the same GBK encoding', async () => {
  const target = path.join(dir, 'inj-editable2.txt');
  fs.writeFileSync(target, GBK('你好 abc\n'));
  await executeEditWithLegacyText(
    upstreamEditForLegacy,
    { path: 'inj-editable2.txt', edits: [{ oldText: 'abc', newText: '中文' }] } as { path: string },
    api,
    ctx,
    GB18030,
  );
  assert.deepEqual([...fs.readFileSync(target)], [...GBK('你好 中文\n')]);
});

test('injected gb18030 edit: a character GBK cannot represent refuses the write and leaves the file alone', async () => {
  const target = path.join(dir, 'inj-editable3.txt');
  const original = GBK('中文 abc\n');
  fs.writeFileSync(target, original);
  await assert.rejects(
    () =>
      executeEditWithLegacyText(
        upstreamEditForLegacy,
        { path: 'inj-editable3.txt', edits: [{ oldText: 'abc', newText: 'emoji 😀' }] } as { path: string },
        api,
        ctx,
        GB18030,
      ),
    /cannot represent|could not/i,
  );
  assert.deepEqual([...fs.readFileSync(target)], [...original], 'the file must be byte-identical');
});

test('injected gb18030 edit: a mixed-encoding file is refused explicitly instead of being rewritten', async () => {
  const target = path.join(dir, 'inj-mixed-edit.txt');
  const original = Buffer.concat([Buffer.from('第一行 UTF-8\n', 'utf8'), GBK('第三行\n')]);
  fs.writeFileSync(target, original);
  await assert.rejects(
    () =>
      executeEditWithLegacyText(
        upstreamEditForLegacy,
        { path: 'inj-mixed-edit.txt', edits: [{ oldText: '第一行', newText: 'x' }] } as { path: string },
        api,
        ctx,
        GB18030,
      ),
    /mixes UTF-8/,
  );
  assert.deepEqual([...fs.readFileSync(target)], [...original]);
});

test('injected gb18030 edit: an `@`-prefixed path writes GBK back instead of U+FFFD', async () => {
  const target = path.join(dir, 'inj-at-edit.txt');
  fs.writeFileSync(target, GBK('中文 abc 中文' + NL));
  const result = await executeEditWithLegacyText(
    upstreamEditForLegacy,
    { path: '@inj-at-edit.txt', edits: [{ oldText: 'abc', newText: 'xyz' }] } as { path: string },
    api,
    ctx,
    GB18030,
  );
  assert.match(textOf(result), /Successfully replaced/);
  assert.deepEqual([...fs.readFileSync(target)], [...GBK('中文 xyz 中文' + NL)]);
});

test('injected legacy null: without a code page the GBK adapter steps aside for both read and edit', async () => {
  // 没有代码页时探测直接 skip（只看 BOM），与 POSIX 上的生产行为一致；有损内容不会进入写回路径。
  fs.writeFileSync(path.join(dir, 'inj-no-codepage.txt'), GBK('中文 abc\n'));
  assert.equal(
    await executeReadWithLegacyText(upstreamReadForLegacy, { path: 'inj-no-codepage.txt' }, api, ctx, { legacy: null }),
    undefined,
  );
  assert.equal(
    await executeEditWithLegacyText(
      upstreamEditForLegacy,
      { path: 'inj-no-codepage.txt', edits: [{ oldText: 'abc', newText: 'xyz' }] } as { path: string },
      api,
      ctx,
      { legacy: null },
    ),
    undefined,
  );
});
