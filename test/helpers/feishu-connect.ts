/**
 * A fake `FeishuPlatform` for the scan, connection and route tests. Nothing here talks to Feishu.
 * Like the SDK adapter, a connection's `close()` waits for the handlers that are still running.
 */
import type { FeishuConnectionEvents, FeishuCredentials, FeishuPlatform, FeishuPlatformDeps, FeishuRegistration } from '../../src/runtime/feishu/platform.js';
import { FeishuRegisterError } from '../../src/runtime/feishu/platform.js';
import { FeishuScopeMissing, FeishuSendRejected } from '../../src/runtime/feishu/transport.js';
import type { FeishuChatInfo, FeishuInboundMessage, FeishuMember } from '../../src/runtime/feishu/transport.js';

export const SECRET = 'S3CRET-never-shown-0123456789';
let apps = 0;
/** A fresh app as Feishu returns it after the user confirmed. */
export const newApp = (ownerOpenId: string | undefined = 'ou_owner_abcd1234'): FeishuRegistration => ({
  appId: `cli_${(++apps).toString(16).padStart(16, '0')}`,
  appSecret: `${SECRET}-${apps}`,
  ...(ownerOpenId ? { ownerOpenId } : {}),
});

export interface FakeScan {
  signal: AbortSignal;
  confirm(app?: FeishuRegistration): FeishuRegistration;
  fail(kind: 'expired' | 'denied' | 'failed'): void;
}
export interface FakeConnection {
  appId: string;
  botOpenId: string;
  events: FeishuConnectionEvents;
  closed: boolean;
  /** Delivers one event the way the adapter does: `close()` waits for it. */
  deliver(message: Partial<FeishuInboundMessage>): Promise<void>;
}

export function fakeFeishu(now: () => number = Date.now) {
  const inFlight = new Map<FakeConnection, Set<Promise<unknown>>>();
  const fake = {
    loads: 0,
    deps: undefined as FeishuPlatformDeps | undefined,
    scans: [] as FakeScan[],
    /** `false`: the first step never produces a link. */
    giveUrl: true,
    /** Feishu confirmed at the very moment of the abort: the abort does not reject. */
    ignoreAbort: false,
    botInfoCalls: [] as FeishuCredentials[],
    botInfoFailures: 0,
    botInfoGate: undefined as Promise<void> | undefined,
    connections: [] as FakeConnection[],
    connectFailures: 0,
    chats: new Map<string, FeishuChatInfo | 'error'>(),
    /** While set, reads of a group wait in `heldChats` until the test answers them one by one. */
    holdChats: false,
    heldChats: [] as Array<(info: FeishuChatInfo | 'error') => void>,
    /** A held read asks for the credentials again when answered, as the adapter does after a refreshed token. */
    recheckCredentials: false,
    nameGate: undefined as Promise<void> | undefined,
    sent: [] as string[],
    group: { members: [{ openId: 'ou_owner_abcd1234', name: '甲' }] as FeishuMember[], truncated: false },
    membersFail: false,
    membersGate: undefined as Promise<void> | undefined,
    /** By image key; `scope`: the app lacks the permission. */
    images: new Map<string, Buffer | 'scope'>(),
    uploads: [] as Buffer[],
    open: () => fake.connections.filter((c) => !c.closed),
    load: async (deps: FeishuPlatformDeps): Promise<FeishuPlatform> => {
      fake.loads += 1;
      fake.deps = deps;
      return makePlatform(deps);
    },
  };
  const makePlatform = (deps: FeishuPlatformDeps): FeishuPlatform => ({
    register: ({ signal, onUrl }) =>
      new Promise<FeishuRegistration>((resolve, reject) => {
        fake.scans.push({
          signal,
          confirm: (app = newApp()) => {
            resolve(app);
            return app;
          },
          fail: (kind) => reject(new FeishuRegisterError(kind)),
        });
        signal.addEventListener('abort', () => {
          if (!fake.ignoreAbort) reject(new FeishuRegisterError('aborted'));
        });
        if (fake.giveUrl) onUrl({ url: `https://feishu.test/scan/${fake.scans.length}`, expiresAt: now() + 600_000 });
      }),
    botInfo: async (credentials) => {
      fake.botInfoCalls.push(credentials);
      await fake.botInfoGate;
      if (fake.botInfoFailures > 0) {
        fake.botInfoFailures -= 1;
        throw new Error('fake network failure');
      }
      return { openId: 'ou_bot_0000', name: '机器人' };
    },
    connect: async (credentials, botOpenId, events) => {
      if (fake.connectFailures > 0) {
        fake.connectFailures -= 1;
        throw new Error('fake connect failure');
      }
      const running = new Set<Promise<unknown>>();
      const connection: FakeConnection = {
        appId: credentials.appId,
        botOpenId,
        events,
        closed: false,
        deliver: (message) => {
          const handled = events.onMessage({
            messageId: `om_${Math.random().toString(16).slice(2)}`, chatId: 'oc_1', chatType: 'group', senderType: 'user',
            senderOpenId: 'ou_owner_abcd1234', mentionedBot: true, text: '', attachments: 0, unsupported: false, ...message,
          });
          running.add(handled);
          void handled.catch(() => undefined).finally(() => running.delete(handled));
          return handled;
        },
      };
      inFlight.set(connection, running);
      fake.connections.push(connection);
      events.onState('connected');
      return {
        close: async () => {
          await Promise.allSettled(new Set(running));
          connection.closed = true;
        },
      };
    },
    chatInfo: async (appId, chatId) => {
      // Like the adapter: no call without the credentials the platform hands out for this app.
      const mayCall = () => {
        if (!deps.credentials(appId)) throw new Error('fake: no credentials for this app');
      };
      mayCall();
      let info = fake.chats.get(chatId) ?? { external: false, chatStatus: 'normal', name: `群${chatId}` };
      if (fake.holdChats) {
        info = await new Promise<FeishuChatInfo | 'error'>((resolve) => fake.heldChats.push(resolve));
        if (fake.recheckCredentials) mayCall();
      }
      if (info === 'error') throw new Error('fake chat api failure');
      return info;
    },
    memberName: async () => {
      await fake.nameGate;
      return '甲';
    },
    send: async (message) => {
      if (!deps.credentials(message.appId)) throw new FeishuSendRejected('permanent', 'fake: no credentials for this app');
      fake.sent.push(message.content.kind === 'markdown' ? message.content.markdown : `[image ${message.content.imageKey}]`);
      return { messageId: `om_out_${fake.sent.length}` };
    },
    members: async () => {
      await fake.membersGate;
      if (fake.membersFail) throw new Error('fake members api failure');
      return fake.group;
    },
    downloadImage: async ({ fileKey, maxBytes }) => {
      const found = fake.images.get(fileKey);
      if (found === 'scope') throw new FeishuScopeMissing('im:message:readonly');
      if (!found || found.length > maxBytes) throw new Error('fake image api failure');
      return found;
    },
    uploadImage: async ({ data }) => {
      fake.uploads.push(data);
      return `img_up_${fake.uploads.length}`;
    },
  });
  return fake;
}
export type FakeFeishu = ReturnType<typeof fakeFeishu>;

export async function until(pred: () => boolean, what: string, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
