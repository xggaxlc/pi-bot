import path from 'node:path';
import {
  acceptHostKey,
  connectSsh,
  forgetHostKey,
  HostKeyUnknownError,
  scanHostKey,
  sshConnection,
  RemoteExecutionEnv,
  type SshTarget,
} from '@earendil-works/pi-env';
import { PATHS, ensureDir } from '../config.js';
import {
  expandHome,
  hostKeyFingerprintsFromLines,
  parseHostKeyFingerprints,
  recordEnvironmentHostKey,
  type HostKeyFingerprint,
  type RemoteEnvironmentConfig,
} from '../domain/environments.js';

export interface ProbeOptions {
  /**
   * 未知主机是否自动信任（TOFU）。**默认 false**（D139）：新主机的密钥必须由人核对指纹后
   * 走 `POST /api/environments/:id/accept` 接受。只有 CLI 这类“已经由人当场确认”的调用方显式传 `true`。
   */
  autoAccept?: boolean;
}

/** accept 的行与服务端实时扫描结果不一致（或重扫失败）：路由译成 409 `host_key_mismatch`（G-19 / D139）。 */
export class HostKeyMismatchError extends Error {
  constructor(
    readonly envId: string,
    message = '提交的主机密钥与服务端当前扫描结果不一致或扫描失败，请重新扫描核对',
  ) {
    super(message);
    this.name = 'HostKeyMismatchError';
  }
}

/**
 * 未知主机且不允许自动信任时抛出：带上要展示给人核对的指纹与待接受的 known_hosts 行。
 * 路由层把它翻译成 409 `host_key_unknown`（D139）。
 */
export class HostKeyConfirmationRequiredError extends Error {
  constructor(
    readonly envId: string,
    readonly host: string,
    readonly fingerprints: HostKeyFingerprint[],
    readonly lines: string[],
    /** 读取指纹失败时的原始错误文案（此时 fingerprints/lines 为空） */
    readonly scanError?: string,
  ) {
    super(
      scanError
        ? `主机 ${host} 的主机密钥未受信任，且读取主机指纹失败：${scanError}`
        : `主机 ${host} 的主机密钥尚未确认，请核对指纹后再信任`,
    );
  }
}

export class EnvironmentsPool {
  private connections = new Map<
    string,
    {
      handle: ReturnType<typeof sshConnection>;
      key: string;
    }
  >();

  private readonly knownHostsFile: string;

  constructor(dataDir: string = PATHS.data) {
    this.knownHostsFile = path.join(dataDir, 'ssh', 'known_hosts');
    ensureDir(path.dirname(this.knownHostsFile));
  }

  buildSshTarget(env: RemoteEnvironmentConfig): SshTarget {
    return {
      host: env.host,
      user: env.user || undefined,
      port: env.port || 22,
      identityFile: env.identityFile ? expandHome(env.identityFile) : undefined,
      knownHostsFile: this.knownHostsFile,
      hostKeyAlias: `pi-env-${env.id}`,
    };
  }

  getOrCreateConnection(env: RemoteEnvironmentConfig): ReturnType<typeof sshConnection> {
    if (env.enabled === false) {
      throw new Error(`远程机器环境 "${env.id}" 已停用`);
    }
    const target = this.buildSshTarget(env);
    const key = JSON.stringify(target);
    const existing = this.connections.get(env.id);
    if (existing && existing.key === key) {
      return existing.handle;
    }
    if (existing) {
      try {
        existing.handle.connection.close();
      } catch {
        // ignore
      }
      this.connections.delete(env.id);
    }
    const handle = sshConnection(target);
    this.connections.set(env.id, { handle, key });
    return handle;
  }

  getRemoteExecutionEnv(env: RemoteEnvironmentConfig): RemoteExecutionEnv {
    const handle = this.getOrCreateConnection(env);
    return new RemoteExecutionEnv({
      connection: handle.connection,
      id: `pi-env:${env.id}`,
      cwd: env.cwd,
    });
  }

  closeConnection(envId: string): void {
    const existing = this.connections.get(envId);
    if (existing) {
      try {
        existing.handle.connection.close();
      } catch {
        // ignore
      }
      this.connections.delete(envId);
    }
  }

  closeAll(): void {
    for (const item of this.connections.values()) {
      try {
        item.handle.connection.close();
      } catch {
        // ignore
      }
    }
    this.connections.clear();
  }

  async scanHostKey(env: RemoteEnvironmentConfig): Promise<{ lines: string[]; fingerprints: string[] }> {
    const target = this.buildSshTarget(env);
    return await scanHostKey(target);
  }

  async acceptHostKey(env: RemoteEnvironmentConfig, lines: readonly string[]): Promise<void> {
    const target = this.buildSshTarget(env);
    await acceptHostKey(target, lines);
    // 写进 known_hosts 之后落一条审计记录（指纹由这些行本地算出，不信任调用方传入的值）。
    // 接受后写记录失败会抛错，不静默丢审计。
    recordEnvironmentHostKey(env.id, hostKeyFingerprintsFromLines(lines));
  }

  async forgetHostKey(env: RemoteEnvironmentConfig): Promise<void> {
    const target = this.buildSshTarget(env);
    this.closeConnection(env.id);
    await forgetHostKey(target);
  }

  protected async doConnectSsh(target: SshTarget): Promise<Awaited<ReturnType<typeof connectSsh>>> {
    return await connectSsh(target);
  }

  /**
   * 未知主机：扫描出指纹交给上层展示（只读，不写 known_hosts）。扫描失败也要把
   * 「主机密钥未受信任」这个事实传上去，而不是变成一条不相关的 SSH 报错。
   */
  private async confirmationRequired(
    env: RemoteEnvironmentConfig,
    cause: HostKeyUnknownError,
  ): Promise<HostKeyConfirmationRequiredError> {
    try {
      const scanned = await this.scanHostKey(env);
      // 优先用 ssh-keygen 的口径；它没输出可解析的指纹时，从 known_hosts 行本地算一遍作为兜底，
      // 否则 UI 拿不到指纹、用户无法核对。
      const parsed = parseHostKeyFingerprints(scanned.fingerprints);
      const fingerprints = parsed.length > 0 ? parsed : hostKeyFingerprintsFromLines(scanned.lines);
      return new HostKeyConfirmationRequiredError(env.id, env.host, fingerprints, scanned.lines);
    } catch (scanErr) {
      const scanError = scanErr instanceof Error ? scanErr.message : String(scanErr);
      return new HostKeyConfirmationRequiredError(env.id, env.host, [], [], scanError || cause.message);
    }
  }

  async probe(
    env: RemoteEnvironmentConfig,
    options?: ProbeOptions,
  ): Promise<{
    platform: string;
    arch: string;
    home: string;
    warnings: string[];
    daemonInfo?: {
      version: string;
      pid: number;
      cwd: string;
    };
  }> {
    if (env.enabled === false) {
      throw new Error(`远程机器环境 "${env.id}" 已停用`);
    }
    const autoAccept = options?.autoAccept === true;
    const target = this.buildSshTarget(env);

    let connResult: Awaited<ReturnType<typeof connectSsh>> | undefined;
    try {
      try {
        connResult = await this.doConnectSsh(target);
      } catch (err) {
        if (!(err instanceof HostKeyUnknownError)) {
          // 主机密钥变动（HostKeyChangedError）和其他 SSH 错误原样上抛：变化永不自动接受。
          throw err;
        }
        if (!autoAccept) {
          // 默认路径（D139）：不写 known_hosts，回指纹等人工确认。
          throw await this.confirmationRequired(env, err);
        }
        const { lines } = await this.scanHostKey(env);
        if (lines.length === 0) {
          throw err;
        }
        await this.acceptHostKey(env, lines);
        connResult = await this.doConnectSsh(target);
      }

      const { connection, remote } = connResult;
      let daemonInfo: { version: string; pid: number; cwd: string } | undefined;
      try {
        const info = await connection.info();
        daemonInfo = {
          version: info.version,
          pid: info.pid,
          cwd: info.cwd,
        };
      } catch {
        // ignore
      }
      return {
        platform: remote.platform,
        arch: remote.arch,
        home: remote.home,
        warnings: remote.warnings ?? [],
        daemonInfo,
      };
    } finally {
      if (connResult?.connection) {
        try {
          await connResult.connection.close();
        } catch {
          // ignore
        }
      }
    }
  }
}
