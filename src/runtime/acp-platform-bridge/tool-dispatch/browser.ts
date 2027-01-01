import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { BROWSER_EVAL_DISABLED_MESSAGE } from '../../../contracts/browser-capability.js';
import { isBrowserEvalEnabled } from '../../../domain/browser-capability.js';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import type { BotConfig } from '../../../domain/types.js';
import {
  BROWSER_EXT_DECLARED_TOOL_NAMES,
  MAX_SCREENSHOT_BASE64_CHARS,
  createBrowserExtPlugin,
} from '../../../plugins/browser-ext.js';
import { isProtectedSecretsTarget } from '../../approval-helpers.js';
import { BROWSER_WRITE_TOOLS } from '../../browser-ext/approval.js';
import { validateBrowserUploadFile } from '../../browser-ext/upload.js';
import type { PluginServices } from '../../services.js';
import type { OneShotApprovalScope } from '../approval-ticket.js';
import {
  awaitBridgeToolApproval,
  toBridgeToolResult as toSharedBridgeToolResult,
} from '../bridge-approval.js';
import type {
  AcpBridgeSessionContext,
  AcpPlatformBridgeOptions,
  BridgeToolResult,
} from '../types.js';
import { resolveAcpWorkspaceRoot } from './messaging.js';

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
  return toSharedBridgeToolResult(
    output,
    isError,
    (mb) =>
      `截图已降级为文字说明（桥接层拦截超限图片）：base64 约 ${mb} MB，超过上限 ${MAX_SCREENSHOT_BASE64_CHARS} 字符。建议调小视口/DPR 或改用 browser_snapshot / browser_read。`,
  );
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
    const uid = typeof args.uid === 'string' ? args.uid.trim() : '';
    const hasX = args.x !== undefined && args.x !== null;
    const hasY = args.y !== undefined && args.y !== null;
    const hasCoords = hasX || hasY;
    if (uid && hasCoords) {
      return {
        error: {
          text: 'browser_click 的 uid 和 x/y 只能二选一：有 uid 就只传 uid，按坐标点就只传 x 和 y。',
          isError: true,
        },
      };
    }
    if (
      hasCoords &&
      !(hasX && hasY && typeof args.x === 'number' && Number.isFinite(args.x) && typeof args.y === 'number' && Number.isFinite(args.y))
    ) {
      return {
        error: {
          text: 'browser_click 按坐标点击需要同时提供有限数字 x 和 y（视口 CSS 像素）。',
          isError: true,
        },
      };
    }
    if (!uid && !hasCoords) {
      return { error: { text: 'browser_click 缺少 uid：先取快照拿到元素 uid 再点（也可传视口坐标 x 和 y）。', isError: true } };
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
    const approval = await awaitBridgeToolApproval({
      deps,
      services,
      context,
      toolName,
      args,
      label: '浏览器操作',
    });
    if (approval.ok === false) return approval.result;
    verdict = approval.verdict;
    approvalSource = approval.approvalSource;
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
