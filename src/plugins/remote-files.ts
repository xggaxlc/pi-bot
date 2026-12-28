import path from 'node:path';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { arr, bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import { isPosixPathInside } from '../domain/path-normalize.js';
import { matchSensitivePath, REMOTE_SENSITIVE_RG_SKIP_GLOBS } from '../domain/sensitive-path.js';
import { renderPrompt } from '../prompts/render.js';
import {
  isRemoteFileTool,
  precheckRemoteFileCall,
  REMOTE_FILE_TOOL_LIST,
  REMOTE_FILE_TOOL_NAMES,
  REMOTE_READ_TOOL_NAMES,
  REMOTE_WRITE_TOOL_NAMES,
  type RemoteFileToolName,
} from '../runtime/remote-file-approval.js';
import type { PluginServices } from '../runtime/services.js';
import {
  neutralizeIdentityPrefixes,
  wrapExternal,
  wrapLlmBlocks,
  type ExternalSource,
  type LlmBlock,
} from '../security/external-content.js';
import { codingTools } from './coding.js';
import { executeEditWithOptions } from './coding/file-tools.js';
import { executeGlobWithOptions } from './coding/glob-tool.js';
import { executeGrepWithOptions } from './coding/grep-tool.js';
import { createRemoteSensitiveGuard } from './coding/secrets-guard.js';

export {
  isRemoteFileTool,
  REMOTE_FILE_TOOL_LIST,
  REMOTE_FILE_TOOL_NAMES,
  REMOTE_READ_TOOL_NAMES,
  REMOTE_WRITE_TOOL_NAMES,
  type RemoteFileToolName,
};

/** ACP 桥单次远程文件工具返回文本上限（50KB，与上游 read/grep/glob 截断口径对齐）。 */
export const ACP_REMOTE_FILE_MAX_BYTES = 50 * 1024;

const MAX_CANONICAL_DEPTH = 64;

const PATH_ERROR_REASON_SOURCE =
  '(?:Permission denied|No such file|Is a directory|Not a directory|Too many levels|Invalid argument|File name too long|Input\\/output error|Operation not permitted|Access is denied|.*\\(os error\\s+\\d+\\))';
const PATH_ERROR_REASON_RE = new RegExp(`^${PATH_ERROR_REASON_SOURCE}`, 'i');
const INVALID_PATH_REASON_RE = new RegExp(`^(?:denied\\b|${PATH_ERROR_REASON_SOURCE})`, 'i');
const NON_PATH_CANDIDATE_RE = /^(?:warning:|error:|error\s+parsing\s+)/i;
const RG_REGEX_ERROR_START_RE = /^(?:rg:\s+)?regex parse error:/i;
const RG_GLOB_ERROR_START_RE = /^rg:\s+error parsing glob\s+'/i;
const RG_GLOB_ERROR_SINGLE_RE = new RegExp(
  `^rg:\\s+error parsing glob\\s+'.+':\\s+(?!${PATH_ERROR_REASON_SOURCE}).+$`,
  'i',
);
const RG_GLOB_ERROR_CLOSE_RE = new RegExp(`':\\s+(?!${PATH_ERROR_REASON_SOURCE}).+$`, 'i');
const RG_GLOB_ERROR_OS_ERROR_RE = new RegExp(`^rg:\\s+error parsing glob\\s+'.+':\\s+${PATH_ERROR_REASON_SOURCE}`, 'i');
const RG_CALLER_DIAGNOSTIC_RE =
  /^rg:\s+(?:unrecognized flag|error parsing flag|invalid value|unexpected argument|found argument|the argument|a value is required for|missing value for)\b/i;
const RG_IO_ERROR_PREFIX_RE = /^rg:\s+IO error for operation on\s+/i;
const RG_INVALID_PATH_PREFIX_RE = /^rg:\s+invalid path\s+/i;
const RG_PREFIX_RE = /^rg:\s+/i;
const QUOTED_SEGMENT_RE = /'([^']+)'|"([^"]+)"|`([^`]+)`/g;

function isSensitivePathCandidate(raw: string): boolean {
  const cleaned = raw.trim().replace(/^['"`(]+|['"`),.;:]+$/g, '');
  if (!cleaned) return false;
  return matchSensitivePath(cleaned) !== undefined;
}

function hasPathErrorReasonAfterLastColon(line: string): boolean {
  const idx = line.lastIndexOf(':');
  if (idx === -1) return false;
  const afterColon = line.slice(idx + 1);
  if (!/^\s/.test(afterColon)) return false;
  return PATH_ERROR_REASON_RE.test(afterColon.trimStart());
}

function isCallerDiagnosticLine(line: string): boolean {
  if (RG_GLOB_ERROR_SINGLE_RE.test(line)) return true;
  if (!RG_CALLER_DIAGNOSTIC_RE.test(line)) return false;
  return !hasPathErrorReasonAfterLastColon(line);
}

function matchesPrefixedSensitivePathError(body: string, reasonRe: RegExp): boolean {
  let idx = body.indexOf(':');
  while (idx !== -1) {
    const afterColon = body.slice(idx + 1);
    if (/^\s/.test(afterColon)) {
      const candidate = body.slice(0, idx);
      const reason = afterColon.trimStart();
      if (!NON_PATH_CANDIDATE_RE.test(candidate.trim()) && reasonRe.test(reason) && isSensitivePathCandidate(candidate)) {
        return true;
      }
    }
    idx = body.indexOf(':', idx + 1);
  }
  return false;
}

function isConfirmedSensitivePathError(line: string): boolean {
  const ioMatch = RG_IO_ERROR_PREFIX_RE.exec(line);
  if (ioMatch && matchesPrefixedSensitivePathError(line.slice(ioMatch[0].length), PATH_ERROR_REASON_RE)) {
    return true;
  }
  const invalidPathMatch = RG_INVALID_PATH_PREFIX_RE.exec(line);
  if (invalidPathMatch && matchesPrefixedSensitivePathError(line.slice(invalidPathMatch[0].length), INVALID_PATH_REASON_RE)) {
    return true;
  }
  const rgMatch = RG_PREFIX_RE.exec(line);
  if (rgMatch) {
    return matchesPrefixedSensitivePathError(line.slice(rgMatch[0].length), PATH_ERROR_REASON_RE);
  }
  return matchesPrefixedSensitivePathError(line, PATH_ERROR_REASON_RE);
}

function lineMightReferenceSensitivePath(line: string): boolean {
  if (isSensitivePathCandidate(line)) return true;
  for (const match of line.matchAll(QUOTED_SEGMENT_RE)) {
    const quoted = match[1] ?? match[2] ?? match[3];
    if (quoted && isSensitivePathCandidate(quoted)) return true;
  }
  const body = line.replace(RG_PREFIX_RE, '');
  let idx = body.indexOf(':');
  while (idx !== -1) {
    if (/^\s/.test(body.slice(idx + 1)) && isSensitivePathCandidate(body.slice(0, idx))) {
      return true;
    }
    idx = body.indexOf(':', idx + 1);
  }
  for (const token of line.split(/\s+/)) {
    if (isSensitivePathCandidate(token)) return true;
  }
  return false;
}

/**
 * Strips confirmed sensitive-path access error lines from remote `rg` stderr while preserving
 * caller diagnostics (glob/regex/flag parse errors) and non-sensitive errors.
 * Returns `undefined` ONLY when every non-empty stderr line was a confirmed sensitive-path
 * access error; returns `''` when uncertain sensitive-looking lines were redacted or stderr
 * had no remaining content so callers still fail closed with `isError: true`.
 */
export function sanitizeRemoteGrepStderr(stderr: string): string | undefined {
  const lines = stderr.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const kept: string[] = [];
  let droppedSensitivePathError = false;
  let droppedUncertain = false;
  let inRegexErrorBlock = false;
  let inRegexFence = false;
  let inGlobErrorBlock = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (inGlobErrorBlock) {
      kept.push(line);
      if (RG_GLOB_ERROR_CLOSE_RE.test(trimmed)) inGlobErrorBlock = false;
      continue;
    }
    if (!trimmed) {
      if (kept.length > 0 && inRegexErrorBlock) kept.push(line);
      continue;
    }
    if (RG_REGEX_ERROR_START_RE.test(trimmed)) {
      inRegexErrorBlock = true;
      inRegexFence = false;
      kept.push(line);
      continue;
    }
    if (inRegexErrorBlock) {
      if (/^~+$/.test(trimmed)) {
        inRegexFence = !inRegexFence;
        kept.push(line);
        continue;
      }
      if (inRegexFence) {
        if (RG_PREFIX_RE.test(line)) {
          inRegexFence = false;
          inRegexErrorBlock = false;
        } else {
          kept.push(line);
          continue;
        }
      } else if (/^\s/.test(line) || /^\d+:/.test(trimmed) || /^\^+$/.test(trimmed) || /^error:/i.test(trimmed)) {
        kept.push(line);
        continue;
      } else {
        inRegexErrorBlock = false;
      }
    }
    if (isCallerDiagnosticLine(trimmed)) {
      kept.push(line);
      continue;
    }
    if (RG_GLOB_ERROR_START_RE.test(trimmed) && !RG_GLOB_ERROR_OS_ERROR_RE.test(trimmed)) {
      inGlobErrorBlock = true;
      kept.push(line);
      continue;
    }
    if (isConfirmedSensitivePathError(trimmed)) {
      droppedSensitivePathError = true;
      continue;
    }
    if (lineMightReferenceSensitivePath(trimmed)) {
      droppedUncertain = true;
      continue;
    }
    kept.push(line);
  }

  while (kept.length > 0 && !kept.at(-1)!.trim()) kept.pop();
  const result = kept.join('\n').trim();
  if (!result) {
    return droppedSensitivePathError && !droppedUncertain ? undefined : '';
  }
  return result;
}

function formatRemotePathError(
  machineId: string,
  targetLabel: string,
  error: { code: string; message?: string },
): string {
  const detail = error.message ? ` — ${neutralizeIdentityPrefixes(error.message)}` : '';
  if (error.code === 'unknown') {
    return `连接远程机器 "${machineId}" 失败，无法访问远端路径 "${targetLabel}"（错误：${error.code}${detail}）。`;
  }
  return `无法访问远端路径 "${targetLabel}"（机器 "${machineId}"，错误：${error.code}${detail}）。`;
}

function isExternalWrappedTool(toolName: RemoteFileToolName): toolName is 'remote_read' | 'remote_grep' | 'remote_glob' {
  return toolName === 'remote_read' || toolName === 'remote_grep' || toolName === 'remote_glob';
}

function takeHeadBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const cut = buf.subarray(0, maxBytes).toString('utf8');
  return cut.endsWith('\uFFFD') ? cut.slice(0, -1) : cut;
}

function truncateTextByBytes(text: string, maxBytes: number): {
  text: string;
  truncated: boolean;
  totalBytes: number;
  keptBytes: number;
  omittedBytes: number;
} {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) {
    return { text, truncated: false, totalBytes, keptBytes: totalBytes, omittedBytes: 0 };
  }
  const clipped = takeHeadBytes(text, Math.max(0, maxBytes));
  const keptBytes = Buffer.byteLength(clipped, 'utf8');
  return {
    text: clipped,
    truncated: true,
    totalBytes,
    keptBytes,
    omittedBytes: Math.max(0, totalBytes - keptBytes),
  };
}

/**
 * Resolves the real POSIX path on the remote machine via `env.canonicalPath`.
 * Missing leaf targets walk up to the nearest existing ancestor; dangling symlinks or
 * any error other than `not_found` fail closed.
 */
export async function verifyRemoteCanonicalTarget(
  env: ExecutionEnv,
  machineId: string,
  scopeRoot: string,
  target: string,
  ctx: Context,
): Promise<{ ok: true; canonicalRoot: string; canonicalTarget: string } | { ok: false; reason: string }> {
  const rootRes = await env.canonicalPath(scopeRoot, ctx);
  if (!rootRes.ok) {
    return {
      ok: false,
      reason: formatRemotePathError(machineId, scopeRoot, rootRes.error),
    };
  }
  const canonicalRoot = rootRes.value;
  if (!canonicalRoot.startsWith('/')) {
    return {
      ok: false,
      reason: `已拒绝：远程工作目录 "${scopeRoot}" 解析出的真实路径 "${neutralizeIdentityPrefixes(canonicalRoot)}" 不是 POSIX 绝对路径。`,
    };
  }

  let current = target;
  const tails: string[] = [];
  let canonicalTarget: string | undefined;

  for (let depth = 0; depth < MAX_CANONICAL_DEPTH; depth += 1) {
    const res = await env.canonicalPath(current, ctx);
    if (res.ok) {
      canonicalTarget = tails.length > 0 ? path.posix.join(res.value, ...tails) : res.value;
      break;
    }
    if (res.error.code !== 'not_found') {
      return {
        ok: false,
        reason: formatRemotePathError(machineId, current, res.error),
      };
    }

    // `realpath` answers `not_found` for dangling symlinks too; inspect with lstat so writes
    // cannot follow a dangling link outside the workspace or into a sensitive file.
    const info = await env.fileInfo(current, ctx);
    if (info.ok) {
      if (info.value.kind === 'symlink') {
        return {
          ok: false,
          reason: `已拒绝：远端路径 "${current}" 是悬空软链，无法确认真实位置（机器 "${machineId}"）。`,
        };
      }
      return {
        ok: false,
        reason: `已拒绝：远端路径 "${current}" 状态变化无法确认真实位置（机器 "${machineId}"）。`,
      };
    }
    if (info.error.code !== 'not_found') {
      return {
        ok: false,
        reason: formatRemotePathError(machineId, current, info.error),
      };
    }

    if (current === '/') {
      return {
        ok: false,
        reason: `已拒绝：远端路径 "${target}" 找不到已存在的上级目录（机器 "${machineId}"）。`,
      };
    }
    tails.unshift(path.posix.basename(current));
    const parent = path.posix.dirname(current);
    if (parent === current) {
      return {
        ok: false,
        reason: `已拒绝：无法向上解析远端路径 "${target}"（机器 "${machineId}"）。`,
      };
    }
    current = parent;
  }

  if (!canonicalTarget || !canonicalTarget.startsWith('/')) {
    return {
      ok: false,
      reason: `已拒绝：远端路径 "${target}" 解析超出层级上限或不是 POSIX 绝对路径（机器 "${machineId}"）。`,
    };
  }
  if (!isPosixPathInside(canonicalRoot, canonicalTarget)) {
    return {
      ok: false,
      reason: `已拒绝：远端真实路径越界（可能经软链跳出工作目录）。机器 "${machineId}" 仅允许 "${canonicalRoot}" 之内。`,
    };
  }
  const sensitive = matchSensitivePath(canonicalTarget);
  if (sensitive) {
    return {
      ok: false,
      reason: `策略禁止访问远程敏感路径（${sensitive.label}，解析后命中）：[ssh:${machineId}] ${canonicalTarget}`,
    };
  }
  return { ok: true, canonicalRoot, canonicalTarget };
}

function collectBlocks(raw: ToolExecutionResult): LlmBlock[] {
  const blocks: LlmBlock[] = [];
  if (Array.isArray(raw.output)) {
    for (const part of raw.output) {
      if (part.type === 'text' && typeof part.text === 'string') {
        blocks.push({ type: 'text', text: part.text });
      } else if (part.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string') {
        blocks.push({ type: 'image', data: part.data, mimeType: part.mimeType });
      }
    }
  }
  return blocks;
}

function appendDiagnostics(
  blocks: LlmBlock[],
  raw: ToolExecutionResult,
  extraDiagnostics: ReadonlyArray<{ message?: unknown }> = [],
): LlmBlock[] {
  const diagLines: string[] = [];
  const allDiags = [
    ...extraDiagnostics,
    ...(Array.isArray(raw.diagnostics) ? raw.diagnostics : []),
  ];
  for (const diag of allDiags) {
    if (diag && typeof diag.message === 'string' && diag.message.trim()) {
      const msg = diag.message.trim();
      if (!diagLines.includes(msg)) diagLines.push(msg);
    }
  }
  if (diagLines.length === 0) return blocks;
  return [...blocks, { type: 'text', text: diagLines.join('\n') }];
}

function wrapAndBoundResult(input: {
  toolName: RemoteFileToolName;
  machineId: string;
  canonicalTarget: string;
  raw: ToolExecutionResult;
  extraDiagnostics?: ReadonlyArray<{ message?: unknown }>;
  maxOutputBytes?: number;
  errorAlreadyFormatted?: boolean;
}): ToolExecutionResult {
  const {
    toolName,
    machineId,
    canonicalTarget,
    raw,
    extraDiagnostics = [],
    maxOutputBytes,
    errorAlreadyFormatted = false,
  } = input;
  const baseBlocks = collectBlocks(raw);
  const withDiags = appendDiagnostics(baseBlocks, raw, extraDiagnostics);
  const effectiveBlocks: LlmBlock[] = withDiags.length > 0 ? withDiags : [{ type: 'text', text: '' }];

  if (raw.isError) {
    if (errorAlreadyFormatted) {
      return { output: effectiveBlocks, isError: true, ...(raw.details !== undefined ? { details: raw.details } : {}) };
    }
    const safeBlocks: LlmBlock[] = effectiveBlocks.map((b) =>
      b.type === 'text' ? { type: 'text', text: neutralizeIdentityPrefixes(b.text) } : b,
    );
    if (maxOutputBytes === undefined) {
      return { output: safeBlocks, isError: true, ...(raw.details !== undefined ? { details: raw.details } : {}) };
    }
    const textJoined = safeBlocks
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    const clipped = truncateTextByBytes(textJoined, maxOutputBytes);
    const outText = clipped.truncated
      ? `${clipped.text}\n\n[远端错误输出已截断：共 ${clipped.totalBytes} 字节，保留 ${clipped.keptBytes} 字节，省略 ${clipped.omittedBytes} 字节]`
      : clipped.text;
    return { output: [{ type: 'text', text: outText }], isError: true };
  }

  if (!isExternalWrappedTool(toolName)) {
    const safeBlocks: LlmBlock[] = effectiveBlocks.map((b) =>
      b.type === 'text' ? { type: 'text', text: neutralizeIdentityPrefixes(b.text) } : b,
    );
    if (maxOutputBytes === undefined) {
      return { output: safeBlocks, ...(raw.details !== undefined ? { details: raw.details } : {}) };
    }
    let remaining = maxOutputBytes;
    const bounded: LlmBlock[] = [];
    let truncatedNote = '';
    for (const block of safeBlocks) {
      if (block.type !== 'text') {
        bounded.push(block);
        continue;
      }
      const res = truncateTextByBytes(block.text, remaining);
      remaining = Math.max(0, remaining - res.keptBytes);
      bounded.push({ type: 'text', text: res.text });
      if (res.truncated) {
        truncatedNote = `[远端输出已截断：共 ${res.totalBytes} 字节，正文只保留 ${res.keptBytes} 字节，省略 ${res.omittedBytes} 字节]`;
        break;
      }
    }
    if (truncatedNote) bounded.push({ type: 'text', text: truncatedNote });
    return { output: bounded, ...(raw.details !== undefined ? { details: raw.details } : {}) };
  }

  const wrapOpts = {
    source: toolName as ExternalSource,
    attrs: { machine: machineId, path: canonicalTarget },
  };
  const hasNonText = effectiveBlocks.some((b) => b.type !== 'text');
  if (hasNonText) {
    // Keep non-text image blocks alongside wrapped text blocks; emit an explicit notice first.
    const wrapped = wrapLlmBlocks(baseBlocks, wrapOpts);
    const diagBlocks = appendDiagnostics([], raw, extraDiagnostics);
    return {
      output: [...wrapped, ...diagBlocks],
      ...(raw.details !== undefined ? { details: raw.details } : {}),
    };
  }

  const bodyText = baseBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  const diagLines = appendDiagnostics([], raw, extraDiagnostics).map((b) => (b.type === 'text' ? b.text : '')).filter(Boolean);
  const truncation =
    maxOutputBytes !== undefined
      ? truncateTextByBytes(bodyText, maxOutputBytes)
      : { text: bodyText, truncated: false, totalBytes: 0, keptBytes: 0, omittedBytes: 0 };
  const wrappedBody = wrapExternal(truncation.text, wrapOpts);
  const outsideNotes = [
    ...diagLines,
    ...(truncation.truncated
      ? [`[远端输出已截断：共 ${truncation.totalBytes} 字节，正文只保留 ${truncation.keptBytes} 字节，省略 ${truncation.omittedBytes} 字节]`]
      : []),
  ];
  const finalText = outsideNotes.length > 0 ? `${wrappedBody}\n\n${outsideNotes.join('\n')}` : wrappedBody;
  return {
    output: [{ type: 'text', text: finalText }],
    ...(raw.details !== undefined ? { details: raw.details } : {}),
  };
}

export interface ExecuteRemoteFileToolOptions {
  services: PluginServices;
  toolName: RemoteFileToolName;
  args: Record<string, unknown>;
  ctx?: Context;
  maxOutputBytes?: number;
}

export async function executeRemoteFileTool(
  options: ExecuteRemoteFileToolOptions,
): Promise<ToolExecutionResult> {
  const { services, toolName, args, ctx = BACKGROUND_CONTEXT, maxOutputBytes } = options;
  const checked = precheckRemoteFileCall(toolName, args);
  if (!checked.ok) {
    return { output: [{ type: 'text', text: checked.reason }], isError: true };
  }

  let remoteEnv: ExecutionEnv;
  try {
    remoteEnv = services.environmentsPool.getRemoteExecutionEnv(checked.envConfig);
  } catch (error) {
    return {
      output: [
        {
          type: 'text',
          text: `无法连接到远程机器 "${checked.envConfig.id}"：${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }

  const canonical = await verifyRemoteCanonicalTarget(
    remoteEnv,
    checked.envConfig.id,
    checked.scopeRoot,
    checked.target,
    ctx,
  );
  if (!canonical.ok) {
    return { output: [{ type: 'text', text: canonical.reason }], isError: true };
  }

  const { machine: _machine, path: _rawPath, ...restArgs } = args;
  const localArgs: Record<string, unknown> = {
    ...restArgs,
    path: canonical.canonicalTarget,
  };

  const collectedDiagnostics: Array<{ message?: unknown }> = [];
  const api = {
    env: remoteEnv,
    agent: async () => ({ model: undefined }),
    models: undefined,
    output: () => {},
    retainedOutput: () => ({ text: '', truncated: false }),
    diagnostic: (diag: unknown) => {
      if (diag && typeof diag === 'object') {
        collectedDiagnostics.push(diag as { message?: unknown });
      }
    },
  };

  let errorAlreadyFormatted = false;
  const runUnderlying = async (): Promise<ToolExecutionResult> => {
    switch (toolName) {
      case 'remote_read':
        return (await codingTools.readTool.execute(localArgs as never, api as never, ctx as never)) as ToolExecutionResult;
      case 'remote_write':
        return (await codingTools.writeTool.execute(localArgs as never, api as never, ctx as never)) as ToolExecutionResult;
      case 'remote_edit':
        return (await executeEditWithOptions(localArgs as never, api as never, ctx as never, {
          formatMismatchError: (baseMessage, match) => {
            errorAlreadyFormatted = true;
            const safeBase = neutralizeIdentityPrefixes(baseMessage);
            const wrappedSnippet = wrapExternal(match.snippet, {
              source: 'remote_edit',
              attrs: { machine: checked.envConfig.id, path: canonical.canonicalTarget },
            });
            return `${safeBase}\n\n最接近的位置（第 ${match.startLine}–${match.endLine} 行，请核对缩进与上下文后重试）：\n${wrappedSnippet}`;
          },
        })) as ToolExecutionResult;
      case 'remote_grep':
        return (await executeGrepWithOptions(localArgs, api, ctx, {
          secretsGuard: createRemoteSensitiveGuard(),
          extraRgSkipGlobs: REMOTE_SENSITIVE_RG_SKIP_GLOBS,
          formatRgError: (stderr, exitCode) => {
            const sanitized = sanitizeRemoteGrepStderr(stderr);
            if (sanitized === undefined) return undefined;
            if (!sanitized) return `Error: rg exited with code ${exitCode}`;
            errorAlreadyFormatted = true;
            const clipped =
              maxOutputBytes !== undefined
                ? truncateTextByBytes(sanitized, maxOutputBytes)
                : { text: sanitized, truncated: false, totalBytes: 0, keptBytes: 0, omittedBytes: 0 };
            const wrapped = wrapExternal(clipped.text, {
              source: 'remote_grep',
              attrs: { machine: checked.envConfig.id, path: canonical.canonicalTarget },
            });
            const note = clipped.truncated
              ? `\n\n[远端错误输出已截断：共 ${clipped.totalBytes} 字节，保留 ${clipped.keptBytes} 字节，省略 ${clipped.omittedBytes} 字节]`
              : '';
            return `Error:\n${wrapped}${note}`;
          },
        })) as ToolExecutionResult;
      case 'remote_glob':
        return (await executeGlobWithOptions(localArgs, api, ctx, {
          secretsGuard: createRemoteSensitiveGuard(),
          extraRgSkipGlobs: REMOTE_SENSITIVE_RG_SKIP_GLOBS,
        })) as ToolExecutionResult;
    }
  };

  try {
    const raw = await runUnderlying();
    return wrapAndBoundResult({
      toolName,
      machineId: checked.envConfig.id,
      canonicalTarget: canonical.canonicalTarget,
      raw,
      extraDiagnostics: collectedDiagnostics,
      maxOutputBytes,
      errorAlreadyFormatted,
    });
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const msg = errorAlreadyFormatted ? rawMsg : neutralizeIdentityPrefixes(rawMsg);
    return {
      output: [{ type: 'text', text: msg }],
      isError: true,
    };
  }
}

export function createRemoteFileTools(services: PluginServices) {
  const remoteRead = defineTool({
    name: 'remote_read',
    description: renderPrompt('tools/remote_read'),
    deferred: true,
    parameters: obj(
      {
        machine: str({ description: '目标远程机器 ID（如 dev-vps）' }),
        path: str({ description: '远端文件路径，相对该机器 cwd 或 cwd 内的绝对路径（不支持 ~ / file://）。' }),
        offset: opt(num({ description: '从第几行开始读，从 1 数。' })),
        limit: opt(num({ description: '最多读几行；省略读到 2000 行或 50KB 为止。' })),
      },
      { open: true },
    ),
    execute: async (rawArgs, _api, ctx) =>
      executeRemoteFileTool({
        services,
        toolName: 'remote_read',
        args: rawArgs as Record<string, unknown>,
        ctx,
      }),
  });

  const remoteEdit = defineTool({
    name: 'remote_edit',
    description: renderPrompt('tools/remote_edit'),
    deferred: true,
    parameters: obj(
      {
        machine: str({ description: '目标远程机器 ID（如 dev-vps）' }),
        path: str({ description: '远端文件路径，相对该机器 cwd 或 cwd 内的绝对路径（不支持 ~ / file://）。' }),
        edits: arr(
          obj(
            {
              oldText: str({ description: '要被替换掉的原文，必须在原文件里唯一。' }),
              newText: str({ description: '替换成的新文本。' }),
            },
            { open: true },
          ),
          { description: '一处或多处替换，都对着原文件匹配，不要交叠或嵌套；相邻的改动合并成一次。' },
        ),
      },
      { open: true },
    ),
    execute: async (rawArgs, _api, ctx) =>
      executeRemoteFileTool({
        services,
        toolName: 'remote_edit',
        args: rawArgs as Record<string, unknown>,
        ctx,
      }),
  });

  const remoteWrite = defineTool({
    name: 'remote_write',
    description: renderPrompt('tools/remote_write'),
    deferred: true,
    parameters: obj(
      {
        machine: str({ description: '目标远程机器 ID（如 dev-vps）' }),
        path: str({ description: '远端文件路径，相对该机器 cwd 或 cwd 内的绝对路径（不支持 ~ / file://）。' }),
        content: str({ description: '要写入的完整文件内容。' }),
      },
      { open: true },
    ),
    execute: async (rawArgs, _api, ctx) =>
      executeRemoteFileTool({
        services,
        toolName: 'remote_write',
        args: rawArgs as Record<string, unknown>,
        ctx,
      }),
  });

  const remoteGrep = defineTool({
    name: 'remote_grep',
    description: renderPrompt('tools/remote_grep'),
    deferred: true,
    parameters: obj({
      machine: str({ description: '目标远程机器 ID（如 dev-vps）' }),
      pattern: str({ description: '要搜索的正则表达式或纯文本。' }),
      path: opt(str({ description: '要搜索的远端目录或文件路径，默认该机器 cwd。' })),
      glob: opt(str({ description: '按通配模式过滤文件，如 "*.ts" 或 "src/**/*.spec.ts"。' })),
      ignoreCase: opt(bool({ description: '是否忽略大小写，默认 false。' })),
      literal: opt(bool({ description: '是否将 pattern 视为纯文本字面量，默认 false。' })),
      context: opt(num({ description: '每个命中行前后额外显示的上下文行数，默认 0（上限 20）。' })),
      limit: opt(num({ description: '最多返回的命中条数，默认 100（上限 500）。' })),
    }),
    execute: async (rawArgs, _api, ctx) =>
      executeRemoteFileTool({
        services,
        toolName: 'remote_grep',
        args: rawArgs as Record<string, unknown>,
        ctx,
      }),
  });

  const remoteGlob = defineTool({
    name: 'remote_glob',
    description: renderPrompt('tools/remote_glob'),
    deferred: true,
    parameters: obj({
      machine: str({ description: '目标远程机器 ID（如 dev-vps）' }),
      pattern: str({ description: '文件名或路径通配模式，如 "*.ts"、"src/**/*.test.ts"、"*.{json,yaml}"。' }),
      path: opt(str({ description: '要搜索的远端目录路径，默认该机器 cwd。' })),
      limit: opt(num({ description: '最多返回的结果条数，默认 200（上限 2000）。' })),
    }),
    execute: async (rawArgs, _api, ctx) =>
      executeRemoteFileTool({
        services,
        toolName: 'remote_glob',
        args: rawArgs as Record<string, unknown>,
        ctx,
      }),
  });

  return {
    remoteRead,
    remoteEdit,
    remoteWrite,
    remoteGrep,
    remoteGlob,
  };
}
