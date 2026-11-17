#!/usr/bin/env node
// 校验部署前置 ripgrep（>= 14）是否存在且可用。
// 规则见 D244：ripgrep 列为全平台部署前置（>= 14），用于提供高性能文件与内容检索以及完整的 .gitignore 语义。

import { execFileSync } from 'node:child_process';

const MIN_RG_MAJOR = 14;

export function checkRipgrep() {
  let stdout;
  try {
    stdout = execFileSync('rg', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    console.error('错误: 未检测到 ripgrep (rg) 命令行工具。');
    console.error('ripgrep 是部署前置：sudo apt-get install ripgrep（>= 14）');
    if (err && err.message) {
      console.error(`详细错误: ${err.message}`);
    }
    return false;
  }

  const match = stdout.match(/ripgrep\s+(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) {
    console.error(`错误: 无法解析 ripgrep 版本输出:\n${stdout.trim()}`);
    console.error('ripgrep 是部署前置：sudo apt-get install ripgrep（>= 14）');
    return false;
  }

  const major = parseInt(match[1], 10);
  const minor = parseInt(match[2], 10);
  const patch = match[3] ? parseInt(match[3], 10) : 0;
  const versionStr = `${major}.${minor}.${patch}`;

  if (major < MIN_RG_MAJOR) {
    console.error(`错误: ripgrep 版本过低: ${versionStr}（当前要求 >= ${MIN_RG_MAJOR}）。`);
    console.error('ripgrep 是部署前置：sudo apt-get install ripgrep（>= 14）');
    return false;
  }

  console.log(`check:rg ok (ripgrep ${versionStr} >= ${MIN_RG_MAJOR})`);
  return true;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/^.*\//, ''))) {
  const ok = checkRipgrep();
  if (!ok) {
    process.exit(1);
  }
}
