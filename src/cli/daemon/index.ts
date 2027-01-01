export type { DaemonConfig, DaemonRuntime, ExecResult, SelfProcessInfo } from '../../ops/service-control/index.js';
export {
  forwardedExecArgv,
  resolveWin32LaunchCommand,
  type Win32LaunchCommand,
  type Win32LaunchKind,
  defaultDaemonRuntime,
  getDefaultDaemonConfig,
  isSystemdManaged,
  resolvePort,
  restartDaemon,
  startDaemon,
  stopDaemon,
  verifyStartedInstance,
  waitForLockRelease,
  type RestartResult,
  type RestartStage,
} from '../../ops/service-control/index.js';
