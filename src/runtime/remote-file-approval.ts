import path from 'node:path';
import { resolveRemoteEnvironment, type RemoteEnvironmentConfig } from '../domain/environments.js';
import { resolveRemoteFsScope } from '../domain/path-normalize.js';
import type { Capability } from '../domain/security.js';
import {
  formatRemoteFileSecretRefusal,
  matchRemoteFileSecretPath,
} from '../domain/sensitive-path.js';
import { neutralizeIdentityPrefixes } from '../security/external-content.js';
import type { Decision } from './approval-helpers.js';

export const REMOTE_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'remote_read',
  'remote_grep',
  'remote_glob',
]);

export const REMOTE_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'remote_edit',
  'remote_write',
]);

export const REMOTE_FILE_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...REMOTE_READ_TOOL_NAMES,
  ...REMOTE_WRITE_TOOL_NAMES,
]);

export const REMOTE_FILE_TOOL_LIST = [
  'remote_read',
  'remote_edit',
  'remote_write',
  'remote_grep',
  'remote_glob',
] as const;

export type RemoteFileToolName = (typeof REMOTE_FILE_TOOL_LIST)[number];

export function isRemoteFileTool(toolName: string): toolName is RemoteFileToolName {
  return REMOTE_FILE_TOOL_NAMES.has(toolName);
}

export function isRemoteFileWriteTool(toolName: RemoteFileToolName): boolean {
  return REMOTE_WRITE_TOOL_NAMES.has(toolName);
}

export type RemoteFilePrecheckResult =
  | {
      ok: true;
      envConfig: RemoteEnvironmentConfig;
      scopeRoot: string;
      target: string;
      isWrite: boolean;
    }
  | {
      ok: false;
      machine?: string;
      capability: Capability;
      reason: string;
    };

/**
 * Shared lexical and policy precheck for `remote_read` / `remote_edit` / `remote_write` /
 * `remote_grep` / `remote_glob`. Called by both `evaluateCall` (deny before raising any
 * approval card) and `executeRemoteFileTool` (defense in depth before touching the remote env).
 */
export function precheckRemoteFileCall(
  toolName: RemoteFileToolName,
  args: Record<string, unknown>,
): RemoteFilePrecheckResult {
  const isWrite = isRemoteFileWriteTool(toolName);
  const outsideCap: Capability = isWrite ? 'fs.write.outside' : 'fs.read.outside';
  const insideCap: Capability = isWrite ? 'fs.write.inside' : 'fs.read.inside';
  const rawMachine = typeof args.machine === 'string' ? args.machine.trim() : '';

  let envConfig: RemoteEnvironmentConfig;
  try {
    envConfig = resolveRemoteEnvironment(rawMachine);
  } catch (error) {
    return {
      ok: false,
      ...(rawMachine ? { machine: rawMachine } : {}),
      capability: outsideCap,
      reason: neutralizeIdentityPrefixes(error instanceof Error ? error.message : String(error)),
    };
  }

  const scopeRoot = envConfig.cwd;
  if (typeof scopeRoot !== 'string' || !scopeRoot.startsWith('/')) {
    return {
      ok: false,
      machine: envConfig.id,
      capability: outsideCap,
      reason: `远程机器 "${neutralizeIdentityPrefixes(envConfig.id)}" 的工作目录 cwd（${neutralizeIdentityPrefixes(String(scopeRoot || ''))}）不是 POSIX 绝对路径，远程文件工具仅支持以 "/" 开头的 POSIX 工作目录。`,
    };
  }

  const rawPath = args.path;
  const requiresPath = toolName === 'remote_read' || toolName === 'remote_edit' || toolName === 'remote_write';
  let target: string;

  if (rawPath === undefined || (typeof rawPath === 'string' && rawPath.trim() === '')) {
    if (requiresPath) {
      return {
        ok: false,
        machine: envConfig.id,
        capability: outsideCap,
        reason: `参数错误：${toolName} 的 path 不能为空，请填写相对默认工作目录或远端 POSIX 绝对路径。`,
      };
    }
    target = path.posix.resolve(scopeRoot);
    const rootSecret = matchRemoteFileSecretPath(target);
    if (rootSecret) {
      return {
        ok: false,
        machine: envConfig.id,
        capability: insideCap,
        reason: formatRemoteFileSecretRefusal(
          { ...rootSecret, displayName: neutralizeIdentityPrefixes(rootSecret.displayName) },
          neutralizeIdentityPrefixes(envConfig.id),
          neutralizeIdentityPrefixes(target),
        ),
      };
    }
  } else if (typeof rawPath !== 'string') {
    return {
      ok: false,
      machine: envConfig.id,
      capability: outsideCap,
      reason: `参数错误：${toolName} 的 path 必须是字符串。`,
    };
  } else {
    if (rawPath.includes('\0')) {
      return {
        ok: false,
        machine: envConfig.id,
        capability: outsideCap,
        reason: `参数错误：path 包含非法空字节，已拒绝访问 [ssh:${neutralizeIdentityPrefixes(envConfig.id)}]。`,
      };
    }
    if (rawPath === '~' || rawPath.startsWith('~/')) {
      return {
        ok: false,
        machine: envConfig.id,
        capability: outsideCap,
        reason: `已拒绝：远程文件工具不支持 "~" 路径（避免被展开成本机家目录），请填写相对默认工作目录 "${neutralizeIdentityPrefixes(scopeRoot)}" 的路径或远端 POSIX 绝对路径。`,
      };
    }
    if (/^file:/i.test(rawPath)) {
      return {
        ok: false,
        machine: envConfig.id,
        capability: outsideCap,
        reason: `已拒绝：远程文件工具不支持 file:// URI，请填写相对默认工作目录 "${neutralizeIdentityPrefixes(scopeRoot)}" 的路径或远端 POSIX 绝对路径。`,
      };
    }
    const scope = resolveRemoteFsScope(scopeRoot, rawPath);
    target = scope.target;
    const secret = matchRemoteFileSecretPath(target);
    if (secret) {
      return {
        ok: false,
        machine: envConfig.id,
        capability: insideCap,
        reason: formatRemoteFileSecretRefusal(
          { ...secret, displayName: neutralizeIdentityPrefixes(secret.displayName) },
          neutralizeIdentityPrefixes(envConfig.id),
          neutralizeIdentityPrefixes(target),
        ),
      };
    }
  }

  if (isWrite && envConfig.readOnly === true) {
    return {
      ok: false,
      machine: envConfig.id,
      capability: insideCap,
      reason: `已拒绝：远程机器 "${neutralizeIdentityPrefixes(envConfig.id)}" 已标记为只读（readOnly），不允许执行 ${toolName}。`,
    };
  }

  return {
    ok: true,
    envConfig,
    scopeRoot,
    target,
    isWrite,
  };
}

/**
 * Early `deny` decision for `evaluateCall`: returns a hard refusal (no approval card) when the
 * remote file call fails secret-list, parameter, machine, or readOnly checks.
 */
export function evaluateRemoteFilePrecheck(
  tool: string,
  args: Record<string, unknown>,
): Decision | undefined {
  if (!isRemoteFileTool(tool)) return undefined;
  const checked = precheckRemoteFileCall(tool, args);
  if (checked.ok) return undefined;
  return {
    decision: 'deny',
    capability: checked.capability,
    reason: checked.reason,
    refused: checked.reason,
  };
}

/**
 * Only let ACP `permission-gate` forward a `deny` to the platform MCP bridge when it is a
 * trusted, non-title-only, shell-free remote file call rejected by `precheckRemoteFileCall`
 * itself so the bridge returns the real refusal reason instead of a bare "User refused permission".
 * A strictly unwrapped CodeBuddy `DeferExecuteTool` call qualifies too: the bridge re-runs the same precheck
 * on the arguments it actually receives, while a bare reject makes CodeBuddy abort the whole turn.
 */
export function shouldPassRemoteFilePrecheckToBridge(input: {
  trustedPlatformTool: string | undefined;
  trustedPlatformToolFromTitleOnly: boolean;
  unexpectedPlatformShell: boolean;
  hasNonPlatformShellSignal: boolean;
  hasWrapperShellAnomaly: boolean;
  forceAsk: boolean;
  evalTool: string;
  evalArgs: Record<string, unknown>;
  verdictRefused: string | undefined;
}): boolean {
  if (
    !input.trustedPlatformTool ||
    !isRemoteFileTool(input.trustedPlatformTool) ||
    input.trustedPlatformToolFromTitleOnly ||
    input.unexpectedPlatformShell ||
    input.hasNonPlatformShellSignal ||
    input.hasWrapperShellAnomaly ||
    input.forceAsk ||
    input.evalTool !== input.trustedPlatformTool ||
    !input.verdictRefused
  ) {
    return false;
  }
  const checked = precheckRemoteFileCall(input.trustedPlatformTool, input.evalArgs);
  return !checked.ok && checked.reason === input.verdictRefused;
}

/**
 * Maps a valid remote file tool call to `fs.read.inside` / `fs.write.inside` regardless of
 * whether the target is inside or outside the machine's default `cwd` (`cwd` is not a boundary).
 */
export function remoteFileCapabilityOf(
  tool: string,
  args: Record<string, unknown>,
): { capability: Capability; reason: string } | undefined {
  if (!isRemoteFileTool(tool)) return undefined;
  const checked = precheckRemoteFileCall(tool, args);
  if (!checked.ok) {
    return { capability: checked.capability, reason: checked.reason };
  }
  const capability: Capability = checked.isWrite ? 'fs.write.inside' : 'fs.read.inside';
  return {
    capability,
    reason: `[ssh:${checked.envConfig.id}] ${tool} ${checked.target}`,
  };
}
