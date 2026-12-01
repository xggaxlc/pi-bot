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

test('write: a case-only variant is reported, not silently overwritten', async () => {
  if (process.platform === 'linux') return; // case-sensitive: `A.txt` and `a.txt` are different files
  fs.writeFileSync(path.join(dir, 'a.txt'), 'old');
  const result = await writeTool.execute({ path: 'A.txt', content: 'new' }, api, ctx);
  const warning = diagnosticsOf(result).find((item) => item.code === 'case_variant');
  assert.ok(warning, JSON.stringify(diagnosticsOf(result)));
  assert.match(warning.message, /a\.txt/);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'new');
});

test('write: an exact name and a brand-new name produce no warning', async () => {
  fs.writeFileSync(path.join(dir, 'exact.txt'), 'old');
  const exact = await writeTool.execute({ path: 'exact.txt', content: 'new' }, api, ctx);
  assert.equal(diagnosticsOf(exact).some((item) => item.code === 'case_variant'), false);
  const fresh = await writeTool.execute({ path: 'fresh.txt', content: 'new' }, api, ctx);
  assert.equal(diagnosticsOf(fresh).some((item) => item.code === 'case_variant'), false);
});
