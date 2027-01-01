import { createSwarmPlugin, createSwarmWorkerPlugin } from '../../../plugins/swarm.js';
import type { PluginServices } from '../../services.js';
import { projectPluginTools, projectSinglePluginTool } from '../plugin-adapter.js';
import type { AcpBridgeSessionKind, McpToolDef } from '../types.js';

const BOARD_PROPERTY_OVERRIDES = {
  swarm_post: {
    properties: {
      mentions: {
        type: 'array',
        items: { type: 'string' },
        description: '要唤醒的成员名列表（下一步该谁做就 @谁；仅最终结果/卡住/改分工/拍板 @coordinator；禁止 @all）。',
      },
    },
  },
  swarm_read: {
    properties: {
      mentionsMe: { type: 'boolean', description: 'true 时仅看提及自己的消息。' },
    },
  },
};

/** 复用原生 `src/plugins/swarm.ts` 的 Swarm 管理与共享消息板工具定义（单一来源）。 */
export function buildSwarmToolDefinitions(sessionKind: AcpBridgeSessionKind = 'dm'): McpToolDef[] {
  const services = {} as PluginServices;
  if (sessionKind === 'swarm') {
    return projectPluginTools(createSwarmWorkerPlugin(services), {
      names: ['swarm', 'swarm_post', 'swarm_read', 'swarm_status'],
      overrides: {
        ...BOARD_PROPERTY_OVERRIDES,
        swarm: {
          properties: {
            action: {
              type: 'string',
              description:
                '操作类型：status / models / add（按层级分裂下级，受层级与名额上限约束）/ kill（仅限自己子树，级联终止下级）。',
            },
            name: { type: 'string', description: '成员名（add/kill 使用）：小写字母/数字/-/_，1–24 位。' },
            brief: { type: 'string', description: 'add 必填：下级成员初始任务书，自包含并自动发到消息板 @成员。' },
            n: {
              type: 'number',
              description: 'add 可选：批量创建同质分身数量（n>1 时生成 <name>-1..n；n=1 时直接用 <name>）。',
            },
          },
        },
      },
    });
  }

  const coordinator = sessionKind === 'swarm_coordinator';
  const managerDefs = projectPluginTools(
    createSwarmPlugin(services, { onlyCoordinatorSession: coordinator }),
    {
      names: ['swarm', 'swarm_post', 'swarm_read'],
      overrides: BOARD_PROPERTY_OVERRIDES,
    },
  );
  const statusDef = projectSinglePluginTool(createSwarmWorkerPlugin(services), 'swarm_status');
  return [...managerDefs, statusDef];
}
