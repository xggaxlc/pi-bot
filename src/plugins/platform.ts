import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { arr, bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import { AppThread } from '../domain/docs.js';
import { renderPrompt } from '../prompts/render.js';
import type { PluginServices } from '../runtime/services.js';
import {
  SWARM_PLATFORM_REFUSAL,
  SWARM_COORDINATOR_PLATFORM_REFUSAL,
  isSwarmCoordinatorSession,
  isSwarmMemberSession,
} from '../runtime/session-kind.js';
import {
  handleBotsClone,
  handleBotsCreate,
  handleBotsDelete,
  handleBotsGet,
  handleBotsList,
  handleBotsUpdate,
} from './platform/bot-actions.js';
import {
  handleGroupsCreate,
  handleGroupsDelete,
  handleGroupsList,
  handleGroupsUpdate,
} from './platform/group-actions.js';
import {
  type ActionHandler,
  type PlatformToolArgs,
  resolveCallerBotId,
  toolError,
} from './platform/types.js';
import { handleModelsList, handleTemplatesList } from './platform/catalog-actions.js';
import { createUsageHook } from './usage.js';
import { createCardHoldHook } from '../runtime/card-hold.js';

export const ACTION_HANDLERS: Record<string, ActionHandler> = {
  'bots.list': handleBotsList,
  'bots.get': handleBotsGet,
  'bots.create': handleBotsCreate,
  'bots.update': handleBotsUpdate,
  'bots.delete': handleBotsDelete,
  'bots.clone': handleBotsClone,
  'groups.list': handleGroupsList,
  'groups.create': handleGroupsCreate,
  'groups.update': handleGroupsUpdate,
  'groups.delete': handleGroupsDelete,
  'templates.list': handleTemplatesList,
  'models.list': handleModelsList,
};

export function createPlatformPlugin(services: PluginServices) {
  const platformTool = defineTool({
    name: 'platform',
    deferred: true,
    // 规格 §2.4 定的 76 字：动作清单挪进 `action` 的参数描述。
    description: renderPrompt('tools/platform'),
    parameters: obj({
      action: str({
        description:
          'bots.list / bots.get / bots.create / bots.update / bots.delete（移入回收站，禁删自身） / bots.clone / groups.list / groups.create / groups.update / groups.delete / templates.list / models.list。',
      }),
      id: opt(str({ description: '目标 Bot 或分组的 id；bots.create 时可选指定，bots.get/update/delete/clone 与 groups.update/delete 必填。' })),
      name: opt(str({ description: 'Bot 或分组名称；bots.create、bots.clone、groups.create 必填。' })),
      title: opt(str({ description: 'Bot 职位或头衔说明；bots.update 传空串可清空。' })),
      template: opt(str({ description: '模板 id，来自 templates.list，供 bots.create 使用。' })),
      soul: opt(str({ description: 'Bot 的人设正文 (SOUL.md)。' })),
      group: opt(str({ description: '分组 id，必须是已有分组；bots.update 传空串可移出分组。' })),
      model: opt(str({ description: '主模型引用（如 provider/modelId），来自 models.list；bots.update 传空串可恢复跟随全局默认。' })),
      fallbackModel: opt(str({ description: '备用模型引用（如 provider/modelId），来自 models.list；bots.update 传空串可清空。' })),
      thinkingLevel: opt(str({ description: '思考深度（off/minimal/low/medium/high/xhigh/max）；bots.update 传空串可恢复默认。' })),
      acpAgentId: opt(str({ description: '直连的外部 ACP 智能体 id（acp_list 可查）；bots.update 传空串可解绑' })),
      acpModel: opt(str({ description: 'ACP 侧模型 id（不带 provider 前缀，如 openkodo/deepseek-v4.1-flash-1017），必须在智能体已探测到的列表里；bots.update 传空串可清空' })),
      acpThinkingLevel: opt(str({ description: 'ACP 侧思考档位（如 low/medium/high/xhigh），取值由该智能体决定；bots.update 传空串可清空' })),
      defaultEnv: opt(
        str({
          description:
            '即将废弃，创建和更新都不要传。缺省即本机。只有用户明确要求清除已有值时，才传空串或 local。',
        }),
      ),
      maxDepth: opt(num({ description: '协作最大层级（1 到 10 整数）；bots.update 传 0 可清除覆盖恢复默认。' })),
      plugins: opt(
        obj(
          {
            add: opt(arr(str(), { description: '要为该 Bot 强制开启的插件 id 列表。' })),
            remove: opt(arr(str(), { description: '要为该 Bot 关闭的非系统必选插件 id 列表。' })),
          },
          { description: 'Bot 级插件开关覆盖（add/remove）。' },
        ),
      ),
      pinned: opt(bool({ description: '是否置顶（用于 bots.update / groups.update）。' })),
      copyMemory: opt(bool({ description: 'bots.clone 时是否复制长期记忆，默认 false。' })),
      copySkills: opt(bool({ description: 'bots.clone 时是否复制私有技能，默认 false。' })),
    }),
    execute: async (rawArgs, api, ctx): Promise<ToolExecutionResult<any>> => {
      const thread = typeof api?.snapshot === 'function' ? await api.snapshot(AppThread, api.conversationId, ctx) : undefined;
      if (thread?.kind === 'task' && isSwarmMemberSession(thread)) {
        return toolError(SWARM_PLATFORM_REFUSAL);
      }
      if (thread?.kind === 'task' && isSwarmCoordinatorSession(thread)) {
        return toolError(SWARM_COORDINATOR_PLATFORM_REFUSAL);
      }
      const args = rawArgs as PlatformToolArgs;
      const action = (args.action ?? '').trim().toLowerCase();
      const handler = ACTION_HANDLERS[action];
      if (!handler) {
        return toolError(
          `未知操作 \`${args.action || '(空)'}\`。可用 actions:\n` +
            `- \`bots.list\` / \`bots.get\`: 查看智能体列表或单个详情 (id)\n` +
            `- \`bots.create\`: 创建智能体 (name, id?, template?, title?, soul?, group?, model?, fallbackModel?, thinkingLevel?, acpAgentId?, acpModel?, acpThinkingLevel?, defaultEnv?（即将废弃，不要传，缺省即本机；只有用户明确要求清除已有值时，才传空串或 local）, maxDepth?, plugins?)\n` +
            `- \`bots.update\`: 更新智能体 (id, name?, title?, soul?, group?, model?, fallbackModel?, thinkingLevel?, acpAgentId?, acpModel?, acpThinkingLevel?, defaultEnv?（即将废弃，不要传，缺省即本机；只有用户明确要求清除已有值时，才传空串或 local）, maxDepth?, plugins?, pinned?)\n` +
            `- \`bots.delete\`: 删除智能体到回收站 (id，不可删自身)\n` +
            `- \`bots.clone\`: 克隆智能体 (id, name, copyMemory?, copySkills?)\n` +
            `- \`groups.list\` / \`groups.create\` / \`groups.update\` / \`groups.delete\`: 管理分组\n` +
            `- \`templates.list\` / \`models.list\`: 查看可用模板与模型目录`,
        );
      }

      const conversationId =
        api?.conversationId !== undefined && api?.conversationId !== null && String(api.conversationId).trim() !== ''
          ? String(api.conversationId).trim()
          : null;
      const taskId =
        api?.taskId !== undefined && api?.taskId !== null && String(api.taskId).trim() !== ''
          ? String(api.taskId).trim()
          : null;
      const hasConversationId = conversationId !== null;
      const callerBotId = await resolveCallerBotId(services, conversationId);
      return await handler(args, { services, callerBotId, hasConversationId, conversationId, taskId });
    },
  });

  return defineExtension({
    name: 'platform',
    tools: [platformTool],
    // G-7 用量采集（R-01 段 2）：`generation` 的 `afterRun`。挂在 `platform` 这个 alwaysOn 扩展上，是为了让**已经
    // 存在的会话**（agent 文档里只存扩展名）当天就带上它，见 `usage.ts` 文件头第 1 条。
    hooks: [createUsageHook(services), createCardHoldHook()],
  });
}
