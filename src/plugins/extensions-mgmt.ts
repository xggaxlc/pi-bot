import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { arr, bool, map, num, obj, oneOf, opt, str, unknown } from '@earendil-works/pi-schema';
import type { ExtensionScope } from '../contracts/extensions.js';
import { AppThread } from '../domain/docs.js';
import { renderPrompt } from '../prompts/render.js';
import type { PluginServices } from '../runtime/services.js';
import {
  SWARM_EXT_REFUSAL,
  SWARM_COORDINATOR_EXT_REFUSAL,
  isSwarmCoordinatorSession,
  isSwarmMemberSession,
} from '../runtime/session-kind.js';

function textOk(data: unknown, summary?: string): ToolExecutionResult<any> {
  const body = JSON.stringify(data, null, 2);
  return {
    output: [{ type: 'text', text: summary ? `${summary}\n\n${body}` : body }],
    details: data,
  };
}

function textError(message: string, details?: unknown): ToolExecutionResult<any> {
  return {
    output: [{ type: 'text', text: message }],
    isError: true,
    ...(details !== undefined ? { details } : {}),
  };
}

function parseScopeArg(raw: unknown): ExtensionScope | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const mode = rec.scope;
  if (mode === 'global') {
    const deny = Array.isArray(rec.deny) ? rec.deny.filter((v): v is string => typeof v === 'string') : undefined;
    return deny && deny.length > 0 ? { scope: 'global', deny } : { scope: 'global' };
  }
  if (mode === 'selected') {
    const bots = Array.isArray(rec.bots) ? rec.bots.filter((v): v is string => typeof v === 'string') : [];
    const deny = Array.isArray(rec.deny) ? rec.deny.filter((v): v is string => typeof v === 'string') : undefined;
    return deny && deny.length > 0 ? { scope: 'selected', bots, deny } : { scope: 'selected', bots };
  }
  if (mode === 'off') {
    return { scope: 'off' };
  }
  return undefined;
}

const SCOPE_SCHEMA = obj(
  {
    scope: oneOf(['global', 'selected', 'off'] as const, {
      description: '生效范围模式：global（全部智能体，可用 deny 排除）/ selected（仅指定 bots）/ off（停用）。',
    }),
    deny: opt(arr(str(), { description: '要排除的智能体 id 列表。' })),
    bots: opt(arr(str(), { description: 'scope 为 selected 时允许启用的智能体 id 列表。' })),
  },
  { description: '扩展生效范围配置。' },
);

const KIND_SCHEMA = opt(
  oneOf(['extension', 'kernel'] as const, {
    description: '目标类型：extension（默认，v1 功能扩展）或 kernel（Cordis 内核插件）。',
  }),
);

/**
 * Built-in `extensions-mgmt` plugin providing the 5 deferred self-authoring & management tools:
 * `ext_inspect`, `ext_save`, `ext_test`, `ext_apply`, `ext_manage`.
 */
export function createExtensionsMgmtPlugin(services: PluginServices) {
  const getAuthoring = () => {
    const authoring = services.extensionAuthoring;
    if (!authoring) {
      throw new Error('功能扩展管理服务尚未初始化。');
    }
    return authoring;
  };

  const getKernelCreator = () => {
    const creator = services.kernelCreator;
    if (!creator) {
      throw new Error('内核插件创作服务尚未初始化。');
    }
    return creator;
  };

  const extInspect = defineTool({
    name: 'ext_inspect',
    deferred: true,
    description: renderPrompt('tools/ext_inspect'),
    parameters: obj({
      kind: KIND_SCHEMA,
      id: opt(str({ description: '要查看的扩展/插件 id；省略则列出全部已安装项与草稿摘要。' })),
      source: opt(
        oneOf(['live', 'draft', 'auto'] as const, {
          description: '读文件时的来源目录：draft（草稿）/ live（已安装）/ auto（有草稿优先草稿，默认）。',
        }),
      ),
      file: opt(str({ description: '要读取的相对文件路径（如 manifest.json / plugin.json / index.ts）。' })),
      includeLogs: opt(bool({ description: '查看 v1 扩展详情时是否附带最近运行日志，默认 false。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const thread = typeof api?.snapshot === 'function' ? await api.snapshot(AppThread, api.conversationId, ctx) : undefined;
      if (thread?.kind === 'task' && isSwarmMemberSession(thread)) return textError(SWARM_EXT_REFUSAL);
      if (thread?.kind === 'task' && isSwarmCoordinatorSession(thread)) return textError(SWARM_COORDINATOR_EXT_REFUSAL);
      try {
        if (rawArgs.kind === 'kernel') {
          const result = await getKernelCreator().inspect({
            id: rawArgs.id,
            source: rawArgs.source,
            file: rawArgs.file,
          });
          return textOk(result);
        }
        const result = await getAuthoring().inspect({
          id: rawArgs.id,
          source: rawArgs.source,
          file: rawArgs.file,
          includeLogs: rawArgs.includeLogs,
        });
        return textOk(result);
      } catch (error) {
        return textError(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const extSave = defineTool({
    name: 'ext_save',
    deferred: true,
    description: renderPrompt('tools/ext_save'),
    parameters: obj({
      kind: KIND_SCHEMA,
      id: str({ description: '扩展/插件 id（小写字母、数字和连字符，2–48 字符，须与清单中的 id 一致）。' }),
      files: opt(
        map(str(), {
          description: '要写入或更新的文件映射（相对路径 -> UTF-8 文本内容），如 {"manifest.json": "...", "index.mjs": "..."}。',
        }),
      ),
      deleteFiles: opt(arr(str(), { description: '要从草稿中删除的相对文件路径列表。' })),
      cloneFrom: opt(str({ description: '可选：先从某个已安装扩展/插件复制源码到草稿，再叠加 files 修改。' })),
      replaceAll: opt(bool({ description: '是否清空原有草稿再写入，默认 false（增量更新已有草稿）。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const thread = typeof api?.snapshot === 'function' ? await api.snapshot(AppThread, api.conversationId, ctx) : undefined;
      if (thread?.kind === 'task' && isSwarmMemberSession(thread)) return textError(SWARM_EXT_REFUSAL);
      if (thread?.kind === 'task' && isSwarmCoordinatorSession(thread)) return textError(SWARM_COORDINATOR_EXT_REFUSAL);
      try {
        if (rawArgs.kind === 'kernel') {
          const result = await getKernelCreator().saveDraft({
            id: rawArgs.id,
            files: rawArgs.files,
            deleteFiles: rawArgs.deleteFiles,
            cloneFrom: rawArgs.cloneFrom,
            replaceAll: rawArgs.replaceAll,
          });
          if (!result.ok) {
            return textOk(result, `内核插件草稿已写入，但静态校验未通过（${result.errors.length} 项错误）：`);
          }
          return textOk(result, `内核插件草稿 '${result.id}' 已保存并通过静态校验。`);
        }
        const result = await getAuthoring().saveDraft({
          id: rawArgs.id,
          files: rawArgs.files,
          deleteFiles: rawArgs.deleteFiles,
          cloneFrom: rawArgs.cloneFrom,
          replaceAll: rawArgs.replaceAll,
        });
        if (!result.ok) {
          const hasPluginJson = Boolean(rawArgs.files && Object.prototype.hasOwnProperty.call(rawArgs.files, 'plugin.json'));
          const missingManifest = result.errors.some((e) => e.includes('缺少 manifest.json'));
          const hint =
            hasPluginJson && missingManifest
              ? '\n提示：检测到 files 中包含 plugin.json，若要创建 Cordis 内核插件请传入 kind: "kernel"。'
              : '';
          return textOk(result, `草稿已写入，但静态校验未通过（${result.errors.length} 项错误）：${hint}`);
        }
        return textOk(result, `草稿 '${result.id}' 已保存并通过静态校验。`);
      } catch (error) {
        return textError(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const extTest = defineTool({
    name: 'ext_test',
    deferred: true,
    description: renderPrompt('tools/ext_test'),
    parameters: obj({
      kind: KIND_SCHEMA,
      id: str({ description: '要测试的草稿扩展/插件 id。' }),
      dryRunMount: opt(bool({ description: 'kind 为 kernel 时，是否在临时隔离 Cordis Context 中试挂载并检查注册项，默认 false。' })),
      installDeps: opt(bool({ description: '若 v1 扩展草稿含 package.json，是否先执行 npm install --omit=dev --ignore-scripts，默认 false。' })),
      config: opt(map(unknown(), { description: '测试时注入的配置项（覆盖 configSchema 默认值）。' })),
      toolCalls: opt(
        arr(
          obj({
            tool: str({ description: 'manifest.tools 中声明的工具短名（不含 ext__ 前缀）。' }),
            args: opt(map(unknown(), { description: '传给该工具的 JSON 参数对象。' })),
          }),
          { description: 'Node 扩展测试时按顺序试跑的工具调用列表。' },
        ),
      ),
      cardActions: opt(
        arr(
          obj({
            cardId: opt(str({ description: '目标卡片 id（省略则按 cardIndex 或第一张卡片匹配）。' })),
            cardIndex: opt(num({ description: '目标卡片在当前测试卡片列表中的下标，默认 0。' })),
            actionId: str({ description: '触发的交互动作 id。' }),
            values: opt(map(unknown(), { description: '表单提交字段映射。' })),
            selectedIds: opt(arr(str(), { description: '选项卡选中的选项 id 列表。' })),
            customText: opt(str({ description: '用户补充文本。' })),
          }),
          { description: '可选：在 toolCalls 创建卡片后模拟用户卡片交互。' },
        ),
      ),
      sampleTelemetry: opt(
        map(unknown(), {
          description: '声明式扩展（runtime: none）测试时可选覆盖的模拟遥测指标字段。',
        }),
      ),
    }),
    execute: async (rawArgs, api, ctx) => {
      const thread = typeof api?.snapshot === 'function' ? await api.snapshot(AppThread, api.conversationId, ctx) : undefined;
      if (thread?.kind === 'task' && isSwarmMemberSession(thread)) return textError(SWARM_EXT_REFUSAL);
      if (thread?.kind === 'task' && isSwarmCoordinatorSession(thread)) return textError(SWARM_COORDINATOR_EXT_REFUSAL);
      try {
        if (rawArgs.kind === 'kernel') {
          const result = await getKernelCreator().testDraft({
            id: rawArgs.id,
            dryRunMount: rawArgs.dryRunMount,
            config: rawArgs.config,
          });
          if (!result.ok) {
            return textError(
              `内核插件草稿 '${rawArgs.id}' 测试未通过：\n${JSON.stringify(result, null, 2)}`,
              result,
            );
          }
          return textOk(result, `内核插件草稿 '${result.id}' 校验测试通过。`);
        }
        const result = await getAuthoring().testDraft({
          id: rawArgs.id,
          installDeps: rawArgs.installDeps,
          config: rawArgs.config,
          toolCalls: rawArgs.toolCalls,
          cardActions: rawArgs.cardActions,
          sampleTelemetry: rawArgs.sampleTelemetry as Record<string, unknown> | undefined,
        });
        if (!result.ok) {
          return textError(
            `草稿 '${rawArgs.id}' 测试未通过：\n${JSON.stringify(result, null, 2)}`,
            result,
          );
        }
        return textOk(result, `草稿 '${result.id}' 隔离测试通过。`);
      } catch (error) {
        return textError(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const extApply = defineTool({
    name: 'ext_apply',
    deferred: true,
    description: renderPrompt('tools/ext_apply'),
    parameters: obj({
      kind: KIND_SCHEMA,
      id: str({ description: '要发布或回滚的扩展/插件 id。' }),
      rollbackTo: opt(str({ description: '若提供备份版本号（时间戳，或填 latest 回滚到最近一版），则执行回滚而非发布草稿。' })),
      enable: opt(bool({ description: '发布后是否启用该扩展/插件（默认沿用已有状态，新安装默认启用）。' })),
      scope: opt(SCOPE_SCHEMA),
      config: opt(map(unknown(), { description: '发布后写入的配置项。' })),
      discardDraft: opt(bool({ description: '发布成功后是否清理草稿目录，默认 true。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const thread = typeof api?.snapshot === 'function' ? await api.snapshot(AppThread, api.conversationId, ctx) : undefined;
      if (thread?.kind === 'task' && isSwarmMemberSession(thread)) return textError(SWARM_EXT_REFUSAL);
      if (thread?.kind === 'task' && isSwarmCoordinatorSession(thread)) return textError(SWARM_COORDINATOR_EXT_REFUSAL);
      try {
        if (rawArgs.kind === 'kernel') {
          const creator = getKernelCreator();
          if (rawArgs.rollbackTo) {
            const stamp = rawArgs.rollbackTo === 'latest' ? undefined : rawArgs.rollbackTo;
            const res = await creator.rollback(rawArgs.id, stamp);
            if (!res.ok) return textError(res.error ?? '回滚失败', res);
            return textOk(res, `内核插件 '${res.id}' 已回滚至备份 ${res.restoredFrom} 并完成热重载。`);
          }
          const res = await creator.applyDraft({
            id: rawArgs.id,
            enable: rawArgs.enable,
            scope: parseScopeArg(rawArgs.scope),
            config: rawArgs.config,
            discardDraft: rawArgs.discardDraft,
          });
          if (!res.ok) {
            return textError(`内核插件发布失败：${(res.errors ?? []).join('；')}`, res);
          }
          return textOk(res, `内核插件 '${res.id}' 已发布并热重载生效。`);
        }
        const authoring = getAuthoring();
        if (rawArgs.rollbackTo) {
          const stamp = rawArgs.rollbackTo === 'latest' ? undefined : rawArgs.rollbackTo;
          const res = await authoring.rollback(rawArgs.id, stamp);
          if (!res.ok) return textError(res.error ?? '回滚失败', res);
          return textOk(res, `扩展 '${res.id}' 已回滚至备份 ${res.restoredFrom} 并完成热重载。`);
        }
        const res = await authoring.applyDraft({
          id: rawArgs.id,
          enable: rawArgs.enable,
          scope: parseScopeArg(rawArgs.scope),
          config: rawArgs.config,
          discardDraft: rawArgs.discardDraft,
        });
        if (!res.ok) {
          return textError(`发布失败：${(res.errors ?? []).join('；')}`, res);
        }
        return textOk(res, `扩展 '${res.id}' 已发布并热重载生效。`);
      } catch (error) {
        return textError(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const extManage = defineTool({
    name: 'ext_manage',
    deferred: true,
    description: renderPrompt('tools/ext_manage'),
    parameters: obj({
      kind: KIND_SCHEMA,
      id: str({ description: '目标已安装扩展/插件 id。' }),
      enabled: opt(bool({ description: '是否启用该扩展/插件。' })),
      scope: opt(SCOPE_SCHEMA),
      config: opt(map(unknown(), { description: '要合并写入的全局配置项。' })),
      botId: opt(str({ description: 'kind 为 kernel 时可选：要写入专属配置的智能体 id。' })),
      botConfig: opt(map(unknown(), { description: 'kind 为 kernel 时可选：要合并写入的智能体专属配置项。' })),
      uninstall: opt(bool({ description: '设为 true 时将扩展/插件软删除移入回收站。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const thread = typeof api?.snapshot === 'function' ? await api.snapshot(AppThread, api.conversationId, ctx) : undefined;
      if (thread?.kind === 'task' && isSwarmMemberSession(thread)) return textError(SWARM_EXT_REFUSAL);
      if (thread?.kind === 'task' && isSwarmCoordinatorSession(thread)) return textError(SWARM_COORDINATOR_EXT_REFUSAL);
      try {
        if (rawArgs.kind === 'kernel') {
          const res = await getKernelCreator().manage({
            id: rawArgs.id,
            enabled: rawArgs.enabled,
            scope: parseScopeArg(rawArgs.scope),
            config: rawArgs.config,
            botId: rawArgs.botId,
            botConfig: rawArgs.botConfig,
            uninstall: rawArgs.uninstall,
          });
          if (!res.ok) return textError(res.error ?? '内核插件操作失败', res);
          if (res.uninstalled) {
            return textOk(res, `内核插件 '${res.id}' 已卸载并移入内核插件回收站。`);
          }
          return textOk(res, `内核插件 '${res.id}' 配置已更新。`);
        }
        const res = await getAuthoring().manage({
          id: rawArgs.id,
          enabled: rawArgs.enabled,
          scope: parseScopeArg(rawArgs.scope),
          config: rawArgs.config,
          uninstall: rawArgs.uninstall,
        });
        if (!res.ok) return textError(res.error ?? '扩展操作失败', res);
        if (res.uninstalled) {
          return textOk(res, `扩展 '${res.id}' 已卸载并移入扩展回收站。`);
        }
        return textOk(res, `扩展 '${res.id}' 配置已更新。`);
      } catch (error) {
        return textError(error instanceof Error ? error.message : String(error));
      }
    },
  });

  return defineExtension({
    name: 'extensions-mgmt',
    tools: [extInspect, extSave, extTest, extApply, extManage],
  });
}
