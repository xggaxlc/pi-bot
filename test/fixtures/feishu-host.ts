/**
 * One real platform process for the Feishu end-to-end tests, driven over IPC so a test can SIGKILL it.
 * The platform wires its own FeishuService; this file only attaches a fake transport (HTTP to the test process, so
 * calls survive a kill), a clock offset, and the fault injections named by environment variables.
 */
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Conversation } from '@earendil-works/pi-durable';
import { activateFeishuBinding, deleteFeishuBot, insertFeishuBinding } from '../../src/db/feishu.js';
import { FEISHU_LIMITS, FeishuService } from '../../src/runtime/feishu/service.js';
import { FeishuSendRejected, type FeishuOutgoing, type FeishuTransport } from '../../src/runtime/feishu/transport.js';

// Recovery can be held back so a test can act between platform boot and Feishu recovery.
let releaseBoot: (() => void) | undefined;
if (process.env.HOLD_BOOT) {
  const start = FeishuService.prototype.start;
  const held = new Promise<void>((resolve) => {
    releaseBoot = resolve;
  });
  // The platform boot goes on; Feishu recovery runs once the test sends `boot`.
  FeishuService.prototype.start = async function (this: FeishuService) {
    void held.then(() => start.call(this));
  };
}

const { app, platform } = await import('../../src/server.js');
const p = platform as any;
const feishu: FeishuService = platform.feishu;
const db = platform.db.db;
let skew = 0;
(feishu as any).now = () => Date.now() + skew;
Object.assign(feishu.limits, { tickMs: 25 });

const names = new Map<string, string>(JSON.parse(process.env.NAMES ?? '[["ou_owner","甲"]]'));
const chats = new Map<string, unknown>(Object.entries(JSON.parse(process.env.CHATS ?? '{}')));
let slowName = Boolean(process.env.SLOW_NAMES);

const transport: FeishuTransport = {
  async chatInfo(_appId, chatId) {
    const info = chats.get(chatId) ?? { external: false, chatStatus: 'normal', name: `群${chatId}` };
    if (info === 'error') throw new Error('chat api failed');
    return info as { external?: boolean; chatStatus?: string; name?: string };
  },
  async memberName(_appId, _chatId, openId) {
    if (slowName && openId === 'ou_owner') {
      slowName = false;
      await new Promise((r) => setTimeout(r, 400));
    }
    return names.get(openId) ?? '';
  },
  async send(message: FeishuOutgoing) {
    if (process.env.CRASH_BEFORE_SEND) process.kill(process.pid, 'SIGKILL');
    const res = await fetch(process.env.FAKE_FEISHU!, { method: 'POST', body: JSON.stringify(message) }); // a dropped socket throws: unknown result
    if (res.status >= 500) throw new Error(`http ${res.status}`);
    const { code } = (await res.json()) as { code: number };
    if (code !== 0) throw new FeishuSendRejected(code === 1 ? 'retry' : code === 3 ? 'withdrawn' : 'permanent', `code ${code}`);
    if (process.env.CRASH_AFTER_SEND) process.kill(process.pid, 'SIGKILL');
  },
};
feishu.attachTransport(transport);

// Fault injection: the first Feishu submission fails once (native: dm.submit, ACP: the persisted wake).
let failSubmit = process.env.FAIL_SUBMIT === '1';
const ensureDm = p.ensureDmThread.bind(p);
p.ensureDmThread = async (botId: string) => {
  const dm = await ensureDm(botId);
  if (!failSubmit) return dm;
  return new Proxy(dm, {
    get(target, prop) {
      if (prop === 'submit') {
        return async (input: { requestId?: string }, c: unknown) => {
          if (failSubmit && String(input?.requestId ?? '').startsWith('feishu:')) {
            failSubmit = false;
            throw new Error('injected submit failure');
          }
          return await target.submit(input, c);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
};
const conversations = p.conversations;
const deliverAcp = conversations.deliverAcpFeishuMessage.bind(conversations);
conversations.deliverAcpFeishuMessage = async (input: unknown) => {
  if (failSubmit) {
    failSubmit = false;
    throw new Error('injected submit failure');
  }
  return await deliverAcp(input);
};
if (process.env.CRASH_ON_WITHDRAW) {
  const mark = feishu.markWithdrawn.bind(feishu);
  const ms = Number(process.env.CRASH_ON_WITHDRAW);
  feishu.markWithdrawn = (requestId: string) => {
    mark(requestId);
    if (ms === 0) process.kill(process.pid, 'SIGKILL');
    else setTimeout(() => process.kill(process.pid, 'SIGKILL'), ms);
  };
}

const now = () => Date.now() + skew;
const dmId = async (botId: string) => String(((await p.ensureDmThread(botId)) as Conversation).id);
const api = async (method: string, url: string, body?: unknown) => {
  const res = await app.request(`http://localhost${url}`, {
    method,
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};
const insertApp = (botId: string, expected: string) => {
  insertFeishuBinding(db, { botId, appId: `cli_${botId}`, botOpenId: 'ou_bot', expectedOwnerOpenId: expected, now: now() });
};

type Args = Record<string, any>;
const commands: Record<string, (a: Args) => Promise<unknown>> = {
  createBot: async (a) => {
    const b = platform.store.createBot(a as never);
    await p.ensureDmThread(b.id);
    return b.id;
  },
  /** Bound to `chatId` with `ou_owner` as owner, as after a completed binding. */
  bind: async (a) => {
    insertApp(a.botId, 'ou_owner');
    activateFeishuBinding(db, a.botId, { openId: 'ou_owner', name: names.get('ou_owner') ?? '' }, { id: a.chatId ?? 'oc_1', name: '群' }, now());
    feishu.noteBindingAdded(a.botId);
    return true;
  },
  /** Fresh from the scan: waiting for the first @; `expected` is the open_id the scan returned ('' = none). */
  waiting: async (a) => {
    insertApp(a.botId, a.expected ?? '');
    feishu.noteBindingAdded(a.botId);
    return true;
  },
  /** A normalized group message that mentions the bot. */
  event: async (a) =>
    await feishu.onMessage(a.botId, {
      chatType: 'group', senderType: 'user', mentionedBot: true, attachments: 0, unsupported: false, chatId: 'oc_1', senderOpenId: 'ou_owner', text: '', ...a.ev,
    }),
  candidates: async (a) => feishu.candidates(a.botId),
  confirm: async (a) => await feishu.confirmCandidate(a.botId, a.messageId),
  rebind: async (a) => await feishu.rebind(a.botId, Boolean(a.changeOwner)),
  unbind: async (a) => {
    await feishu.unbind(a.botId);
    return true;
  },
  forget: async (a) => {
    deleteFeishuBot(db, a.botId);
    return true;
  },
  rename: async (a) => {
    names.set(a.openId, a.name);
    return true;
  },
  boot: async () => {
    releaseBoot?.();
    return true;
  },
  rows: async () => db.prepare('SELECT * FROM feishu_messages ORDER BY seq').all(),
  binding: async (a) => db.prepare('SELECT * FROM feishu_bindings WHERE bot_id = ?').get(a.botId) ?? null,
  webhookRows: async () => (db.prepare('SELECT count(*) AS n FROM webhook_events').get() as { n: number }).n,
  advance: async (a) => {
    skew += a.ms;
    return true;
  },
  limits: async (a) => Object.assign(feishu.limits, FEISHU_LIMITS, { tickMs: 25 }, a),
  webSend: async (a) => {
    await platform.sendUserMessage({ botId: a.botId, threadId: await dmId(a.botId), text: a.text, ...(a.mode ? { mode: a.mode } : {}) });
    return true;
  },
  stopRun: async (a) => {
    await platform.abortThread(await dmId(a.botId));
    return true;
  },
  api: async (a) => await api(a.method, a.url, a.body),
  dm: async (a) => await dmId(a.botId),
  entries: async (a) => {
    const dm: Conversation = await p.ensureDmThread(a.botId);
    const page = await dm.entries({ order: 'ascending' }, 200, undefined, ctx);
    return page.items.map((e) => ({ id: e.id, kind: e.kind, data: e.data }));
  },
  stop: async () => {
    await platform.stop();
    return true;
  },
};

process.on('message', async (m: { id: number; cmd: string; args?: Args }) => {
  try {
    process.send!({ id: m.id, ok: await commands[m.cmd]!(m.args ?? {}) });
  } catch (error) {
    process.send!({ id: m.id, err: String((error as Error)?.stack ?? error) });
  }
});
process.send!({ ready: true });
