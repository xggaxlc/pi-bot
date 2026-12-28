/**
 * 主机密钥指纹（sha256）：展示给人核对的那一份信息。
 * `fingerprint` 与 `ssh-keygen -lf <pubkey>` 的输出同形（`SHA256:<base64 无填充>`）。
 */
export interface HostKeyFingerprint {
  /** 算法，如 ED25519 / RSA / ECDSA */
  algorithm: string;
  /** sha256 指纹串 */
  fingerprint: string;
  /** 密钥位数（ED25519 恒为 256），无法确定时缺省 */
  bits?: number;
}

/**
 * 人工核对并接受过的指纹记录（D138）。**只是审计与 UI 展示**：真正的信任判断仍以
 * `ssh/known_hosts` 为准，不要拿这条记录代替 known_hosts 做连接放行。
 */
export interface EnvironmentHostKeyRecord {
  fingerprints: HostKeyFingerprint[];
  /** 接受时间，ISO 8601 */
  acceptedAt: string;
}

/** 未知主机：后端返回的“待人工确认”载荷（lines 要原样回传给接受接口）。 */
export interface EnvironmentHostKeyChallenge {
  fingerprints: HostKeyFingerprint[];
  lines: string[];
}

export interface RemoteEnvironmentConfig {
  id: string;
  name: string;
  description: string;
  host: string;
  port: number;
  user: string;
  identityFile?: string;
  cwd: string;
  enabled?: boolean;
  /** 标记为只读环境时，Swarm 禁止在此开启或添加成员。 */
  readOnly?: boolean;
  /** 允许 remote_edit / remote_write 修改该机器 cwd 内文件（默认开；仅显式 false 时拒绝，不限制 remote_bash）。 */
  allowFileWrite?: boolean;
  /** 环境配置保留字段：受保护的绝对路径前缀列表（受管 worktree 移除后当前不参与 Swarm 校验）。 */
  protectedPaths?: string[];
  hostKey?: EnvironmentHostKeyRecord;
}

export interface RemoteEnvironment {
  id: string;
  name: string;
  description?: string;
  host: string;
  port: number;
  user: string;
  cwd: string;
  hasIdentityFile: boolean;
  enabled: boolean;
  readOnly?: boolean;
  allowFileWrite?: boolean;
  protectedPaths?: string[];
  /** 人工核对并接受过的主机密钥记录（D138）；可靠性仍以服务端 known_hosts 为准 */
  hostKey?: EnvironmentHostKeyRecord;
}

export interface RemoteEnvironmentInput {
  name: string;
  description?: string;
  host: string;
  port: number;
  user: string;
  cwd: string;
  identityFile?: string;
  enabled?: boolean;
  readOnly?: boolean;
  allowFileWrite?: boolean;
  protectedPaths?: string[];
}

export interface SshConfigHost {
  alias: string;
  host: string;
  port: number;
  user: string;
  identityFile?: string;
}

export interface SshConfigResponse {
  hosts: SshConfigHost[];
  defaultIdentityFile?: string;
}

export interface EnvironmentProbeResult {
  ok: boolean;
  platform?: string;
  arch?: string;
  home?: string;
  warnings?: string[];
  daemonInfo?: {
    version: string;
    pid: number;
    cwd: string;
  };
  error?: string;
  code?: string;
  /** code === 'host_key_unknown' 时才有：待核对的指纹与待接受的 known_hosts 行 */
  hostKey?: EnvironmentHostKeyChallenge;
}

export interface EnvironmentScanResult {
  lines: string[];
  fingerprints: string[];
}
