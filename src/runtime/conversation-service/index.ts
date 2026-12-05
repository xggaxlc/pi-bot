export { InvalidMessageReplyError, ThreadBotMismatchError } from './types.js';
export type { ConversationServiceDeps, ThreadSubscription } from './types.js';
export { ConversationService } from './service.js';
export type { QueuedInput } from '../conversation-queue.js';
/** 会话侧的一切：归属、建会话、发消息、队列、transcript 与订阅（C1-i 第二刀，纯搬移）。 */
export { buildUserModelText } from '../user-message-format.js';
