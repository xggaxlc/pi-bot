import { FEISHU_SEND_TOOL } from '../../../domain/feishu-send.js';
import { renderPrompt } from '../../../prompts/render.js';
import type { McpToolDef } from '../types.js';

export function feishuSendToolDefinition(): McpToolDef {
  return {
    name: FEISHU_SEND_TOOL,
    description: renderPrompt('tools/feishu_send').trim(),
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '消息正文，支持加粗、列表、引用、代码块和链接，不支持表格。text 和 image 至少填一项。' },
        image: { type: 'string', description: '一张图片的路径，相对工作目录；最大 10 MB，路径限制与 send_file 相同。' },
      },
    },
  };
}
