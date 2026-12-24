import { createPlatformPlugin } from '../../../plugins/platform.js';
import type { PluginServices } from '../../services.js';
import type { McpToolDef } from '../types.js';

/**
 * 桥上开放的 `platform` 动作白名单：声明与分发共用这一份。`bots.delete` / `groups.delete` 有意不开放；
 * 原生工具以后新增的动作也默认不开放，要开放须在这里显式加一项。
 */
export const BRIDGE_PLATFORM_ACTIONS = [
  'bots.list',
  'bots.get',
  'bots.create',
  'bots.update',
  'bots.clone',
  'groups.list',
  'groups.create',
  'groups.update',
  'templates.list',
  'models.list',
] as const;

/** 描述与参数复用原生 `platform` 工具，只改写会提到未开放动作的 `action` 与 `id`。 */
export function buildPlatformAdminToolDefinitions(): McpToolDef[] {
  const plugin = createPlatformPlugin({} as PluginServices);
  return (plugin.tools ?? []).map((tool) => {
    const schema = tool.parameters as unknown as Record<string, unknown> & { properties: Record<string, unknown> };
    return {
      name: tool.name,
      description: tool.description.trim(),
      inputSchema: {
        ...schema,
        properties: {
          ...schema.properties,
          action: {
            type: 'string',
            enum: [...BRIDGE_PLATFORM_ACTIONS],
            description: `${BRIDGE_PLATFORM_ACTIONS.join(' / ')}。`,
          },
          id: {
            type: 'string',
            description: '目标 Bot 或分组的 id；bots.create 时可选指定，bots.get/update/clone 与 groups.update 必填。',
          },
        },
      },
    };
  });
}
