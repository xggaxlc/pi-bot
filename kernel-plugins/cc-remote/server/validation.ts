import path from 'node:path';
import type { CcRemoteConfigInput, ProgramSource, SshCommandAction } from '../shared/types.js';

const HOST_MAX_LENGTH = 255;
// Mirrors paseo-plugin/shared/settings.ts: ssh treats a leading "-" as an option.
// Also reject all whitespace and ASCII control chars so arguments cannot be split or injected.
// eslint-disable-next-line no-control-regex
const SAFE_SSH_HOST_RE = /^[^-\s\x00-\x1f\x7f][^\s\x00-\x1f\x7f]{0,254}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_NEWLINE_RE = /[\0\r\n]/;

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export function validateSshHost(raw: unknown): ValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'SSH 主机必须是字符串' };
  }
  if (!raw) {
    return { ok: false, error: 'SSH 主机不能为空' };
  }
  if (raw.length > HOST_MAX_LENGTH) {
    return { ok: false, error: `SSH 主机长度不能超过 ${HOST_MAX_LENGTH} 个字符` };
  }
  if (raw.startsWith('-')) {
    return { ok: false, error: 'SSH 主机不能以 "-" 开头（会被 ssh 解析为选项）' };
  }
  if (/\s/.test(raw) || CONTROL_NEWLINE_RE.test(raw)) {
    return { ok: false, error: 'SSH 主机不能包含空白字符、换行或空字节' };
  }
  if (!SAFE_SSH_HOST_RE.test(raw)) {
    return { ok: false, error: 'SSH 主机格式无效，请填写如 devbox 或 user@host' };
  }
  return { ok: true, value: raw };
}

export function validateSshCommand(raw: unknown): ValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'SSH 命令必须是字符串' };
  }
  if (CONTROL_NEWLINE_RE.test(raw)) {
    return { ok: false, error: 'SSH 命令不能包含换行或空字节' };
  }
  return { ok: true, value: raw.trim() };
}

export function validateCustomCommand(raw: unknown): ValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, error: '自定义程序路径必须是字符串' };
  }
  if (CONTROL_NEWLINE_RE.test(raw)) {
    return { ok: false, error: '自定义程序路径不能包含换行或空字节' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: '自定义程序路径不能为空' };
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, error: '自定义程序路径必须是绝对路径' };
  }
  return { ok: true, value: trimmed };
}

export interface NormalizedConfigRequest {
  host: string;
  source: ProgramSource;
  customCommand?: string;
  sshCommandAction: SshCommandAction;
  sshCommand?: string;
}

export function normalizeConfigRequest(raw: unknown): ValidationResult<NormalizedConfigRequest> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '请求体必须是 JSON 对象' };
  }
  const body = raw as Partial<CcRemoteConfigInput>;

  const hostRes = validateSshHost(body.host);
  if (!hostRes.ok) return hostRes;

  const source: ProgramSource = body.source === 'custom' ? 'custom' : body.source === 'managed' ? 'managed' : 'managed';
  if (body.source !== undefined && body.source !== 'managed' && body.source !== 'custom') {
    return { ok: false, error: '程序来源必须是 managed 或 custom' };
  }

  let customCommand: string | undefined;
  if (source === 'custom') {
    const cmdRes = validateCustomCommand(body.customCommand);
    if (!cmdRes.ok) return cmdRes;
    customCommand = cmdRes.value;
  }

  let sshCommandAction: SshCommandAction;
  let sshCommand: string | undefined;

  if (body.sshCommandAction !== undefined) {
    if (body.sshCommandAction !== 'keep' && body.sshCommandAction !== 'set' && body.sshCommandAction !== 'clear') {
      return { ok: false, error: 'sshCommandAction 必须是 keep、set 或 clear' };
    }
    sshCommandAction = body.sshCommandAction;
  } else if (typeof body.sshCommand === 'string') {
    sshCommandAction = body.sshCommand.trim() ? 'set' : 'clear';
  } else {
    sshCommandAction = 'keep';
  }

  if (sshCommandAction === 'set') {
    const sshRes = validateSshCommand(body.sshCommand);
    if (!sshRes.ok) return sshRes;
    if (!sshRes.value) {
      return { ok: false, error: '选择设置 SSH 命令时内容不能为空；如需移除请使用 clear' };
    }
    sshCommand = sshRes.value;
  }

  return {
    ok: true,
    value: {
      host: hostRes.value,
      source,
      ...(customCommand !== undefined ? { customCommand } : {}),
      sshCommandAction,
      ...(sshCommand !== undefined ? { sshCommand } : {}),
    },
  };
}

/** Extracts `--host` and preserves all remaining arguments verbatim. */
export function parseCcRemoteArgs(args: readonly string[]): { host: string; otherArgs: string[] } {
  let host = '';
  const otherArgs: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--cli' || arg === 'daemon' || arg === '--') {
      otherArgs.push(...args.slice(i));
      break;
    }
    if (arg === '--host') {
      const next = args[i + 1];
      if (next !== undefined) {
        host = next;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length);
      continue;
    }
    otherArgs.push(arg);
  }
  return { host, otherArgs };
}

/**
 * Updates `--host <host>` in an existing argv list without dropping any other arguments.
 * Replaces the first `--host` occurrence in-place and removes duplicate `--host` flags
 * before `--cli` / `daemon` / `--`.
 */
export function buildCcRemoteArgs(existingArgs: readonly string[], host: string): string[] {
  const out: string[] = [];
  let inserted = false;
  for (let i = 0; i < existingArgs.length; i += 1) {
    const arg = existingArgs[i]!;
    if (arg === '--cli' || arg === 'daemon' || arg === '--') {
      if (!inserted) {
        out.push('--host', host);
        inserted = true;
      }
      out.push(...existingArgs.slice(i));
      break;
    }
    if (arg === '--host') {
      if (!inserted) {
        out.push('--host', host);
        inserted = true;
      }
      if (i + 1 < existingArgs.length) i += 1;
      continue;
    }
    if (arg.startsWith('--host=')) {
      if (!inserted) {
        out.push('--host', host);
        inserted = true;
      }
      continue;
    }
    out.push(arg);
  }
  if (!inserted) {
    out.unshift('--host', host);
  }
  return out;
}
