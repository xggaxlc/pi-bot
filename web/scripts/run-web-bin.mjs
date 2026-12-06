import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** 已知纯 JS CLI 入口：跳过 `.bin` 的 sh/cmd 包装，直接由当前 Node 运行，跨平台且不受路径空格或 CreateProcessW 限制。 */
const PACKAGE_CLI_ENTRIES = {
  tsc: ['typescript', 'bin', 'tsc'],
  vite: ['vite', 'bin', 'vite.js'],
};

function isNodeShebang(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(128);
    const bytes = fs.readSync(fd, buf, 0, 128, 0);
    return /^#!.*\bnode\b/.test(buf.toString('utf8', 0, bytes));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function extractJsFromCmdShim(cmdFile) {
  try {
    const content = fs.readFileSync(cmdFile, 'utf8');
    const match = /"(?:%~dp0|%dp0%)[\\/]*([^"\r\n]+\.(?:[cm]?js|tsc))"/i.exec(content);
    if (!match) return null;
    const candidate = path.resolve(path.dirname(cmdFile), match[1].replace(/\\/g, path.sep));
    return fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * 解析并执行前端构建工具（`'node'` 或 `node_modules` 里的 `tsc` / `vite` 等）。
 *
 * 为什么不直接 `spawnSync('node_modules/.bin/tsc')`：Windows 下 `npm ci` 会同时生成无后缀的 POSIX shell 脚本
 * 与 `.cmd` 包装，`existsSync('.bin/tsc')` 会命中无后缀 `#!/bin/sh` 文件导致 `CreateProcessW` 失败，直接让自动
 * 升级在 build 步骤回滚。
 */
export function resolveWebBin(webDir, command, args, platform = process.platform) {
  if (command === 'node') {
    return { executable: process.execPath, args, shell: false };
  }

  const pkgRel = PACKAGE_CLI_ENTRIES[command];
  if (pkgRel) {
    for (const base of [webDir, path.dirname(webDir)]) {
      const entry = path.join(base, 'node_modules', ...pkgRel);
      if (fs.existsSync(entry)) {
        return { executable: process.execPath, args: [entry, ...args], shell: false };
      }
    }
  }

  const binDir = path.join(webDir, 'node_modules', '.bin');
  const posixBin = path.join(binDir, command);
  if (platform === 'win32') {
    const exeBin = path.join(binDir, `${command}.exe`);
    if (fs.existsSync(exeBin)) return { executable: exeBin, args, shell: false };

    const cmdBin = path.join(binDir, `${command}.cmd`);
    if (fs.existsSync(cmdBin)) {
      const extracted = extractJsFromCmdShim(cmdBin);
      if (extracted) return { executable: process.execPath, args: [extracted, ...args], shell: false };
      return { executable: cmdBin, args, shell: true };
    }

    if (fs.existsSync(posixBin) && isNodeShebang(posixBin)) {
      return { executable: process.execPath, args: [posixBin, ...args], shell: false };
    }
    return null;
  }

  return fs.existsSync(posixBin) ? { executable: posixBin, args, shell: false } : null;
}

export function runWebBin(webDir, command, args, options = {}) {
  const invocation = resolveWebBin(webDir, command, args, options.platform);
  if (!invocation) return null;
  return spawnSync(invocation.executable, invocation.args, {
    cwd: options.cwd ?? webDir,
    stdio: options.stdio ?? 'inherit',
    windowsHide: true,
    ...(invocation.shell ? { shell: true } : {}),
  });
}
