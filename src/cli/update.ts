import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkHttpHealth } from './status.js';
import { restartDaemon } from './daemon.js';

export interface CheckUpdateOptions {
  timeoutMs?: number;
  targetDir?: string;
  remote?: string;
  branch?: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  currentCommit: string;
  currentCommitMessage?: string;
  latestVersion: string;
  latestCommit: string;
  latestCommitMessage?: string;
  hasUpdate: boolean;
  commitsBehind: number;
  changelog: string[];
  isGitRepo?: boolean;
  error?: string;
}

export interface RunUpgradeOptions {
  detach?: boolean;
  liveDir?: string;
  port?: number;
  targetDir?: string;
  skipPull?: boolean;
  remote?: string;
  branch?: string;
  skipTypecheck?: boolean;
  skipBuild?: boolean;
  skipRestart?: boolean;
  skipHealthProbe?: boolean;
  onProgress?: (step: number, total: number, message: string) => void;
}

export interface UpgradeResult {
  ok: boolean;
  message: string;
  version?: string;
}

/**
 * Locate the root of the pi-bot repository.
 */
export function findRepoRoot(startDir?: string): string {
  if (startDir && fs.existsSync(startDir)) {
    return path.resolve(startDir);
  }
  if (process.env.PI_BOT_REPO_ROOT && fs.existsSync(process.env.PI_BOT_REPO_ROOT)) {
    return path.resolve(process.env.PI_BOT_REPO_ROOT);
  }
  try {
    const currentFile = fileURLToPath(import.meta.url);
    let dir = path.dirname(currentFile);
    while (dir && dir !== path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, '.git'))) {
        return dir;
      }
      dir = path.dirname(dir);
    }
    dir = path.dirname(currentFile);
    while (dir && dir !== path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        return dir;
      }
      dir = path.dirname(dir);
    }
  } catch {
    // fallback to cwd
  }
  return process.cwd();
}

/**
 * Synchronous git command runner with timeout and error handling.
 */
export function execGit(
  args: string[],
  options?: { cwd?: string; timeout?: number },
): { code: number; stdout: string; stderr: string } {
  try {
    const res = child_process.spawnSync('git', args, {
      cwd: options?.cwd ?? process.cwd(),
      timeout: options?.timeout ?? 10000,
      encoding: 'utf8',
    });
    return {
      code: res.status ?? (res.error ? 1 : 0),
      stdout: res.stdout ? res.stdout.trim() : '',
      stderr: res.stderr ? res.stderr.trim() : (res.error?.message ?? ''),
    };
  } catch (err: any) {
    return {
      code: 1,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Check for updates against remote master.
 */
export async function checkUpdate(options: CheckUpdateOptions = {}): Promise<UpdateCheckResult> {
  const targetDir = findRepoRoot(options.targetDir);
  const remote = options.remote || 'origin';
  const branch = options.branch || 'master';
  const timeoutMs = options.timeoutMs ?? 10000;

  // 1. Current version from local package.json
  let currentVersion = '0.1.0';
  try {
    const pkgPath = path.join(targetDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.version) currentVersion = pkg.version;
    }
  } catch {
    // ignore
  }

  // 1.1 Check git repository presence
  const isGitRepo = fs.existsSync(path.join(targetDir, '.git'));
  if (!isGitRepo) {
    return {
      currentVersion,
      currentCommit: 'unknown',
      currentCommitMessage: '',
      latestVersion: currentVersion,
      latestCommit: 'unknown',
      latestCommitMessage: '',
      hasUpdate: false,
      commitsBehind: 0,
      changelog: [],
      isGitRepo: false,
      error: '当前运行环境非 Git 仓库，无法通过 Git 进行增量更新',
    };
  }

  // 2. Local commit hash and log
  const headRev = execGit(['rev-parse', '--short', 'HEAD'], { cwd: targetDir });
  const currentCommit = headRev.code === 0 && headRev.stdout ? headRev.stdout : 'unknown';
  const headLog = execGit(['log', '-1', '--format=%s'], { cwd: targetDir });
  const currentCommitMessage = headLog.code === 0 ? headLog.stdout : '';

  // 3. Fetch remote updates
  const fetchRes = execGit(['fetch', remote, branch], { cwd: targetDir, timeout: timeoutMs });
  if (fetchRes.code !== 0) {
    return {
      currentVersion,
      currentCommit,
      currentCommitMessage,
      latestVersion: currentVersion,
      latestCommit: currentCommit,
      latestCommitMessage: currentCommitMessage,
      hasUpdate: false,
      commitsBehind: 0,
      changelog: [],
      isGitRepo: true,
      error: `检查更新失败: 无法连接远程更新源 (${fetchRes.stderr || '网络超时或连接失败'})`,
    };
  }

  // 4. Remote commit hash and log
  const remoteTarget = `${remote}/${branch}`;
  const remoteRev = execGit(['rev-parse', '--short', remoteTarget], { cwd: targetDir });
  const latestCommit = remoteRev.code === 0 && remoteRev.stdout ? remoteRev.stdout : currentCommit;
  const remoteLog = execGit(['log', '-1', '--format=%s', remoteTarget], { cwd: targetDir });
  const latestCommitMessage = remoteLog.code === 0 ? remoteLog.stdout : '';

  // 5. Remote package.json version
  let latestVersion = currentVersion;
  const showPkg = execGit(['show', `${remoteTarget}:package.json`], { cwd: targetDir });
  if (showPkg.code === 0 && showPkg.stdout) {
    try {
      const parsed = JSON.parse(showPkg.stdout);
      if (parsed.version) latestVersion = parsed.version;
    } catch {
      // ignore
    }
  }

  // 6. Commits behind
  const behindRes = execGit(['rev-list', '--count', `HEAD..${remoteTarget}`], { cwd: targetDir });
  const commitsBehind = behindRes.code === 0 ? parseInt(behindRes.stdout, 10) || 0 : 0;

  // 7. Changelog
  let changelog: string[] = [];
  if (commitsBehind > 0) {
    const logRes = execGit(['log', '--format=%h %s', '-n', '20', `HEAD..${remoteTarget}`], { cwd: targetDir });
    if (logRes.code === 0 && logRes.stdout) {
      changelog = logRes.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    }
  }

  const hasUpdate = commitsBehind > 0 || (latestCommit !== currentCommit && latestCommit !== 'unknown');

  return {
    currentVersion,
    currentCommit,
    currentCommitMessage,
    latestVersion,
    latestCommit,
    latestCommitMessage,
    hasUpdate,
    commitsBehind,
    changelog,
    isGitRepo: true,
  };
}

/**
 * Execute command returning promise of success/failure.
 */
function runCommand(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      const child = child_process.spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d) => { stdout += d.toString(); });
      child.stderr?.on('data', (d) => { stderr += d.toString(); });
      child.on('close', (code) => {
        resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
      });
      child.on('error', (err) => {
        resolve({ code: 1, stdout: '', stderr: err.message });
      });
    } catch (err: any) {
      resolve({ code: 1, stdout: '', stderr: err?.message || String(err) });
    }
  });
}

/**
 * Copy directory recursively.
 */
function copyDirSync(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Check if systemd-run is available on Linux systems.
 */
export function hasSystemdRun(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const res = child_process.spawnSync('systemd-run', ['--version'], {
      encoding: 'utf8',
      timeout: 2000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Run smooth automated upgrade pipeline.
 */
export async function runUpgrade(options: RunUpgradeOptions = {}): Promise<UpgradeResult> {
  const targetDir = findRepoRoot(options.targetDir);
  // 仅当 options.liveDir 显式传入或 process.env.PI_BOT_LIVE_DIR 显式设置，且该目录真实存在时，才视为独立 live worktree
  const explicitLiveDir = options.liveDir ?? (process.env.PI_BOT_LIVE_DIR ? path.resolve(process.env.PI_BOT_LIVE_DIR) : undefined);
  const isSingleDir = !explicitLiveDir || !fs.existsSync(explicitLiveDir) || path.resolve(explicitLiveDir) === path.resolve(targetDir);
  const liveDir = isSingleDir ? targetDir : path.resolve(explicitLiveDir!);
  const port = options.port ?? Number(process.env.PI_BOT_PORT ?? 3210);
  const notify = options.onProgress ?? (() => {});

  // Handle detached execution request
  if (options.detach) {
    const scratchDir = path.join(targetDir, 'scratch');
    fs.mkdirSync(scratchDir, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logFile = path.join(scratchDir, `upgrade-${timestamp}.log`);

    try {
      const logFd = fs.openSync(logFile, 'a');
      const binScript = path.join(targetDir, 'bin/pi-bot.mjs');

      let child: child_process.ChildProcess;
      let usedSystemdScope = false;

      // Linux systemd cgroup 逃逸隔离：
      // 在 Linux 下如果检测到 systemd-run，使用 transient scope 逃逸隔离 pi-bot.service 的 cgroup
      if (hasSystemdRun()) {
        try {
          const unitName = `pibot-upgrade-${Date.now()}`;
          child = child_process.spawn(
            'systemd-run',
            [
              '--user',
              '--scope',
              `--unit=${unitName}`,
              process.execPath,
              binScript,
              'upgrade',
              '--foreground',
            ],
            {
              cwd: targetDir,
              detached: true,
              stdio: ['ignore', logFd, logFd],
              env: {
                ...process.env,
                ...(isSingleDir ? {} : { PI_BOT_LIVE_DIR: liveDir }),
                PI_BOT_PORT: String(port),
              },
            },
          );
          usedSystemdScope = true;
        } catch {
          // fallback to regular detached spawn
        }
      }

      if (!usedSystemdScope) {
        child = child_process.spawn(
          process.execPath,
          [binScript, 'upgrade', '--foreground'],
          {
            cwd: targetDir,
            detached: true,
            stdio: ['ignore', logFd, logFd],
            env: {
              ...process.env,
              ...(isSingleDir ? {} : { PI_BOT_LIVE_DIR: liveDir }),
              PI_BOT_PORT: String(port),
            },
          },
        );
      }

      child.unref();
      fs.closeSync(logFd);

      const scopeInfo = usedSystemdScope ? ' (systemd transient scope)' : '';
      return {
        ok: true,
        message: `平滑升级任务已脱钩在后台启动 (PID: ${child.pid}${scopeInfo})，日志路径: ${logFile}`,
      };
    } catch (err: any) {
      return {
        ok: false,
        message: `脱钩启动平滑升级失败: ${err?.message || String(err)}`,
      };
    }
  }

  const totalSteps = 6;

  // ----------------------------------------------------------------
  // 步骤 0: 代码快进拉取 (git pull)
  // ----------------------------------------------------------------
  notify(1, totalSteps, '拉取最新代码 (git fetch & merge --ff-only)...');
  if (!options.skipPull) {
    const isGitRepo = fs.existsSync(path.join(targetDir, '.git'));
    if (!isGitRepo) {
      return {
        ok: false,
        message: '步骤 0 代码快进拉取失败: 当前运行环境非 Git 仓库，无法执行 git pull',
      };
    }

    const remote = options.remote || 'origin';
    const branch = options.branch || 'master';

    const fetchRes = execGit(['fetch', remote, branch], { cwd: targetDir, timeout: 30000 });
    if (fetchRes.code !== 0) {
      return {
        ok: false,
        message: `步骤 0 代码拉取失败: git fetch ${remote} ${branch} 未能成功\n${fetchRes.stderr || fetchRes.stdout}`,
      };
    }

    const mergeRes = execGit(['merge', '--ff-only', 'FETCH_HEAD'], { cwd: targetDir });
    if (mergeRes.code !== 0) {
      return {
        ok: false,
        message: `步骤 0 代码快进合并失败: git merge --ff-only FETCH_HEAD 未能快进合并\n${mergeRes.stderr || mergeRes.stdout}`,
      };
    }
  }

  // ----------------------------------------------------------------
  // 步骤 1: 质量门禁检查 npm run typecheck
  // ----------------------------------------------------------------
  notify(2, totalSteps, '执行 TypeScript 质量门禁检查 (npm run typecheck)...');
  if (!options.skipTypecheck) {
    const typecheckRes = await runCommand('npm', ['run', 'typecheck'], targetDir);
    if (typecheckRes.code !== 0) {
      return {
        ok: false,
        message: `步骤 1 质量门禁检查失败: npm run typecheck 未通过\n${typecheckRes.stderr || typecheckRes.stdout}`,
      };
    }
  }

  // ----------------------------------------------------------------
  // 步骤 2: 编译生产前端静态资源 npm run build:web
  // ----------------------------------------------------------------
  notify(3, totalSteps, '编译生产前端静态资源 (npm run build:web)...');
  if (!options.skipBuild) {
    const buildRes = await runCommand('npm', ['run', 'build:web'], targetDir);
    if (buildRes.code !== 0) {
      return {
        ok: false,
        message: `步骤 2 编译前端失败: npm run build:web 未通过\n${buildRes.stderr || buildRes.stdout}`,
      };
    }
    const publicIndex = path.join(targetDir, 'public/index.html');
    if (!fs.existsSync(publicIndex)) {
      return {
        ok: false,
        message: '步骤 2 编译前端失败: public/index.html 未生成',
      };
    }
  }

  // ----------------------------------------------------------------
  // 步骤 3: 代码同步与生产目录适配
  // ----------------------------------------------------------------
  if (isSingleDir) {
    notify(4, totalSteps, `单目录生产环境 (${targetDir})，代码与静态资源已就地就绪，跳过外部目录同步...`);
  } else {
    notify(4, totalSteps, `代码同步，更新生产目录 (${liveDir})...`);
    // Merge master ff-only if possible
    const ffRes = execGit(['merge', '--ff-only', 'master'], { cwd: liveDir });
    if (ffRes.code !== 0) {
      // If ff failed, check if it's already up to date or log warning
      const statusRes = execGit(['status', '--porcelain'], { cwd: liveDir });
      if (statusRes.stdout) {
        // Warning: live dir is dirty or diverged
      }
    }

    // Sync frontend static files
    const livePublic = path.join(liveDir, 'public');
    const isPublicSymlink = fs.existsSync(livePublic) && fs.lstatSync(livePublic).isSymbolicLink();
    if (!isPublicSymlink) {
      const srcAssets = path.join(targetDir, 'public/assets');
      const destAssets = path.join(livePublic, 'assets');
      const srcIndex = path.join(targetDir, 'public/index.html');
      const destIndex = path.join(livePublic, 'index.html');

      if (fs.existsSync(srcAssets)) {
        if (fs.existsSync(destAssets)) {
          fs.rmSync(destAssets, { recursive: true, force: true });
        }
        copyDirSync(srcAssets, destAssets);
      }
      if (fs.existsSync(srcIndex)) {
        fs.mkdirSync(livePublic, { recursive: true });
        fs.copyFileSync(srcIndex, destIndex);
      }
    }
  }

  // ----------------------------------------------------------------
  // 步骤 4: 平滑重启服务
  // ----------------------------------------------------------------
  notify(5, totalSteps, '执行脱钩平滑重启...');
  if (!options.skipRestart) {
    const dataDir = process.env.PI_BOT_DATA ?? path.join(os.homedir(), '.pi-bot');
    const restartRes = await restartDaemon({ dataDir });
    if (!restartRes.ok) {
      return {
        ok: false,
        message: `步骤 4 守护进程重启失败: ${restartRes.message}`,
      };
    }
  }

  // ----------------------------------------------------------------
  // 步骤 5: 探活核验 (轮询指定端口 /health，最多等待 30 秒)
  // ----------------------------------------------------------------
  notify(6, totalSteps, `探活核验 (端口 ${port} /health，最多等待 30 秒)...`);
  if (!options.skipHealthProbe) {
    const startTime = Date.now();
    const timeoutMs = 30000;
    let healthy = false;
    let version: string | undefined;

    while (Date.now() - startTime < timeoutMs) {
      const health = await checkHttpHealth(port, 1500);
      if (health.ok) {
        healthy = true;
        version = health.version;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }

    if (!healthy) {
      return {
        ok: false,
        message: `步骤 5 探活失败: 服务未能于 30 秒内在端口 ${port} 恢复健康`,
      };
    }

    return {
      ok: true,
      message: `平滑升级成功并已通过健康探活 (耗时 ${Math.round((Date.now() - startTime) / 1000)}s)`,
      version,
    };
  }

  return {
    ok: true,
    message: '平滑升级全部步骤执行完成',
  };
}
