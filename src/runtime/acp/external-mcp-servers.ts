/**
 * 把平台「设置 → MCP 服务」里配置的**外部 MCP 服务器**（`mcp.json`）原生下发给外部 ACP 智能体
 * —— 也就是 `session/new` / `session/load` 的 `mcpServers` 参数。
 *
 * 在这之前外部 MCP 只能走代理：agent 调 `platform_mcp_list` / `platform_mcp_call`，由平台进程去连。
 * 现在受 `network` 安全策略控制：
 * - `network === 'allow'`（`standard` / `open` 默认）时，能直连的直连（非 OAuth），直连不了的继续走代理；
 * - `network === 'ask'` / `'deny'`（如 `strict` 或 Bot 覆写）时，一律禁止原生下发，仅保留平台桥接走代理。
 *
 * **安全边界（务必记住）**：`network === 'allow'` 时，配置里 `${VAR}` 引用的凭据会被解析成**真值**写进会话参数，
 * 交给第三方 CLI 进程持有，且原生调用不经 `wrapLlmBlocks` 包裹和逐次审批。OAuth 类服务一律不下发：
 * OAuth 令牌由平台代持、刷新与撤销都在平台侧，交不出去，也不该交。
 *
 * 这里的失败一律是「降级」而不是「报错」：单个服务器解析失败只剔除它自己，整个读取失败退化成
 * 「只下发桥接」，且通过 `configUnreadable` 避免配置临时损坏时误驱逐热会话。
 */
import fs from 'node:fs';
import type { McpServer, McpServerStdio } from '@agentclientprotocol/sdk/unstable';
import type { McpServerConfig } from '../../contracts/mcp.js';
import { resolveMcpConfigPath } from '../../domain/mcp-config.js';
import { readMcpOAuthStatusSync } from '../../domain/mcp-oauth-store.js';
import { extractMcpReferencedVars, resolveMcpServerConfig } from '../../domain/mcp-secrets.js';
import { effectiveRules, loadSecurityPolicy } from '../../domain/security.js';
import { createLogger } from '../../log.js';
import { PIBOT_PLATFORM_MCP_SERVER_NAME } from '../acp-platform-bridge/types.js';

const log = createLogger('acp-mcp');

const MAX_LOGGED_SIGNATURES = 200;
/** stdio 配置里的 `cwd` 在 ACP 的 `McpServerStdio` 里没有对应字段（有界 FIFO 记忆，报一次就够）。 */
const warnedUnsupportedCwd = new Set<string>();
const warnedMixedConfig = new Set<string>();
/** 同一份「没接上」清单只打一次 warn：本模块每轮会话都会跑（session/new 与 session/load）。 */
const loggedDropSignatures = new Set<string>();
const loggedSecretSignatures = new Set<string>();

function addBounded(set: Set<string>, value: string, max = MAX_LOGGED_SIGNATURES): void {
  if (set.size >= max && !set.has(value)) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

/**
 * 全局开关：设 `PI_BOT_ACP_EXTERNAL_MCP=0|false|off` 可关闭外部 MCP 原生下发，仅走平台代理。
 * 注：ACP `McpServerStdio` 由外部 CLI spawn，平台无法代为剥离其继承的宿主环境变量；
 * 关闭原生下发是当前不改 `mcp.json` schema 前的最小安全退回开关。
 */
export const EXTERNAL_MCP_ENV = 'PI_BOT_ACP_EXTERNAL_MCP';
let loggedDisabledNotice = false;
let loggedNetworkBlockedNotice = false;

function isExternalMcpNativeDisabled(): boolean {
  const raw = process.env[EXTERNAL_MCP_ENV]?.trim().toLowerCase();
  return raw === '0' || raw === 'false' || raw === 'off';
}

export type ExternalMcpDropReason =
  /** 与平台桥接服务器同名，桥接那个不能被顶掉。 */
  | 'name-conflict'
  /** http 型且配置了 OAuth：令牌由平台代持，外部 CLI 复用不了。 */
  | 'oauth'
  /** http 型但 agent 没声明 `mcpCapabilities.http`。 */
  | 'http-unsupported'
  /** 条目形状不合法，或凭据变量解析不出来。 */
  | 'invalid-config';

export interface DroppedExternalMcpServer {
  name: string;
  reason: ExternalMcpDropReason;
}

const DROP_REASON_TEXT: Record<ExternalMcpDropReason, string> = {
  'name-conflict': '与平台桥接同名',
  oauth: '需要 OAuth，外部 CLI 无法复用平台令牌',
  'http-unsupported': 'agent 不支持 http',
  'invalid-config': '配置条目非法',
};

export function describeExternalMcpDropReason(reason: ExternalMcpDropReason): string {
  return DROP_REASON_TEXT[reason];
}

/** 「名字（原因）、名字（原因）」——日志与会话提示共用，保证两处说的是同一句话。 */
export function formatDroppedExternalMcpServers(dropped: readonly DroppedExternalMcpServer[]): string {
  return dropped.map((d) => `${d.name}（${DROP_REASON_TEXT[d.reason]}）`).join('、');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isPlainObject(value) && Object.values(value).every((item) => typeof item === 'string');
}

function isValidHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function containsDollar(config: McpServerConfig): boolean {
  if ('command' in config) {
    if (config.args?.some((arg) => arg.includes('$'))) return true;
    if (config.env && Object.values(config.env).some((val) => val.includes('$'))) return true;
    return typeof config.cwd === 'string' && config.cwd.includes('$');
  }
  if (config.url.includes('$')) return true;
  return Boolean(config.headers && Object.values(config.headers).some((val) => val.includes('$')));
}

/** 校验 ACP 传输相关字段形状；失败返回非法字段名列表（绝不含字段值）。 */
function invalidTransportFields(isStdio: boolean, config: Record<string, unknown>): string[] {
  const bad: string[] = [];
  if (isStdio) {
    if (config.args !== undefined && !isStringArray(config.args)) bad.push('args');
    if (config.env !== undefined && !isStringRecord(config.env)) bad.push('env');
  } else if (config.headers !== undefined && !isStringRecord(config.headers)) {
    bad.push('headers');
  }
  return bad;
}

function toEnvPairs(env: Record<string, string> | undefined): Array<{ name: string; value: string }> {
  return Object.entries(env ?? {}).map(([name, value]) => ({ name, value }));
}

function toHeaderPairs(headers: Record<string, string> | undefined): Array<{ name: string; value: string }> {
  return Object.entries(headers ?? {}).map(([name, value]) => ({ name, value }));
}

/**
 * 在 `${VAR}` 展开后判断是否存在真能用的静态 `Authorization` 头。
 * 空值或仅剩方案前缀（如 `Bearer `）不算可用静态凭据，仍需回查平台 OAuth 状态。
 */
function hasStaticAuthorizationHeader(headers: Record<string, string> | undefined): boolean {
  return Object.entries(headers ?? {}).some(([name, value]) => {
    if (name.trim().toLowerCase() !== 'authorization' || typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!trimmed) return false;
    return trimmed.replace(/^(?:bearer|basic|token|digest)\s*$/i, '').trim().length > 0;
  });
}

/**
 * 这条 http 服务器是不是靠平台侧 OAuth 才能连：要么配置里写了 `oauth`，要么平台本地已经有它的授权状态
 * （`secrets/_mcp-oauth/<name>.json`）——后者正对应「没静态 Authorization 头却靠 OAuth」那种。
 *
 * 须在 `${VAR}` 展开之后调用，并传入展开后的 `url` 与 `headers`。
 * 读取状态抛错时 fail-closed（返回 `true`），退回平台代理。
 */
function needsPlatformOAuth(
  name: string,
  config: { oauth?: unknown; url?: string; headers?: Record<string, string> },
): boolean {
  if (isPlainObject(config.oauth)) return true;
  if (hasStaticAuthorizationHeader(config.headers)) return false;
  try {
    const status = readMcpOAuthStatusSync(name, config.url);
    return status.authorized || status.hasRefreshToken;
  } catch {
    // Fail-closed：无法确认本地 OAuth 授权状态时按需平台 OAuth 处理，退回平台代理。
    return true;
  }
}

/**
 * 区分「文件不存在（正常为空）」与「JSON 损坏/读失败（不可读）」，
 * 后者置 `ok: false`，让热会话漂移检测跳过误驱逐。
 */
function readMcpConfigSafe(customPath?: string): { ok: true; mcpServers: unknown } | { ok: false } {
  const filePath = customPath || resolveMcpConfigPath();
  if (!fs.existsSync(filePath)) {
    return { ok: true, mcpServers: {} };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return { ok: true, mcpServers: {} };
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      log.warn(`mcp.json 顶层不是对象（${filePath}），本次只下发平台桥接服务器`);
      return { ok: false };
    }
    if (parsed.mcpServers !== undefined && !isPlainObject(parsed.mcpServers)) {
      log.warn(`mcp.json 的 mcpServers 不是对象（${filePath}），已忽略外部 MCP 服务器下发`);
      return { ok: false };
    }
    return { ok: true, mcpServers: parsed.mcpServers };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: true, mcpServers: {} };
    }
    log.warn(`读取 mcp.json 失败（${filePath}），本次只下发平台桥接服务器:`, error);
    return { ok: false };
  }
}

function countEnabledExternalServers(rawServers: unknown): number {
  if (!isPlainObject(rawServers)) return 0;
  let count = 0;
  for (const [name, config] of Object.entries(rawServers)) {
    if (name === PIBOT_PLATFORM_MCP_SERVER_NAME) continue;
    if (!isPlainObject(config) || config.enabled === false) continue;
    count += 1;
  }
  return count;
}

/**
 * 把一条平台 MCP 配置转成 ACP 的服务器描述。
 *
 * 平台侧有、ACP 侧没有的字段（`cwd` / `callTimeoutMs` / `protocol` / `enabled`）不下发：
 * ACP 的 stdio 描述只有 `command` + `args` + `env`，多塞字段会被严格的 agent 直接拒掉。
 */
function toAcpServer(name: string, config: McpServerConfig): McpServer {
  if ('command' in config) {
    if (nonEmptyString(config.cwd) && !warnedUnsupportedCwd.has(name)) {
      addBounded(warnedUnsupportedCwd, name);
      log.warn(
        `外部 MCP 服务 "${name}" 配置了 cwd，但 ACP 的 stdio 描述没有这个字段，已忽略（服务会在 agent 的 cwd 下启动）`,
      );
    }
    const server: McpServerStdio = {
      name,
      command: config.command,
      args: config.args ?? [],
      env: toEnvPairs(config.env),
    };
    return server;
  }
  return {
    type: 'http',
    name,
    url: config.url,
    headers: toHeaderPairs(config.headers),
  };
}

export interface ExternalMcpResolution {
  servers: McpServer[];
  dropped: DroppedExternalMcpServer[];
  /** `network` 策略非 `allow` 时为 true（外部 MCP 全部退回平台代理）。 */
  networkBlocked?: boolean;
  /** `networkBlocked` 时实际被拦住的已启用外部 MCP 数量（0 时不必写 `app.note` 刷屏）。 */
  networkBlockedCount?: number;
  /** `mcp.json` 损坏或读失败时为 true（热会话漂移检测据此避免误驱逐）。 */
  configUnreadable?: boolean;
}

/**
 * 读取 `mcp.json` 并转成 ACP 服务器清单。
 *
 * `supportsHttp` 为 false 时**只**剔除 http 型条目，stdio 型照常返回 —— 逐条过滤，不整条降级。
 * `networkAllowed` 未显式传入时读取全局 `security.yaml` 的 `network` 规则（默认 `standard` → `allow`）。
 */
export function resolveExternalMcpServers(options: {
  supportsHttp: boolean;
  /** 是否允许原生下发外部 MCP（`effectiveRules(policy, bot.security).rules.network === 'allow'`）。 */
  networkAllowed?: boolean;
  /** `mcp.json` 的自定义路径（测试 / `PI_MCP_CONFIG_PATH`）。 */
  configPath?: string;
}): ExternalMcpResolution {
  const servers: McpServer[] = [];
  const dropped: DroppedExternalMcpServer[] = [];

  if (isExternalMcpNativeDisabled()) {
    if (!loggedDisabledNotice) {
      loggedDisabledNotice = true;
      log.info(`${EXTERNAL_MCP_ENV} 已关闭外部 MCP 原生下发，本进程仅通过平台代理提供外部 MCP`);
    }
    return { servers, dropped };
  }

  const networkAllowed =
    options.networkAllowed ?? effectiveRules(loadSecurityPolicy()).rules.network === 'allow';
  const cfg = readMcpConfigSafe(options.configPath);
  if (!cfg.ok) {
    return {
      servers,
      dropped,
      configUnreadable: true,
      ...(!networkAllowed ? { networkBlocked: true, networkBlockedCount: 0 } : {}),
    };
  }
  const rawServers = cfg.mcpServers;

  if (!networkAllowed) {
    const blockedCount = countEnabledExternalServers(rawServers);
    if (blockedCount > 0 && !loggedNetworkBlockedNotice) {
      loggedNetworkBlockedNotice = true;
      log.info(
        `当前安全策略 network 非 allow，已禁止 ${blockedCount} 个外部 MCP 服务原生下发，退回平台代理`,
      );
    }
    return { servers, dropped, networkBlocked: true, networkBlockedCount: blockedCount };
  }

  if (rawServers === undefined || !isPlainObject(rawServers)) return { servers, dropped };

  // 名字排序保证多轮之间的下发顺序稳定（agent 侧的工具表顺序也就稳定）。
  const names = Object.keys(rawServers).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const config = rawServers[name];
    if (!isPlainObject(config)) {
      dropped.push({ name, reason: 'invalid-config' });
      continue;
    }
    // 用户明确关掉的服务器不参与下发，也不算「没接上」。
    if (config.enabled === false) continue;

    // 桥接服务器（stdio / http 两个变体）由 bridge 自己下发，同名的外部配置必须让位。
    if (name === PIBOT_PLATFORM_MCP_SERVER_NAME) {
      dropped.push({ name, reason: 'name-conflict' });
      continue;
    }

    if (config.command !== undefined && !nonEmptyString(config.command)) {
      log.warn(`外部 MCP 服务 "${name}" 的 command 字段非法，本轮不下发`);
      dropped.push({ name, reason: 'invalid-config' });
      continue;
    }
    const isStdio = config.command !== undefined;
    const isHttp = !isStdio && nonEmptyString(config.url);
    if (!isStdio && !isHttp) {
      dropped.push({ name, reason: 'invalid-config' });
      continue;
    }
    if (
      isStdio &&
      (config.url !== undefined || config.headers !== undefined || config.oauth !== undefined) &&
      !warnedMixedConfig.has(name)
    ) {
      addBounded(warnedMixedConfig, name);
      log.warn(
        `外部 MCP 服务 "${name}" 同时配置了 command 与 url/headers/oauth，将按 stdio 处理并忽略 http 字段`,
      );
    }

    const badFields = invalidTransportFields(isStdio, config);
    if (badFields.length > 0) {
      log.warn(`外部 MCP 服务 "${name}" 的字段类型非法（${badFields.join(', ')}），本轮不下发`);
      dropped.push({ name, reason: 'invalid-config' });
      continue;
    }

    if (isHttp && isPlainObject(config.oauth)) {
      dropped.push({ name, reason: 'oauth' });
      continue;
    }
    if (isHttp && !options.supportsHttp) {
      dropped.push({ name, reason: 'http-unsupported' });
      continue;
    }

    // 凭据变量与 `$$` 转义都必须先解析成真值：agent 拿到 `${VAR}` 或 `$$` 字面量连不上。
    let resolved: McpServerConfig = config as unknown as McpServerConfig;
    try {
      const referenced = extractMcpReferencedVars(resolved);
      if (referenced.length > 0 || containsDollar(resolved)) {
        resolved = resolveMcpServerConfig(name, resolved).config;
        if (referenced.length > 0) {
          // 绝不打凭据值：只说服务器名和解析了几条变量。
          const signature = `${name}:${referenced.length}`;
          if (!loggedSecretSignatures.has(signature)) {
            addBounded(loggedSecretSignatures, signature);
            log.info(`外部 MCP 服务 "${name}"：${referenced.length} 个凭据变量已解析`);
          }
        }
      }
    } catch (error) {
      // McpVariableError 的消息只含变量名，不含值；仍统一走不打印任何配置内容的路径。
      const reason = error instanceof Error ? error.name : 'unknown';
      log.warn(`外部 MCP 服务 "${name}" 的配置无法解析，本轮不下发（${reason}）`);
      dropped.push({ name, reason: 'invalid-config' });
      continue;
    }

    if (isHttp && 'url' in resolved) {
      if (!isValidHttpUrl(resolved.url)) {
        log.warn(`外部 MCP 服务 "${name}" 的 URL 协议非法或格式无效，本轮不下发`);
        dropped.push({ name, reason: 'invalid-config' });
        continue;
      }
      if (needsPlatformOAuth(name, resolved)) {
        dropped.push({ name, reason: 'oauth' });
        continue;
      }
    }

    servers.push(toAcpServer(name, resolved));
  }

  return { servers, dropped };
}

export interface AcpSessionMcpServers {
  /** 最终交给 `session/new` / `session/load` 的清单：外部服务器（按名字排序）+ 桥接服务器。 */
  servers: McpServer[];
  /** 仅含外部服务器（显式字段，供指纹与审计使用，避免 `.slice(0, -1)` 隐式位置依赖）。 */
  externalServers: McpServer[];
  dropped: DroppedExternalMcpServer[];
  networkBlocked?: boolean;
  networkBlockedCount?: number;
  configUnreadable?: boolean;
}

/**
 * 组装一次会话要下发的 MCP 服务器：`[...外部服务器, 桥接服务器]`。
 *
 * - 桥接仍按 agent 能力二选一（支持 http 用 http 变体，否则退 stdio 变体）——这段行为不变。
 * - 外部 http 型在 agent 不支持 http 时逐条剔除，stdio 型不受影响。
 * - 桥接不可用（bridge 起不来）时外部服务器照常下发。
 */
export function buildAcpSessionMcpServers(input: {
  supportsHttp: boolean;
  networkAllowed?: boolean;
  bridge?: { stdio: McpServer; http: McpServer };
  configPath?: string;
}): AcpSessionMcpServers {
  const {
    servers: externalServers,
    dropped,
    networkBlocked,
    networkBlockedCount,
    configUnreadable,
  } = resolveExternalMcpServers({
    supportsHttp: input.supportsHttp,
    ...(input.networkAllowed !== undefined ? { networkAllowed: input.networkAllowed } : {}),
    ...(input.configPath ? { configPath: input.configPath } : {}),
  });

  if (dropped.length > 0) {
    const signature = dropped.map((d) => `${d.name}:${d.reason}`).join(',');
    if (!loggedDropSignatures.has(signature)) {
      addBounded(loggedDropSignatures, signature);
      // 只说名字和原因：url 的 query、header 值、env 值一律不进日志。
      log.warn(
        `${dropped.length} 个外部 MCP 服务未下发给外部智能体：${formatDroppedExternalMcpServers(dropped)}`,
      );
    }
  }

  const servers = [...externalServers];
  if (input.bridge) {
    servers.push(input.supportsHttp ? input.bridge.http : input.bridge.stdio);
  }
  return {
    servers,
    externalServers,
    dropped,
    ...(networkBlocked ? { networkBlocked } : {}),
    ...(networkBlockedCount !== undefined ? { networkBlockedCount } : {}),
    ...(configUnreadable ? { configUnreadable } : {}),
  };
}
