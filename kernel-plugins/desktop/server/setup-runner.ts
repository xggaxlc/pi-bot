import type child_process from 'node:child_process';
import type { DesktopSetupProgress } from '../shared/types.js';

export const DESKTOP_APT_COMMAND =
  'sudo apt-get update && sudo apt-get install -y tigervnc-standalone-server xfce4 xfce4-terminal dbus-x11 fonts-noto-cjk x11vnc';
export const DESKTOP_INSTALL_COMMAND = DESKTOP_APT_COMMAND;
export const DESKTOP_NONINTERACTIVE_APT_COMMAND =
  'sudo -n apt-get update && sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y tigervnc-standalone-server xfce4 xfce4-terminal dbus-x11 fonts-noto-cjk x11vnc';

export const SETUP_LOG_MAX_LINES = 200;

export interface DesktopChildProcess {
  pid?: number;
  stdout?: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once?(event: string, listener: (...args: any[]) => void): unknown;
  kill?(signal?: NodeJS.Signals | number): boolean;
  unref?(): void;
}

export type DesktopSpawnFn = (
  command: string,
  args: string[],
  options?: child_process.SpawnOptions,
) => DesktopChildProcess;

export type DesktopRunSetupCommandFn = (
  command: string,
  onLine: (line: string) => void,
) => Promise<{ ok: boolean; error?: string }>;

export function defaultRunSetupCommand(
  spawnFn: DesktopSpawnFn,
  command: string,
  onLine: (line: string) => void,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: { ok: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const child = spawnFn('sh', ['-c', command], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const attachReader = (stream: NodeJS.ReadableStream | null | undefined) => {
      if (!stream) return;
      let remainder = '';
      stream.on('data', (chunk: Buffer | string) => {
        const text = remainder + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
        const lines = text.split(/\r?\n/);
        remainder = lines.pop() ?? '';
        for (const line of lines) {
          if (line) onLine(line);
        }
      });
      stream.on('end', () => {
        if (remainder.trim()) {
          onLine(remainder.trimEnd());
          remainder = '';
        }
      });
    };

    attachReader(child.stdout);
    attachReader(child.stderr);

    child.on('error', (err: unknown) => {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
    });

    child.on('close', (code: number | null) => {
      if (code === 0) {
        finish({ ok: true });
      } else {
        finish({ ok: false, error: `安装命令退出码: ${code ?? 'unknown'}` });
      }
    });
  });
}

export class DesktopSetupRunner {
  private promise: Promise<DesktopSetupProgress> | null = null;
  private state: DesktopSetupProgress = { state: 'idle', logs: [] };

  private readonly runSetupCommandFn: DesktopRunSetupCommandFn;

  constructor(runSetupCommandFn: DesktopRunSetupCommandFn) {
    this.runSetupCommandFn = runSetupCommandFn;
  }

  getProgress(): DesktopSetupProgress {
    return {
      ...this.state,
      logs: [...this.state.logs],
    };
  }

  async waitForSetup(): Promise<DesktopSetupProgress> {
    if (this.promise) {
      return this.promise;
    }
    return this.getProgress();
  }

  async run(): Promise<DesktopSetupProgress> {
    if (this.state.state === 'running') {
      return this.getProgress();
    }

    this.state = {
      state: 'running',
      logs: [],
      startedAt: Date.now(),
    };

    const appendLine = (line: string) => {
      const cleaned = line.replace(/\r$/, '');
      if (!cleaned) return;
      this.state.logs.push(cleaned);
      if (this.state.logs.length > SETUP_LOG_MAX_LINES) {
        this.state.logs = this.state.logs.slice(-SETUP_LOG_MAX_LINES);
      }
    };

    this.promise = (async () => {
      try {
        const res = await this.runSetupCommandFn(DESKTOP_NONINTERACTIVE_APT_COMMAND, appendLine);
        if (res.ok) {
          this.state = {
            ...this.state,
            state: 'succeeded',
            finishedAt: Date.now(),
          };
        } else {
          this.state = {
            ...this.state,
            state: 'failed',
            error: res.error || '桌面依赖安装失败',
            finishedAt: Date.now(),
          };
        }
      } catch (err) {
        this.state = {
          ...this.state,
          state: 'failed',
          error: err instanceof Error ? err.message : String(err),
          finishedAt: Date.now(),
        };
      }
      return this.getProgress();
    })();

    return this.getProgress();
  }
}
