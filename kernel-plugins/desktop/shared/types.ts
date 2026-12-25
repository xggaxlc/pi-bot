export type DesktopPlatformKind = 'linux' | 'darwin' | 'unsupported';

export type DesktopMode = 'primary-x11vnc' | 'virtual-xvnc' | 'external' | 'darwin' | 'unsupported';

export type DesktopQualityMode = 'hd' | 'saver';

export type DesktopQualitySetting = 'auto' | DesktopQualityMode;

export interface DesktopDependencyItem {
  name: string;
  installed: boolean;
  command: string;
  packageHint: string;
}

export interface DesktopSetupProgress {
  state: 'idle' | 'running' | 'succeeded' | 'failed';
  logs: string[];
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface DesktopStatus {
  platform: DesktopPlatformKind;
  mode: DesktopMode;
  supported: boolean;
  installed: boolean;
  running: boolean;
  managed: boolean;
  host: string;
  port: number;
  display?: string;
  resolution: string;
  pid?: number;
  passwordlessSudo: boolean;
  installCommand: string;
  aptCommand: string;
  dependencies: DesktopDependencyItem[];
  setup: DesktopSetupProgress;
  message: string;
}

export interface DesktopStartResult {
  ok: boolean;
  status: DesktopStatus;
}

export interface DesktopSetupResponse {
  ok: boolean;
  setup: DesktopSetupProgress;
}

export interface DesktopPluginConfig {
  resolution?: string;
  port?: number;
  defaultQuality?: DesktopQualitySetting;
}

export interface DesktopLogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}
