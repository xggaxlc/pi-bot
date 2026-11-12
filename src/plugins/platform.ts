import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import type { PluginServices } from '../runtime/services.js';
import { createUsageHook } from './usage.js';

interface PlatformToolArgs {
  action?: string;
  name?: string;
  id?: string;
  template?: string;
  soul?: string;
  group?: string;
}

export function createPlatformPlugin(services: PluginServices) {
  const platformTool = defineTool({
    name: 'platform',
    deferred: true,
    description:
      'Platform management tool. Manage bots, groups, and inspect available models. Actions: ' +
      '`bots.create` (create a new bot, optionally with explicit id [auto-generated if omitted], from template or with custom soul/group), ' +
      '`bots.update` (update an existing bot config, soul, or group with live reload), ' +
      '`groups.list` (list all bot groups), ' +
      '`groups.create` (create a new bot group), ' +
      '`models.list` (list available model catalog and global default model).',
    parameters: obj({
      action: str(),
      name: opt(str()),
      id: opt(str()),
      template: opt(str()),
      soul: opt(str()),
      group: opt(str()),
    }),
    execute: async (rawArgs): Promise<ToolExecutionResult<any>> => {
      const args = rawArgs as PlatformToolArgs;
      const action = (args.action ?? '').trim().toLowerCase();

      // 1. bots.create
      if (action === 'bots.create') {
        const name = (args.name ?? '').trim();
        if (!name) {
          return {
            output: [{ type: 'text' as const, text: '创建 Bot 失败：参数 name 不能为空。' }],
            isError: true,
          };
        }

        const group = args.group?.trim() || undefined;
        if (group && !services.store.getGroup(group)) {
          return {
            output: [{ type: 'text' as const, text: `创建 Bot 失败：分组「${group}」不存在。请先使用 groups.list 查看可用分组或 groups.create 创建。` }],
            isError: true,
          };
        }

        const template = args.template?.trim() || undefined;
        if (template && !services.store.getTemplate(template)) {
          return {
            output: [{ type: 'text' as const, text: `创建 Bot 失败：模板「${template}」不存在。` }],
            isError: true,
          };
        }

        const id = args.id?.trim() || undefined;

        let bot;
        try {
          if (template) {
            bot = services.store.createBotFromTemplate(template, {
              name,
              id,
              group: group ?? null,
              soul: args.soul,
            });
          } else {
            bot = services.store.createBot({
              name,
              id,
              group: group ?? null,
              soul: args.soul,
            });
          }
        } catch (error) {
          return {
            output: [{ type: 'text' as const, text: `创建 Bot 失败：${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          };
        }

        return {
          output: [
            {
              type: 'text' as const,
              text:
                `已成功创建智能体「${bot.name}」（ID: \`${bot.id}\`）：\n` +
                `- 分组：${bot.group ? `\`${bot.group}\`` : '无（未分组）'}\n` +
                `- 模板：${template ? `\`${template}\`` : '自定义'}\n` +
                `- 人设：${args.soul ? '已自定义人设 (SOUL.md)' : '默认助理人设'}`,
            },
          ],
          details: { bot },
        };
      }

      // 2. bots.update
      if (action === 'bots.update') {
        const id = (args.id ?? '').trim();
        if (!id) {
          return {
            output: [{ type: 'text' as const, text: '更新 Bot 失败：参数 id 不能为空。' }],
            isError: true,
          };
        }

        const existing = services.store.getBot(id);
        if (!existing) {
          return {
            output: [{ type: 'text' as const, text: `更新 Bot 失败：未找到 ID 为「${id}」的智能体。` }],
            isError: true,
          };
        }

        let nextGroup = existing.group;
        if (args.group !== undefined) {
          const g = args.group.trim();
          if (g && !services.store.getGroup(g)) {
            return {
              output: [{ type: 'text' as const, text: `更新 Bot 失败：分组「${g}」不存在。` }],
              isError: true,
            };
          }
          nextGroup = g ? g : null;
        }

        const nextName = args.name !== undefined && args.name.trim() ? args.name.trim() : existing.name;

        let updated;
        try {
          updated = services.store.saveBot({
            ...existing,
            name: nextName,
            group: nextGroup,
          });
          if (args.soul !== undefined) {
            services.store.writeSoul(id, args.soul);
          }
          // 触发活跃会话热重载
          await services.refreshBotThreads(id);
        } catch (error) {
          return {
            output: [{ type: 'text' as const, text: `更新 Bot 失败：${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          };
        }

        return {
          output: [
            {
              type: 'text' as const,
              text:
                `已更新智能体「${updated.name}」（ID: \`${updated.id}\`）并触发热重载：\n` +
                `- 分组：${updated.group ? `\`${updated.group}\`` : '无（未分组）'}\n` +
                `- 人设：${args.soul !== undefined ? '已更新 SOUL.md' : '未修改'}`,
            },
          ],
          details: { bot: updated },
        };
      }

      // 3. groups.list
      if (action === 'groups.list') {
        const groups = services.store.listGroups();
        if (groups.length === 0) {
          return {
            output: [{ type: 'text' as const, text: '当前暂无任何分组。可使用 groups.create 创建新分组。' }],
            details: { count: 0, groups: [] },
          };
        }

        return {
          output: [
            {
              type: 'text' as const,
              text:
                `当前共有 ${groups.length} 个分组：\n\n` +
                groups.map((g) => `- **${g.name}** (\`${g.id}\`)`).join('\n'),
            },
          ],
          details: { count: groups.length, groups },
        };
      }

      // 4. groups.create
      if (action === 'groups.create') {
        const name = (args.name ?? '').trim();
        if (!name) {
          return {
            output: [{ type: 'text' as const, text: '创建分组失败：参数 name 不能为空。' }],
            isError: true,
          };
        }

        try {
          const group = services.store.createGroup(name);
          return {
            output: [
              {
                type: 'text' as const,
                text: `已成功创建分组「${group.name}」（ID: \`${group.id}\`）。`,
              },
            ],
            details: { group },
          };
        } catch (error) {
          return {
            output: [{ type: 'text' as const, text: `创建分组失败：${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          };
        }
      }

      // 5. models.list
      if (action === 'models.list') {
        const defaultModel = services.defaultModelRef();
        const models = services.listModels();
        const defaultStr = defaultModel ? `\`${defaultModel.provider}/${defaultModel.modelId}\`` : '未指定（自动回退）';

        const lines = [
          `全局默认模型: ${defaultStr}`,
          `可用模型目录（共 ${models.length} 个）：`,
          ...models.slice(0, 50).map((m) => {
            const reasoning = m.reasoning ? ' [思考/Reasoning]' : '';
            const ctxWindow = m.contextWindow ? ` (窗口: ${Math.round(m.contextWindow / 1000)}k)` : '';
            return `- \`${m.provider}/${m.id}\` — ${m.name}${reasoning}${ctxWindow}`;
          }),
        ];
        if (models.length > 50) {
          lines.push(`... 以及另外 ${models.length - 50} 个可用模型。`);
        }

        return {
          output: [{ type: 'text' as const, text: lines.join('\n') }],
          details: { defaultModel, count: models.length, models },
        };
      }

      return {
        output: [
          {
            type: 'text' as const,
            text:
              `未知操作 \`${args.action || '(空)'}\`。可用 actions:\n` +
              `- \`bots.create\`: 创建智能体 (name, id?, template?, soul?, group?)\n` +
              `- \`bots.update\`: 更新智能体 (id, name?, soul?, group?)\n` +
              `- \`groups.list\`: 列出分组\n` +
              `- \`groups.create\`: 创建分组 (name)\n` +
              `- \`models.list\`: 列出可用模型及默认模型`,
          },
        ],
        isError: true,
      };
    },
  });

  return defineExtension({
    name: 'platform',
    tools: [platformTool],
    // G-7 用量采集（R-01 段 2）：`generation` 的 `afterRun`。挂在 `platform` 这个 alwaysOn 扩展上，是为了让**已经
    // 存在的会话**（agent 文档里只存扩展名）当天就带上它，见 `usage.ts` 文件头第 1 条。
    hooks: [createUsageHook(services)],
  });
}
