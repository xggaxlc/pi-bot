/**
 * Bot 数据的两条「危险操作」的前端唯一来源（R-17 段 3 / D209）：**删除**（可选连对话一起删）与**导出 zip**。
 *
 * 后端两条路由段 1 / 段 2 就已经就绪（D196 / D204），本单只补入口，所以这里的形状是「一个 URL + 一句文案，
 * 全仓只出现一次」：
 * - 不勾「连对话一起删」时，删除的 URL 必须与 D204 之前**逐字相同**（`/api/bots/<id>`，`?purgeConversations`
 *   一个字都不能有）；勾了才拼 `?purgeConversations=1`（服务端只认真 / 假词表，别的字符串 400）。
 * - 导出 zip 的文件名**只用服务端响应头里的那个**（`Content-Disposition`）：段 1 的命名是
 *   `bot-export-<id>-<YYYY-MM-DD>.zip`，前端再拼一遍必然与服务端不一致（日期取谁的？时区？）。
 *
 * 用 `api()` 而不是裸 `fetch`（删除那条）：D204 的反控是「不传参数 = 今天的行为不变」，
 * 连请求头/请求体也不该顺手变，而 `api()` 就是今天那个调用通道。
 *
 * 另一层（G-12 / Windows 删除被占用）：`DELETE` 在 Windows 上可能回 409 `bot_dir_locked`，带着一份占用进程
 * 列表。那条不是「失败」而是「还差用户点一下」：这里把它翻成 {@link BotDirLockedError}，界面切成「被占用」
 * 视图；结束进程（{@link killBotDirLockers}）之后由 {@link killLockersThenDelete} **自动重试同一次删除**。
 * 判定谁能结束（`canKill`）是服务端的事，这里只照着画、照着发请求。
 *
 * 列表本身可能不全：服务端扫描有上限 / 超时，超过就把 `truncated` 标 true（409 body 里带上来）。前端不重新扫，
 * 只把这句话交给界面说清楚 —— 「没列出来」不等于「没占用」。
 */
import { api, withErrorCode } from './api';
import { t, type MessageKey } from './i18n';
import type { TranslationParams } from './i18n';

/** 勾选框上那句话（说人话：用户不认识 `purgeConversations`）。 */
export const PURGE_LABEL = '同时删除这个 Bot 的对话记录（不可恢复）';

/** 勾上之后**才**出现的那句危险说明（不勾就一个字都不出现）。 */
export const PURGE_WARNING =
  '这个 Bot 的所有会话正文会一并从数据库里删掉，找不回来。不勾就只删 Bot 本身，与以前一样。';

/** 确认按钮：不勾是普通删除，勾了必须一眼看出「不可恢复」。 */
export const DELETE_BUTTON_TEXT = '确认删除';
export const DELETE_PURGE_BUTTON_TEXT = '删除并清空对话';

/** 确认按钮那句话：两个状态各一句，组件与测试都从这拿。 */
export function getPurgeLabel(): string {
  return t('dialogs.botData.purgeLabel');
}

export function getPurgeHint(): string {
  return t('dialogs.botData.purgeHint');
}

export function deleteButtonText(purgeConversations: boolean): string {
  return purgeConversations ? t('dialogs.botData.deletePurgeBtn') : t('dialogs.botData.deleteBtn');
}

/**
 * 删除 Bot 的请求地址 —— **唯一**来源（`App.handleDeleteBot` 与测试都走这里，别在别处拼第二份）。
 *
 * `purgeConversations = false` 时返回的就是今天那个地址，逐字不差。
 */
export function deleteBotPath(botId: string, purgeConversations: boolean): string {
  const path = `/api/bots/${encodeURIComponent(botId)}`;
  return purgeConversations ? `${path}?purgeConversations=1` : path;
}

/**
 * 删（可选：连对话一起删）。失败时抛出服务端那句话（`api()` 已经把 `{error}` 提出来挂在 `Error.message`），
 * 由弹窗显示成一行错误 —— 删除失败时 Bot 还在原地，静默关掉弹窗会让人以为删掉了。
 *
 * 唯一的例外是 Windows 上的「目录被占用」（HTTP 409，`code === 'bot_dir_locked'`）：那句错误文案只是标题，
 * 真正有用的是响应体里的进程列表，所以这里翻成 {@link BotDirLockedError} 往上抛 —— 弹窗认类型，不认文案。
 */
export async function deleteBot(botId: string, purgeConversations: boolean): Promise<void> {
  try {
    await api(deleteBotPath(botId, purgeConversations), { method: 'DELETE' });
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'bot_dir_locked') {
      throw botDirLockedErrorFrom(error);
    }
    throw error;
  }
}

// ------------------------------------------------------------------ 删除被占用（Windows）

/** 占用者的来源（后端 `BotDirLocker.kind`，见 `scratch/win-bot-delete-lockers-spec.md` §2.4）。 */
export type BotDirLockerKind = 'platform' | 'external' | 'possible' | 'self';

/** 为什么判定它占着目录：`handle` 最强（真的开着文件），`cwd` 次之，命令行里出现目录最弱。 */
export type BotDirLockerReason = 'cwd' | 'handle' | 'command-line';

/**
 * 一个占用者。**形状与后端同源**（`src/runtime/delete-lockers/types.ts`）。
 *
 * 前端只画不判：`canKill` 是服务端算的结果（自身、祖先链、pid<=4 一律 false），这里不改写，
 * 也不用 pid 或名字自己再猜一遍 —— 两套判定迟早对不上。
 */
export interface BotDirLocker {
  pid: number;
  name: string;
  /** ISO 8601。 */
  startedAt?: string;
  kind: BotDirLockerKind;
  reason: BotDirLockerReason;
  /** 相对 bot 目录的路径，最多 5 个。 */
  files: string[];
  /** 服务端判的「允许结束」。`kind === 'self'` 永远 false。 */
  canKill: boolean;
  /** 服务端附的一句人话（「pi-bot 的 ACP 进程」「命令行里出现了这个目录」）。 */
  note?: string;
}

/**
 * `DELETE /api/bots/:id` 在 Windows 上被占用时抛的那个错（HTTP 409 + `code: 'bot_dir_locked'`）。
 *
 * 与普通失败的区别：Bot 还在原地、**原因可操作**（列表里的进程结束掉就能继续删），所以弹窗不能只显示一行字，
 * 要切成「被占用」视图。`lockers` 可以是空数组（服务端扫不到占用者），此时界面走「重试删除」那条路，
 * 而不是假装删成功了。
 */
export class BotDirLockedError extends Error {
  readonly lockers: BotDirLocker[];
  /** 扫描本身失败的说明（「扫不到」≠「没占用」）；服务端没给就是 undefined。 */
  readonly scanError?: string;
  /** 服务端原始的 rename 报错（`EPERM: operation not permitted…`），排查用，界面上不主动展示。 */
  readonly detail?: string;
  /**
   * 这一份列表是否被截断（目录里文件太多 / 扫描超时，服务端只扫了一部分）：
   * `true` = 列表可能不全，没列出来的进程也可能占着目录。缺省 `false`（服务端没给这个字段时按「完整」看）。
   */
  readonly truncated: boolean;

  constructor(
    message: string,
    init: { lockers?: BotDirLocker[]; scanError?: string; detail?: string; truncated?: boolean } = {},
  ) {
    super(message);
    this.name = 'BotDirLockedError';
    this.lockers = init.lockers ?? [];
    this.scanError = init.scanError;
    this.detail = init.detail;
    this.truncated = init.truncated === true;
  }
}

/**
 * 是不是「被占用」那个错。
 *
 * 不用裸 `instanceof`：模块在测试里可能被从两个 URL 各加载一次（`importWeb` 与源码里的相对 import），
 * `instanceof` 会假阴；带上 `name` + `lockers` 的形状判断，两个实例都认得出来。
 */
export function isBotDirLockedError(error: unknown): error is BotDirLockedError {
  if (error instanceof BotDirLockedError) return true;
  const candidate = error as { name?: unknown; lockers?: unknown } | null | undefined;
  return !!candidate && candidate.name === 'BotDirLockedError' && Array.isArray(candidate.lockers);
}

/** `api()` 抛出来的那个 409 → {@link BotDirLockedError}（只在这个文件里用：形状解析只有一处）。 */
function botDirLockedErrorFrom(error: unknown): BotDirLockedError {
  const source = (error ?? {}) as { message?: unknown; body?: unknown };
  const body = (source.body ?? {}) as {
    lockers?: unknown;
    scanError?: unknown;
    detail?: unknown;
    truncated?: unknown;
  };
  const message =
    typeof source.message === 'string' && source.message ? source.message : t('dialogs.botData.deleteFailed');
  return new BotDirLockedError(message, {
    lockers: Array.isArray(body.lockers) ? (body.lockers as BotDirLocker[]) : [],
    scanError: typeof body.scanError === 'string' && body.scanError ? body.scanError : undefined,
    detail: typeof body.detail === 'string' && body.detail ? body.detail : undefined,
    // 认 `true` 一个字面量：服务端发布尔；旧服务端 / 别的 body 没这个字段时按「完整」看。
    truncated: body.truncated === true,
  });
}

/** `POST /api/bots/:id/dir-lockers/kill`（只有 Windows 支持；别的平台 400 `unsupported`）。 */
export function killBotDirLockersPath(botId: string): string {
  return `/api/bots/${encodeURIComponent(botId)}/dir-lockers/kill`;
}

export interface KillLockersResult {
  ok: boolean;
  killed: number[];
  failed: Array<{ pid: number; message: string }>;
}

/**
 * 结束这些 pid（服务端**重新扫描**后再判，不信客户端这份列表），返回逐项结果。
 *
 * `ok: false` 不是「整单失败」：能结束的已经结束了，`failed` 里是不能结束的那几个及原因。
 * 这里**不删 Bot** —— 删除由调用方拿结果后自己重试，两步各自可重试。
 */
export async function killBotDirLockers(botId: string, pids: number[]): Promise<KillLockersResult> {
  return api<KillLockersResult>(killBotDirLockersPath(botId), { method: 'POST', body: { pids } });
}

/**
 * 打开锁定视图时的默认勾选：**全不勾**（铁律）。
 *
 * 列表里有平台自己的 ACP 进程：默认勾上就等于「点一下结束就顺手杀了它」。用户必须自己选。
 * 参数留着是为了让调用点仍然是「从列表算出来的」形状 —— 也方便测试钉死它对任何列表都返回 `[]`。
 */
export function defaultSelectedPids(_lockers: BotDirLocker[]): number[] {
  return [];
}

/** 「这一行能不能结束」—— 唯一的判定入口（服务端 `canKill` + `self` 兜底），组件不许自己再写一遍。 */
export function lockerKillable(locker: BotDirLocker): boolean {
  return locker.canKill && locker.kind !== 'self';
}

/**
 * 一次最多能结束几个进程 —— **与后端 `src/runtime/delete-lockers/kill.ts` 的 `MAX_KILL_PIDS` 对齐**：
 * 服务端按去重后的 pid 数判，超过就**整单** 400 `invalid_pids`（`一次最多结束 20 个进程`），一个都不结束。
 * 所以勾选阶段就得挡住：让用户勾满 21 个再整单被拒，等于「点了没反应还丢了一次操作」。
 *
 * 刻意不从后端 import：`web/` 与仓库根是两套 tsconfig，前端只搬这个数字（改一边必须改另一边）。
 */
export const MAX_KILL_LOCKERS = 20;

/** 勾上了几个**能结束**的行（视图的按钮文案与结束上限共用这一份计数，别再各数一遍）。 */
export function selectedLockerCount(lockers: BotDirLocker[], selectedPids: number[]): number {
  return lockers.filter((locker) => lockerKillable(locker) && selectedPids.includes(locker.pid)).length;
}

/**
 * 勾一个 / 取消勾一个 —— 锁视图勾选的唯一实现（`DeleteBotDialog` 只把 state 交给它）。
 *
 * 三条规则：
 * 1. 不能结束的行点了不算（视图里那个 checkbox 本来就是 disabled，这里再挡一次：能勾的集合只有一个来源）；
 * 2. 取消勾选**任何时候都行** —— 到上限后连改主意都不允许，用户就被锁死在满格上了；
 * 3. 「新增」到 {@link MAX_KILL_LOCKERS} 就忽略：保持「用户确认多少就是多少」，不自动截断、不自动改选。
 *
 * 没变化时返回**同一份数组**：`setState` 拿到的引用不变，React 直接跳过重渲染。
 */
export function toggleLockerSelection(
  lockers: BotDirLocker[],
  selectedPids: number[],
  pid: number,
): number[] {
  const locker = lockers.find((item) => item.pid === pid);
  if (!locker || !lockerKillable(locker)) return selectedPids;
  if (selectedPids.includes(pid)) return selectedPids.filter((item) => item !== pid);
  if (selectedLockerCount(lockers, selectedPids) >= MAX_KILL_LOCKERS) return selectedPids;
  return [...selectedPids, pid];
}

/** 结束按钮：没勾时告诉用户下一步做什么，勾了才说「会结束几个」。 */
export function killButtonText(selectedCount: number): string {
  return selectedCount > 0
    ? t('dialogs.botData.lockerKillBtn', { n: selectedCount })
    : t('dialogs.botData.lockerKillNone');
}

/** `t` 的形状（`useI18n().t` 就是它）：把译文函数传进来，纯函数才好测。 */
export type LockerTranslate = (key: MessageKey, params?: TranslationParams) => string;

/** 行内那句原因：占文件 / 工作目录 / 命令行（最长那句只取第一个文件，后面还有几个由服务端截断）。 */
export function lockerReasonText(locker: BotDirLocker, translate: LockerTranslate = t): string {
  if (locker.reason === 'handle') {
    const file = locker.files?.[0];
    return file
      ? translate('dialogs.botData.lockerReasonHandle', { file })
      : translate('dialogs.botData.lockerReasonHandleNoFile');
  }
  if (locker.reason === 'cwd') return translate('dialogs.botData.lockerReasonCwd');
  return translate('dialogs.botData.lockerReasonCommandLine');
}

/** 结束失败的一行（服务端只回 `{pid, message}`，名字从当前列表里配）。 */
export interface KillLockersFailure {
  pid: number;
  name: string;
  message: string;
}

export interface KillThenDeleteResult {
  /** `true` = 重试删除成功（弹窗该关、侧栏该少一只）。 */
  deleted: boolean;
  killed: number[];
  /** 逐项结束失败的原因（部分失败也照样重试删除）。 */
  failures: KillLockersFailure[];
  /** 重试删除后**仍然**是 409：服务端重新扫过的那份列表。 */
  locked?: BotDirLockedError;
  /** 重试删除的其它失败（非占用）。 */
  error?: Error;
}

export interface KillThenDeleteInput {
  botId: string;
  pids: number[];
  /** 当前列表：只用来给失败项配个名字。 */
  lockers: BotDirLocker[];
  /** **同一次删除**（同样的 `purgeConversations`）：由调用方闭包带进来，本函数不碰勾选。 */
  retryDelete: () => Promise<void>;
  /** 测试注入用，默认就是 {@link killBotDirLockers}（真请求）。 */
  kill?: typeof killBotDirLockers;
}

/**
 * 「结束选中的进程 → 自动重试同一次删除」这一段的唯一实现。
 *
 * 抽出来的原因：这段时序（先 kill 再 delete、部分失败也照样重试、再 409 换新列表）是整条交互的骨架，
 * 但它只跟请求打交道、跟 DOM 无关 —— 住在弹窗里就只能靠点鼠标验，住在这里 Node 里直接测得到。
 * 删除请求本身（`retryDelete`）由弹窗闭包提供，勾选与路由都还是那一份。
 */
export async function killLockersThenDelete(input: KillThenDeleteInput): Promise<KillThenDeleteResult> {
  const kill = input.kill ?? killBotDirLockers;
  const result = await kill(input.botId, input.pids);
  const failed = Array.isArray(result?.failed) ? result.failed : [];
  const failures: KillLockersFailure[] = failed.map((item) => ({
    pid: item.pid,
    name: input.lockers.find((locker) => locker.pid === item.pid)?.name ?? t('dialogs.botData.lockerUnknownProcess'),
    message: item.message,
  }));
  const killed = Array.isArray(result?.killed) ? result.killed : [];
  try {
    await input.retryDelete();
    return { deleted: true, killed, failures };
  } catch (error) {
    if (isBotDirLockedError(error)) return { deleted: false, killed, failures, locked: error };
    return {
      deleted: false,
      killed,
      failures,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

// ------------------------------------------------------------------ 导出

/** 导出 zip 的地址（`GET /api/bots/:id/export`，段 1 / D196）。 */
export function exportBotPath(botId: string): string {
  return `/api/bots/${encodeURIComponent(botId)}/export`;
}

/**
 * 从 `Content-Disposition` 里取文件名。**前端不另拼**。
 *
 * 认三种写法（服务端发的是第一种，另外两种是代理/框架可能改写的形状）：`filename="x.zip"`、`filename=x.zip`、
 * `filename*=UTF-8''x.zip`。取不到就返回 `null`，调用方**如实**知道自己用的是兜底名字（{@link exportBotZip} 的
 * `fromHeader`），不是「看起来像服务端给的」。
 */
export function exportFileName(header: string | null | undefined): string | null {
  if (!header) return null;
  const matched =
    /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header) ??
    /filename\s*=\s*"([^"]*)"/.exec(header) ??
    /filename\s*=\s*([^;]+)/.exec(header);
  if (!matched) return null;
  const raw = matched[1].trim();
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    // 服务端只发 `[A-Za-z0-9._-]`，本来没什么可解码的；解不开就是原文，别再抛一次。
    return raw;
  }
}

/** 落盘动作。抽成接口只为让测试不必造浏览器，默认实现是 DOM 那一份。 */
export interface DownloadSink {
  save(blob: Blob, filename: string): void;
}

/** 真浏览器：`<a download>` + object URL，点一下，然后回收。 */
export const domDownloadSink: DownloadSink = {
  save(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    // 下一个宏任务再回收：立刻 revoke 在个别浏览器里会打断刚开始的下载。
    setTimeout(() => URL.revokeObjectURL(url), 0);
  },
};

export interface BotExportFile {
  /** 实际交给浏览器的文件名。 */
  filename: string;
  /** `true` = 来自响应头（正常情况）；`false` = 服务端没发 `Content-Disposition`，用了兜底。 */
  fromHeader: boolean;
}

/**
 * 导出这个 Bot 的 zip 并交给浏览器下载。
 *
 * 文件名规则：**响应头优先**。头里没有时才用 `bot-export-<id>.zip` 兜底（这条路由不会走到，但浏览器不能
 * 凭空拿到一个文件名），并把 `fromHeader: false` 交回去 —— 界面照实显示它是兜底名字。
 */
export async function exportBotZip(botId: string, sink: DownloadSink = domDownloadSink): Promise<BotExportFile> {
  const response = await fetch(exportBotPath(botId));
  if (!response.ok) {
    let message = t('dialogs.botData.exportHttpError', { status: response.status });
    let body: unknown;
    try {
      body = await response.json();
      if (
        body &&
        typeof body === 'object' &&
        'error' in body &&
        typeof (body as { error?: unknown }).error === 'string' &&
        (body as { error: string }).error.trim()
      ) {
        message = (body as { error: string }).error;
      }
    } catch {
      // 不是 JSON（网关的错误页）：用上面那句带状态码的人话，不吞掉这次失败。
    }
    throw withErrorCode(new Error(message), body, response.status);
  }
  const fromHeader = exportFileName(response.headers?.get?.('content-disposition') ?? null);
  const blob = await response.blob();
  const filename = fromHeader ?? `bot-export-${botId.replace(/[^A-Za-z0-9._-]/g, '_')}.zip`;
  sink.save(blob, filename);
  return { filename, fromHeader: fromHeader !== null };
}
