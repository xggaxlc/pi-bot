import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { arr, bool, map, obj, oneOf, opt, str, unknown } from '@earendil-works/pi-schema';
import type { ExtensionScope } from '../contracts/plugin-shared.js';
import { AppThread } from '../domain/docs.js';
import { renderPrompt } from '../prompts/render.js';
import type { PluginServices } from '../runtime/services.js';
import {
  SWARM_EXT_REFUSAL,
  SWARM_COORDINATOR_EXT_REFUSAL,
  isSwarmCoordinatorSession,
  isSwarmMemberSession,
} from '../runtime/session-kind.js';

const V1_REMOVED_ERROR =
  'v1 功能扩展已下线，不再支持 kind: "extension"。请省略 kind 或传入 kind: "kernel" 来管理 Cordis 内核插件。';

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

function ensureKernelKind(kind: string | undefined): string | undefined {
  if (kind === undefined || kind === 'kernel') return undefined;
  if (kind === 'extension') return V1_REMOVED_ERROR;
  return `不支持的插件类型 "${kind}"。${V1_REMOVED_ERROR}`;
}

const SCOPE_SCHEMA = obj(
  {
    scope: oneOf(['global', 'selected', 'off'] as const, {
      description: '生效范围模式：global（全部智能体，可用 deny 排除）/ selected（仅指定 bots）/ off（停用）。',
    }),
    deny: opt(arr(str(), { description: '要排除的智能体 id 列表。' })),
    bots: opt(arr(str(), { description: 'scope 为 selected 时允许启用的智能体 id 列表。' })),
  },
  { description: '内核插件生效范围配置。' },
);

const KIND_SCHEMA = opt(
  str({
    description: '目标类型（可选，默认 "kernel"）；仅支持 Cordis 内核插件（v1 功能扩展已下线）。',
  }),
);

/**
 * Built-in `extensions-mgmt` plugin providing the 5 deferred kernel-plugin authoring & management tools:
 * `ext_inspect`, `ext_save`, `ext_test`, `ext_apply`, `ext_manage`.
 */
export function createExtensionsMgmtPlugin(services: PluginServices) {
  const getKernelCreator = () => {
    const creator = services.kernelCreator;
    if (!creator) {
      throw new Error('内核插件创作服务尚未初始化。');
    }
    return creator;
  };

  const guardSession = async (api: any, ctx: any): Promise<ToolExecutionResult<any> | undefined> => {
    const thread = typeof api?.snapshot === 'function' ? await api.snapshot(AppThread, api.conversationId, ctx) : undefined;
    if (thread?.kind === 'task' && isSwarmMemberSession(thread)) return textError(SWARM_EXT_REFUSAL);
    if (thread?.kind === 'task' && isSwarmCoordinatorSession(thread)) return textError(SWARM_COORDINATOR_EXT_REFUSAL);
    return undefined;
  };

  const extInspect = defineTool({
    name: 'ext_inspect',
    deferred: true,
    description: renderPrompt('tools/ext_inspect'),
    parameters: obj({
      kind: KIND_SCHEMA,
      id: opt(str({ description: '要查看的内核插件 id；省略则列出全部已安装插件、草稿、服务与 UI 插槽目录。' })),
      source: opt(
        oneOf(['live', 'draft', 'auto'] as const, {
          description: '读文件时的来源目录：draft（草稿）/ live（已安装）/ auto（有草稿优先草稿，默认）。',
        }),
      ),
      file: opt(str({ description: '要读取的相对文件路径（如 plugin.json / index.ts / client.tsx）。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const refusal = await guardSession(api, ctx);
      if (refusal) return refusal;
      const kindErr = ensureKernelKind(rawArgs.kind);
      if (kindErr) return textError(kindErr);
      try {
        const result = await getKernelCreator().inspect({
          id: rawArgs.id,
          source: rawArgs.source,
          file: rawArgs.file,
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
      id: str({ description: '内核插件 id（小写字母、数字和连字符，2–48 字符，须与 plugin.json 中的 id 一致）。' }),
      files: opt(
        map(str(), {
          description: '要写入或更新的文件映射（相对路径 -> UTF-8 文本内容），如 {"plugin.json": "...", "index.ts": "..."}。',
        }),
      ),
      deleteFiles: opt(arr(str(), { description: '要从草稿中删除的相对文件路径列表。' })),
      cloneFrom: opt(str({ description: '可选：先从某个已安装内核插件复制源码到草稿，再叠加 files 修改。' })),
      replaceAll: opt(bool({ description: '是否清空原有草稿再写入，默认 false（增量更新已有草稿）。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const refusal = await guardSession(api, ctx);
      if (refusal) return refusal;
      const kindErr = ensureKernelKind(rawArgs.kind);
      if (kindErr) return textError(kindErr);
      try {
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
      id: str({ description: '要测试的内核插件草稿 id。' }),
      dryRunMount: opt(bool({ description: '是否在临时隔离 Cordis Worker 中试挂载并检查注册项，默认 false。' })),
      config: opt(map(unknown(), { description: '测试时注入的配置项（覆盖 configSchema 默认值）。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const refusal = await guardSession(api, ctx);
      if (refusal) return refusal;
      const kindErr = ensureKernelKind(rawArgs.kind);
      if (kindErr) return textError(kindErr);
      try {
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
      id: str({ description: '要发布或回滚的内核插件 id。' }),
      rollbackTo: opt(str({ description: '若提供备份版本号（时间戳，或填 latest 回滚到最近一版），则执行回滚而非发布草稿。' })),
      enable: opt(bool({ description: '发布后是否启用该内核插件：首次发布省略时默认启用，覆盖发布省略时沿用已有启停状态，显式传 false 则停用（注意：手动放进插件目录后被自动发现的插件默认停用，与此不同）。' })),
      scope: opt(SCOPE_SCHEMA),
      config: opt(map(unknown(), { description: '发布后写入的配置项。' })),
      discardDraft: opt(bool({ description: '发布成功后是否清理草稿目录，默认 true。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const refusal = await guardSession(api, ctx);
      if (refusal) return refusal;
      const kindErr = ensureKernelKind(rawArgs.kind);
      if (kindErr) return textError(kindErr);
      try {
        const creator = getKernelCreator();
        if (rawArgs.rollbackTo) {
          const stamp = rawArgs.rollbackTo === 'latest' ? undefined : rawArgs.rollbackTo;
          const res = await creator.rollback(rawArgs.id, stamp);
          if (!res.ok) return textError(res.error ?? '回滚失败', res);
          const summary = `内核插件 '${res.id}' 已回滚至备份 ${res.restoredFrom} 并完成热重载。${res.warning ? ` ${res.warning}` : ''}`;
          return textOk(res, summary);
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
      id: str({ description: '目标已安装内核插件 id。' }),
      enabled: opt(bool({ description: '是否启用该内核插件。' })),
      scope: opt(SCOPE_SCHEMA),
      config: opt(map(unknown(), { description: '要合并写入的全局配置项。' })),
      botId: opt(str({ description: '可选：要写入专属配置的智能体 id。' })),
      botConfig: opt(map(unknown(), { description: '可选：要合并写入的智能体专属配置项。' })),
      installDeps: opt(bool({ description: '设为 true 时在插件目录执行 npm install --omit=dev（默认带 --ignore-scripts）并重载插件入口（若已加载过旧依赖，可能需要重启服务）。' })),
      allowScripts: opt(bool({ description: '仅与 installDeps 配合使用：设为 true 时允许执行 npm 安装脚本（风险更高，需用户明确同意）。' })),
      uninstall: opt(bool({ description: '设为 true 时将内核插件软删除移入回收站。' })),
    }),
    execute: async (rawArgs, api, ctx) => {
      const refusal = await guardSession(api, ctx);
      if (refusal) return refusal;
      const kindErr = ensureKernelKind(rawArgs.kind);
      if (kindErr) return textError(kindErr);
      try {
        const res = await getKernelCreator().manage({
          id: rawArgs.id,
          enabled: rawArgs.enabled,
          scope: parseScopeArg(rawArgs.scope),
          config: rawArgs.config,
          botId: rawArgs.botId,
          botConfig: rawArgs.botConfig,
          installDeps: rawArgs.installDeps,
          allowScripts: rawArgs.allowScripts,
          uninstall: rawArgs.uninstall,
        });
        if (!res.ok) return textError(res.error ?? '内核插件操作失败', res);
        if (res.uninstalled) {
          return textOk(res, `内核插件 '${res.id}' 已卸载并移入内核插件回收站。`);
        }
        if (rawArgs.installDeps) {
          if (res.restartRequired) {
            return textOk(res, `内核插件 '${res.id}' 依赖已安装并已重载入口，但已加载的 node_modules 依赖受 Node 模块缓存限制可能仍为旧版本，请重启服务以确保新依赖完全生效。`);
          }
          return textOk(res, `内核插件 '${res.id}' 依赖已安装并完成热重载。`);
        }
        return textOk(res, `内核插件 '${res.id}' 配置已更新。`);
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
