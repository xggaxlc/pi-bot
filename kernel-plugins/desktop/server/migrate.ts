import fs from 'node:fs';
import path from 'node:path';

export interface LegacyDesktopMigrationOptions {
  legacyDir: string | undefined;
  newDir: string;
  log: { warn(message: string): void };
}

export function migrateLegacyDesktopState(opts: LegacyDesktopMigrationOptions): string | undefined {
  const { legacyDir, newDir, log } = opts;
  let migrationError: string | undefined;
  if (!legacyDir) return undefined;
  if (path.resolve(legacyDir) === path.resolve(newDir)) return undefined;

  const lstatOrNull = (p: string): fs.Stats | null => {
    try {
      return fs.lstatSync(p);
    } catch {
      return null;
    }
  };
  const warn = (msg: string) => {
    try {
      log.warn(msg);
    } catch {
      // logger must never break migration
    }
  };

  // xvnc.pid: move to new location so a stopped/reloaded instance never re-imports a stale pid.
  const legacyPid = path.join(legacyDir, 'xvnc.pid');
  const newPid = path.join(newDir, 'xvnc.pid');
  const legacyPidStat = lstatOrNull(legacyPid);
  if (legacyPidStat) {
    const newPidStat = lstatOrNull(newPid);
    if (!legacyPidStat.isFile()) {
      warn('桌面升级迁移跳过非普通文件的旧 xvnc.pid');
    } else if (newPidStat && !newPidStat.isFile()) {
      // Never follow/chmod a symlink or touch its target, and never discard legacy pid blindly.
      warn('桌面升级迁移跳过非普通文件的新位置 xvnc.pid（保留旧 xvnc.pid 未移动）');
    } else {
      try {
        if (!newPidStat) {
          fs.mkdirSync(newDir, { recursive: true, mode: 0o700 });
          try {
            fs.renameSync(legacyPid, newPid);
          } catch {
            fs.copyFileSync(legacyPid, newPid, fs.constants.COPYFILE_EXCL);
            fs.unlinkSync(legacyPid);
          }
          try {
            fs.chmodSync(newPid, 0o600);
          } catch {
            // ignore chmod errors on freshly moved regular file
          }
        } else {
          fs.unlinkSync(legacyPid);
        }
      } catch {
        warn('桌面升级迁移 xvnc.pid 失败');
      }
    }
  }

  // vnc.key: copy to new location while keeping the old file so downgrades keep the same password.
  const legacyKey = path.join(legacyDir, 'vnc.key');
  const newKey = path.join(newDir, 'vnc.key');
  const legacyKeyStat = lstatOrNull(legacyKey);
  const newKeyStat = lstatOrNull(newKey);
  if (legacyKeyStat && newKeyStat && !newKeyStat.isFile()) {
    migrationError = '新位置桌面密码文件 vnc.key 不是普通文件（或符号链接），已拒绝读取与覆盖；请检查文件后重试';
    warn(migrationError);
  } else if (legacyKeyStat && !newKeyStat) {
    if (!legacyKeyStat.isFile()) {
      migrationError = '旧桌面密码文件 vnc.key 不是普通文件（或符号链接），已拒绝迁移；请手动迁移或设置 PI_BOT_DESKTOP_PASSWORD';
      warn(migrationError);
    } else {
      try {
        fs.mkdirSync(newDir, { recursive: true, mode: 0o700 });
        fs.copyFileSync(legacyKey, newKey, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(newKey, 0o600);
      } catch {
        try {
          fs.rmSync(newKey, { force: true });
        } catch {
          // ignore cleanup error
        }
        migrationError = '旧桌面密码文件 vnc.key 迁移失败，已暂停自动换新密码；请检查目录权限后重试';
        warn(migrationError);
      }
    }
  }

  return migrationError;
}
