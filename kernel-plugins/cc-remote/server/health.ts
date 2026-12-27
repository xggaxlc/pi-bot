import fs from 'node:fs';
import path from 'node:path';
import type {
  CcRemoteAgentView,
  HealthWarning,
  InstalledBinaryView,
  PlatformInfo,
} from '../shared/types.js';
import { isExecutableFile } from './installer.js';

function resolveOnPath(command: string, osName: string): string | undefined {
  const pathEnv = process.env.PATH ?? '';
  const exts = osName === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, command.endsWith(ext) ? command : `${command}${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // continue
      }
    }
  }
  return undefined;
}

export function evaluateHealthWarnings(input: {
  platform: PlatformInfo;
  installed: InstalledBinaryView | null;
  installedVersions: readonly InstalledBinaryView[];
  agent: CcRemoteAgentView | null;
}): HealthWarning[] {
  const { platform, installed, installedVersions, agent } = input;
  const warnings: HealthWarning[] = [];

  if (installed) {
    if (!installed.exists) {
      warnings.push({
        code: 'managed_missing',
        severity: 'error',
        messageZh: `已登记的托管程序缺失（${installed.binaryPath}），请重新安装。`,
        messageEn: `The registered managed binary is missing (${installed.binaryPath}). Please reinstall.`,
      });
    } else if (!installed.executable) {
      warnings.push({
        code: 'managed_not_executable',
        severity: 'error',
        messageZh: `已安装的程序不可执行（${installed.binaryPath}），请重新安装或检查权限。`,
        messageEn: `The installed binary is not executable (${installed.binaryPath}). Please reinstall or check permissions.`,
      });
    }
    if (installed.platformMismatch) {
      warnings.push({
        code: 'managed_arch_mismatch',
        severity: 'error',
        messageZh: `已安装程序适用于 ${installed.os}-${installed.arch}，与当前环境 ${platform.os}-${platform.arch} 不符，请重新安装。`,
        messageEn: `Installed binary targets ${installed.os}-${installed.arch}, which does not match current host ${platform.os}-${platform.arch}. Please reinstall.`,
      });
    }
  }

  if (agent) {
    const cmd = agent.command;
    const resolvedPath = path.isAbsolute(cmd) ? cmd : resolveOnPath(cmd, platform.os);
    if (!resolvedPath) {
      warnings.push({
        code: 'agent_path_missing',
        severity: 'error',
        messageZh: `ACP 引擎配置指向的程序不存在或不在 PATH 中（${cmd}），请重新安装或更新路径。`,
        messageEn: `The ACP agent command does not exist or is not in PATH (${cmd}). Please reinstall or update the path.`,
      });
    } else {
      let exists = false;
      try {
        exists = fs.statSync(resolvedPath).isFile();
      } catch {
        exists = false;
      }
      if (!exists) {
        warnings.push({
          code: 'agent_path_missing',
          severity: 'error',
          messageZh: `ACP 引擎配置指向的程序不存在（${resolvedPath}），请重新安装或更新路径。`,
          messageEn: `The ACP agent command path is missing (${resolvedPath}). Please reinstall or update the path.`,
        });
      } else if (!isExecutableFile(resolvedPath, platform.os)) {
        warnings.push({
          code: 'agent_path_not_executable',
          severity: 'error',
          messageZh: `ACP 引擎配置指向的程序不可执行（${resolvedPath}），请重新安装或检查权限。`,
          messageEn: `The ACP agent command is not executable (${resolvedPath}). Please reinstall or check permissions.`,
        });
      }

      const mismatched = installedVersions.find((v) => v.inUseByAgent && v.platformMismatch);
      if (mismatched && mismatched.version !== installed?.version) {
        warnings.push({
          code: 'agent_uses_mismatched_binary',
          severity: 'error',
          messageZh: `ACP 引擎正在使用 ${mismatched.os}-${mismatched.arch} 的旧版托管程序（${mismatched.version}），与当前环境 ${platform.os}-${platform.arch} 不符，请重新安装并切换。`,
          messageEn: `The ACP agent references a ${mismatched.os}-${mismatched.arch} managed binary (${mismatched.version}) that mismatches ${platform.os}-${platform.arch}. Please reinstall and switch.`,
        });
      }
    }
  }

  return warnings;
}
