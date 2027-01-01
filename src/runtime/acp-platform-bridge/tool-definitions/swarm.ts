import { createSwarmPlugin, createSwarmWorkerPlugin } from '../../../plugins/swarm.js';
import type { PluginServices } from '../../services.js';
import { projectPluginTools, projectSinglePluginTool } from '../plugin-adapter.js';
import type { AcpBridgeSessionKind, McpToolDef } from '../types.js';

/** 复用原生 `src/plugins/swarm.ts` 的 Swarm 管理与共享消息板工具定义（单一来源）。 */
export function buildSwarmToolDefinitions(sessionKind: AcpBridgeSessionKind = 'dm'): McpToolDef[] {
  const services = {} as PluginServices;
  if (sessionKind === 'swarm') {
    return projectPluginTools(createSwarmWorkerPlugin(services), {
      names: ['swarm', 'swarm_post', 'swarm_read', 'swarm_status'],
      overrides: {
        swarm: {
          properties: {
            action: {
              type: 'string',
              description:
                '操作类型：status / models / add（按层级分裂下级，受层级与名额上限约束）/ kill（仅限自己子树，级联终止下级）。',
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
    },
  );
  const statusDef = projectSinglePluginTool(createSwarmWorkerPlugin(services), 'swarm_status');
  return [...managerDefs, statusDef];
}
