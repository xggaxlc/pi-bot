import fs from 'node:fs';
import path from 'node:path';
import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import { PATHS } from '../config.js';
import {
  ACP_DEFAULT_TIMEOUT_SEC,
  ACP_MAX_TIMEOUT_SEC,
  ACP_MAX_TURN_WALL_CLOCK_SEC,
  ACP_RUN_DEFAULT_WALL_CLOCK_SEC,
  loadAcpConfig,
} from '../domain/acp-config.js';
import { renderPrompt } from '../prompts/render.js';
import {
  AcpClientError,
  globalAcpManager,
  listAcpAgentsStatus,
  resolveAcpRunWallClockSec,
  resolvePromptTimeoutSec,
} from '../runtime/acp-manager.js';
import { createAcpPermissionHandler } from '../runtime/acp/permission-gate.js';
import { approvalSessionKindOf } from '../runtime/approval-helpers.js';
import { conversationKey } from '../domain/conversation-id.js';
import type { PluginServices } from '../runtime/services.js';
import { wrapExternal } from '../security/external-content.js';

function realpathOrResolved(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isEqualOrChild(candidate: string, root: string): boolean {
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
  const a = caseInsensitive ? candidate.toLowerCase() : candidate;
  const b = caseInsensitive ? root.toLowerCase() : root;
  const withSep = b.endsWith(path.sep) ? b : `${b}${path.sep}`;
  return a === b || a.startsWith(withSep);
}

/**
 * `acp_run` 把整个任务交给一个**以当前用户身份**运行的外部 CLI：它不经过平台的 fs/shell 沙箱，所以工作目录必须在
 * 入口就卡死。三件事：路径存在且是目录；不能是平台数据目录（`runtime.db`、`secrets/`、其他 Bot 的 `bots/<id>/`
 * 全都住在那儿）；唯一例外是**调用者自己的** home（它就是 Bot 的工作区）。
 *
 * 失败一律报错返回，绝不回落到 `process.cwd()`：拿服务器仓库当外部智能体的工作目录，等于把源码和 `.env` 递出去。
 */
export function validateAcpCwd(targetCwd: string, ownWorkspace: string): string | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(targetCwd);
  } catch {
    return `工作目录不存在：${targetCwd}`;
  }
  if (!stat.isDirectory()) {
    return `工作目录不是目录：${targetCwd}`;
  }
  const resolved = realpathOrResolved(targetCwd);
  const secretsRoot = realpathOrResolved(PATHS.secrets);
  if (isEqualOrChild(resolved, secretsRoot)) {
    return '策略禁止在隔离凭据存储目录（secrets）内运行外部智能体。';
  }
  const workspace = realpathOrResolved(ownWorkspace);
  const dataRoot = realpathOrResolved(PATHS.data);
  if (isEqualOrChild(resolved, dataRoot) && !isEqualOrChild(resolved, workspace)) {
    return '策略禁止在平台数据目录内运行外部智能体（会暴露其他 Bot 的记忆、配置与凭据）；请改用本 Bot 自己的工作区或项目目录。';
  }
  return undefined;
}

const ACP_TIMEOUT_PARTIAL_TEXT_MAX_CHARS = 4000;
const ACP_TIMEOUT_TOOL_CALLS_MAX_ITEMS = 20;

function formatAcpTimeoutText(agentId: string, error: AcpClientError): string {
  const partial = error.partial!;
  const progressParts: string[] = [];

  if (partial.toolCalls.length > 0) {
    const shown = partial.toolCalls.slice(-ACP_TIMEOUT_TOOL_CALLS_MAX_ITEMS);
    const header =
      partial.toolCalls.length > ACP_TIMEOUT_TOOL_CALLS_MAX_ITEMS
        ? `已执行工具（共 ${partial.toolCalls.length} 次，仅展示最近 ${ACP_TIMEOUT_TOOL_CALLS_MAX_ITEMS} 次）：`
        : `已执行工具（共 ${partial.toolCalls.length} 次）：`;
    progressParts.push(`${header}\n${shown.map((label) => `- ${label}`).join('\n')}`);
  }

  const trimmed = partial.text.trim();
  if (trimmed) {
    const tail =
      trimmed.length > ACP_TIMEOUT_PARTIAL_TEXT_MAX_CHARS
        ? `...(前文已省略)\n${trimmed.slice(-ACP_TIMEOUT_PARTIAL_TEXT_MAX_CHARS)}`
        : trimmed;
    progressParts.push(`已产出输出：\n${tail}`);
  }

  const guidance = partial.resumable
    ? '提示：可携带下方 sessionId 再次调用 acp_run 继续未完成任务，或先检查工作区当前改动。'
    : '提示：该 ACP 智能体不支持 session/load 恢复会话，请结合已产出进展检查工作区状态后再决定是否重新发起。';
  const metaLine = `[ACP sessionId: ${partial.sessionId} | stopReason: timeout | reason: ${partial.reason}]`;

  const blocks = [error.message, guidance];
  if (progressParts.length > 0) {
    blocks.push(
      wrapExternal(progressParts.join('\n\n'), {
        source: 'acp_run',
        attrs: { agent: agentId },
      }),
    );
  }
  blocks.push(metaLine);
  return blocks.join('\n\n');
}

export function createAcpPlugin(services: PluginServices) {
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

  const acpRun = defineTool({
    name: 'acp_run',
    deferred: true,
    description: renderPrompt('tools/acp_run'),
    parameters: obj({
      agent: str({ description: '目标外部 ACP 智能体 ID（如 antigravity）' }),
      prompt: str({ description: '委派给外部智能体的完整任务说明' }),
      cwd: opt(str({ description: '工作目录绝对路径，可选；默认使用智能体配置目录或当前 Bot 工作区' })),
      sessionId: opt(str({ description: '可选，传入上次返回的 sessionId 在同一外部会话中继续跟进' })),
      model: opt(str({ description: '可选，覆盖该智能体的默认模型 ID' })),
      thinkingLevel: opt(str({ description: '可选，覆盖思考等级' })),
      timeout: opt(
        num({
          description: `无响应空闲超时秒数，可选（有输出、工具调用或等待审批时会自动续期；默认取该智能体配置的 timeoutSec，通常 ${ACP_DEFAULT_TIMEOUT_SEC} 秒、上限 ${ACP_MAX_TIMEOUT_SEC} 秒；一般无需填写）`,
        }),
      ),
      maxDuration: opt(
        num({
          description: `本轮总耗时硬上限秒数，可选（默认 ${ACP_RUN_DEFAULT_WALL_CLOCK_SEC} 秒，上限 ${ACP_MAX_TURN_WALL_CLOCK_SEC} 秒；仅在明确需要缩短或延长单轮总耗时上限时填写）`,
        }),
      ),
    }),
    execute: async (rawArgs, api, ctx): Promise<ToolExecutionResult> => {
      const args = rawArgs as {
        agent: string;
        prompt: string;
        cwd?: string;
        sessionId?: string;
        model?: string;
        thinkingLevel?: string;
        timeout?: number;
        maxDuration?: number;
      };
      const agentId = typeof args.agent === 'string' ? args.agent.trim() : '';
      const prompt = typeof args.prompt === 'string' ? args.prompt : '';
      if (!agentId) {
        return {
          output: [{ type: 'text' as const, text: 'agent 不能为空' }],
          isError: true,
        };
      }
      if (!prompt.trim()) {
        return {
          output: [{ type: 'text' as const, text: 'prompt 不能为空' }],
          isError: true,
        };
      }
      if (args.timeout !== undefined && (!Number.isFinite(args.timeout) || args.timeout <= 0)) {
        return {
          output: [{ type: 'text' as const, text: `timeout 需要是正的秒数，收到 ${args.timeout}` }],
          isError: true,
        };
      }
      if (args.maxDuration !== undefined && (!Number.isFinite(args.maxDuration) || args.maxDuration <= 0)) {
        return {
          output: [{ type: 'text' as const, text: `maxDuration 需要是正的秒数，收到 ${args.maxDuration}` }],
          isError: true,
        };
      }

      const config = loadAcpConfig().acpAgents?.[agentId];
      if (!config) {
        return {
          output: [{ type: 'text' as const, text: `未找到 ACP 智能体 "${agentId}"` }],
          isError: true,
        };
      }
      if (config.enabled === false) {
        return {
          output: [{ type: 'text' as const, text: `ACP 智能体 "${agentId}" 已停用` }],
          isError: true,
        };
      }

      const convId = conversationKey(api.conversationId);
      const { bot, thread } = await services.whoIs(convId);
      const botCwd = services.store.resolveCwd(bot);
      const rawCwd = args.cwd?.trim() || config.cwd?.trim() || botCwd;
      const targetCwd = path.isAbsolute(rawCwd) ? path.resolve(rawCwd) : path.resolve(botCwd, rawCwd);

      const cwdError = validateAcpCwd(targetCwd, botCwd);
      if (cwdError) {
        return {
          output: [{ type: 'text' as const, text: cwdError }],
          isError: true,
        };
      }

      const permissionHandler = createAcpPermissionHandler({
        services,
        botId: bot.id,
        agentId,
        conversationId: convId,
        cwd: targetCwd,
        sessionKind: approvalSessionKindOf(thread),
        signal: ctx.abortSignal,
      });

      const idleTimeoutSec = resolvePromptTimeoutSec(args.timeout, config.timeoutSec);
      const maxWallClockSec = resolveAcpRunWallClockSec(args.maxDuration, idleTimeoutSec);

      try {
        const result = await globalAcpManager.runPrompt({
          agentId,
          prompt,
          cwd: targetCwd,
          sessionId: args.sessionId?.trim() || undefined,
          model: args.model?.trim() || undefined,
          thinkingLevel: args.thinkingLevel?.trim() || undefined,
          timeoutSec: args.timeout,
          // `acp_run` 将空闲超时（默认 600s，活跃自动续期）与单轮硬墙钟上限（默认 3600s，可由 maxDuration 覆盖）拆开，
          // 既能快速拦截真卡死，又不至于让正在持续输出的复杂任务在 10 分钟时被一刀掐断。
          maxWallClockSec,
          signal: ctx.abortSignal,
          onPermissionRequest: permissionHandler,
          onProgress: (chunk) => {
            api.output(chunk);
          },
        });

        const wrappedBody = wrapExternal(result.text || '(外部智能体未返回正文输出)', {
          source: 'acp_run',
          attrs: { agent: agentId },
        });
        const metaLine = `[ACP sessionId: ${result.sessionId} | stopReason: ${result.stopReason}]`;
        return {
          output: [{ type: 'text' as const, text: `${wrappedBody}\n\n${metaLine}` }],
          details: {
            agentId,
            sessionId: result.sessionId,
            stopReason: result.stopReason,
            toolCalls: result.toolCalls,
          },
        };
      } catch (error) {
        if (error instanceof AcpClientError && error.code === 'timeout' && error.partial) {
          return {
            output: [{ type: 'text' as const, text: formatAcpTimeoutText(agentId, error) }],
            isError: true,
            details: {
              agentId,
              sessionId: error.partial.sessionId,
              stopReason: 'timeout',
              timeoutReason: error.partial.reason,
              timedOut: true,
              resumable: error.partial.resumable,
              toolCalls: error.partial.toolCalls,
            },
          };
        }
        const msg =
          error instanceof AcpClientError || error instanceof Error ? error.message : String(error);
        return {
          output: [{ type: 'text' as const, text: msg }],
          isError: true,
        };
      }
    },
  });

  return defineExtension({
    name: 'acp',
    tools: [acpList, acpRun],
  });
}
