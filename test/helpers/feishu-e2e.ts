/**
 * Shared harness of the Feishu end-to-end tests: a fake model, a fake Feishu send endpoint and a platform child
 * process per test (`test/fixtures/feishu-host.ts`). Nothing here talks to Feishu.
 *
 * Messages carry a tag `MSG-<id>`; the fake model answers `答 MSG-<id>` for the newest tagged user message and the
 * fake ACP agent echoes its prompt, so every reply can be traced to exactly one message.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
export const fixture = path.join(repo, 'test/fixtures/fake-acp-agent.mjs');
const hostFile = path.join(repo, 'test/fixtures/feishu-host.ts');
const tags = (s: string) => [...s.matchAll(/MSG-\w+/g)].map((m) => m[0]);

/** What the fake model saw, per call that had a tagged user message. */
export const model = {
  calls: [] as string[], systems: [] as string[], lastUserTexts: [] as string[], histories: [] as string[], held: [] as Array<() => void>,
  /** Per call, tagged or not: how many images the newest user message carried. */
  images: [] as number[],
};

type Msg = { role: string; content?: unknown };
const textOf = (m: Msg) =>
  typeof m.content === 'string' ? m.content : ((m.content as Array<{ text?: string }> | undefined) ?? []).map((p) => p.text ?? '').join('\n');

const provider = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const msgs = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages: Msg[] }).messages;
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user' && tags(textOf(m)).length > 0);
    const text = lastUser ? textOf(lastUser) : '';
    const own = tags(text).at(-1) ?? 'NONE';
    const afterTool = msgs.at(-1)?.role === 'tool';
    const newest = [...msgs].reverse().find((m) => m.role === 'user');
    model.images.push(Array.isArray(newest?.content) ? (newest.content as Array<{ type?: string }>).filter((p) => p.type === 'image_url').length : 0);
    if (lastUser) {
      model.calls.push(own);
      model.lastUserTexts.push(text);
      model.histories.push(msgs.map(textOf).join('\n'));
      model.systems.push(msgs.filter((m) => m.role === 'system' || m.role === 'developer').map(textOf).join('\n'));
    }
    const reply = () => {
      if (res.destroyed || res.writableEnded) return;
      if (text.includes('MODEL_ERROR')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end('{"error":{"message":"fake bad request"}}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'fake-1' };
      const wantTool = text.includes('NEED_APPROVAL') && !afterTool;
      const delta = wantTool
        ? {
          role: 'assistant',
          content: '处理中',
          tool_calls: [{ index: 0, id: `call-${Date.now()}`, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'rm -rf /tmp/feishu-test-never-exists' }) } }],
        }
        : { role: 'assistant', content: `答 ${own}` };
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: wantTool ? 'tool_calls' : 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    };
    if (text.includes('HOLD')) model.held.push(reply);
    else reply();
  });
});
export const release = () => {
  for (const r of model.held.splice(0)) r();
};

/** Every call the platform made to the fake Feishu. Tests assert on calls, never on a de-duplicated view. */
export type Post = { appId: string; chatId: string; replyTo?: string; uuid: string; markdown: string; imageKey?: string };
export const feishu = { raw: [] as Post[], script: [] as Array<'ok' | 'drop' | 'busy' | 'refuse' | 'withdrawn' | 'hang'> };
const feishuServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    feishu.raw.push(JSON.parse(body) as Post);
    const step = feishu.script.shift();
    if (step === 'hang') return; // accepted, never answered
    if (step === 'drop') {
      res.destroy();
      return;
    }
    res.end(JSON.stringify({ code: step === 'busy' ? 1 : step === 'refuse' ? 2 : step === 'withdrawn' ? 3 : 0, messageId: `om_out_${feishu.raw.length}` }));
  });
});
await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r));
await new Promise<void>((r) => feishuServer.listen(0, '127.0.0.1', r));
const portOf = (s: http.Server) => (s.address() as { port: number }).port;

const roots: string[] = [];
const live = new Set<ChildProcess>();
after(async () => {
  for (const c of live) c.kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 200));
  // A SIGKILLed host cannot stop its external agent: collect orphans started from this checkout's fixture only.
  for (const line of execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s/.exec(line);
    if (m && m[2] === '1' && line.includes(fixture)) {
      try {
        process.kill(Number(m[1]));
      } catch {
        // already gone
      }
    }
  }
  provider.closeAllConnections();
  provider.close();
  feishuServer.closeAllConnections();
  feishuServer.close();
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

export function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-feishu-'));
  roots.push(root);
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(path.join(home, '.pi/agent'), { recursive: true });
  fs.mkdirSync(data, { mode: 0o700 });
  fs.mkdirSync(ws);
  fs.writeFileSync(
    path.join(home, '.pi/agent/models.json'),
    JSON.stringify({
      providers: {
        fake: {
          name: 'Fake',
          baseUrl: `http://127.0.0.1:${portOf(provider)}/v1`,
          api: 'openai-completions',
          apiKey: 'k',
          models: [{ id: 'fake-1', name: 'Fake', contextWindow: 100000, maxTokens: 1024 }],
        },
      },
    }),
  );
  model.calls = [];
  model.systems = [];
  model.lastUserTexts = [];
  model.histories = [];
  model.held = [];
  model.images = [];
  feishu.raw = [];
  feishu.script = [];
  return { home, data, ws };
}
export type World = ReturnType<typeof world>;

export async function host(w: World, extra: Record<string, string> = {}) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    LC_ALL: 'C',
    TMPDIR: os.tmpdir(),
    HOME: w.home,
    PI_BOT_DATA: w.data,
    PI_BOT_NO_SERVE: '1',
    PI_BOT_TEST: '1',
    FAKE_FEISHU: `http://127.0.0.1:${portOf(feishuServer)}/`,
    ...extra,
  };
  const child = spawn(process.execPath, ['--import', 'tsx', hostFile], { env, cwd: repo, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  live.add(child);
  let log = '';
  child.stdout!.on('data', (d) => (log += d));
  child.stderr!.on('data', (d) => (log += d));
  const exited = new Promise<void>((r) => child.once('exit', () => {
    live.delete(child);
    r();
  }));
  const waits = new Map<number, (m: { ok?: unknown; err?: string }) => void>();
  let n = 0;
  await new Promise<void>((resolve, reject) => {
    child.on('message', (m: { ready?: boolean; id?: number }) => (m.ready ? resolve() : waits.get(m.id!)?.(m)));
    child.once('exit', (c) => reject(new Error(`host exit ${c}\n${log.slice(-3000)}`)));
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = (cmd: string, args?: unknown) => new Promise<any>((resolve, reject) => {
    const id = ++n;
    waits.set(id, (m) => (m.err ? reject(new Error(m.err)) : resolve(m.ok)));
    child.send({ id, cmd, args });
  });
  return {
    call,
    exited,
    log: () => log,
    kill: async () => {
      child.kill('SIGKILL');
      await exited;
    },
    stop: async () => {
      await call('stop');
      child.kill('SIGKILL');
      await exited;
    },
  };
}
export type Host = Awaited<ReturnType<typeof host>>;

export async function until(pred: () => boolean | Promise<boolean>, what: string, ms = 20_000) {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timeout: ${what}; raw=${JSON.stringify(feishu.raw)} calls=${model.calls}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Calls that answer message `id`: replies to it, or ordinary messages that say they answer it. */
export const of = (id: string) => feishu.raw.filter((p) => p.replyTo === `om_${id}` || (!p.replyTo && p.markdown.includes(`MSG-${id}`)));
export const order = () => feishu.raw.map((p) => (p.replyTo ?? '').slice(3));
/** Whether the bot already recorded this message of its own for quotes (written right after Feishu accepted it). */
export const sentRecorded = async (h: Host, messageId: string) =>
  (await h.call('sent')).some((r: { message_id: string }) => r.message_id === messageId);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const row = async (h: Host, id: string): Promise<any> => (await h.call('rows')).find((r: { message_id: string }) => r.message_id === `om_${id}`);
/** The owner (or `openId`) @-mentions the bot in the bound group. */
export const say = async (h: Host, botId: string, id: string, text = '', openId = 'ou_owner') =>
  await h.call('event', { botId, ev: { messageId: `om_${id}`, chatId: 'oc_1', senderOpenId: openId, text: `${text} MSG-${id}`.trim() } });

export const kinds = ['native', 'acp'] as const;
export type Kind = (typeof kinds)[number];

export async function agent(h: Host, w: World, over: Record<string, unknown> = {}) {
  const r = await h.call('api', {
    method: 'PUT',
    url: '/api/acp/fake',
    body: { name: 'F', command: process.execPath, args: [fixture], cwd: w.ws, permissionMode: 'auto_allow', ...over },
  });
  assert.equal(r.status, 200);
}

export async function bot(h: Host, w: World, kind: Kind, over: Record<string, unknown> = {}, bind = true): Promise<string> {
  if (kind === 'acp') await agent(h, w, over);
  const id: string = await h.call(
    'createBot',
    kind === 'native' ? { name: 'N', model: { provider: 'fake', modelId: 'fake-1' } } : { name: 'A', acpAgentId: 'fake' },
  );
  if (bind) await h.call('bind', { botId: id });
  return id;
}

/** Keeps the turn running: the fake model holds until `release()`, the fake agent sleeps. */
export const slow = (kind: Kind, ms = 1500) => (kind === 'native' ? 'HOLD' : `DELAY_MS:${ms}`);
export const placed = async (h: Host, botId: string, id: string) =>
  (await h.call('entries', { botId })).some((e: { kind: string; data?: { messageId?: string } }) => e.kind === 'app.feishu-message' && e.data?.messageId === `om_${id}`);
export async function running(h: Host, id: string, kind: Kind, botId: string) {
  if (kind === 'native') {
    await until(() => model.held.length > 0, 'model call held');
    return;
  }
  await until(() => placed(h, botId, id), `acp turn ${id} started`);
  await sleep(300);
}
export const queued = async (h: Host, id: string) =>
  await until(async () => (await row(h, id))?.status === 'submitted', `${id} submitted`).then(() => sleep(150));

/** Exactly one call was made for this message, and it carries its own answer and nobody else's. */
export function answered(id: string, others: string[] = []) {
  assert.equal(of(id).length, 1, `calls for ${id}: ${JSON.stringify(feishu.raw)}`);
  assert.ok(of(id)[0]!.markdown.includes(`MSG-${id}`), of(id)[0]!.markdown);
  for (const o of others) assert.ok(!of(id)[0]!.markdown.includes(`MSG-${o}`), `${id} leaked ${o}`);
}
export function told(id: string, re: RegExp) {
  assert.equal(of(id).length, 1, JSON.stringify(feishu.raw));
  assert.match(of(id)[0]!.markdown, re);
}

/** The web queue item id of a queued Feishu message. */
export async function queueItem(h: Host, botId: string, id: string): Promise<{ cid: string; sid: string }> {
  const cid: string = await h.call('dm', { botId });
  let sid = '';
  await until(async () => {
    const t = await h.call('api', { method: 'GET', url: `/api/threads/${cid}` });
    sid = ((t.data?.live?.queue ?? []) as Array<{ id: string }>).find((q) => JSON.stringify(q).includes(`MSG-${id}`))?.id ?? '';
    return sid !== '';
  }, `queue item ${id}`);
  return { cid, sid };
}

export async function pendingApproval(h: Host): Promise<string> {
  let id = '';
  await until(async () => {
    const r = await h.call('api', { method: 'GET', url: '/api/approvals?status=pending' });
    id = r.data?.[0]?.id ?? '';
    return id !== '';
  }, 'approval');
  return id;
}
