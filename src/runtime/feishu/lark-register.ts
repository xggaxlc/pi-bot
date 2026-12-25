/** Creating or picking an app by QR code, and reading who the bot is. */
import type * as LarkSdk from '@larksuiteoapi/node-sdk';
import type { LarkCore } from './lark-core.js';
import { isRecord, mapRegisterError, withDefaultTimeout } from './lark-errors.js';
import { FeishuRegisterError, type FeishuCredentials, type FeishuPlatform, type FeishuRegistration } from './platform.js';

const REGISTER_TENANT_SCOPES = [
  'im:message.group_at_msg:readonly',
  'im:message:send_as_bot',
  'im:chat:readonly',
  'im:chat.members:read',
  'im:message:readonly',
  'im:resource:upload',
] as const;

const REGISTER_TENANT_EVENTS = [
  'im.message.receive_v1',
  'im.chat.member.bot.deleted_v1',
  'im.chat.disbanded_v1',
] as const;

const DEFAULT_REGISTER_EXPIRE_SEC = 600;
const DEFAULT_REGISTER_BEGIN_TIMEOUT_MS = 15_000;

export function createLarkRegister(core: LarkCore): Pick<FeishuPlatform, 'register' | 'botInfo'> {
  const { options, now, httpTimeoutMs, loadSdk, makeClient } = core;
  const registerBeginTimeoutMs = options.registerBeginTimeoutMs ?? DEFAULT_REGISTER_BEGIN_TIMEOUT_MS;

  return {
    register(regOptions): Promise<FeishuRegistration> {
      if (regOptions.signal.aborted) {
        return Promise.reject(new FeishuRegisterError('aborted'));
      }
      return new Promise<FeishuRegistration>((resolve, reject) => {
        const innerAc = new AbortController();
        let done = false;
        let beginSettled = false;
        let beginTimer: ReturnType<typeof setTimeout> | undefined;

        const clearBeginTimer = (): void => {
          if (beginTimer !== undefined) {
            clearTimeout(beginTimer);
            beginTimer = undefined;
          }
        };

        const cleanup = (): void => {
          clearBeginTimer();
          regOptions.signal.removeEventListener('abort', onAbort);
        };

        const finishResolve = (value: FeishuRegistration): void => {
          if (done) return;
          done = true;
          beginSettled = true;
          cleanup();
          resolve(value);
        };

        const finishReject = (err: FeishuRegisterError): void => {
          if (done) return;
          done = true;
          beginSettled = true;
          cleanup();
          reject(err);
        };

        const onAbort = (): void => {
          innerAc.abort();
          finishReject(new FeishuRegisterError('aborted'));
        };

        regOptions.signal.addEventListener('abort', onAbort, { once: true });
        beginTimer = setTimeout(() => {
          if (beginSettled || done) return;
          innerAc.abort();
          finishReject(new FeishuRegisterError('failed'));
        }, registerBeginTimeoutMs);

        void (async () => {
          const sdk = await loadSdk();
          if (done || regOptions.signal.aborted || innerAc.signal.aborted) {
            throw new FeishuRegisterError(regOptions.signal.aborted ? 'aborted' : 'failed');
          }
          // No `createOnly`: the SDK page lets the user create a new app or pick an existing one.
          const res = await sdk.registerApp({
            addons: {
              preset: false,
              scopes: { tenant: [...REGISTER_TENANT_SCOPES] },
              events: { items: { tenant: [...REGISTER_TENANT_EVENTS] } },
            },
            signal: innerAc.signal,
            ...(options.registerDomain ? { domain: options.registerDomain } : {}),
            ...(options.registerLarkDomain ? { larkDomain: options.registerLarkDomain } : {}),
            onQRCodeReady: (info) => {
              if (beginSettled || done || regOptions.signal.aborted || innerAc.signal.aborted) return;
              beginSettled = true;
              clearBeginTimer();
              const expireSec =
                typeof info.expireIn === 'number' && Number.isFinite(info.expireIn) && info.expireIn > 0
                  ? info.expireIn
                  : DEFAULT_REGISTER_EXPIRE_SEC;
              regOptions.onUrl({ url: info.url, expiresAt: now() + expireSec * 1000 });
            },
          });
          if (!res?.client_id || !res?.client_secret) {
            throw new FeishuRegisterError('failed');
          }
          const ownerOpenId =
            typeof res.user_info?.open_id === 'string' && res.user_info.open_id ? res.user_info.open_id : undefined;
          return {
            appId: res.client_id,
            appSecret: res.client_secret,
            ...(ownerOpenId ? { ownerOpenId } : {}),
          };
        })().then(finishResolve, (err) => {
          finishReject(mapRegisterError(err, regOptions.signal.aborted));
        });
      });
    },

    async botInfo(credentials: FeishuCredentials): Promise<{ openId: string; name: string }> {
      if (!credentials?.appId || !credentials.appSecret) {
        throw new Error('feishu credentials unavailable');
      }
      let res: unknown;
      try {
        const sdk = await loadSdk();
        const httpInstance = withDefaultTimeout(
          (options.httpInstance ?? sdk.defaultHttpInstance) as unknown as LarkSdk.HttpInstance,
          httpTimeoutMs,
        );
        const client = makeClient(sdk, credentials, new sdk.DefaultCache(), httpInstance, false);
        res = await client.request({ method: 'GET', url: '/open-apis/bot/v3/info' });
      } catch {
        throw new Error('feishu bot info request failed');
      }
      if (!isRecord(res)) throw new Error('feishu bot info invalid response');
      if (res.code !== undefined && res.code !== 0) throw new Error('feishu bot info rejected');
      const bot = isRecord(res.bot) ? res.bot : undefined;
      const openId = typeof bot?.open_id === 'string' ? bot.open_id : '';
      if (!openId) throw new Error('feishu bot info invalid response');
      const name = typeof bot?.app_name === 'string' ? bot.app_name : '';
      return { openId, name };
    },
  };
}
