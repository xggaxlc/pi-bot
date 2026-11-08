import path from 'node:path';
import {
  acceptHostKey,
  connectSsh,
  forgetHostKey,
  HostKeyChangedError,
  HostKeyUnknownError,
  scanHostKey,
  sshConnection,
  RemoteExecutionEnv,
  type SshTarget,
} from '@earendil-works/pi-env';
import { PATHS, ensureDir } from '../config.js';
import { expandHome, type RemoteEnvironmentConfig } from '../domain/environments.js';

export interface ProbeOptions {
  autoAccept?: boolean;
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
  }

  async forgetHostKey(env: RemoteEnvironmentConfig): Promise<void> {
    const target = this.buildSshTarget(env);
    this.closeConnection(env.id);
    await forgetHostKey(target);
  }

  protected async doConnectSsh(target: SshTarget): Promise<Awaited<ReturnType<typeof connectSsh>>> {
    return await connectSsh(target);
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
    const autoAccept = options?.autoAccept !== false;
    const target = this.buildSshTarget(env);

    let connResult: Awaited<ReturnType<typeof connectSsh>> | undefined;
    try {
      try {
        connResult = await this.doConnectSsh(target);
      } catch (err) {
        if (autoAccept && err instanceof HostKeyUnknownError) {
          const { lines } = await this.scanHostKey(env);
          if (lines.length > 0) {
            await this.acceptHostKey(env, lines);
            connResult = await this.doConnectSsh(target);
          } else {
            throw err;
          }
        } else {
          throw err;
        }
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
