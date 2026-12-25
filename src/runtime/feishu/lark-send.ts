/** Sending one message, with a single retry when the cached tenant token turned out to be invalid. */
import type { LarkCore } from './lark-core.js';
import {
  TOKEN_INVALID_FEISHU_CODES,
  classifySendError,
  classifySendResponseCode,
  classifyTokenError,
  isRecord,
  numericCode,
  rejectionMessage,
} from './lark-errors.js';
import type { FeishuPlatform } from './platform.js';
import { FeishuSendRejected, type FeishuOutgoing } from './transport.js';

export function createLarkSend(core: LarkCore): Pick<FeishuPlatform, 'send'> {
  const { resolveSendClient } = core;

  return {
    async send(message: FeishuOutgoing): Promise<{ messageId: string }> {
      const { content: part } = message;
      const [msgType, content] =
        part.kind === 'image'
          ? ['image', JSON.stringify({ image_key: part.imageKey })]
          : ['post', JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: part.markdown }]] } })];
      const sendOnce = async (attempt: number): Promise<{ messageId: string }> => {
        const cached = await resolveSendClient(message.appId);
        let token: string;
        try {
          const fetched: unknown = await cached.sendClient.tokenManager.getTenantAccessToken();
          if (typeof fetched !== 'string' || !fetched) {
            throw new FeishuSendRejected('retry', 'feishu token fetch failed (retry)');
          }
          token = fetched;
        } catch (err) {
          if (err instanceof FeishuSendRejected) throw err;
          throw classifyTokenError(err);
        }
        const reqOpts = cached.sdk.withTenantToken(token);
        let res: unknown;
        try {
          res = message.replyTo
            ? await cached.sendClient.im.message.reply(
                {
                  path: { message_id: message.replyTo },
                  data: {
                    msg_type: msgType,
                    content,
                    reply_in_thread: false,
                    uuid: message.uuid,
                  },
                },
                reqOpts,
              )
            : await cached.sendClient.im.message.create(
                {
                  params: { receive_id_type: 'chat_id' },
                  data: {
                    receive_id: message.chatId,
                    msg_type: msgType,
                    content,
                    uuid: message.uuid,
                  },
                },
                reqOpts,
              );
        } catch (err) {
          const { error, code, status } = classifySendError(err);
          if (code !== undefined && TOKEN_INVALID_FEISHU_CODES.has(code)) {
            if (attempt === 0) {
              cached.cache.values.clear();
              return sendOnce(1);
            }
            throw new FeishuSendRejected('retry', rejectionMessage('retry', status, code));
          }
          throw error;
        }
        if (!isRecord(res)) throw new Error('feishu send outcome unknown');
        const code = numericCode(res.code);
        if (code === undefined) throw new Error('feishu send outcome unknown');
        if (code === 0) {
          const id = isRecord(res.data) ? res.data.message_id : undefined;
          return { messageId: typeof id === 'string' ? id : '' };
        }
        if (TOKEN_INVALID_FEISHU_CODES.has(code)) {
          if (attempt === 0) {
            cached.cache.values.clear();
            return sendOnce(1);
          }
          throw new FeishuSendRejected('retry', rejectionMessage('retry', undefined, code));
        }
        throw classifySendResponseCode(code);
      };
      return await sendOnce(0);
    },
  };
  };
