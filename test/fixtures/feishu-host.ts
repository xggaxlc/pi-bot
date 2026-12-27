/**
 * One real platform process for the Feishu end-to-end tests, driven over IPC so a test can SIGKILL it.
 * The platform wires its own FeishuService; this file only attaches a fake transport (HTTP to the test process, so
 * calls survive a kill), a clock offset, and the fault injections named by environment variables.
 */
import { registerHooks } from 'node:module';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Conversation } from '@earendil-works/pi-durable';
import { installKernelModuleHooks } from '../../src/kernel/module-hooks.js';
import type { FeishuService } from '../../kernel-plugins/feishu/server/service.js';
import type { FeishuOutgoing, FeishuTransport } from '../../kernel-plugins/feishu/server/transport.js';

installKernelModuleHooks();
let feishuTransportUrl = '';
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (!feishuTransportUrl && resolved.url.includes('/kernel-plugins/feishu/server/transport.ts')) {
      feishuTransportUrl = resolved.url;
    }
    return resolved;
  },
});
const { activateFeishuBinding, deleteFeishuBot, insertFeishuBinding } = await import('../../kernel-plugins/feishu/server/db.js');
const { FEISHU_LIMITS } = await import('../../kernel-plugins/feishu/server/limits.js');

// Recovery can be held back so a test can act between platform boot and Feishu recovery.
let releaseBoot: (() => void) | undefined;
if (process.env.HOLD_BOOT) {
  const { KernelLifecycleService } = await import('../../src/kernel/lifecycle-service.js');
  const origOnReady = KernelLifecycleService.prototype.onReady;
  const held = new Promise<void>((resolve) => {
    releaseBoot = resolve;
  });
  // The platform boot goes on; Feishu recovery runs once the test sends `boot`.
  KernelLifecycleService.prototype.onReady = function (
    this: InstanceType<typeof KernelLifecycleService>,
    pluginId: string,
    fn: () => Promise<void> | void,
  ) {
    if (pluginId === 'feishu') {
      return origOnReady.call(this, pluginId, () => {
        void held.then(() => fn());
      });
    }
    return origOnReady.call(this, pluginId, fn);
  };
}

const { app, platform } = await import('../../src/server.js');
const p = platform as any;
const feishuPlugin = platform.kernel.root.get('feishu' as never) as { service: FeishuService } | undefined;
if (!feishuPlugin) throw new Error('feishu kernel plugin is not active');
if (!feishuTransportUrl) throw new Error('failed to capture loaded feishu transport module URL');
const { FeishuScopeMissing, FeishuSendRejected } = (await import(feishuTransportUrl)) as typeof import('../../kernel-plugins/feishu/server/transport.js');
const feishu: FeishuService = feishuPlugin.service;
const db = (feishu as unknown as { deps: { db: typeof platform.db.db } }).deps.db;
const botDb = platform.db.db;
let skew = 0;
(feishu as any).now = () => Date.now() + skew;
// `feishu.start()` already armed the interval with default `tickMs` (5000 ms) when bindings existed on boot;
// clear and re-arm so restarted hosts actually poll at the test tick interval instead of waiting 5 s per tick.
const rearmTick = () => {
  const s = feishu as unknown as { timer?: ReturnType<typeof setInterval>; arm?: () => void };
  if (!s.timer) return;
  clearInterval(s.timer);
  s.timer = undefined;
  s.arm?.();
};
Object.assign(feishu.limits, { tickMs: 25 });
rearmTick();

const names = new Map<string, string>(JSON.parse(process.env.NAMES ?? '[["ou_owner","甲"]]'));
const chats = new Map<string, unknown>(Object.entries(JSON.parse(process.env.CHATS ?? '{}')));
let slowName = Boolean(process.env.SLOW_NAMES);
/** Calls that ask Feishu for names or groups. */
let lookups = 0;
/** What `downloadImage` finds, by image key: base64, `scope` (permission missing) or `error`. Set by `image`. */
const images = new Map<string, string>();
/** Every `downloadImage` call and the size of every `uploadImage` call, in order. */
const imageCalls = { downloads: [] as string[], uploads: [] as number[] };

const transport: FeishuTransport = {
  async chatInfo(_appId, chatId) {
    lookups += 1;
    const info = chats.get(chatId) ?? { external: false, chatStatus: 'normal', name: `群${chatId}` };
    if (info === 'error-once') {
      chats.delete(chatId);
      throw new Error('chat api blip');
    }
    if (info === 'error') throw new Error('chat api failed');
    return info as { external?: boolean; chatStatus?: string; name?: string };
  },
  async memberName(_appId, _chatId, openId) {
    lookups += 1;
    if (process.env.HANG_NAMES) return await new Promise<string>(() => {});
    if (slowName && openId === 'ou_owner') {
      slowName = false;
      await new Promise((r) => setTimeout(r, 400));
    }
    return names.get(openId) ?? '';
  },
  async send(message: FeishuOutgoing) {
    if (process.env.CRASH_BEFORE_SEND) process.kill(process.pid, 'SIGKILL');
    const { content, ...rest } = message;
    const wire = { ...rest, ...(content.kind === 'image' ? { imageKey: content.imageKey } : { markdown: content.markdown }) };
    const res = await fetch(process.env.FAKE_FEISHU!, { method: 'POST', body: JSON.stringify(wire) }); // a dropped socket throws: unknown result
    if (res.status >= 500) throw new Error(`http ${res.status}`);
    const { code, messageId = '' } = (await res.json()) as { code: number; messageId?: string };
    if (code !== 0) throw new FeishuSendRejected(code === 1 ? 'retry' : code === 3 ? 'withdrawn' : 'permanent', `code ${code}`);
    if (process.env.CRASH_AFTER_SEND) process.kill(process.pid, 'SIGKILL');
    return { messageId };
  },
  async downloadImage({ fileKey, maxBytes }) {
    imageCalls.downloads.push(fileKey);
    const found = images.get(fileKey) ?? 'error';
    if (found === 'scope') throw new FeishuScopeMissing('im:message:readonly');
    if (found === 'error') throw new Error('image api failed');
    const data = Buffer.from(found, 'base64');
    if (data.length > maxBytes) throw new Error('image too large');
    return data;
  },
  async uploadImage({ data }) {
    imageCalls.uploads.push(data.length);
    return `img_up_${imageCalls.uploads.length}`;
  },
};
if (process.env.LATE_TRANSPORT !== '1') feishu.attachTransport(transport);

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
const deliverAcp = conversations.deliverAcpPersistedWake.bind(conversations);
conversations.deliverAcpPersistedWake = async (input: { sourceKind?: string }) => {
  if (failSubmit && String(input?.sourceKind ?? '').includes('feishu')) {
    failSubmit = false;
    throw new Error('injected submit failure');
  }
  return await deliverAcp(input);
};
// A new owner needs a new topic: die right before it, fail once, or fail / hang until told otherwise (`resets`).
let resetMode: 'ok' | 'fail' | 'hang' = 'ok';
let resets = 0;
let failReset = process.env.FAIL_RESET === '1';
const resetThread = p.resetThread.bind(p);
p.resetThread = async (...args: unknown[]) => {
  if (process.env.CRASH_ON_RESET) process.kill(process.pid, 'SIGKILL');
  resets += 1;
  if (resetMode === 'fail') throw new Error('injected reset failure');
  if (resetMode === 'hang') await new Promise<void>(() => {});
  if (failReset) {
    failReset = false;
    throw new Error('injected reset failure');
  }
  return await resetThread(...args);
};
// Die when a queued input is about to be withdrawn.
if (process.env.CRASH_ON_ABORT) p.harness.abortSubmission = () => process.kill(process.pid, 'SIGKILL');
// `gate` holds every submission at its last wait before the engine gets it, until `ungate`.
let gate: Promise<void> | undefined;
let openGate = () => {};
let atGate = 0;
const refresh = p.collab.refreshBeforeDispatch.bind(p.collab);
p.collab.refreshBeforeDispatch = async (conversationId: string) => {
  await refresh(conversationId);
  atGate += 1;
  await gate;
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
  /** The access was narrowed. `from` gives a stored message another sender first, who is not let in. */
  accessChanged: async (a) => {
    if (a.from) db.prepare('UPDATE feishu_messages SET sender_open_id = ? WHERE message_id = ?').run(a.from, `om_${a.id}`);
    await feishu.accessChanged(a.botId);
    return true;
  },
  rebind: async (a) => await feishu.rebind(a.botId, Boolean(a.changeOwner)),
  unbind: async (a) => {
    await feishu.unbind(a.botId);
    return true;
  },
  forget: async (a) => {
    deleteFeishuBot(db, a.botId);
    return true;
  },
  /** Only the first step of a rebind, as if the process died right after it. */
  waitingOnly: async (a) => db.prepare("UPDATE feishu_bindings SET status = 'waiting_group' WHERE bot_id = ?").run(a.botId).changes,
  groupLost: async (a) => feishu.onGroupLost(a.botId, a.chatId ?? 'oc_1', a.reason ?? 'bot_removed'),
  chat: async (a) => {
    chats.set(a.chatId, a.info);
    return true;
  },
  /** Attaches the fake transport late, for the boot cases where it is not there yet when `FeishuService.start()` kicks. */
  attachTransport: async () => {
    feishu.attachTransport(transport);
    return true;
  },
  image: async (a) => {
    images.set(a.key, a.data);
    return true;
  },
  imageCalls: async () => imageCalls,
  gate: async () => {
    atGate = 0;
    gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    return true;
  },
  atGate: async () => atGate,
  ungate: async () => {
    openGate();
    gate = undefined;
    return true;
  },
  /** Switches how opening a new topic behaves; returns how often it was tried. */
  resets: async (a) => {
    if (a.mode) resetMode = a.mode;
    return resets;
  },
  lookups: async () => lookups,
  /** What the service still holds in memory. */
  held: async () => {
    const s = feishu as any;
    return { lanes: [...s.lanes.keys()], retry: s.retry.size, bots: s.boundBots.size, timer: s.timer !== undefined };
  },
  age: async (a) => db.prepare('UPDATE feishu_messages SET created_at = created_at - ? WHERE message_id = ?').run(a.days * 86_400_000, `om_${a.id}`).changes,
  shiftSubmitted: async (a) => db.prepare('UPDATE feishu_messages SET submitted_at = submitted_at - ? WHERE message_id = ?').run(a.ms, `om_${a.id}`).changes,
  /** An undecided approval left in the main conversation by something else. */
  strayApproval: async (a) => {
    await p.approvals.deferApproval({ botId: a.botId, conversationId: await dmId(a.botId), taskId: 't0', callId: 'call-stray', tool: 'bash', capability: 'shell', args: { command: 'x' }, reason: 'stray' });
    return true;
  },
  retention: async () => (await platform.applyRetention()).ok,
  rename: async (a) => {
    names.set(a.openId, a.name);
    return true;
  },
  boot: async () => {
    releaseBoot?.();
    return true;
  },
  rows: async () => db.prepare('SELECT * FROM feishu_messages ORDER BY seq').all(),
  sent: async () => db.prepare('SELECT message_id, text FROM feishu_sent ORDER BY created_at').all(),
  binding: async (a) => db.prepare('SELECT * FROM feishu_bindings WHERE bot_id = ?').get(a.botId) ?? null,
  webhookRows: async () => (botDb.prepare('SELECT count(*) AS n FROM webhook_events').get() as { n: number }).n,
  advance: async (a) => {
    skew += a.ms;
    return true;
  },
  limits: async (a) => {
    const next = Object.assign(feishu.limits, FEISHU_LIMITS, { tickMs: 25 }, a);
    rearmTick();
    return next;
  },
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
