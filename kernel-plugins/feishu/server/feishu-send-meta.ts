import type { DatabaseSync } from 'node:sqlite';
import { getFeishuBinding } from './db.js';

export const FEISHU_SEND_TOOL = 'feishu_send';
export const FEISHU_SEND_EXTENSION = 'kernel:feishu';
export const FEISHU_SEND_GROUP_EXTENSION = 'kernel:feishu:group';

/** Opened once proactive group sending is implemented. Kept as an object so tests can toggle it. */
export const feishuSendRelease = { open: true };

/** A bot without an active group binding never sees the tool. */
export function feishuSendVisible(db: DatabaseSync, botId: string): boolean {
  return feishuSendRelease.open && getFeishuBinding(db, botId)?.status === 'active';
}

export const FEISHU_SEND_TOOL_META = {
  risk: 'write' as const,
  capability: 'bot.message' as const,
  pathArgs: ['image'] as readonly string[],
  describeApproval: () => 'feishu_send → 绑定的飞书群',
  activityCategory: 'messaging' as const,
};

export const FEISHU_SEND_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    text: {
      type: 'string',
      description: '消息正文，支持加粗、列表、引用、代码块和链接，不支持表格。text 和 image 至少填一项。',
    },
    image: {
      type: 'string',
      description: '一张图片的路径，相对工作目录；最大 10 MB，路径限制与 send_file 相同。',
    },
  },
};
