import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  CC_REMOTE_ASSETS,
  CC_REMOTE_INSTALL_TIMEOUT_MS,
  CC_REMOTE_MAX_DOWNLOAD_BYTES,
  CC_REMOTE_RELEASE_BASE_URL,
  CC_REMOTE_VERSION,
  type CcRemoteAssetSpec,
} from '../shared/constants.js';
import type {
  InstalledBinaryMeta,
  InstalledBinaryView,
  InstallJobState,
  PlatformInfo,
} from '../shared/types.js';

const VERSION_DIR_RE = /^v?[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const META_FILENAME = 'install.json';

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface InstallerOptions {
  dataDir: string;
  platform: PlatformInfo;
  version?: string;
  baseUrl?: string;
  assets?: Readonly<Record<string, CcRemoteAssetSpec>>;
  fetchFn?: FetchLike;
  downloadTimeoutMs?: number;
  maxBytes?: number;
  now?: () => number;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

export type StartInstallResult =
  | { ok: true; job: InstallJobState }
  | { ok: false; code: 'already_installing' | 'save_in_progress' | 'unsupported_platform'; error: string; job: InstallJobState };

export type RemoveBinaryResult =
  | { ok: true; deleted: boolean }
  | { ok: false; code: 'invalid_version' | 'installing' | 'save_in_progress' | 'binary_in_use' | 'error'; error: string };

function isPathInsideDir(parent: string, target: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function realpathOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function isExecutableFile(filePath: string, osName: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (osName === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function unlinkQuiet(filePath: string | undefined): void {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore missing or already-removed temp file
  }
}

function writeChunkWithBackpressure(
  stream: fs.WriteStream,
  chunk: Uint8Array,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      stream.off('drain', onDrain);
      reject(err);
    };
    const onDrain = () => {
      stream.off('error', onError);
      resolve();
    };
    if (stream.write(chunk)) {
      resolve();
      return;
    }
    stream.once('error', onError);
    stream.once('drain', onDrain);
  });
}

function closeWriteStream(stream: fs.WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    if (stream.destroyed) {
      resolve();
      return;
    }
    const onError = (err: Error) => {
      stream.off('finish', onFinish);
      reject(err);
    };
    const onFinish = () => {
      stream.off('error', onError);
      resolve();
    };
    stream.once('error', onError);
    stream.once('finish', onFinish);
    stream.end();
  });
}

function destroyStreamQuiet(stream: fs.WriteStream | undefined): Promise<void> {
  if (!stream || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    stream.once('close', () => resolve());
    stream.destroy();
  });
}

export class CcRemoteInstaller {
  readonly binRoot: string;
  readonly version: string;
  readonly platform: PlatformInfo;
  private readonly baseUrl: string;
  private readonly assets: Readonly<Record<string, CcRemoteAssetSpec>>;
  private readonly fetchFn: FetchLike;
  private readonly downloadTimeoutMs: number;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly onLog: (level: 'info' | 'warn' | 'error', msg: string) => void;

  private activeAbort?: AbortController;
  private activePromise?: Promise<void>;
  private activeCancelledByUser = false;
  private activeTimedOut = false;
  private job: InstallJobState;

  constructor(opts: InstallerOptions) {
    this.binRoot = path.join(path.resolve(opts.dataDir), 'bin');
    this.version = opts.version ?? CC_REMOTE_VERSION;
    this.platform = opts.platform;
    this.baseUrl = (opts.baseUrl ?? CC_REMOTE_RELEASE_BASE_URL).replace(/\/+$/, '');
    this.assets = opts.assets ?? CC_REMOTE_ASSETS;
    this.fetchFn = opts.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.downloadTimeoutMs = opts.downloadTimeoutMs ?? CC_REMOTE_INSTALL_TIMEOUT_MS;
    this.maxBytes = opts.maxBytes ?? CC_REMOTE_MAX_DOWNLOAD_BYTES;
    this.now = opts.now ?? (() => Date.now());
    this.onLog = opts.onLog ?? (() => {});
    this.job = {
      phase: 'idle',
      version: this.version,
      ...(this.platform.assetName ? { assetName: this.platform.assetName } : {}),
      bytesDownloaded: 0,
      ...(this.platform.expectedBytes ? { totalBytes: this.platform.expectedBytes } : {}),
      cancelable: false,
    };
  }

  getJobState(): InstallJobState {
    return { ...this.job };
  }

  isInstalling(): boolean {
    return this.activeAbort !== undefined;
  }

  isManagedCommand(command: string | undefined): boolean {
    if (!command || !path.isAbsolute(command)) return false;
    const rootReal = realpathOrResolved(this.binRoot);
    const cmdReal = realpathOrResolved(command);
    return isPathInsideDir(rootReal, cmdReal);
  }

  versionDir(version = this.version): string {
    if (!VERSION_DIR_RE.test(version) || version.includes('..')) {
      throw new Error(`Invalid cc-remote version: ${version}`);
    }
    const dir = path.join(this.binRoot, version);
    if (!isPathInsideDir(this.binRoot, dir)) {
      throw new Error(`cc-remote version directory escapes bin root: ${version}`);
    }
    return dir;
  }

  expectedBinaryPath(version = this.version): string | undefined {
    if (!this.platform.binaryName) return undefined;
    return path.join(this.versionDir(version), this.platform.binaryName);
  }

  readInstalledVersion(version: string, currentAgentCommand?: string): InstalledBinaryView | null {
    if (!VERSION_DIR_RE.test(version) || version.includes('..')) return null;
    const dir = path.join(this.binRoot, version);
    if (!isPathInsideDir(this.binRoot, dir)) return null;
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } catch {
      return null;
    }

    const metaPath = path.join(dir, META_FILENAME);
    let meta: InstalledBinaryMeta | undefined;
    try {
      const raw = fs.readFileSync(metaPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<InstalledBinaryMeta>;
      if (
        typeof parsed.version === 'string' &&
        typeof parsed.os === 'string' &&
        typeof parsed.arch === 'string' &&
        typeof parsed.assetName === 'string' &&
        typeof parsed.binaryName === 'string' &&
        typeof parsed.sha256 === 'string' &&
        typeof parsed.sizeBytes === 'number' &&
        typeof parsed.installedAt === 'number' &&
        path.basename(parsed.binaryName) === parsed.binaryName &&
        parsed.binaryName !== '..' &&
        parsed.binaryName !== '.'
      ) {
        meta = parsed as InstalledBinaryMeta;
      }
    } catch {
      meta = undefined;
    }

    if (!meta) {
      const fallbackName = this.platform.binaryName ?? (process.platform === 'win32' ? 'cc-remote.exe' : 'cc-remote');
      const fallbackPath = path.join(dir, fallbackName);
      if (!isRegularFile(fallbackPath)) return null;
      const stat = fs.statSync(fallbackPath);
      meta = {
        version,
        os: this.platform.os,
        arch: this.platform.arch,
        assetName: this.platform.assetName ?? fallbackName,
        binaryName: fallbackName,
        sha256: '',
        sizeBytes: stat.size,
        installedAt: Math.floor(stat.mtimeMs),
      };
    }

    const binaryPath = path.join(dir, meta.binaryName);
    const exists = isRegularFile(binaryPath);
    const executable = exists && isExecutableFile(binaryPath, this.platform.os);
    const platformMismatch = meta.os !== this.platform.os || meta.arch !== this.platform.arch;
    const inUseByAgent = Boolean(
      currentAgentCommand &&
      path.isAbsolute(currentAgentCommand) &&
      path.resolve(realpathOrResolved(currentAgentCommand)) === path.resolve(realpathOrResolved(binaryPath)),
    );

    return {
      ...meta,
      binaryPath,
      exists,
      executable,
      platformMismatch,
      inUseByAgent,
    };
  }

  listInstalledVersions(currentAgentCommand?: string): InstalledBinaryView[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.binRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: InstalledBinaryView[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const item = this.readInstalledVersion(entry.name, currentAgentCommand);
      if (item) out.push(item);
    }
    return out.sort((a, b) => b.installedAt - a.installedAt || a.version.localeCompare(b.version));
  }

  getPinnedInstalled(currentAgentCommand?: string): InstalledBinaryView | null {
    return this.readInstalledVersion(this.version, currentAgentCommand);
  }

  startInstall(): StartInstallResult {
    if (this.activeAbort) {
      return {
        ok: false,
        code: 'already_installing',
        error: '已有安装任务正在进行中，请等待完成或先取消。',
        job: this.getJobState(),
      };
    }

    const assetKey = `${this.platform.os}-${this.platform.arch}`;
    const asset = this.assets[assetKey];
    if (!this.platform.supported || !asset) {
      return {
        ok: false,
        code: 'unsupported_platform',
        error: `暂不支持当前系统/架构：${this.platform.os}-${this.platform.arch}`,
        job: this.getJobState(),
      };
    }

    const abortController = new AbortController();
    this.activeAbort = abortController;
    this.activeCancelledByUser = false;
    this.activeTimedOut = false;

    this.job = {
      phase: 'downloading',
      version: this.version,
      assetName: asset.assetName,
      bytesDownloaded: 0,
      totalBytes: asset.expectedBytes,
      startedAt: this.now(),
      cancelable: true,
    };

    const run = this.executeInstall(asset, abortController);
    this.activePromise = run;
    void run.finally(() => {
      if (this.activeAbort === abortController) {
        this.activeAbort = undefined;
        this.activePromise = undefined;
      }
    });

    return { ok: true, job: this.getJobState() };
  }

  cancelInstall(): { cancelled: boolean; job: InstallJobState } {
    if (!this.activeAbort || !this.job.cancelable) {
      return { cancelled: false, job: this.getJobState() };
    }
    this.activeCancelledByUser = true;
    this.activeAbort.abort();
    this.job = { ...this.job, cancelable: false };
    return { cancelled: true, job: this.getJobState() };
  }

  async waitForIdle(): Promise<void> {
    if (this.activePromise) {
      await this.activePromise;
    }
  }

  private async executeInstall(asset: CcRemoteAssetSpec, abortController: AbortController): Promise<void> {
    const versionDir = this.versionDir(this.version);
    const existedBefore = fs.existsSync(versionDir);
    const finalPath = path.join(versionDir, asset.binaryName);
    const metaPath = path.join(versionDir, META_FILENAME);
    const nonce = crypto.randomUUID();
    const tmpPath = path.join(versionDir, `.download.${nonce}.tmp`);
    const metaTmpPath = path.join(versionDir, `.${META_FILENAME}.${nonce}.tmp`);

    let writeStream: fs.WriteStream | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const timeoutTimer = setTimeout(() => {
      this.activeTimedOut = true;
      abortController.abort();
    }, this.downloadTimeoutMs);
    timeoutTimer.unref?.();

    try {
      fs.mkdirSync(this.binRoot, { recursive: true });
      if (fs.existsSync(versionDir)) {
        const st = fs.lstatSync(versionDir);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error('安装目录不是普通目录，已拒绝写入');
        }
      } else {
        fs.mkdirSync(versionDir, { recursive: true });
      }

      const url = `${this.baseUrl}/${asset.assetName}`;
      this.onLog('info', `downloading cc-remote ${this.version} (${asset.assetName}) from ${url}`);
      const res = await this.fetchFn(url, {
        method: 'GET',
        redirect: 'follow',
        signal: abortController.signal,
      });
      if (!res.ok) {
        throw new Error(`下载失败：HTTP ${res.status} ${res.statusText}`.trim());
      }
      if (!res.body) {
        throw new Error('下载失败：响应体为空');
      }

      const contentLengthHeader = res.headers.get('content-length');
      const parsedLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
      if (Number.isFinite(parsedLength) && parsedLength > 0) {
        if (parsedLength > this.maxBytes) {
          throw new Error(`下载文件过大（${parsedLength} 字节，超出上限 ${this.maxBytes} 字节）`);
        }
        this.job = { ...this.job, totalBytes: parsedLength };
      }

      writeStream = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });
      const streamErrorPromise = new Promise<never>((_resolve, reject) => {
        writeStream!.once('error', reject);
      });
      const hash = crypto.createHash('sha256');
      let bytesDownloaded = 0;

      reader = res.body.getReader();
      while (true) {
        if (abortController.signal.aborted) {
          throw new Error(this.activeTimedOut ? '下载超时' : '下载已取消');
        }
        const { done, value } = await Promise.race([
          reader.read(),
          streamErrorPromise,
        ]);
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        bytesDownloaded += value.byteLength;
        if (bytesDownloaded > this.maxBytes) {
          throw new Error(`下载内容超出大小上限（${this.maxBytes} 字节）`);
        }
        hash.update(value);
        await writeChunkWithBackpressure(writeStream, value);
        this.job = { ...this.job, bytesDownloaded };
      }

      await closeWriteStream(writeStream);
      writeStream = undefined;

      if (abortController.signal.aborted) {
        throw new Error(this.activeTimedOut ? '下载超时' : '下载已取消');
      }

      // From here to completion there is no await: cancel can no longer be accepted once cancelable=false.
      this.job = { ...this.job, phase: 'verifying', bytesDownloaded, cancelable: false };
      const actualSha = hash.digest('hex').toLowerCase();
      const expectedSha = asset.sha256.toLowerCase();
      if (actualSha !== expectedSha) {
        throw new Error(`SHA-256 校验失败（期望 ${expectedSha}，实际 ${actualSha}）`);
      }

      this.job = { ...this.job, phase: 'installing', cancelable: false };
      if (this.platform.os !== 'win32') {
        fs.chmodSync(tmpPath, 0o755);
      }

      // Atomic swap so running processes on POSIX keep their unlinked inode undisturbed.
      try {
        fs.renameSync(tmpPath, finalPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EBUSY' || code === 'EPERM') {
          throw new Error('目标程序文件正被占用（请先关闭正在使用 cc-remote 的会话后再重试）');
        }
        throw err;
      }

      const meta: InstalledBinaryMeta = {
        version: this.version,
        os: asset.os,
        arch: asset.arch,
        assetName: asset.assetName,
        binaryName: asset.binaryName,
        sha256: actualSha,
        sizeBytes: bytesDownloaded,
        installedAt: this.now(),
      };
      fs.writeFileSync(metaTmpPath, `${JSON.stringify(meta, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(metaTmpPath, metaPath);

      this.job = {
        phase: 'installed',
        version: this.version,
        assetName: asset.assetName,
        bytesDownloaded,
        totalBytes: bytesDownloaded,
        startedAt: this.job.startedAt,
        finishedAt: this.now(),
        cancelable: false,
      };
      this.onLog('info', `installed cc-remote ${this.version} (${bytesDownloaded} bytes, sha256=${actualSha})`);
    } catch (err) {
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
      }
      await destroyStreamQuiet(writeStream);
      unlinkQuiet(tmpPath);
      unlinkQuiet(metaTmpPath);

      if (!existedBefore) {
        try {
          if (fs.existsSync(versionDir) && fs.readdirSync(versionDir).length === 0) {
            fs.rmdirSync(versionDir);
          }
        } catch {
          // ignore
        }
      }

      if (this.activeCancelledByUser && !this.activeTimedOut) {
        this.job = {
          ...this.job,
          phase: 'cancelled',
          finishedAt: this.now(),
          error: '已取消安装',
          cancelable: false,
        };
        this.onLog('info', `cc-remote ${this.version} install cancelled`);
      } else {
        const message = this.activeTimedOut
          ? `下载超时（超过 ${Math.round(this.downloadTimeoutMs / 1000)} 秒）`
          : err instanceof Error
            ? err.message
            : String(err);
        this.job = {
          ...this.job,
          phase: 'error',
          finishedAt: this.now(),
          error: message,
          cancelable: false,
        };
        this.onLog('warn', `cc-remote ${this.version} install failed: ${message}`);
      }
    } finally {
      clearTimeout(timeoutTimer);
    }
  }

  removeInstalledVersion(version: string, currentAgentCommand?: string): RemoveBinaryResult {
    if (!VERSION_DIR_RE.test(version) || version.includes('..')) {
      return { ok: false, code: 'invalid_version', error: `无效的版本号：${version}` };
    }
    if (this.isInstalling()) {
      return { ok: false, code: 'installing', error: '安装任务正在进行中，无法删除程序文件' };
    }
    const dir = path.join(this.binRoot, version);
    if (!isPathInsideDir(this.binRoot, dir)) {
      return { ok: false, code: 'invalid_version', error: `版本目录越界：${version}` };
    }
    if (!fs.existsSync(dir)) {
      return { ok: true, deleted: false };
    }
    if (currentAgentCommand && path.isAbsolute(currentAgentCommand)) {
      const dirReal = realpathOrResolved(dir);
      const cmdReal = realpathOrResolved(currentAgentCommand);
      if (isPathInsideDir(dirReal, cmdReal) || path.resolve(dirReal) === path.resolve(cmdReal)) {
        return {
          ok: false,
          code: 'binary_in_use',
          error: 'ACP 引擎配置（acp.json）仍指向该版本的程序文件，请先切换为自定义路径或移除引擎后再删除。',
        };
      }
    }
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, code: 'error', error: '目标不是普通目录，已拒绝删除' };
      }
      fs.rmSync(dir, { recursive: true, force: true });
      return { ok: true, deleted: true };
    } catch (err) {
      return {
        ok: false,
        code: 'error',
        error: `删除失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
