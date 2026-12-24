/**
 * 把平台「设置 → MCP 服务」里配置的**外部 MCP 服务器**（`mcp.json`）原生下发给外部 ACP 智能体
 * —— 也就是 `session/new` / `session/load` 的 `mcpServers` 参数。
 *
 * 在这之前外部 MCP 只能走代理：agent 调 `platform_mcp_list` / `platform_mcp_call`，由平台进程去连。
 * 现在两条路并存：能直连的直连（agent 自己的 MCP 客户端连，工具直接进 agent 的工具表），
 * 直连不了的（agent 不支持 http / 需要 OAuth / 与平台桥接同名）继续走代理。
 *
 * **安全边界变更（本批要记住的事实）**：配置里 `${VAR}` 引用的凭据会被解析成**真值**写进会话参数，
 * 交给第三方 CLI 进程持有 —— 平台不再是这些凭据的唯一持有者。这也是 OAuth 类服务本批一律不下发的
 * 原因：OAuth 令牌由平台代持、刷新与撤销都在平台侧，交不出去，也不该交。
 *
 * 这里的失败一律是「降级」而不是「报错」：单个服务器解析失败只剔除它自己，整个读取失败退化成
 * 「只下发桥接」。`session/new` 因为一条坏配置整轮失败是不可接受的。
 */
import type { McpServer, McpServerStdio } from '@agentclientprotocol/sdk/unstable';
import type { McpServerConfig } from '../../contracts/mcp.js';
import { loadMcpConfig } from '../../domain/mcp-config.js';
import { readMcpOAuthStatusSync } from '../../domain/mcp-oauth-store.js';
import { extractMcpReferencedVars, resolveMcpServerConfig } from '../../domain/mcp-secrets.js';
import { createLogger } from '../../log.js';
import { PIBOT_PLATFORM_MCP_SERVER_NAME } from '../acp-platform-bridge/types.js';

const log = createLogger('acp-mcp');

/** stdio 配置里的 `cwd` 在 ACP 的 `McpServerStdio` 里没有对应字段（报一次就够，别每轮刷）。 */
const warnedUnsupportedCwd = new Set<string>();

/** 同一份「没接上」清单只打一次 warn：本模块每轮会话都会跑（session/new 与 session/load）。 */
const loggedDropSignatures = new Set<string>();
const loggedSecretSignatures = new Set<string>();
const MAX_LOGGED_SIGNATURES = 200;

/**
 * 全局开关：设 `PI_BOT_ACP_EXTERNAL_MCP=0|false|off` 可关闭外部 MCP 原生下发，仅走平台代理。
 * 注：ACP `McpServerStdio` 由外部 CLI spawn，平台无法代为剥离其继承的宿主环境变量；
 * 关闭原生下发是当前不改 `mcp.json` schema 前的最小安全退回开关。
 */
export const EXTERNAL_MCP_ENV = 'PI_BOT_ACP_EXTERNAL_MCP';
let loggedDisabledNotice = false;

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

/** 有没有一个真能用的静态 `Authorization` 头（有的话就不靠 OAuth）。 */
function hasStaticAuthorizationHeader(headers: Record<string, string> | undefined): boolean {
  return Object.entries(headers ?? {}).some(
    ([name, value]) => name.trim().toLowerCase() === 'authorization' && typeof value === 'string' && value.trim() !== '',
  );
}

/**
 * 这条 http 服务器是不是靠平台侧 OAuth 才能连：要么配置里写了 `oauth`，要么平台本地已经有它的授权状态
 * （`secrets/_mcp-oauth/<name>.json`）——后者正对应「没静态 Authorization 头却靠 OAuth」那种。
 *
 * 两者都意味着令牌在平台进程手里：外部 CLI 拿不到，也不能给。
 */
function needsPlatformOAuth(name: string, config: { oauth?: unknown; headers?: Record<string, string> }): boolean {
  if (isPlainObject(config.oauth)) return true;
  if (hasStaticAuthorizationHeader(config.headers)) return false;
  try {
    const status = readMcpOAuthStatusSync(name);
    return status.authorized || status.hasRefreshToken;
  } catch {
    // 读不了就当作不需要 OAuth：最坏情况是 agent 连不上，不会把令牌泄漏出去。
    return false;
  }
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
      warnedUnsupportedCwd.add(name);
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

/**
 * 读取 `mcp.json` 并转成 ACP 服务器清单。
 *
 * `supportsHttp` 为 false 时**只**剔除 http 型条目，stdio 型照常返回 —— 逐条过滤，不整条降级。
 * `dropped` 里带原因，供调用方打日志 / 写会话提示。
 */
export function resolveExternalMcpServers(options: {
  supportsHttp: boolean;
  /** `mcp.json` 的自定义路径（测试 / `PI_MCP_CONFIG_PATH`）。 */
  configPath?: string;
}): { servers: McpServer[]; dropped: DroppedExternalMcpServer[] } {
  const servers: McpServer[] = [];
  const dropped: DroppedExternalMcpServer[] = [];

  if (isExternalMcpNativeDisabled()) {
    if (!loggedDisabledNotice) {
      loggedDisabledNotice = true;
      log.info(`${EXTERNAL_MCP_ENV} 已关闭外部 MCP 原生下发，本进程仅通过平台代理提供外部 MCP`);
    }
    return { servers, dropped };
  }

  let rawServers: unknown;
  try {
    rawServers = loadMcpConfig(options.configPath).mcpServers;
  } catch (error) {
    // `loadMcpConfig` 自己吞掉了读盘/解析错误（并 warn 过），这里只兜底防它将来改行为。
    log.warn('读取 mcp.json 失败，本次只下发平台桥接服务器:', error);
    return { servers, dropped };
  }
  if (rawServers === undefined) return { servers, dropped };
  if (!isPlainObject(rawServers)) {
    log.warn('mcp.json 的 mcpServers 不是对象，已忽略外部 MCP 服务器下发');
    return { servers, dropped };
  }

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

    const isStdio = nonEmptyString(config.command);
    const isHttp = !isStdio && nonEmptyString(config.url);
    if (!isStdio && !isHttp) {
      dropped.push({ name, reason: 'invalid-config' });
      continue;
    }

    const badFields = invalidTransportFields(isStdio, config);
    if (badFields.length > 0) {
      log.warn(`外部 MCP 服务 "${name}" 的字段类型非法（${badFields.join(', ')}），本轮不下发`);
      dropped.push({ name, reason: 'invalid-config' });
      continue;
    }

    if (isHttp && needsPlatformOAuth(name, config as { oauth?: unknown; headers?: Record<string, string> })) {
      dropped.push({ name, reason: 'oauth' });
      continue;
    }
    if (isHttp && !options.supportsHttp) {
      dropped.push({ name, reason: 'http-unsupported' });
      continue;
    }

    // 凭据必须先解析成真值：agent 拿到 `${VAR}` 字面量连不上。
    // 没有 `${VAR}` 时直接原样下发：省掉一次凭据库读盘（本函数每轮会话都会跑）。
    let resolved: McpServerConfig = config as unknown as McpServerConfig;
    try {
      const referenced = extractMcpReferencedVars(resolved);
      if (referenced.length > 0) {
        resolved = resolveMcpServerConfig(name, resolved).config;
        // 绝不打凭据值：只说服务器名和解析了几条变量。
        const signature = `${name}:${referenced.length}`;
        if (!loggedSecretSignatures.has(signature)) {
          if (loggedSecretSignatures.size >= MAX_LOGGED_SIGNATURES) loggedSecretSignatures.clear();
          loggedSecretSignatures.add(signature);
          log.info(`外部 MCP 服务 "${name}"：${referenced.length} 个凭据变量已解析`);
        }
      }
    } catch (error) {
      // McpVariableError 的消息只含变量名，不含值；仍统一走不打印任何配置内容的路径。
      const reason = error instanceof Error ? error.name : 'unknown';
      log.warn(`外部 MCP 服务 "${name}" 的配置无法解析，本轮不下发（${reason}）`);
      dropped.push({ name, reason: 'invalid-config' });
      continue;
    }
    servers.push(toAcpServer(name, resolved));
  }

  return { servers, dropped };
}

export interface AcpSessionMcpServers {
  /** 最终交给 `session/new` / `session/load` 的清单：外部服务器（按名字排序）+ 桥接服务器。 */
  servers: McpServer[];
  dropped: DroppedExternalMcpServer[];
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
  bridge?: { stdio: McpServer; http: McpServer };
  configPath?: string;
}): AcpSessionMcpServers {
  const { servers, dropped } = resolveExternalMcpServers({
    supportsHttp: input.supportsHttp,
    ...(input.configPath ? { configPath: input.configPath } : {}),
  });

  if (dropped.length > 0) {
    const signature = dropped.map((d) => `${d.name}:${d.reason}`).join(',');
    if (!loggedDropSignatures.has(signature)) {
      if (loggedDropSignatures.size >= MAX_LOGGED_SIGNATURES) loggedDropSignatures.clear();
      loggedDropSignatures.add(signature);
      // 只说名字和原因：url 的 query、header 值、env 值一律不进日志。
      log.warn(
        `${dropped.length} 个外部 MCP 服务未下发给外部智能体：${formatDroppedExternalMcpServers(dropped)}`,
      );
    }
  }

  if (input.bridge) {
    servers.push(input.supportsHttp ? input.bridge.http : input.bridge.stdio);
  }
  return { servers, dropped };
}
