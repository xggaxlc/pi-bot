import fs from 'node:fs';
import path from 'node:path';

/**
 * 升级时把 `node_modules` **挪开**，而不是让 `npm ci` 就地删掉它。
 *
 * 为什么需要它：`npm ci` 的第一件事是清空 `node_modules`。Windows 不允许删除一个正被进程映射的文件，而
 * **服务进程自己就加载着** `node_modules/@img/sharp-win32-x64/lib/libvips-42.dll`（`src/media/image-process.ts`、
 * `src/plugins/coding/file-tools.ts`、`src/kernel/media-service.ts` 都 `import sharp`）。于是「服务还活着 +
 * lockfile 变了要 `npm ci`」这条组合在 Windows 上必然 EPERM，而且是在**已经删掉一部分之后**才失败：树坏了、
 * 旧服务还在跑、随后的回滚又去停服务换数据库——一次失败的升级直接变成一次停机（2026-12-04 两次网页升级都是
 * 这个现场，日志在 `scratch/upgrade-2026-12-04T02-10-15-473Z.log`）。
 *
 * 目录改名不受这条限制（实测：进程映射着 libvips 时 `unlink` 该 dll 是 EPERM，`rename` 整个 `node_modules`
 * 成功；进程还活着时 `rm -rf` 挪走的那棵仍是 EPERM）。所以流程改成：
 *
 *   1. `parkNodeModules()`：整棵 `node_modules` 改名挪进 `.tmp-pibot-parked-<stamp>/node_modules`；
 *   2. `npm ci` 装进一个全新的空目录——没有锁，不会撞 EPERM；
 *   3. 装失败 → `restoreParkedNodeModules()` 把挪走的那棵**改名挪回**，不联网、不重装，旧服务全程没被碰过；
 *   4. 装成功 → 旧的那棵留到新实例探活通过之后再删（`cleanupParkedNodeModules()`）。
 *
 * 挪走的目录必须被 git 忽略，否则下一次升级会因「工作树不干净」被拒：`.gitignore` 里已有 `.tmp-` 前缀的
 * 忽略规则，所以容器目录统一叫 `.tmp-pibot-parked-<stamp>`。
 *
 * 这里只有文件系统操作，不认识 git / 服务 / 流水线：调用方（`update.ts` / `update-runner.ts`）决定什么时候挪、
 * 什么时候挪回、什么时候删。
 */

/** 容器目录前缀：`.tmp-` 开头的目录名已被 .gitignore 忽略，改它等于让下一次升级因脏工作树被拒。 */
export const PARKED_DIR_PREFIX = '.tmp-pibot-parked-';

/** 挪不走时的说明：调用方据此决定是否照旧就地 `npm ci`（至少不比今天差）。 */
export interface ParkResult {
  /** 真的挪走了才有值：容器目录里的 `node_modules` 绝对路径。 */
  parked?: string;
  /** 没挪走的原因（没有 node_modules / 改名失败）。 */
  note?: string;
}

export interface RestoreResult {
  ok: boolean;
  message: string;
}

/**
 * 本**轮**升级动过的一个依赖目录：旧树挪到哪，以及旧树是否已经被挪回原位。
 *
 * `restored` 是 #630 加的。`npm ci` 失败后旧树挪回成功，这棵树就是升级前那套了——回滚不该再挪一次（源目录
 * 已经不在原位了），也不该再按旧 lockfile 重装一遍（树已经在位；Windows 上就地装还会再撞一次 EPERM）。
 * 但它仍然是「本轮动过的目录」：回滚必须知道它被动过，否则同一个循环里已经装成新版的另一个目录（根目录）
 * 就会被漏掉，回滚一边报成功一边把新版依赖留在盘上。
 */
export interface ParkedDep {
  /** 挪走的旧树位置（`<dir>/.tmp-pibot-parked-<stamp>/node_modules`）。 */
  parked: string;
  /** 旧树已经挪回 `node_modules`：现役的就是升级前那套。 */
  restored: boolean;
}

export interface CleanupResult {
  removed: string[];
  /** 删不掉的（还被某个进程占着）：留着，下次升级再清。 */
  kept: string[];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 目录名用的时间戳：和升级日志同名风格（无冒号，Windows 文件名合法）。 */
export function parkStamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

function containerDir(dir: string, stamp: string): string {
  return path.join(dir, `${PARKED_DIR_PREFIX}${stamp}`);
}

/** `dir` 下所有挪出来的容器目录，按名字倒序（时间戳单调，最新在前）。 */
export function listParkedDirs(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(PARKED_DIR_PREFIX))
    .map((entry) => path.join(dir, entry.name))
    .sort()
    .reverse();
}

/** 最新的一棵挪出来的依赖目录（没有则 `undefined`）。只给诊断与测试用：回滚一律用调用方记录的路径。 */
export function newestParkedNodeModules(dir: string): string | undefined {
  for (const container of listParkedDirs(dir)) {
    const candidate = path.join(container, 'node_modules');
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * 把 `dir/node_modules` 整棵挪进 `.tmp-pibot-parked-<stamp>/node_modules`。
 *
 * 挪不动不是错误：返回 `note`，调用方照旧就地 `npm ci`（今天的行为），只是把原因写进升级报告。
 */
export function parkNodeModules(dir: string, stamp: string): ParkResult {
  const live = path.join(dir, 'node_modules');
  if (!fs.existsSync(live)) return { note: '没有 node_modules，无需挪走' };
  const container = containerDir(dir, stamp);
  const parked = path.join(container, 'node_modules');
  const containerExisted = fs.existsSync(container);
  const move = (): void => {
    fs.mkdirSync(container, { recursive: true });
    fs.renameSync(live, parked);
  };
  try {
    move();
    return { parked };
  } catch {
    // Windows 上杀软扫一眼就可能瞬时 EPERM（cleanup 已经为此重试三次）：这里再试一次，
    // 成本几乎为零，失败也只是退回就地 `npm ci`，不比今天差。
    try {
      move();
      return { parked };
    } catch (error) {
      // 只清自己刚建的空壳：容器里已经有东西（同一个 stamp 撞车）时绝不能连它一起删。
      if (!containerExisted) {
        try {
          fs.rmSync(container, { recursive: true, force: true });
        } catch {
          // best effort
        }
      }
      return { note: `挪开 node_modules 失败：${messageOf(error)}` };
    }
  }
}

/**
 * 把挪走的那棵挪回 `dir/node_modules`。
 *
 * `parked` 必填：只恢复调用方记录的「本次升级挪走的那一棵」。历史残留的 `.tmp-pibot-parked-*` 不是
 * 这次升级前的树，拿它覆盖现役 node_modules 会换上一套与当前 lockfile 无关的依赖。
 *
 * 全程可逆：新装的那棵先改名到 `.tmp-pibot-discarded-<stamp>/`，再把旧树改名回来；旧树改名失败时
 * 把新树改回原位，不会留下一个空的 `node_modules`。旧树就位后再 best-effort 删 discarded。
 */
export function restoreParkedNodeModules(dir: string, stamp: string, parked: string): RestoreResult {
  const source = parked;
  if (!fs.existsSync(source)) {
    return { ok: false, message: `记录的旧依赖目录已不存在，无法原样恢复：${source}` };
  }
  const live = path.join(dir, 'node_modules');
  const discarded = path.join(dir, `.tmp-pibot-discarded-${stamp}`);
  let movedAside: string | undefined;
  if (fs.existsSync(live)) {
    // 先把新树改名挪开（不删）：后面旧树改不回来时，它还能改回原位。
    try {
      fs.mkdirSync(discarded, { recursive: true });
      movedAside = path.join(discarded, 'node_modules');
      fs.renameSync(live, movedAside);
    } catch (error) {
      return { ok: false, message: `新装的 node_modules 既删不掉也挪不开，旧依赖未恢复：${messageOf(error)}` };
    }
  }
  try {
    fs.renameSync(source, live);
  } catch (error) {
    // 旧树没挪回来：把刚挪开的新树改回原位，别留下一个空的 node_modules。
    if (movedAside) {
      try {
        fs.renameSync(movedAside, live);
      } catch (restoreError) {
        return {
          ok: false,
          message:
            `把旧依赖挪回失败（${messageOf(error)}），新依赖也改不回去（${messageOf(restoreError)}）：` +
            `新树留在 ${discarded}，需要手工换回`,
        };
      }
    }
    return { ok: false, message: `把旧依赖目录挪回 node_modules 失败（旧树在 ${source}）：${messageOf(error)}` };
  }
  // 旧树已就位：挪开的新树 best-effort 删掉（删不掉由 `cleanupParkedNodeModules()` 收尾）。
  if (movedAside) {
    try {
      fs.rmSync(path.dirname(movedAside), { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
  // 容器目录此时应该空了：删掉它（`rmdir` 只删空目录，里面还有东西就留着，交给 cleanup）。
  try {
    fs.rmdirSync(path.dirname(source));
  } catch {
    // best effort
  }
  return { ok: true, message: '已把升级前的依赖目录原样挪回（不联网、不重装）' };
}

/**
 * 删掉 `dir` 下挪出来的容器目录（含 discarded）。
 *
 * `minAgeMs`：只清足够老的（升级开始时用，避免误删另一次正在进行的升级刚挪出来的树）。
 * 删不掉的记进 `kept`——旧进程还活着时删不掉是预期的（实测 EPERM）。
 */
export interface CleanupOptions {
  /** 只清足够老的容器目录（升级开始时用：别误删另一次正在进行的升级刚挪出来的树）。 */
  minAgeMs?: number;
  now?: number;
  /** 删一次删不掉时再试几次。默认 3 次、间隔 400ms。 */
  attempts?: number;
  retryDelayMs?: number;
  /**
   * 只清这几个 stamp 的目录（本次 park 的容器 + 本次 restore 产生的 discarded）。
   *
   * 成功升级后的收尾用这个，而不是 `minAgeMs`：本次 park 的容器就是几分钟前建的，按年龄筛会把它留下；
   * 而别的一次升级（更早）留下的 `.tmp-pibot-discarded-*` 可能正等人手工换回，不该被本次顺手删掉。
   */
  onlyStamps?: string[];
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function cleanupParkedNodeModules(dir: string, options: CleanupOptions = {}): Promise<CleanupResult> {
  const now = options.now ?? Date.now();
  const minAgeMs = options.minAgeMs ?? 0;
  const onlyStamps = options.onlyStamps;
  const attempts = Math.max(1, options.attempts ?? 3);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 400);
  const removed: string[] = [];
  const kept: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { removed, kept };
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith(PARKED_DIR_PREFIX) && !entry.name.startsWith('.tmp-pibot-discarded-')) continue;
    if (
      onlyStamps &&
      !onlyStamps.some(
        (stamp) => entry.name === `${PARKED_DIR_PREFIX}${stamp}` || entry.name === `.tmp-pibot-discarded-${stamp}`,
      )
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (minAgeMs > 0) {
      try {
        if (now - fs.statSync(full).mtimeMs < minAgeMs) {
          kept.push(full);
          continue;
        }
      } catch {
        continue;
      }
    }
    // 进程刚死、句柄还没放完，或者杀毒软件扫一眼，都会让第一次删不掉：重试几次再放弃。
    let deleted = false;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        fs.rmSync(full, { recursive: true, force: true });
        deleted = true;
        break;
      } catch {
        if (attempt < attempts && retryDelayMs > 0) await sleep(retryDelayMs);
      }
    }
    if (deleted) removed.push(full);
    else kept.push(full);
  }
  return { removed, kept };
}
