import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { AcpAgentConfig, AcpPermissionMode } from '../../contracts/acp.js';

export interface AcpSpawnSpec {
  command: string;
  args: string[];
  bundled?: boolean;
}

const CODEX_ACP_PKG_JSON = '@agentclientprotocol/codex-acp/package.json';
const require = createRequire(import.meta.url);

export function isBundledCodexCommand(command: string): boolean {
  return command.trim() === 'codex-acp';
}

export function isCodexAcpCommand(command: string): boolean {
  const base = path
    .basename(command.trim())
    .replace(/\.(exe|cmd|bat)$/i, '')
    .toLowerCase();
  return base === 'codex-acp';
}

export function resolveCodexInitialAgentMode(
  permissionMode: AcpPermissionMode,
): 'agent-full-access' | 'read-only' {
  return permissionMode === 'auto_allow' ? 'agent-full-access' : 'read-only';
}

/**
 * `@agentclientprotocol/codex-acp` 默认把会话模式写死成 `agent`（Auto review），即使外层已选 `auto_allow`
 * 也会额外触发 Guardian Review。未显式设置 `INITIAL_AGENT_MODE` 时按平台 `permissionMode` 补齐默认值；
 * 若用户已在 `env` 或宿主环境变量显式配置，则原样保留。
 */
export function applyBundledAcpEnvDefaults(
  config: Pick<AcpAgentConfig, 'command'>,
  permissionMode: AcpPermissionMode,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (!isCodexAcpCommand(config.command)) {
    return env;
  }
  if (env.INITIAL_AGENT_MODE?.trim()) {
    return env;
  }
  return {
    ...env,
    INITIAL_AGENT_MODE: resolveCodexInitialAgentMode(permissionMode),
  };
}

function resolveBundledCodexEntry(): string | undefined {
  try {
    const pkgPath = require.resolve(CODEX_ACP_PKG_JSON);
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const pkg = JSON.parse(raw) as { bin?: string | Record<string, string>; main?: string };
    const relBin =
      typeof pkg.bin === 'string'
        ? pkg.bin
        : typeof pkg.bin?.['codex-acp'] === 'string'
          ? pkg.bin['codex-acp']
          : typeof pkg.main === 'string'
            ? pkg.main
            : 'dist/index.js';
    const entryPath = path.resolve(path.dirname(pkgPath), relBin);
    return fs.existsSync(entryPath) ? entryPath : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 将 `codex-acp` 透明解析到随 `pi-bot` 一起安装的 `@agentclientprotocol/codex-acp` 入口脚本，
 * 避免依赖用户本机全局 PATH；其他命令（如 `agy`、绝对路径或测试脚本）保持原样。
 */
export function resolveAcpSpawnSpec(command: string, args: readonly string[]): AcpSpawnSpec {
  if (!isBundledCodexCommand(command)) {
    return { command, args: [...args] };
  }
  const entryPath = resolveBundledCodexEntry();
  if (!entryPath) {
    return { command, args: [...args], bundled: false };
  }
  return {
    command: process.execPath,
    args: [entryPath, ...args],
    bundled: true,
  };
}
