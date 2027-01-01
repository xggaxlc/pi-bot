import { resolveRemoteEnvironment } from '../../domain/environments.js';
import { isRemoteFileTool } from '../remote-file-approval.js';
import type { PluginServices } from '../services.js';
import { EDIT_TOOL_KINDS } from './tool-paths.js';
import type { PermissionToolInfo } from './permission-mapping.js';

export function isNativeEditCall(info: PermissionToolInfo): boolean {
  if (!EDIT_TOOL_KINDS.has(info.effectiveKind)) return false;
  if (info.isTrustedOrWrapper || info.unwrappedMcp || info.unwrappedDeferred) return false;
  return !(info.unexpectedPlatformShell || info.hasNonPlatformShellSignal || info.hasWrapperShellAnomaly);
}

export function collectShellCommands(info: PermissionToolInfo): string[] {
  const cmds = [...info.outerShell.commands, ...(info.innerShell?.commands ?? [])];
  if (cmds.length === 0 && !info.rawName && info.effectiveKind === 'execute' && info.title) {
    cmds.push(info.title);
  }
  return cmds;
}

/**
 * A genuine, trusted `remote_bash` call runs its command on another machine, so the local secrets-directory
 * shell rule must not inspect that command text. Only accept the well-formed platform shape (string `machine`
 * and `command`, no unexpected shell fields) for a configured and enabled machine; everything else stays as-is.
 */
export function trustedRemoteBashCommand(info: PermissionToolInfo): string | undefined {
  if (info.trustedPlatformTool !== 'remote_bash' || info.unexpectedPlatformShell) return undefined;
  const args = info.unwrappedMcp?.arguments ?? info.rawInput;
  const machine = args?.machine;
  const command = args?.command;
  if (typeof machine !== 'string' || typeof command !== 'string') return undefined;
  try {
    resolveRemoteEnvironment(machine.trim());
  } catch {
    return undefined;
  }
  return command;
}

export interface RemoteFilePathExemption {
  exemptPathField: { record: Record<string, unknown>; key: 'path' };
  exemptLocationExact: string;
  exemptFromSecrets: boolean;
}

/**
 * Only exempt the exact `args.path` slot of a well-formed remote file tool call targeting an enabled machine.
 * `locations`, sibling/outer keys, and shell fields are never exempted from host secrets checks; when the
 * tool identity came solely from `title`, `args.path` stays in host secrets checks too.
 */
export function resolveRemoteFilePathExemption(info: PermissionToolInfo): RemoteFilePathExemption | undefined {
  const tool = info.trustedPlatformTool;
  if (!tool || !isRemoteFileTool(tool) || info.unexpectedPlatformShell) return undefined;
  const args = info.unwrappedMcp?.arguments ?? info.rawInput;
  if (!args || typeof args.machine !== 'string') return undefined;
  try {
    resolveRemoteEnvironment(args.machine.trim());
  } catch {
    return undefined;
  }
  const rawPath = args.path;
  const requiresPath = tool === 'remote_read' || tool === 'remote_edit' || tool === 'remote_write';
  if (requiresPath ? typeof rawPath !== 'string' : rawPath !== undefined && typeof rawPath !== 'string') {
    return undefined;
  }
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return undefined;
  return {
    exemptPathField: { record: args, key: 'path' },
    exemptLocationExact: rawPath,
    exemptFromSecrets: !info.trustedPlatformToolFromTitleOnly,
  };
}

export async function resolveSecretsCheckRoots(input: {
  cwd: string;
  conversationId: string;
  services: PluginServices;
}): Promise<string[]> {
  const roots = [input.cwd];
  if (typeof input.services.whoIs === 'function') {
    try {
      const who = await input.services.whoIs(input.conversationId);
      const threadCwd = (who?.thread as { cwd?: unknown } | undefined)?.cwd;
      if (typeof threadCwd === 'string' && threadCwd.trim() && !roots.includes(threadCwd.trim())) {
        roots.push(threadCwd.trim());
      }
    } catch {
      // keep input.cwd when whoIs is unavailable in tests or fails transiently
    }
  }
  return roots;
}
