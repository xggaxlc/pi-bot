import path from 'node:path';
import { resolveRemoteEnvironment, type RemoteEnvironmentConfig } from '../domain/environments.js';
import { normalizeToolPath, resolveRemoteFsScope } from '../domain/path-normalize.js';
import type { Capability } from '../domain/security.js';
import { matchSensitivePath } from '../domain/sensitive-path.js';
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

export function remoteFileWriteDisabledMessage(machineId: string, toolName: RemoteFileToolName): string {
  return `远程机器 "${machineId}" 已关闭远程文件写入，已拒绝 ${toolName}。请在「设置 → 远程机器 → 编辑」中打开「允许远程文件写入」开关（仅管控 remote_edit / remote_write，不限制 remote_bash）。`;
}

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
        reason: `参数错误：${toolName} 的 path 不能为空，请填写相对工作目录或工作区内的远端绝对路径。`,
      };
    }
    target = path.posix.resolve(scopeRoot);
    const rootSensitive = matchSensitivePath(target);
    if (rootSensitive) {
      return {
        ok: false,
        machine: envConfig.id,
        capability: insideCap,
        reason: `策略禁止访问远程敏感路径（${rootSensitive.label}）：[ssh:${neutralizeIdentityPrefixes(envConfig.id)}] ${neutralizeIdentityPrefixes(target)}`,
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
        reason: `参数错误：path 包含非法空字节，已拒绝访问 [ssh:${envConfig.id}]。`,
      };
    }
    const normalizedArg = normalizeToolPath(rawPath);
    if (normalizedArg === '~' || normalizedArg.startsWith('~/')) {
      return {
        ok: false,
        machine: envConfig.id,
        capability: outsideCap,
        reason: `已拒绝：远程文件工具不支持 "~" 路径（避免被展开成本机家目录），请填写相对工作目录 "${neutralizeIdentityPrefixes(scopeRoot)}" 的路径或远端 POSIX 绝对路径。`,
      };
    }
    if (/^file:/i.test(normalizedArg)) {
      return {
        ok: false,
        machine: envConfig.id,
        capability: outsideCap,
        reason: `已拒绝：远程文件工具不支持 file:// URI，请填写相对工作目录 "${neutralizeIdentityPrefixes(scopeRoot)}" 的路径或远端 POSIX 绝对路径。`,
      };
    }
    const scope = resolveRemoteFsScope(scopeRoot, rawPath);
    target = scope.target;
    if (!scope.inWorkspace) {
      return {
        ok: false,
        machine: envConfig.id,
        capability: outsideCap,
        reason: `已拒绝：路径越界。远程文件工具仅允许访问机器 "${neutralizeIdentityPrefixes(envConfig.id)}" 登记的工作目录 "${neutralizeIdentityPrefixes(scopeRoot)}" 之内的文件（收到：${neutralizeIdentityPrefixes(rawPath)}）。`,
      };
    }
    const sensitive = matchSensitivePath(normalizedArg) ?? matchSensitivePath(target);
    if (sensitive) {
      return {
        ok: false,
        machine: envConfig.id,
        capability: insideCap,
        reason: `策略禁止访问远程敏感路径（${sensitive.label}）：[ssh:${neutralizeIdentityPrefixes(envConfig.id)}] ${neutralizeIdentityPrefixes(target)}`,
      };
    }
  }

  if (isWrite) {
    if (envConfig.readOnly === true) {
      return {
        ok: false,
        machine: envConfig.id,
        capability: insideCap,
        reason: `已拒绝：远程机器 "${envConfig.id}" 已标记为只读（readOnly），不允许执行 ${toolName}。`,
      };
    }
    if (envConfig.allowFileWrite === false) {
      return {
        ok: false,
        machine: envConfig.id,
        capability: insideCap,
        reason: remoteFileWriteDisabledMessage(envConfig.id, toolName),
      };
    }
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
 * remote file call fails lexical containment, sensitive-path, machine, or write-switch checks.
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
 * Maps a valid remote file tool call to `fs.read.inside` / `fs.write.inside` anchored at the
 * remote machine's registered `cwd` (never the conversation workspace).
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
    reason: `[ssh:${checked.envConfig.id}] ${tool} ${checked.target}（工作区内）`,
  };
}
