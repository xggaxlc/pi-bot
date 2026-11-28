import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { arr, bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import { renderPrompt } from '../prompts/render.js';
import type { PluginServices } from '../runtime/services.js';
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
import {
  handleModelsList,
  handleTemplatesList,
  handleWorkspacesCreate,
  handleWorkspacesList,
} from './platform/workspace-actions.js';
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
  'workspaces.list': handleWorkspacesList,
  'workspaces.create': handleWorkspacesCreate,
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
          'bots.list / bots.get / bots.create / bots.update / bots.delete（移入回收站，禁删自身） / bots.clone / groups.list / groups.create / groups.update / groups.delete / workspaces.list / workspaces.create / templates.list / models.list。',
      }),
      id: opt(str({ description: '目标 Bot 或分组的 id；bots.create 时可选指定，bots.get/update/delete/clone 与 groups.update/delete 必填。' })),
      name: opt(str({ description: 'Bot、分组或工作目录名称；bots.create、bots.clone、groups.create、workspaces.create 必填。' })),
      title: opt(str({ description: 'Bot 职位或头衔说明；bots.update 传空串可清空。' })),
      template: opt(str({ description: '模板 id，来自 templates.list，供 bots.create 使用。' })),
      soul: opt(str({ description: 'Bot 的人设正文 (SOUL.md)。' })),
      group: opt(str({ description: '分组 id，必须是已有分组；bots.update 传空串可移出分组。' })),
      workspace: opt(str({ description: '工作目录 id 或已有登记路径；bots.update 传空串可恢复独立主目录。' })),
      model: opt(str({ description: '主模型引用（如 provider/modelId），来自 models.list；bots.update 传空串可恢复跟随全局默认。' })),
      fallbackModel: opt(str({ description: '备用模型引用（如 provider/modelId），来自 models.list；bots.update 传空串可清空。' })),
      thinkingLevel: opt(str({ description: '思考深度（off/minimal/low/medium/high/xhigh/max）；bots.update 传空串可恢复默认。' })),
      defaultEnv: opt(str({ description: '默认运行环境 id（env_list 可查）或 local；bots.update 传空串或 local 可恢复本机。' })),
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
      path: opt(str({ description: '工作目录的本地绝对路径（workspaces.create 必填）。' })),
      description: opt(str({ description: '工作目录描述（workspaces.create 可选）。' })),
      copyMemory: opt(bool({ description: 'bots.clone 时是否复制长期记忆，默认 false。' })),
      copySkills: opt(bool({ description: 'bots.clone 时是否复制私有技能，默认 false。' })),
    }),
    execute: async (rawArgs, api): Promise<ToolExecutionResult<any>> => {
      const args = rawArgs as PlatformToolArgs;
      const action = (args.action ?? '').trim().toLowerCase();
      const handler = ACTION_HANDLERS[action];
      if (!handler) {
        return toolError(
          `未知操作 \`${args.action || '(空)'}\`。可用 actions:\n` +
            `- \`bots.list\` / \`bots.get\`: 查看智能体列表或单个详情 (id)\n` +
            `- \`bots.create\`: 创建智能体 (name, id?, template?, title?, soul?, group?, workspace?, model?, fallbackModel?, thinkingLevel?, defaultEnv?, maxDepth?, plugins?)\n` +
            `- \`bots.update\`: 更新智能体 (id, name?, title?, soul?, group?, workspace?, model?, fallbackModel?, thinkingLevel?, defaultEnv?, maxDepth?, plugins?, pinned?)\n` +
            `- \`bots.delete\`: 删除智能体到回收站 (id，不可删自身)\n` +
            `- \`bots.clone\`: 克隆智能体 (id, name, copyMemory?, copySkills?)\n` +
            `- \`groups.list\` / \`groups.create\` / \`groups.update\` / \`groups.delete\`: 管理分组\n` +
            `- \`workspaces.list\` / \`workspaces.create\`: 管理工作目录\n` +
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
