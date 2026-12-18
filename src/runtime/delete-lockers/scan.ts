/**
 * 枚举「谁占着这个 Bot 目录」（规格 §3 / §3.1）。
 *
 * 证据有三个来源，强弱不同：
 *
 * 1. **文件句柄**（`handle`）：`scan.ps1` 用 Restart Manager 查，最硬的证据。
 * 2. **工作目录**（`cwd`）：`scan.ps1` 从每个进程的 PEB 读 cwd（WOW64 进程走 32 位分支），cwd 落在这个目录
 *    或它的子目录里就是强证据 —— `nohup node web/serve.mjs` 这种命令行只有相对路径、也没有文件句柄的进程
 *    就靠它。平台自己记着的 ACP 会话也按 cwd 记。
 * 3. **命令行**（`command-line`）：`scan.ps1` 顺带把命令行里出现这个目录的进程报上来（终端 `cd` 进去再启动
 *    子进程就是这个形状），只能算「可能」。
 *
 * 解析、合并、排序、`canKill` 全是纯函数：Linux 上直接喂 fixture JSON 就能把 Windows 的分支钉住，
 * 不需要 Windows 真机（规格 §5）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../../log.js';
import { isPathInside, relativeToDir } from './paths.js';
import type {
  BotDirLocker,
  BotDirLockerKind,
  BotDirLockerReason,
  BotDirLockScan,
  PlatformSessionLocker,
  ScanReport,
  ScanReportProcess,
} from './types.js';

const log = createLogger('bot-dir-lockers');

/** Node 侧的总超时：脚本自己还会在 `-TimeBudgetMs` 之前提前收工（规格 §3.1 尾）。 */
export const SCAN_TIMEOUT_MS = 15_000;
/** 文件枚举上限。够覆盖真实的 Bot 目录，又不至于让 RM 注册跑上一分钟。 */
export const MAX_SCAN_FILES = 2000;
export const MAX_LOCKER_FILES = 5;

export const DIR_LOCKERS_UNSUPPORTED_MESSAGE = '只有 Windows 支持枚举占用进程';
export const DIR_LOCKERS_KILL_UNSUPPORTED_MESSAGE = '只有 Windows 支持结束占用进程';

/** 平台会话的显示名：它们是 `pi-bot` 拉起来的，用户认这个。 */
const PLATFORM_PROCESS_NAME = 'pi-bot';
const PLATFORM_SESSION_NOTE = 'pi-bot 的 ACP 进程';

/** 合并时用「强度」：self 最强（必须留得住，否则祖先链会变成可勾选）。 */
const KIND_RANK: Record<BotDirLockerKind, number> = { possible: 1, external: 2, platform: 3, self: 4 };
/** 展示时用「顺序」：平台自己的放最上面，`self` 垫底（它本来就不能选）。 */
const KIND_ORDER: Record<BotDirLockerKind, number> = { platform: 1, external: 2, possible: 3, self: 4 };
const REASON_RANK: Record<BotDirLockerReason, number> = { 'command-line': 1, cwd: 2, handle: 3 };

export interface PowerShellScanInput {
  dir: string;
  selfPid: number;
  timeoutMs?: number;
}

export interface PowerShellScanOutcome {
  ok: boolean;
  report?: ScanReport;
  /** 人话（不含脚本原文：PowerShell 的异常消息里常有绝对路径，规格 §3.3）。 */
  error?: string;
}

export type PowerShellScanRunner = (input: PowerShellScanInput) => Promise<PowerShellScanOutcome>;

export interface ScanDeps {
  platform: NodeJS.Platform;
  runPowerShellScan: PowerShellScanRunner;
  getPlatformSessionLockers: (dir: string) => Promise<PlatformSessionLocker[]>;
  selfPid: number;
  now: () => number;
}

export interface BuildLockersOptions {
  dir: string;
  /** `scan.ps1` 回报的展开后目标目录（8.3 短路径展开）；与 `cwd` 用同一归一化口径复核。 */
  resolvedDir?: string;
  selfPid: number;
  ancestors?: number[];
  platformSessions?: PlatformSessionLocker[];
  processes?: ScanReportProcess[];
  platform?: NodeJS.Platform;
}

function isPidLike(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/**
 * 命令行里**真的提到了这个目录**：命中处两侧必须是路径分隔符、引号、空白或行首/行尾。
 *
 * 只做裸子串会把它当成「可能占用」：`...\bots\demo2` 含 `...\bots\demo`，而 `possible` 在界面上可勾选，
 * 一勾就是 `taskkill /T /F` 打到了兄弟 Bot 的进程。Windows 的路径大小写不敏感、正反斜杠等价，两样都认。
 * 这是 `scan.ps1` 里同一条规则的防御性复算：脚本回归时，列表也不会把兄弟目录的进程收进来。
 */
export function commandLineMentionsDir(
  commandLine: string,
  dir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!commandLine) return false;
  const windows = platform === 'win32';
  const line = windows ? commandLine.replace(/\//g, '\\') : commandLine;
  const rawNeedle = windows ? dir.replace(/\//g, '\\') : dir;
  const needle = windows ? rawNeedle.replace(/\\+$/, '') : rawNeedle.replace(/\/+$/, '');
  if (!needle) return false;
  const boundaries = windows ? ['\\', '"', "'"] : ['/', '"', "'"];
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), windows ? 'gi' : 'g');
  for (const match of line.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > 0) {
      const before = line[index - 1];
      if (!boundaries.includes(before) && !/\s/.test(before)) continue;
    }
    const afterIndex = index + needle.length;
    if (afterIndex < line.length) {
      const after = line[afterIndex];
      if (!boundaries.includes(after) && !/\s/.test(after)) continue;
    }
    return true;
  }
  return false;
}

function parseReportProcess(raw: unknown): ScanReportProcess | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  if (!isPidLike(record.pid)) return undefined;
  const reasons = Array.isArray(record.reasons)
    ? record.reasons.filter(
        (item): item is string => item === 'handle' || item === 'cwd' || item === 'command-line',
      )
    : [];
  const files = Array.isArray(record.files)
    ? record.files.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  return {
    pid: record.pid,
    parentPid: isPidLike(record.parentPid) ? record.parentPid : undefined,
    name: asString(record.name),
    commandLine: asString(record.commandLine),
    cwd: asString(record.cwd),
    startedAt: asString(record.startedAt),
    reasons,
    files,
  };
}

/**
 * `scan.ps1` 的输出文件 → 结构体。形状不对就返回 `undefined`，由调用方翻成 `supported:false` + 人话，
 * **不抛错**（规格 §3 末：不抛到路由 500）。
 */
export function parseScanReport(raw: unknown): ScanReport | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.ok !== 'boolean') return undefined;
  const processes: ScanReportProcess[] = [];
  if (Array.isArray(record.processes)) {
    for (const item of record.processes) {
      const process = parseReportProcess(item);
      if (process) processes.push(process);
    }
  }
  return {
    ok: record.ok,
    error: typeof record.error === 'string' ? record.error : null,
    dir: asString(record.dir),
    truncated: record.truncated === true,
    ancestors: Array.isArray(record.ancestors) ? record.ancestors.filter(isPidLike) : [],
    processes,
  };
}

interface LockerDraft {
  pid: number;
  name: string;
  startedAt?: string;
  kind: BotDirLockerKind;
  reason: BotDirLockerReason;
  files: string[];
  note?: string;
}

const COMMAND_LINE_NOTE = '命令行里出现了这个目录';

function mergeDraft(draft: LockerDraft, incoming: Omit<LockerDraft, 'pid' | 'files'> & { files?: string[] }): void {
  if (KIND_RANK[incoming.kind] > KIND_RANK[draft.kind]) draft.kind = incoming.kind;
  if (REASON_RANK[incoming.reason] > REASON_RANK[draft.reason]) draft.reason = incoming.reason;
  // 平台会话先入表（只有我们知道它是 ACP 进程），随后 RM/CIM 报上来的才是真正的进程名：让后者覆盖占位名。
  if (incoming.name && (!draft.name || draft.name === PLATFORM_PROCESS_NAME)) draft.name = incoming.name;
  if (!draft.startedAt && incoming.startedAt) draft.startedAt = incoming.startedAt;
  // command-line 的 note 只在它还是最终证据时成立：被 handle/cwd 升级后要清掉；平台会话的说明不受影响。
  if (draft.note === COMMAND_LINE_NOTE && draft.reason !== 'command-line') draft.note = undefined;
  if (
    !draft.note &&
    incoming.note &&
    (incoming.note !== COMMAND_LINE_NOTE || draft.reason === 'command-line')
  ) {
    draft.note = incoming.note;
  }
  for (const file of incoming.files ?? []) {
    if (!draft.files.includes(file)) draft.files.push(file);
  }
}

/**
 * 把三路证据合成一份 `BotDirLocker[]`（规格 §2.4 的排序与去重规则）。
 *
 * 同一个 pid 只出现一次：`files` 取并集，`reason` 取更强的一个（handle > cwd > command-line），`kind` 取
 * 更强的身份（self > platform > external > possible）—— 「self」必须留得住，否则一个既是我们的祖先、又被
 * RM 报成 `external` 的 pid 会变成可勾选。
 */
export function buildLockers(options: BuildLockersOptions): BotDirLocker[] {
  const platform = options.platform ?? process.platform;
  const compareDir =
    typeof options.resolvedDir === 'string' && options.resolvedDir.trim()
      ? options.resolvedDir
      : options.dir;
  const ancestors = new Set((options.ancestors ?? []).filter(isPidLike));
  const drafts = new Map<number, LockerDraft>();
  const draftOf = (pid: number): LockerDraft => {
    let draft = drafts.get(pid);
    if (!draft) {
      draft = { pid, name: '', kind: 'possible', reason: 'command-line', files: [] };
      drafts.set(pid, draft);
    }
    return draft;
  };
  const isSelf = (pid: number): boolean => pid === options.selfPid || ancestors.has(pid);

  for (const session of options.platformSessions ?? []) {
    if (!isPidLike(session.pid)) continue;
    mergeDraft(draftOf(session.pid), {
      name: PLATFORM_PROCESS_NAME,
      kind: isSelf(session.pid) ? 'self' : 'platform',
      reason: 'cwd',
      note: PLATFORM_SESSION_NOTE,
    });
  }

  for (const process of options.processes ?? []) {
    if (!isPidLike(process.pid)) continue;
    const reasons = process.reasons ?? [];
    const handle = reasons.includes('handle');
    // cwd 是强证据，但脚本报上来的 `cwd` 必须再复核一次：`cwd` 缺失（老脚本 / fixture）、非字符串、
    // 兄弟目录（demo vs demo2）、`..` 逃出目录之外，一律不算 —— 不能只看 reasons 里的 `'cwd'`。
    // 脚本已把目标目录与 cwd 都展开成 8.3 长路径并用同一个结果回报；Node 侧用展开后的目标复核，
    // 不再拿原始的 8.3 短别名去比长 cwd。
    const cwdMatch =
      reasons.includes('cwd') &&
      typeof process.cwd === 'string' &&
      isPathInside(compareDir, process.cwd, platform);
    // 命令行只是弱证据，而且只认「按路径边界命中这个目录」：兄弟目录（demo vs demo2 / demo-old）不算。
    // 报告里没有命令行（老报告 / fixture）时沿用脚本给的 reasons，避免把真实占用者漏掉。
    if (!handle && !cwdMatch) {
      const mentions = process.commandLine
        ? commandLineMentionsDir(process.commandLine, compareDir, platform) ||
          (compareDir !== options.dir && commandLineMentionsDir(process.commandLine, options.dir, platform))
        : reasons.includes('command-line');
      if (!mentions) continue;
    }
    const strong = handle || cwdMatch;
    const kind: BotDirLockerKind = isSelf(process.pid) ? 'self' : strong ? 'external' : 'possible';
    // reason 取最强的那一个：handle > cwd > command-line（与 REASON_RANK 一致）。
    const reason: BotDirLockerReason = handle ? 'handle' : cwdMatch ? 'cwd' : 'command-line';
    mergeDraft(draftOf(process.pid), {
      name: process.name ?? '',
      kind,
      reason,
      startedAt: process.startedAt,
      files: (process.files ?? []).map((file) => {
        const relative = relativeToDir(compareDir, file, platform);
        if (relative || compareDir === options.dir) return relative;
        return relativeToDir(options.dir, file, platform);
      }),
      // cwd 不写 note：界面已经按 reason 渲染「工作目录在这个 Bot 的目录里」。
      note: reason === 'command-line' ? COMMAND_LINE_NOTE : undefined,
    });
  }

  const lockers = [...drafts.values()].map((draft): BotDirLocker => {
    const files = [...new Set(draft.files.filter(Boolean))].slice(0, MAX_LOCKER_FILES);
    return {
      pid: draft.pid,
      name: draft.name || `pid ${draft.pid}`,
      ...(draft.startedAt ? { startedAt: draft.startedAt } : {}),
      kind: draft.kind,
      reason: draft.reason,
      files,
      canKill: !(draft.kind === 'self' || draft.pid <= 4 || isSelf(draft.pid)),
      ...(draft.note ? { note: draft.note } : {}),
    };
  });
  return lockers.sort(compareLockers);
}

/** 排序：platform → external → possible → self，同类按 pid 升序。 */
export function compareLockers(a: BotDirLocker, b: BotDirLocker): number {
  const byKind = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
  return byKind !== 0 ? byKind : a.pid - b.pid;
}

/** PowerShell 脚本的绝对路径（`scan.ps1` 与它同目录，走 `import.meta.url` 而不是仓库相对路径）。 */
export function scanScriptPath(): string {
  return fileURLToPath(new URL('./scan.ps1', import.meta.url));
}

interface ScriptRunResult {
  code: number | null;
  timedOut: boolean;
  missing: boolean;
}

function runScript(exe: string, args: string[], timeoutMs: number): Promise<ScriptRunResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      // 目录只作为 argv 的一项进去：不拼 shell、不拼字符串（规格 §3.3）。
      child = spawn(exe, args, { windowsHide: true, stdio: 'ignore', shell: false });
    } catch {
      resolve({ code: null, timedOut: false, missing: true });
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const done = (result: ScriptRunResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // 已经退出
      }
      done({ code: null, timedOut: true, missing: false });
    }, timeoutMs);
    timer.unref?.();
    child.once('error', (error: NodeJS.ErrnoException) => {
      done({ code: null, timedOut: false, missing: error.code === 'ENOENT' });
    });
    child.once('exit', (code) => done({ code, timedOut: false, missing: false }));
  });
}

/**
 * 跑一遍 `scan.ps1`，读它写出来的 UTF-8 JSON，删临时文件。
 *
 * 脚本的 stdout/stderr 一律不读（`stdio: 'ignore'`）：PowerShell 的异常行里带着绝对路径与用户目录，
 * 把它原样回前端就是泄露（规格 §3.3）。失败只回一句人话，原文进 `log.warn`。
 */
export async function runPowerShellScan(input: PowerShellScanInput): Promise<PowerShellScanOutcome> {
  const timeoutMs = input.timeoutMs ?? SCAN_TIMEOUT_MS;
  const scriptPath = scanScriptPath();
  const outFile = path.join(
    os.tmpdir(),
    `pi-bot-dirlockers-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`,
  );
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    '-Dir',
    input.dir,
    '-OutFile',
    outFile,
    '-SelfPid',
    String(input.selfPid),
    '-MaxFiles',
    String(MAX_SCAN_FILES),
  ];
  try {
    let run = await runScript('powershell.exe', args, timeoutMs);
    if (run.missing) run = await runScript('pwsh', args, timeoutMs);
    if (run.missing) return { ok: false, error: '找不到 PowerShell，无法枚举占用进程' };
    if (run.timedOut) return { ok: false, error: `枚举占用进程超时（${Math.round(timeoutMs / 1000)} 秒）` };
    let text: string;
    try {
      text = fs.readFileSync(outFile, 'utf8');
    } catch {
      return { ok: false, error: '扫描脚本没有写出结果' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
      return { ok: false, error: '扫描结果无法解析' };
    }
    const report = parseScanReport(parsed);
    if (!report) return { ok: false, error: '扫描结果无法解析' };
    if (!report.ok) {
      log.warn(`枚举 Bot 目录占用进程失败：${report.error ?? '(脚本没给原因)'}`);
      return { ok: false, report, error: '枚举占用进程失败（服务端日志里有原文）' };
    }
    return { ok: true, report };
  } finally {
    try {
      fs.rmSync(outFile, { force: true });
    } catch {
      // 临时文件删不掉不影响结论
    }
  }
}

async function safePlatformSessions(
  deps: ScanDeps,
  dir: string,
): Promise<PlatformSessionLocker[]> {
  try {
    return await deps.getPlatformSessionLockers(dir);
  } catch (error) {
    log.warn(`读取平台 ACP 会话失败：${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/**
 * 跑枚举脚本，**任何抛错都翻成一句人话**（P2-4）。
 *
 * `runPowerShellScan` 的默认实现自己已经把「找不到 PowerShell / 超时 / JSON 解析失败」收成 `ok:false`，
 * 但注入点（`deps`）与将来的实现都可能直接抛：一抛，`GET /dir-lockers` 与 `DELETE` 就变成 500 +
 * `{"error":"<原文>"}`，既违反规格 §2.2（枚举不了也是 200 + `supported:false`），也把可能带绝对路径的
 * 异常原文交给了前端（§3.3）。原文只进日志。
 */
async function safePowerShellScan(deps: ScanDeps, dir: string): Promise<PowerShellScanOutcome> {
  try {
    return await deps.runPowerShellScan({ dir, selfPid: deps.selfPid, timeoutMs: SCAN_TIMEOUT_MS });
  } catch (error) {
    log.warn(`枚举 Bot 目录占用进程抛错：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    return { ok: false, error: '枚举占用进程失败（服务端日志里有原文）' };
  }
}

/**
 * 扫一次（规格 §2.2 / §3）。
 *
 * 非 Windows 只回 `supported:false`，**不列**平台会话：规格 §8 明确本次不做 POSIX 的枚举/结束。Windows 上
 * 即使 PowerShell 那一半挂了，平台会话照样列出来 —— 它们是我们自己进程表里的记录，不依赖 RM，而它们正是
 * 「删不掉自己 Bot 的目录」最常见的原因。
 */
export async function scanBotDirLockers(dir: string, deps: ScanDeps): Promise<BotDirLockScan> {
  const scannedAt = deps.now();
  if (deps.platform !== 'win32') {
    return { supported: false, lockers: [], truncated: false, error: DIR_LOCKERS_UNSUPPORTED_MESSAGE, scannedAt };
  }
  const platformSessions = await safePlatformSessions(deps, dir);
  const run = await safePowerShellScan(deps, dir);
  if (!run.ok || !run.report) {
    return {
      supported: false,
      lockers: buildLockers({ dir, selfPid: deps.selfPid, platformSessions, platform: deps.platform }),
      truncated: false,
      error: run.error ?? '枚举占用进程失败',
      scannedAt,
    };
  }
  return {
    supported: true,
    lockers: buildLockers({
      dir,
      resolvedDir: run.report.dir,
      selfPid: deps.selfPid,
      ancestors: run.report.ancestors,
      platformSessions,
      processes: run.report.processes,
      platform: deps.platform,
    }),
    truncated: run.report.truncated === true,
    error: null,
    scannedAt,
  };
}
