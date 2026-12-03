import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-case-data-'));
process.env.PI_BOT_DATA = data;

const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { NodeExecutionEnv } = await import('@earendil-works/pi-durable/env/node');
const { writeTool } = await import('../src/plugins/coding/file-tools.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-case-work-'));
const env = new NodeExecutionEnv({ cwd: dir });
const api = { env, diagnostic: () => {}, output: () => {} } as never;
const ctx = BACKGROUND_CONTEXT;
const diagnosticsOf = (result: unknown): Array<{ code?: string; message: string }> =>
  (result as { diagnostics?: Array<{ code?: string; message: string }> }).diagnostics ?? [];

after(() => {
  for (const target of [dir, data]) fs.rmSync(target, { recursive: true, force: true });
});

test('write: a case-only variant is reported, not silently overwritten (win32)', async () => {
  if (process.platform !== 'win32') return; // the probe is Windows-only, see `CASE_VARIANT_PROBE_FS`
  fs.writeFileSync(path.join(dir, 'a.txt'), 'old');
  const result = await writeTool.execute({ path: 'A.txt', content: 'new' }, api, ctx);
  const warning = diagnosticsOf(result).find((item) => item.code === 'case_variant');
  assert.ok(warning, JSON.stringify(diagnosticsOf(result)));
  assert.match(warning.message, /a\.txt/);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'new');
});

test('write: POSIX does not list the parent directory before writing (review §2-6)', async () => {
  // macOS is case-insensitive too, but the check is one `readdir` per write (~520 ms on a large directory) and only
  // Windows is in scope: no listing, no `case_variant` diagnostic on either Linux or macOS.
  if (process.platform === 'win32') return;
  fs.writeFileSync(path.join(dir, 'posix-a.txt'), 'old');
  const listed: string[] = [];
  const spied = new Proxy(env, {
    get(target, prop, receiver) {
      if (prop === 'listDir') {
        return async (target2: string, argCtx: unknown) => {
          listed.push(target2);
          return (target as unknown as { listDir: (p: string, c: unknown) => Promise<unknown> }).listDir(target2, argCtx);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const result = await writeTool.execute(
    { path: 'POSIX-A.txt', content: 'new' },
    { env: spied, diagnostic: () => {}, output: () => {} } as never,
    ctx,
  );
  assert.deepEqual(listed, [], 'write must not walk the directory on POSIX');
  assert.equal(diagnosticsOf(result).some((item) => item.code === 'case_variant'), false);
});

test('write: an exact name and a brand-new name produce no warning', async () => {
  fs.writeFileSync(path.join(dir, 'exact.txt'), 'old');
  const exact = await writeTool.execute({ path: 'exact.txt', content: 'new' }, api, ctx);
  assert.equal(diagnosticsOf(exact).some((item) => item.code === 'case_variant'), false);
  const fresh = await writeTool.execute({ path: 'fresh.txt', content: 'new' }, api, ctx);
  assert.equal(diagnosticsOf(fresh).some((item) => item.code === 'case_variant'), false);
});
