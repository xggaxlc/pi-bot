import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { renderPrompt } from '../prompts/render.js';
import { listAcpAgentsStatus } from '../runtime/acp-manager.js';

export function createAcpPlugin() {
  const acpList = defineTool({
    name: 'acp_list',
    deferred: true,
    description: renderPrompt('tools/acp_list'),
    parameters: obj({}),
    execute: async () => {
      const statuses = listAcpAgentsStatus();
      if (statuses.length === 0) {
        return {
          output: [
            {
              type: 'text' as const,
              text: '当前没有配置外部 ACP 智能体，可在「设置 → ACP 智能体」中添加。',
            },
          ],
        };
      }
      const lines = statuses.map((item) => {
        const stateLabel = !item.enabled
          ? '已停用'
          : item.needsAuth
            ? '待授权'
            : item.authenticated === true
              ? '已授权就绪'
              : item.connected
                ? '已连接'
                : '未连接（待检测）';
        const modelsText =
          item.models.length > 0
            ? `；模型: ${item.models.slice(0, 6).map((m) => m.id).join(', ')}`
            : '';
        const descText = item.description ? ` — ${item.description}` : '';
        return `- ${item.id}（${item.name}）[${stateLabel}]${modelsText}${descText}`;
      });
      return {
        output: [{ type: 'text' as const, text: lines.join('\n') }],
      };
    },
  });

  return defineExtension({
    name: 'acp',
    tools: [acpList],
  });
}
