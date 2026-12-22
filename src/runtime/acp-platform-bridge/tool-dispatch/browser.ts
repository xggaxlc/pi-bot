import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { BROWSER_EVAL_DISABLED_MESSAGE } from '../../../contracts/browser-capability.js';
import { isBrowserEvalEnabled } from '../../../domain/browser-capability.js';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import type { BotConfig } from '../../../domain/types.js';
import { createLogger } from '../../../log.js';
import {
  BROWSER_EXT_DECLARED_TOOL_NAMES,
  MAX_SCREENSHOT_BASE64_CHARS,
  createBrowserExtPlugin,
} from '../../../plugins/browser-ext.js';
import { isProtectedSecretsTarget } from '../../approval-helpers.js';
import { BROWSER_WRITE_TOOLS } from '../../browser-approval.js';
import { validateBrowserUploadFile } from '../../browser-ext-upload.js';
import type { PluginServices } from '../../services.js';
import type { OneShotApprovalScope } from '../approval-ticket.js';
import { delayWithSignals } from '../formatting.js';
import type {
  AcpBridgeSessionContext,
  AcpPlatformBridgeOptions,
  BridgeToolContentBlock,
  BridgeToolResult,
} from '../types.js';
import { resolveAcpWorkspaceRoot } from './messaging.js';

const log = createLogger('acp-platform-bridge');

const ACP_APPROVAL_WAIT_MS = 5 * 60 * 1000;
const ACP_APPROVAL_POLL_MS = 250;
const BROWSER_BRIDGE_TOOL_NAMES = new Set<string>(BROWSER_EXT_DECLARED_TOOL_NAMES);

export interface BrowserBridgeDispatchDeps {
  getServices: () => PluginServices | undefined;
  options: AcpPlatformBridgeOptions;
  getTurnAbort?: (conversationId: string) => AbortSignal | undefined;
  isTurnAborted?: (conversationId: string) => boolean;
  consumeOneShotApproval?: (scope: OneShotApprovalScope, tool: string, args: Record<string, unknown>) => boolean;
}

export function isBrowserBridgeTool(toolName: string): boolean {
  return BROWSER_BRIDGE_TOOL_NAMES.has(toolName);
}

function fsErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return 'unknown';
}

function normalizeEnvErrorCode(error: unknown): string {
  const code = fsErrorCode(error);
  return code === 'ENOENT' ? 'not_found' : code;
}

function createLocalWorkspaceEnv(root: string) {
  const resolvedRoot = path.resolve(root);
  return {
    absolutePath: async (target: string) => ({
      ok: true as const,
      value: path.resolve(resolvedRoot, target || '.'),
    }),
    joinPath: async (segments: string[]) => ({
      ok: true as const,
      value: path.join(...segments),
    }),
    canonicalPath: async (target: string) => {
      try {
        return { ok: true as const, value: await fs.realpath(path.resolve(resolvedRoot, target || '.')) };
      } catch (error) {
        return { ok: false as const, error: { code: normalizeEnvErrorCode(error) } };
      }
    },
    fileInfo: async (target: string) => {
      const fullPath = path.resolve(resolvedRoot, target || '.');
      try {
        const stat = await fs.lstat(fullPath);
        const kind = stat.isSymbolicLink()
          ? ('symlink' as const)
          : stat.isFile()
            ? ('file' as const)
            : stat.isDirectory()
              ? ('directory' as const)
              : ('other' as const);
        return {
          ok: true as const,
          value: { name: path.basename(fullPath), path: fullPath, kind, size: stat.size, mtimeMs: stat.mtimeMs },
        };
      } catch (error) {
        return { ok: false as const, error: { code: normalizeEnvErrorCode(error) } };
      }
    },
    createDir: async (dir: string, opts?: { recursive?: boolean }) => {
      try {
        await fs.mkdir(dir, { recursive: opts?.recursive !== false });
        return { ok: true as const, value: undefined };
      } catch (error) {
        return { ok: false as const, error: { code: normalizeEnvErrorCode(error) } };
      }
    },
    writeFile: async (file: string, content: string) => {
      let fh: Awaited<ReturnType<typeof fs.open>> | undefined;
      try {
        // O_NOFOLLOW 防止文件级别软链与 TOCTOU 替换逃逸。
        fh = await fs.open(
          file,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW,
          0o600,
        );
        await fh.writeFile(content, 'utf8');
        return { ok: true as const, value: undefined };
      } catch (error) {
        return { ok: false as const, error: { code: normalizeEnvErrorCode(error) } };
      } finally {
        await fh?.close().catch(() => undefined);
      }
    },
    listDir: async (dir: string) => {
      try {
        const names = await fs.readdir(dir);
        const entries = await Promise.all(
          names.map(async (name) => {
            const fullPath = path.join(dir, name);
            const stat = await fs.lstat(fullPath);
            return {
              name,
              path: fullPath,
              kind: stat.isSymbolicLink()
                ? ('symlink' as const)
                : stat.isFile()
                  ? ('file' as const)
                  : stat.isDirectory()
                    ? ('dir' as const)
                    : ('other' as const),
              mtimeMs: stat.mtimeMs,
            };
          }),
        );
        return { ok: true as const, value: entries };
      } catch (error) {
        return { ok: false as const, error: { code: normalizeEnvErrorCode(error) } };
      }
    },
    remove: async (target: string, opts?: { force?: boolean }) => {
      try {
        await fs.rm(target, { force: opts?.force === true });
        return { ok: true as const, value: undefined };
      } catch (error) {
        return { ok: false as const, error: { code: normalizeEnvErrorCode(error) } };
      }
    },
  };
}

function toBridgeToolResult(output: unknown, isError?: boolean): BridgeToolResult {
  const blocks: BridgeToolContentBlock[] = [];
  const textParts: string[] = [];
  let hasImage = false;
  let totalImageBase64Chars = 0;
  if (Array.isArray(output)) {
    for (const item of output) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
      if (rec.type === 'text' && typeof rec.text === 'string') {
        blocks.push({ type: 'text', text: rec.text });
        textParts.push(rec.text);
      } else if (rec.type === 'image' && typeof rec.data === 'string' && typeof rec.mimeType === 'string') {
        if (totalImageBase64Chars + rec.data.length > MAX_SCREENSHOT_BASE64_CHARS) {
          const mb = ((rec.data.length * 3) / 4 / (1024 * 1024)).toFixed(2);
          const fallback = `截图已降级为文字说明（桥接层拦截超限图片）：base64 约 ${mb} MB，超过上限 ${MAX_SCREENSHOT_BASE64_CHARS} 字符。建议调小视口/DPR 或改用 browser_snapshot / browser_read。`;
          blocks.push({ type: 'text', text: fallback });
          textParts.push(fallback);
          continue;
        }
        totalImageBase64Chars += rec.data.length;
        blocks.push({ type: 'image', data: rec.data, mimeType: rec.mimeType });
        hasImage = true;
      }
    }
  }
  const text = textParts.join('\n');
  return {
    text,
    ...(hasImage || blocks.length > 1 ? { content: blocks } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

function releaseConversationApprovals(services: PluginServices, conversationId: string): void {
  if (typeof services.releaseApprovals === 'function') {
    services.releaseApprovals(conversationId);
    return;
  }
  try {
    const released = services.db.releasePendingApprovalsForConversation(conversationId);
    for (const row of released) {
      services.events.publish({ type: 'approval_resolved', data: { id: row.id, status: row.status } });
    }
  } catch (error) {
    log.warn(`releasing pending approvals of ${conversationId} failed:`, error);
  }
}

async function waitForApprovalFallback(
  services: PluginServices,
  conversationId: string,
  approvalId: string,
  signal: AbortSignal | undefined,
  waitMs: number,
): Promise<'allowed' | 'denied' | 'aborted' | 'timeout'> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (signal?.aborted) {
      releaseConversationApprovals(services, conversationId);
      return 'aborted';
    }
    const row = services.db.getApproval(approvalId);
    if (!row) return 'denied';
    if (row.status === 'allowed') return 'allowed';
    if (row.status === 'denied' || row.status === 'expired') return 'denied';
    if (Date.now() >= deadline) {
      releaseConversationApprovals(services, conversationId);
      return 'timeout';
    }
    await delayWithSignals(ACP_APPROVAL_POLL_MS, signal);
  }
}

async function validateBeforeApproval(
  services: PluginServices,
  context: AcpBridgeSessionContext,
  bot: BotConfig,
  toolName: string,
  args: Record<string, unknown>,
  acpConfigPath?: string,
): Promise<{ error?: BridgeToolResult; workspaceRoot?: string }> {
  if (toolName === 'browser_eval') {
    if (!isBrowserEvalEnabled()) {
      return { error: { text: BROWSER_EVAL_DISABLED_MESSAGE, isError: true } };
    }
    if (typeof args.script !== 'string' || !args.script.trim()) {
      return {
        error: {
          text: 'browser_eval 缺少 script：给一段要在页面里执行的 JavaScript 脚本（没有长度上限）。',
          isError: true,
        },
      };
    }
  }
  if (toolName === 'browser_upload') {
    const uid = typeof args.uid === 'string' ? args.uid.trim() : '';
    if (!uid) {
      return { error: { text: 'browser_upload 缺少 uid：先取快照找到文件控件的 uid。', isError: true } };
    }
    const filePath = typeof args.filePath === 'string' ? args.filePath.trim() : '';
    if (!filePath) {
      return { error: { text: 'browser_upload 缺少 filePath：给出要上传的平台侧文件路径。', isError: true } };
    }
    const workspaceRoot = await resolveAcpWorkspaceRoot(services, bot, context.conversationId, acpConfigPath);
    const denySecrets = () => {
      services.db?.audit?.({
        botId: context.botId,
        conversationId: context.conversationId,
        taskId: '',
        tool: toolName,
        capability: 'fs.read.outside',
        decision: 'deny',
        detail: '策略禁止访问隔离凭据存储目录（secrets）。',
      });
      return { error: { text: '策略禁止访问隔离凭据存储目录（secrets）。', isError: true } };
    };
    if (isProtectedSecretsTarget(workspaceRoot, filePath)) return denySecrets();
    try {
      const realTarget = await fs.realpath(path.resolve(workspaceRoot, filePath));
      if (isProtectedSecretsTarget(workspaceRoot, realTarget)) return denySecrets();
    } catch {
      // 不存在或悬空链接交由下方同源校验拒绝。
    }
    // 审批前复用 prepareBrowserUploadFile 的同源校验，避免对越界/缺失/目录/超 10MB 路径弹注定失败的审批卡。
    const validated = await validateBrowserUploadFile({ workspaceRoot, filePath });
    if ('error' in validated) {
      return { error: { text: validated.error, isError: true } };
    }
    return { workspaceRoot };
  }
  if (toolName === 'browser_navigate') {
    const url = typeof args.url === 'string' ? args.url.trim() : '';
    if (!/^https?:\/\//i.test(url)) {
      return { error: { text: 'browser_navigate 只支持 http:// 或 https:// 地址。', isError: true } };
    }
  }
  if (toolName === 'browser_click') {
    if (typeof args.uid !== 'string' || !args.uid.trim()) {
      return { error: { text: 'browser_click 缺少 uid：先取快照拿到元素 uid 再点。', isError: true } };
    }
  }
  if (toolName === 'browser_fill') {
    if (typeof args.uid !== 'string' || !args.uid.trim()) {
      return { error: { text: 'browser_fill 缺少 uid：先取快照拿到元素 uid 再填。', isError: true } };
    }
  }
  if (toolName === 'browser_select') {
    if (typeof args.uid !== 'string' || !args.uid.trim()) {
      return { error: { text: 'browser_select 缺少 uid：先取快照找到选择框的 uid。', isError: true } };
    }
  }
  if (toolName === 'browser_act') {
    const steps = Array.isArray(args.steps) ? args.steps : [];
    if (steps.length === 0) {
      return { error: { text: 'browser_act 需要 steps：至少 1 步（最多 20 步）。', isError: true } };
    }
    if (steps.length > 20) {
      return {
        error: { text: `browser_act 一次最多 20 步（收到 ${steps.length} 步），请拆成多次调用。`, isError: true },
      };
    }
  }
  return {};
}

export async function runBrowserBridgeTool(
  deps: BrowserBridgeDispatchDeps,
  context: AcpBridgeSessionContext,
  bot: BotConfig,
  toolName: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const services = deps.getServices();
  if (!services?.browserExtCall) {
    return { text: '浏览器扩展服务未启用。', isError: true };
  }

  const precheck = await validateBeforeApproval(
    services,
    context,
    bot,
    toolName,
    args,
    deps.options.acpConfigPath,
  );
  if (precheck.error) return precheck.error;

  const isWriteTool = BROWSER_WRITE_TOOLS.has(toolName);
  const isTurnAborted = () =>
    deps.isTurnAborted?.(context.conversationId) === true ||
    deps.getTurnAbort?.(context.conversationId)?.aborted === true;
  const abortedResult: BridgeToolResult = {
    text: '本轮已中止，等待审批的浏览器操作未执行。',
    isError: true,
  };

  if (isWriteTool && isTurnAborted()) return abortedResult;

  let verdict: Awaited<ReturnType<PluginServices['evaluateCall']>> | undefined;
  let approvalSource: '审批后执行' | '策略放行' = '策略放行';
  if (isWriteTool) {
    verdict = await services.evaluateCall({
      conversationId: context.conversationId,
      taskId: '',
      tool: toolName,
      args,
    });
    if (isTurnAborted()) return abortedResult;
    if (verdict.decision === 'deny') {
      return {
        text: verdict.refused ?? `策略禁止该操作（${verdict.capability}）：${verdict.reason}`,
        isError: true,
      };
    }
    if (verdict.decision === 'ask') {
      if (isTurnAborted()) return abortedResult;
      const reused =
        deps.consumeOneShotApproval?.(
          {
            conversationId: context.conversationId,
            botId: context.botId,
            agentId: context.agentId ?? '',
          },
          toolName,
          args,
        ) === true;
      if (reused) {
        approvalSource = '审批后执行';
      } else {
        const request = {
          conversationId: context.conversationId,
          taskId: '',
          tool: toolName,
          capability: verdict.capability,
          args,
          reason: verdict.reason,
        };
        const deferred = services.deferApproval
          ? await services.deferApproval(request)
          : (await services.requestApproval(request))
            ? ({ status: 'approved' as const })
            : undefined;
        if (!deferred) {
          return {
            text: '策略要求这次浏览器操作先经人确认，但当前会话没有可回传的审批通道，操作未执行。',
            isError: true,
          };
        }
        if (deferred.status !== 'approved') {
          if (isTurnAborted()) {
            releaseConversationApprovals(services, context.conversationId);
            return abortedResult;
          }
          const waitMs = Math.max(10, deps.options.approvalWaitMs ?? ACP_APPROVAL_WAIT_MS);
          const signal = deps.getTurnAbort?.(context.conversationId);
          let decision: 'allowed' | 'denied' | 'aborted' | 'timeout';
          if (services.waitForApprovalDecision) {
            const outcome = await services.waitForApprovalDecision(deferred.approval.id, {
              signal,
              timeoutMs: waitMs,
            });
            if (outcome.kind === 'decided') {
              decision = outcome.approval.status === 'allowed' ? 'allowed' : 'denied';
            } else {
              releaseConversationApprovals(services, context.conversationId);
              decision = outcome.kind;
            }
          } else {
            decision = await waitForApprovalFallback(services, context.conversationId, deferred.approval.id, signal, waitMs);
          }
          if (decision === 'denied') {
            return {
              text: `用户拒绝了这次浏览器操作（${deferred.approval.capability}），操作未执行。不要重试同一操作，把需要做的事写进回复里问用户。`,
              isError: true,
            };
          }
          if (decision === 'aborted' || isTurnAborted()) {
            return abortedResult;
          }
          if (decision === 'timeout') {
            const minutes = Math.max(1, Math.round(waitMs / 60_000));
            return {
              text: `等待用户审批超过 ${minutes} 分钟，浏览器操作未执行；审批卡已撤回。`,
              isError: true,
            };
          }
          approvalSource = '审批后执行';
        }
      }
    }
  }

  const plugin = createBrowserExtPlugin(services, { includeEval: toolName === 'browser_eval' });
  const tool = (plugin.tools ?? []).find((entry) => entry.name === toolName);
  if (!tool) {
    return {
      text: toolName === 'browser_eval' ? BROWSER_EVAL_DISABLED_MESSAGE : `Error: 未知浏览器工具 ${toolName}`,
      isError: true,
    };
  }

  const needsWorkspaceEnv = toolName === 'browser_upload' || toolName === 'browser_har';
  const workspaceRoot = needsWorkspaceEnv
    ? (precheck.workspaceRoot ??
      (await resolveAcpWorkspaceRoot(services, bot, context.conversationId, deps.options.acpConfigPath)))
    : undefined;
  // 执行写操作前再复检一次 abort（覆盖票据复用分支与审批后同 tick 中止）。
  if (isWriteTool && isTurnAborted()) return abortedResult;
  const api = {
    conversationId: conversationIdOf(context.conversationId),
    ...(workspaceRoot ? { env: createLocalWorkspaceEnv(workspaceRoot) } : {}),
  };
  const result = await tool.execute(args as never, api as never, BACKGROUND_CONTEXT as never);

  if (BROWSER_WRITE_TOOLS.has(toolName) && verdict && verdict.capability !== 'none') {
    services.db?.audit?.({
      botId: context.botId,
      conversationId: context.conversationId,
      tool: toolName,
      capability: verdict.capability,
      decision: 'allow',
      detail: `${approvalSource}：${verdict.reason}`,
    });
  }

  return toBridgeToolResult(result.output, result.isError);
}
