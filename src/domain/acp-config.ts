import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import { FileStampCache } from './file-cache.js';
import type {
  AcpAgentConfig,
  AcpAgentInput,
  AcpConfigFile,
  AcpPermissionMode,
} from '../contracts/acp.js';
import type { UserSlashCommand } from '../contracts/thread.js';
import { createLogger } from '../log.js';

const log = createLogger('acp-config');

export const ACP_DEFAULT_TIMEOUT_SEC = 600;
export const ACP_MIN_TIMEOUT_SEC = 10;
export const ACP_MAX_TIMEOUT_SEC = 3600;
/** Hard wall-clock safety ceiling for a single continuously-active prompt turn (4 hours). */
export const ACP_MAX_TURN_WALL_CLOCK_SEC = 4 * 3600;
/** Default hard wall-clock ceiling for a single `acp_run` tool call (1 hour), decoupled from idle timeout. */
export const ACP_RUN_DEFAULT_WALL_CLOCK_SEC = 3600;

export const ACP_AUTH_REQUIRED_MESSAGE =
  '该 ACP 智能体尚未完成授权，请前往「设置 → ACP 智能体」完成账号登录后重试。';

const VALID_ACP_AGENT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const VALID_PERMISSION_MODES: ReadonlySet<AcpPermissionMode> = new Set([
  'follow_policy',
  'ask',
  'auto_allow',
  'read_only',
  'deny_all',
  'workspace_edits',
]);

/** Env keys that must not be overridden by agent/terminal auth descriptors per ACP security guidelines. */
const BLOCKED_TERMINAL_AUTH_ENV_KEYS = new Set([
  'PATH',
  'NODE_OPTIONS',
  'PYTHONPATH',
  'BASH_ENV',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
]);

export class AcpConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcpConfigValidationError';
  }
}

export function isValidAcpAgentId(id: string): boolean {
  return VALID_ACP_AGENT_ID_RE.test(id);
}

export interface BoundAcpBotRef {
  id: string;
  name: string;
}

/** Finds bots whose direct `acpAgentId` binding points at `agentId`. */
export function findBotsBoundToAcpAgent(
  bots: readonly { id: string; name: string; acpAgentId?: string | null }[],
  agentId: string,
): BoundAcpBotRef[] {
  return bots
    .filter((bot) => bot.acpAgentId?.trim() === agentId)
    .map((bot) => ({ id: bot.id, name: bot.name }));
}

/** Formats the refusal message shared by HTTP routes and kernel plugin calls when removing a bound ACP agent. */
export function formatBoundAcpBotsError(agentId: string, boundBots: readonly BoundAcpBotRef[]): string {
  return `ACP 智能体 "${agentId}" 仍被 ${boundBots.length} 个智能体直连使用：${boundBots
    .map((bot) => bot.name)
    .join('、')}。请先在对应智能体的设置里解除绑定，再删除。`;
}

/** Resolves path to `acp.json`, respecting `PI_ACP_CONFIG_PATH` override. */
export function resolveAcpConfigPath(): string {
  if (process.env.PI_ACP_CONFIG_PATH?.trim()) {
    return path.resolve(process.env.PI_ACP_CONFIG_PATH.trim());
  }
  return PATHS.acp;
}

/**
 * Parsed `acp.json` per path, keyed by the file's own stamp (`file-cache.ts`): the ACP list is read on every
 * roster render, spawn and route check, and only changes when someone saves it. `saveAcpConfig` invalidates the
 * path it wrote, so a save is visible to the next read; a hand edit is caught by the stamp.
 *
 * The cached object is never handed out directly — `loadAcpConfig` returns a copy, so callers keep getting a fresh
 * graph per call, exactly like the `JSON.parse` this replaces (several of them spread it and swap `acpAgents`).
 */
const acpConfigCache = new FileStampCache<AcpConfigFile>((file) => parseAcpConfig(file));

/** Reads and parses `acp.json`. Missing / empty / corrupt all mean `{ acpAgents: {} }`. */
function parseAcpConfig(filePath: string): AcpConfigFile {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return { acpAgents: {} };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { acpAgents: {} };
    }
    const rawAgents = (parsed as { acpAgents?: unknown }).acpAgents;
    if (!rawAgents || typeof rawAgents !== 'object' || Array.isArray(rawAgents)) {
      return { ...(parsed as Record<string, unknown>), acpAgents: {} };
    }
    for (const [id, agent] of Object.entries(rawAgents as Record<string, unknown>)) {
      if (!agent || typeof agent !== 'object' || Array.isArray(agent)) continue;
      const rec = agent as Record<string, unknown>;
      if (rec.permissionMode !== undefined && !VALID_PERMISSION_MODES.has(rec.permissionMode as AcpPermissionMode)) {
        log.warn(
          `invalid permissionMode ${JSON.stringify(rec.permissionMode)} for acp agent "${id}" in ${filePath}; falling back to follow_policy`,
        );
        rec.permissionMode = 'follow_policy';
      }
    }
    return parsed as AcpConfigFile;
  } catch (error) {
    log.warn(`reading acp.json from ${filePath} failed:`, error);
    return { acpAgents: {} };
  }
}

/**
 * Reads and parses `acp.json`.
 * If the file does not exist or is empty/corrupt, safely returns `{ acpAgents: {} }`.
 */
export function loadAcpConfig(customPath?: string): AcpConfigFile {
  const filePath = customPath || resolveAcpConfigPath();
  const parsed = acpConfigCache.get(filePath);
  return parsed ? structuredClone(parsed) : { acpAgents: {} };
}

/** Atomically writes `acp.json` using a temp file with `0o600` permissions. */
export function saveAcpConfig(config: AcpConfigFile, customPath?: string): void {
  const filePath = customPath || resolveAcpConfigPath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const content = `${JSON.stringify(config, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
  // Explicit, not just "the stamp moved": two saves inside the same millisecond must be visible to the next read.
  acpConfigCache.invalidate(filePath);
}

function assertNoControlChars(value: string, fieldLabel: string): void {
  if (/[\0\r\n]/.test(value)) {
    throw new AcpConfigValidationError(`${fieldLabel}不能包含空字节或换行符`);
  }
}

export function normalizeAcpAgentInput(
  input: AcpAgentInput,
  existing?: AcpAgentConfig,
): AcpAgentConfig {
  const command = typeof input.command === 'string' ? input.command.trim() : '';
  if (!command) {
    throw new AcpConfigValidationError('命令 (command) 不能为空');
  }
  assertNoControlChars(command, '命令');

  let args: string[] | undefined;
  if (input.args !== undefined) {
    if (!Array.isArray(input.args)) {
      throw new AcpConfigValidationError('参数列表 (args) 必须是字符串数组');
    }
    args = input.args.map((arg) => {
      if (typeof arg !== 'string') {
        throw new AcpConfigValidationError('参数列表 (args) 中的每一项都必须是字符串');
      }
      assertNoControlChars(arg, '命令参数');
      return arg;
    });
  } else if (existing?.args) {
    args = [...existing.args];
  }

  let permissionMode: AcpPermissionMode = existing?.permissionMode ?? 'follow_policy';
  if (input.permissionMode !== undefined) {
    if (!VALID_PERMISSION_MODES.has(input.permissionMode)) {
      throw new AcpConfigValidationError(
        '权限策略必须是 follow_policy、ask、auto_allow、read_only、deny_all 或 workspace_edits',
      );
    }
    permissionMode = input.permissionMode;
  }

  let timeoutSec = existing?.timeoutSec ?? ACP_DEFAULT_TIMEOUT_SEC;
  if (input.timeoutSec !== undefined) {
    if (!Number.isFinite(input.timeoutSec)) {
      throw new AcpConfigValidationError('超时时间必须是有效数字');
    }
    timeoutSec = Math.min(
      ACP_MAX_TIMEOUT_SEC,
      Math.max(ACP_MIN_TIMEOUT_SEC, Math.floor(input.timeoutSec)),
    );
  }

  const mergedEnv: Record<string, string> = { ...existing?.env };
  if (Array.isArray(input.unsetEnvKeys)) {
    for (const rawKey of input.unsetEnvKeys) {
      if (typeof rawKey !== 'string') continue;
      const key = rawKey.trim();
      if (key) delete mergedEnv[key];
    }
  }
  if (input.env !== undefined) {
    if (!input.env || typeof input.env !== 'object' || Array.isArray(input.env)) {
      throw new AcpConfigValidationError('环境变量 (env) 必须是键值对象');
    }
    for (const [rawKey, rawVal] of Object.entries(input.env)) {
      const key = rawKey.trim();
      if (!key) continue;
      assertNoControlChars(key, '环境变量名');
      if (typeof rawVal !== 'string') {
        throw new AcpConfigValidationError(`环境变量 ${key} 的值必须是字符串`);
      }
      if (rawVal.includes('\0')) {
        throw new AcpConfigValidationError(`环境变量 ${key} 的值不能包含空字节`);
      }
      mergedEnv[key] = rawVal;
    }
  }

  const name = input.name !== undefined ? input.name.trim() : existing?.name;
  const description =
    input.description !== undefined ? input.description.trim() : existing?.description;
  const cwd = input.cwd !== undefined ? input.cwd.trim() : existing?.cwd;
  if (cwd) assertNoControlChars(cwd, '默认工作目录');
  const defaultModel =
    input.defaultModel !== undefined ? input.defaultModel.trim() : existing?.defaultModel;
  const defaultThinkingLevel =
    input.defaultThinkingLevel !== undefined
      ? input.defaultThinkingLevel.trim()
      : existing?.defaultThinkingLevel;

  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing?.enabled ?? true;

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    command,
    ...(args && args.length > 0 ? { args } : {}),
    ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
    ...(cwd ? { cwd } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
    permissionMode,
    timeoutSec,
    enabled,
  };
}

/**
 * Strips loader/proxy/lookup environment overrides from agent-advertised terminal auth `env`
 * per the ACP terminal authentication safety guidelines.
 */
export function filterSafeTerminalAuthEnv(
  env: Record<string, string> | undefined,
): Record<string, string> {
  if (!env) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (
      BLOCKED_TERMINAL_AUTH_ENV_KEYS.has(upper) ||
      upper.startsWith('LD_') ||
      upper.startsWith('DYLD_')
    ) {
      continue;
    }
    if (typeof value === 'string' && !value.includes('\0')) {
      out[key] = value;
    }
  }
  return out;
}

const ACP_SLASH_RE =
  /^(\/acp:([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})|\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63}))\s+([\s\S]+)$/;

/**
 * 将聊天输入开头的 `/<agentId> ...` 或 `/acp:<agentId> ...` 展开为清晰的外部 ACP 委派指令，
 * 并附带结构化 `slashCommand` 元信息；仅在命中已启用的 ACP 智能体时展开，其余保持原文不变。
 */
export function expandAcpSlashCommandWithMeta(
  text: string,
  customPath?: string,
): { expanded: string; slashCommand?: UserSlashCommand } {
  const trimmed = text.trim();
  const match = ACP_SLASH_RE.exec(trimmed);
  if (!match) return { expanded: text };
  const rawToken = match[1]!;
  const agentId = (match[2] ?? match[3] ?? '').trim();
  const body = (match[4] ?? '').trim();
  if (!agentId || !body) return { expanded: text };
  const cfg = loadAcpConfig(customPath).acpAgents?.[agentId];
  if (!cfg || cfg.enabled === false) return { expanded: text };
  const displayName = cfg.name?.trim() || agentId;
  const expanded =
    `用户通过快捷指令要求将以下任务委派给外部 ACP 智能体 "${agentId}"（${displayName}）执行。` +
    `请先通过 tool_search 获取并调用 acp_run（参数 agent="${agentId}"），将任务完整委派给它执行，然后整理返回结果：\n\n` +
    body;
  return {
    expanded,
    slashCommand: {
      kind: 'acp',
      name: agentId,
      ...(displayName !== agentId ? { label: displayName } : {}),
      raw: rawToken,
    },
  };
}

/**
 * 将聊天输入开头的 `/<agentId> ...` 或 `/acp:<agentId> ...` 展开为清晰的外部 ACP 委派指令；
 * 仅在命中已启用的 ACP 智能体时展开，其余保持原文不变（含 `/skill:...` 与普通文本）。
 */
export function expandAcpSlashCommand(text: string, customPath?: string): string {
  return expandAcpSlashCommandWithMeta(text, customPath).expanded;
}
