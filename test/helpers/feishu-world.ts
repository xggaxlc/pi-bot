/**
 * A message service, a link and scan sessions over one in-memory database and the fake Feishu, without HTTP.
 * Sets the environment before anything reads it, so import this before any module of `src/`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after } from 'node:test';
import { fakeFeishu, newApp, until, type FakeFeishu } from './feishu-connect.js';

export const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-feishu-connect-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_TEST = '1';
after(() => fs.rmSync(data, { recursive: true, force: true }));

const { createFeishuSchema, getFeishuBinding } = await import('../../src/db/feishu.js');
const { FeishuLink, FeishuRequestError } = await import('../../src/runtime/feishu/link.js');
const { FeishuRegistrations } = await import('../../src/runtime/feishu/registration.js');
const { FeishuService } = await import('../../src/runtime/feishu/service.js');

export const HERE = { hostname: 'host-a', dataDir: data };
export const secretFile = (botId: string) => path.join(data, 'secrets', '_feishu', `${botId}.json`);
const never = () => {
  throw new Error('not used by these tests');
};

let bots = 0;
export function world(options: { limits?: Record<string, unknown> } = {}) {
  const db = new DatabaseSync(':memory:');
  createFeishuSchema(db);
  const clock = { at: 1_700_000_000_000 };
  const now = () => clock.at;
  const alive = new Set<string>();
  const names = new Map<string, string>();
  const store = { getBot: (id: string) => (alive.has(id) ? ({ id, name: names.get(id) ?? id } as never) : undefined) };
  const fake = fakeFeishu(now);
  const boot = (over: { here?: typeof HERE; load?: FakeFeishu['load'] | null; retryMs?: number[]; groupReadMs?: number } = {}) => {
    const service = new FeishuService({
      db, store, now, harness: never, ensureDmThread: never, subscribe: never, refreshBeforeDispatch: never,
      deliverAcpFeishuMessage: never, hasActiveAcpRun: never, isRecovering: never, resetThread: never,
    });
    const link = new FeishuLink({
      db, store, service, now, here: over.here ?? HERE, retryMs: over.retryMs ?? [5], rebuildMs: [30], groupReadMs: over.groupReadMs,
      ...(over.load === null ? {} : { loadPlatform: over.load ?? fake.load }),
    });
    const registrations = new FeishuRegistrations({
      db, link, now, botExists: (id) => alive.has(id), limits: { finishRetryMs: [0, 0], urlTimeoutMs: 50, ...options.limits },
    });
    return { service, link, registrations };
  };
  const bot = (name?: string) => {
    const id = `fc${++bots}`;
    alive.add(id);
    names.set(id, name ?? `Bot ${id}`);
    return id;
  };
  return { db, clock, alive, fake, boot, bot, ...boot() };
}

/** Scans to the end: the bot is waiting for its group and connected. */
export async function connected(w: ReturnType<typeof world>, botId: string, app = newApp()) {
  const started = await w.registrations.start(botId);
  w.fake.scans.at(-1)!.confirm(app);
  await until(() => w.registrations.status(botId, started.sessionId)?.status === 'success', 'scan success');
  await until(() => w.link.state(botId).binding?.connection === 'connected', 'connected');
  return { started, app };
}
export const refusal = async (run: () => Promise<unknown>) => {
  const error = await run().then(() => undefined, (e: unknown) => e);
  assert.ok(error instanceof FeishuRequestError, String(error));
  return error;
};
export const plainChinese = (text: string) => {
  assert.match(text, /[\u4e00-\u9fa5]/);
  assert.doesNotMatch(text, /cli_|ou_|oc_|om_|Error|\b\d{5,}\b|undefined|\bat\b/);
};
export const nothingLeft = (w: ReturnType<typeof world>, botId: string) => {
  assert.equal(getFeishuBinding(w.db, botId), undefined, 'a binding is left');
  assert.equal(fs.existsSync(secretFile(botId)), false, 'credentials are left');
  assert.equal(w.fake.open().length, 0, 'a connection is left');
};
