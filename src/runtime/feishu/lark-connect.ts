/**
 * The long connection of one app: `WSClient` + `EventDispatcher` (not `LarkChannel`, which acknowledges in memory
 * before work finishes).
 */
import type * as LarkSdk from '@larksuiteoapi/node-sdk';
import type { FeishuGroupLost } from './binding.js';
import { fromNormalized } from './inbound.js';
import type { LarkCore } from './lark-core.js';
import {
  APP_ID_PATTERN,
  SILENT_LOGGER,
  extractConnectionErrorCode,
  isRecord,
  sameProblem,
  withDefaultTimeout,
  withWsEndpointNormalization,
} from './lark-errors.js';
import type {
  FeishuConnection,
  FeishuConnectionEvents,
  FeishuConnectionProblem,
  FeishuCredentials,
  FeishuPlatform,
} from './platform.js';

const DEFAULT_PING_TIMEOUT_SEC = 15;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

async function waitForInFlight(pending: Iterable<Promise<void>>, timeoutMs: number): Promise<void> {
  const snapshot = Array.from(pending);
  if (snapshot.length === 0 || timeoutMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(snapshot).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createLarkConnect(core: LarkCore): Pick<FeishuPlatform, 'connect'> {
  const { options, httpTimeoutMs, loadSdk } = core;
  const pingTimeoutSec = options.pingTimeoutSec ?? DEFAULT_PING_TIMEOUT_SEC;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;

  return {
    async connect(
      credentials: FeishuCredentials,
      botOpenId: string,
      events: FeishuConnectionEvents,
    ): Promise<FeishuConnection> {
      if (!credentials?.appId || !credentials.appSecret) {
        throw new Error('feishu credentials unavailable');
      }
      if (!APP_ID_PATTERN.test(credentials.appId)) {
        throw new Error('feishu app id invalid');
      }
      const sdk = await loadSdk();
      let closed = false;
      let everConnected = false;
      let errored = false;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let closePromise: Promise<void> | undefined;
      let lastState: 'connecting' | 'connected' | 'disconnected' | undefined;
      let lastProblem: FeishuConnectionProblem | undefined;
      const inFlight = new Set<Promise<void>>();

      const clearConnectTimer = (): void => {
        if (connectTimer !== undefined) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }
      };

      const emitState = (
        state: 'connecting' | 'connected' | 'disconnected',
        problem?: FeishuConnectionProblem,
        force = false,
      ): void => {
        if (closed && !force) return;
        if (lastState === state && sameProblem(lastProblem, problem)) return;
        lastState = state;
        lastProblem = problem ? { ...problem } : undefined;
        try {
          if (problem) {
            events.onState(state, { ...problem });
          } else {
            events.onState(state);
          }
        } catch {
          // Listener errors must never destabilize the WS state machine or leak details.
        }
      };

      const track = (work: () => Promise<void>): Promise<void> => {
        if (closed) return Promise.reject(new Error('feishu connection closed'));
        const p = work().finally(() => {
          inFlight.delete(p);
        });
        inFlight.add(p);
        return p;
      };

      const dispatcher = new sdk.EventDispatcher({
        logger: SILENT_LOGGER,
        loggerLevel: sdk.LoggerLevel.error,
      });

      const handleGroupLost = async (raw: unknown, reason: FeishuGroupLost): Promise<void> => {
        await track(async () => {
          const chatId = isRecord(raw) && typeof raw.chat_id === 'string' ? raw.chat_id : '';
          if (!chatId) return;
          try {
            await events.onGroupLost(chatId, reason);
          } catch {
            throw new Error('feishu group lost handler failed');
          }
        });
      };

      dispatcher.register({
        'im.message.receive_v1': async (raw) => {
          await track(async () => {
            if (!isRecord(raw) || !isRecord(raw.message)) return;
            const messageId = typeof raw.message.message_id === 'string' ? raw.message.message_id : '';
            const chatId = typeof raw.message.chat_id === 'string' ? raw.message.chat_id : '';
            if (!messageId || !chatId) return;
            const sender: Record<string, unknown> = isRecord(raw.sender) ? raw.sender : {};
            const senderId = isRecord(sender.sender_id) ? sender.sender_id : {};
            const safeEvent: LarkSdk.RawMessageEvent = {
              sender: {
                sender_id: senderId as LarkSdk.RawMessageEvent['sender']['sender_id'],
                ...(typeof sender.sender_type === 'string' ? { sender_type: sender.sender_type } : {}),
              },
              message: {
                ...(raw.message as unknown as LarkSdk.RawMessageEvent['message']),
                message_id: messageId,
                chat_id: chatId,
                chat_type: raw.message.chat_type as 'p2p' | 'group',
                message_type: typeof raw.message.message_type === 'string' ? raw.message.message_type : '',
                content: typeof raw.message.content === 'string' ? raw.message.content : '',
              },
            };
            const normalized = await sdk.normalize(safeEvent, {
              botIdentity: { openId: botOpenId, name: '' },
              stripBotMentions: true,
            });
            if (closed) throw new Error('feishu connection closed');
            const inbound = fromNormalized(safeEvent, normalized);
            try {
              await events.onMessage(inbound);
            } catch {
              throw new Error('feishu message handler failed');
            }
          });
        },
        'im.chat.member.bot.deleted_v1': (raw) => handleGroupLost(raw, 'bot_removed'),
        'im.chat.disbanded_v1': (raw) => handleGroupLost(raw, 'chat_disbanded'),
      });

      const httpInstance = withWsEndpointNormalization(
        withDefaultTimeout((options.httpInstance ?? sdk.defaultHttpInstance) as unknown as LarkSdk.HttpInstance, httpTimeoutMs),
      );
      const wsClient = new sdk.WSClient({
        appId: credentials.appId,
        appSecret: credentials.appSecret,
        domain: options.apiDomain ?? sdk.Domain.Feishu,
        httpInstance,
        logger: SILENT_LOGGER,
        loggerLevel: sdk.LoggerLevel.error,
        autoReconnect: true,
        handshakeTimeoutMs,
        wsConfig: { pingTimeout: pingTimeoutSec },
        onReady: () => {
          everConnected = true;
          clearConnectTimer();
          emitState('connected');
        },
        onReconnecting: () => emitState('disconnected'),
        onReconnected: () => {
          everConnected = true;
          clearConnectTimer();
          emitState('connected');
        },
        onError: (err) => {
          errored = true;
          clearConnectTimer();
          const code = extractConnectionErrorCode(err);
          emitState('disconnected', { terminal: true, ...(code !== undefined ? { code } : {}) });
        },
      });

      emitState('connecting');
      connectTimer = setTimeout(() => {
        connectTimer = undefined;
        if (closed || everConnected || errored) return;
        emitState('disconnected', { terminal: false });
      }, connectTimeoutMs);

      try {
        await wsClient.start({ eventDispatcher: dispatcher });
      } catch {
        clearConnectTimer();
        emitState('disconnected');
        throw new Error('feishu connection failed to start');
      }

      return {
        close(): Promise<void> {
          if (closePromise) return closePromise;
          closed = true;
          clearConnectTimer();
          closePromise = (async () => {
            dispatcher.unregister(
              'im.message.receive_v1',
              'im.chat.member.bot.deleted_v1',
              'im.chat.disbanded_v1',
            );
            try {
              wsClient.close({ force: true });
            } catch {
              // Best-effort teardown; close must stay idempotent.
            }
            if (lastState !== 'disconnected') {
              emitState('disconnected', undefined, true);
            }
            await waitForInFlight(inFlight, closeTimeoutMs);
          })();
          return closePromise;
        },
      };
    },
  };
}
