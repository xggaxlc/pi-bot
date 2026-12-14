/**
 * Bot 数据的两条危险动作的弹窗（R-17 段 3 / D209）：**删除**（勾不勾「连对话一起删」）与**导出 zip**。
 *
 * 判据的形状（`test/web-render-bot-delete.test.ts`）：`renderToStaticMarkup` 不跑 effect、不处理点击，所以
 * - 「显示」交给两个**受控**视图（`DeleteBotView` / `ExportBotView`）：勾没勾直接由 prop 决定，好断言；
 * - 「点下去发什么请求」由 `lib/botData` 的纯函数 + 记账 fetch 桩来数。
 *
 * **默认不勾是铁律**，而且它只住在这里：`DeleteBotDialog` 的 `useState(false)`，调用方没有 `defaultPurge`
 * 这种口子。当前意图以 `data-purge-intent="0|1"` 落在 DOM 上，测试从**真实渲染出来的默认态**读它、再喂给
 * `deleteBotPath()` —— 谁把默认改成勾上，那条「URL 里不许有 `purgeConversations`」的断言当场变红。
 *
 * 第三层（Windows 删除被占用）：`onDelete` 抛 `BotDirLockedError` 时不是「失败」，而是换视图 —— `phase`
 * 从 `confirm` 走到 `locked`（列出占用进程，**默认全不勾**，自身/祖先整行禁用），点结束走到 `killing`，
 * 结束后由 `killLockersThenDelete` 自动重试**同一次删除**（同样的 `purgeConversations`）：删掉了就关弹窗、
 * 还 409 就换服务端新扫的列表并说一句「列表已更新」。勾选与列表都是受控 props，视图里不自己算状态。
 *
 * 锁视图不能是死路：**一条能结束的都没有**（列表空，或全是自身/祖先这类 `canKill:false`）时，底部给的是
 * 「重试删除」而不是那个永远灰着的「结束选中的 N 个进程」。有可结束的行但一个都没勾（用户已经在外面把
 * 进程关掉了）时，「重试删除」作为次要按钮并列显示，勾上任何一行后它就让位。列表被截断（服务端只扫了
 * 一部分）时多说一句 —— 没列出来的进程也可能占着目录。
 *
 * 勾选有上限（{@link MAX_KILL_LOCKERS} = 20，与后端 `MAX_KILL_PIDS` 对齐）：服务端按**整单**判，超了
 * 400 一个都不结束。勾满之后就地把没勾的 checkbox 禁用，并在列表下面说一句「先处理这些，下一批再处理」——
 * 已勾的仍能取消（否则用户被锁死在满格上）。判定本身住 `lib/botData` 的 `toggleLockerSelection`，
 * 视图只负责画 disabled 与那句提示，不自己再数一遍上限。
 *
 * **服务端的 `locker.note` 不进 UI**：它是给工具 / 日志看的中文字面量（「pi-bot 的 ACP 进程」），英文或繁体
 * 界面会直接漏出中文。行里的那点说明一律由 `locker.kind` / `locker.reason` 翻成本地化文案（`lockerReasonText`
 * 与 `dialogs.botData.lockerPlatformNote`）；类型上保留 `note` 字段只是为了跟服务端同形。
 */
import React, { useState } from 'react';
import { AlertTriangle, Download, Trash2 } from 'lucide-react';
import {
  defaultSelectedPids,
  deleteButtonText,
  exportBotZip,
  getPurgeHint,
  getPurgeLabel,
  isBotDirLockedError,
  killButtonText,
  killLockersThenDelete,
  lockerKillable,
  lockerReasonText,
  MAX_KILL_LOCKERS,
  selectedLockerCount,
  toggleLockerSelection,
  type BotDirLocker,
  type BotDirLockedError,
  type BotExportFile,
  type KillLockersFailure,
  type KillThenDeleteResult,
} from '../../lib/botData';
import { cn } from '../../lib/utils';
import { useI18n } from '../../lib/i18n';
import { Button } from '../../ui/Button';
import { DialogShell } from '../../ui/DialogShell';
import { Surface } from '../../ui/Surface';

const MOBILE_SHEET_CLASS =
  'max-sm:top-auto max-sm:bottom-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:rounded-t-[var(--radius-xl)] max-sm:animate-sheet-bottom';

interface ShellProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** 图标底色：删除用红（危险），导出用中性。 */
  tone: 'danger' | 'neutral';
  icon: React.ReactNode;
  children: React.ReactNode;
  footer: React.ReactNode;
}

const Shell: React.FC<ShellProps> = ({ open, onOpenChange, title, tone, icon, children, footer }) => (
  <DialogShell
    open={open}
    onOpenChange={onOpenChange}
    maxWidthClassName="max-w-sm"
    contentClassName={MOBILE_SHEET_CLASS}
    title={
      <div className="flex items-center gap-2.5">
        <div
          className={cn(
            'w-8 h-8 rounded-[var(--radius-md)] flex items-center justify-center flex-shrink-0 border',
            tone === 'danger'
              ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20'
              : 'bg-[var(--bg-surface-2)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
          )}
        >
          {icon}
        </div>
        <span className="truncate">{title}</span>
      </div>
    }
    footer={<div className="flex items-center justify-end gap-2 pb-safe">{footer}</div>}
  >
    <div className="text-xs text-[var(--text-secondary)] leading-relaxed">{children}</div>
  </DialogShell>
);

// ------------------------------------------------------------------ 删除

/** 删除弹窗的三态：确认 → 被占用（列出进程）→ 正在结束（结束后自动重试删除）。 */
export type DeletePhase = 'confirm' | 'locked' | 'killing';

export interface DeleteBotViewProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  botName: string;
  /** 受控：勾没勾「连对话一起删」。默认值住在 {@link DeleteBotDialog}，这里只画。 */
  purgeConversations: boolean;
  onPurgeChange: (next: boolean) => void;
  onConfirm: () => void | Promise<void>;
  busy?: boolean;
  /** 删除失败时那一行（服务端那句话）。 */
  error?: string;
  /** 被占用视图的阶段。默认 `confirm`（今天的删除确认）。 */
  phase?: DeletePhase;
  /** 占用者列表（服务端给的；`canKill` 前端不改写）。 */
  lockers?: BotDirLocker[];
  /** 勾了哪些 pid（受控 —— 默认全不勾由 `defaultSelectedPids` 给）。 */
  selectedPids?: number[];
  onToggleLocker?: (pid: number) => void;
  onKillSelected?: () => void | Promise<void>;
  /** 扫描本身失败的说明（「扫不到」≠「没占用」）。 */
  scanError?: string;
  /** 结束进程整体失败（请求本身失败）的那一句。 */
  killError?: string;
  /** 逐项结束失败（服务端 `failed[]`，名字已配好）。 */
  killFailures?: KillLockersFailure[];
  /** 结束进程并自动重试删除后**仍然**是 409：列表是服务端刚扫的。 */
  stillLocked?: boolean;
  /**
   * 服务端扫描被截断（目录里文件太多 / 扫描超时，只扫了一部分）：列表可能不全。
   * 只在列表非空时画那一行 —— 空列表已经有「没能确定是谁」那句，不叠两遍。
   */
  truncated?: boolean;
}

export const DeleteBotView: React.FC<DeleteBotViewProps> = ({
  open,
  onOpenChange,
  botName,
  purgeConversations,
  onPurgeChange,
  onConfirm,
  busy = false,
  error = '',
  phase = 'confirm',
  lockers = [],
  selectedPids = [],
  onToggleLocker = noopToggle,
  onKillSelected = noopKill,
  scanError = '',
  killError = '',
  killFailures = [],
  stillLocked = false,
  truncated = false,
}) => {
  const { t } = useI18n();
  // 「被占用」视图：确认按钮让位给结束按钮（或空列表时的重试删除），勾选与正文也都换成占用那一套。
  const locked = phase !== 'confirm';
  const killing = phase === 'killing';
  // 只数「真的能结束、而且真的画成勾选」的那些行：调用方就算塞了自身/祖先的 pid，按钮也不跟着变。
  // 计数函数与勾选上限共用同一个（`lib/botData` 的 `selectedLockerCount`），两边不会各数一套。
  const selectedCount = selectedLockerCount(lockers, selectedPids);
  // 勾满了：没勾的能结束行也勾不动（服务端按整单判 20，多一个就是整单 400）。
  const atKillLimit = selectedCount >= MAX_KILL_LOCKERS;
  // 有没有「真的能点下去」的东西：一条能结束的都没有时（含列表为空），底部换成「重试删除」，
  // 否则那个按钮永远 disabled、用户也永远勾不了任何行 —— 那就是一条死路。
  const killableCount = lockers.filter(lockerKillable).length;
  // 只有「外部程序」那一句警告：列表里有平台自己/可疑进程时才出现，纯平台进程时不吓人。
  const hasExternalLocker = lockers.some(
    (locker) => locker.kind === 'external' || locker.kind === 'possible',
  );

  return (
  <Shell
    open={open}
    onOpenChange={onOpenChange}
    tone="danger"
    icon={<Trash2 className="w-4 h-4" />}
    title={t('dialogs.botData.deleteTitle', { name: botName })}
    footer={
      <>
        <Button
          variant="outline"
          size="sm"
          data-testid="bot-delete-cancel"
          onClick={() => onOpenChange(false)}
          disabled={busy || killing}
        >
          {t('common.cancel')}
        </Button>
        {locked && killableCount > 0 ? (
          <>
            {/* 一条都没勾（默认态，或用户已经在外面把进程关了）时，别逼用户先取消再重开：
                「重试删除」作为次要按钮与「结束选中的 N 个进程」并列，勾上进程后它就让位。 */}
            {selectedCount === 0 ? (
              <Button
                variant="outline"
                size="sm"
                loading={busy}
                data-testid="bot-delete-retry"
                data-purge-intent={purgeConversations ? '1' : '0'}
                disabled={killing}
                onClick={() => void onConfirm()}
              >
                <span>{t('dialogs.botData.lockerRetry')}</span>
              </Button>
            ) : null}
            <Button
              variant="danger"
              size="sm"
              loading={killing}
              data-testid="bot-delete-kill"
              data-purge-intent={purgeConversations ? '1' : '0'}
              disabled={selectedCount === 0}
              onClick={() => void onKillSelected()}
            >
              <span>{killButtonText(selectedCount)}</span>
            </Button>
          </>
        ) : locked ? (
          // 没有可勾的东西（列表为空，或一条都不能结束）：给「重试删除」这一条路（用户关掉终端/杀毒后再点一次），
          // 与用户原来的勾选一致 —— 否则用户永远点不动那颗「结束选中的 N 个进程」。
          <Button
            variant="danger"
            size="sm"
            loading={busy}
            data-testid="bot-delete-retry"
            data-purge-intent={purgeConversations ? '1' : '0'}
            onClick={() => void onConfirm()}
          >
            <span>{t('dialogs.botData.lockerRetry')}</span>
          </Button>
        ) : (
          <Button
            variant="danger"
            size="sm"
            loading={busy}
            data-testid="bot-delete-confirm"
            data-purge-intent={purgeConversations ? '1' : '0'}
            onClick={() => void onConfirm()}
            className={purgeConversations ? 'ring-2 ring-rose-500/30' : undefined}
          >
            <span>{deleteButtonText(purgeConversations)}</span>
          </Button>
        )}
      </>
    }
  >
    {locked ? null : <p>{t('dialogs.botData.deleteConfirmDesc')}</p>}

    {locked ? (
      <Surface
        variant="inset"
        data-testid="bot-delete-lockers"
        className="mt-3 rounded-[var(--radius-md)] border-rose-500/25 bg-rose-500/10 px-3 py-2"
      >
        {lockers.length === 0 ? (
          // 扫不到人也得说清楚：这不是「没占用」，只是「不知道是谁」。
          <p data-testid="bot-delete-scan-empty">{t('dialogs.botData.lockerScanEmpty')}</p>
        ) : (
          <>
            <p className="text-[var(--text-primary)]">
              {t('dialogs.botData.lockerDesc', { count: lockers.length })}
            </p>
            {truncated ? (
              // 「列表可能不全」与「扫不到人」是两件事：这里是「扫到一些，但没扫完」。
              <p data-testid="bot-delete-lockers-truncated" className="mt-1 text-[var(--text-muted)]">
                {t('dialogs.botData.lockerTruncated')}
              </p>
            ) : null}
            <ul className="mt-2 space-y-1.5">
              {lockers.map((locker) => {
                const killable = lockerKillable(locker);
                const checked = killable && selectedPids.includes(locker.pid);
                // 到上限后只禁「还没勾上」的行：已勾的必须能取消，否则用户被锁死在满格上。
                const cappedOut = killable && !checked && atKillLimit;
                return (
                  <li
                    key={locker.pid}
                    data-testid={`bot-delete-locker-${locker.pid}`}
                    data-locker-kind={locker.kind}
                    data-locker-can-kill={killable ? '1' : '0'}
                    className="flex items-start gap-2"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!killable || killing || cappedOut}
                      onChange={() => onToggleLocker(locker.pid)}
                      aria-label={t('dialogs.botData.lockerCheckAria', { name: locker.name, pid: locker.pid })}
                      className="mt-0.5 w-3.5 h-3.5 flex-shrink-0 rounded border-[var(--border-strong)] accent-rose-600 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-1.5">
                        <span className="text-[var(--text-primary)]">{locker.name}</span>
                        <span className="text-[var(--text-muted)]">
                          {t('dialogs.botData.lockerPid', { pid: locker.pid })}
                        </span>
                      </div>
                      <p className="text-[var(--text-secondary)]">{lockerReasonText(locker, t)}</p>
                      {/* `locker.note` 不渲染（只给工具/日志）：这里是按 kind 补的本地化说明 —— 平台自己的
                          ACP 进程光有「工作目录在这个 Bot 的目录里」说不清是谁。`command-line` 的行已经由上面
                          那句原因说了「命令行里出现了这个目录」，不再叠第二遍。 */}
                      {locker.kind === 'platform' && locker.reason !== 'command-line' ? (
                        <p
                          data-testid={`bot-delete-locker-note-${locker.pid}`}
                          className="text-[var(--text-muted)]"
                        >
                          {t('dialogs.botData.lockerPlatformNote')}
                        </p>
                      ) : null}
                      {killable ? null : (
                        <p
                          data-testid={`bot-delete-locker-blocked-${locker.pid}`}
                          className="text-rose-600 dark:text-rose-400"
                        >
                          {t('dialogs.botData.lockerSelf')}
                        </p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            {/* 到上限：不是失败，只是「这一批先到这里」。不自动截断 pids，也不自动改选。
                live region 必须常驻：`role="status"`（隐含 polite）挂在条件渲染的节点上时，节点要到文本出现那一刻
                才进无障碍树，NVDA / JAWS 会漏播 —— 所以这里节点一直在、只切文本。没有文本时用 `sr-only`
                收掉视觉占位（不能用 `hidden`：那会把节点一起移出无障碍树）。不叠加 aria-live。 */}
            <p
              data-testid="bot-delete-lockers-limit"
              role="status"
              className={atKillLimit ? 'mt-2 text-[var(--text-muted)]' : 'sr-only'}
            >
              {atKillLimit ? t('dialogs.botData.lockerLimitHint', { count: MAX_KILL_LOCKERS }) : ''}
            </p>
            {hasExternalLocker ? (
              <p data-testid="bot-delete-locker-external-warning" className="mt-2 text-[var(--text-muted)]">
                {t('dialogs.botData.lockerExternalWarning')}
              </p>
            ) : null}
          </>
        )}

        {scanError ? (
          <p data-testid="bot-delete-scan-error" className="mt-2 text-[var(--text-muted)]">
            {scanError}
          </p>
        ) : null}

        {stillLocked ? (
          <p data-testid="bot-delete-lockers-refreshed" className="mt-2 text-[var(--text-muted)]">
            {t('dialogs.botData.lockerStillLocked')}
          </p>
        ) : null}

        {killError || killFailures.length > 0 ? (
          <div data-testid="bot-delete-kill-error" role="alert" className="mt-2 text-rose-600 dark:text-rose-400">
            {killError ? <p>{killError}</p> : null}
            {killFailures.map((failure) => (
              <p key={failure.pid} data-testid={`bot-delete-kill-failure-${failure.pid}`}>
                {t('dialogs.botData.lockerKillItemFailed', {
                  name: failure.name,
                  pid: failure.pid,
                  message: failure.message,
                })}
              </p>
            ))}
          </div>
        ) : null}
      </Surface>
    ) : null}

    <label data-testid="bot-delete-purge" className="mt-3 flex items-start gap-2 cursor-pointer select-none">
      <input
        type="checkbox"
        checked={purgeConversations}
        onChange={(event) => onPurgeChange(event.target.checked)}
        // 锁着的时候勾选**保留但不动**：重试的那一次删除必须与用户原来选的一致。
        disabled={busy || locked}
        className="mt-0.5 w-3.5 h-3.5 flex-shrink-0 rounded border-[var(--border-strong)] accent-rose-600 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
      />
      <span className="text-[var(--text-primary)]">{getPurgeLabel()}</span>
    </label>

    {/* 危险说明**只有勾了才出现**（D209 §3）：默认态多一个字都会让人以为默认就会删对话 */}
    {purgeConversations ? (
      <Surface
        variant="inset"
        data-testid="bot-delete-purge-warning"
        className="mt-3 flex items-start gap-1.5 rounded-[var(--radius-md)] border-rose-500/25 bg-rose-500/10 px-3 py-2 text-rose-600 dark:text-rose-400"
      >
        <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
        <span>{getPurgeHint()}</span>
      </Surface>
    ) : null}

    {error ? (
      <p data-testid="bot-delete-error" role="alert" className="mt-2.5 text-rose-600 dark:text-rose-400">
        {error}
      </p>
    ) : null}
  </Shell>
  );
};

/** 受控视图的默认回调：不给也不该有可点的东西（父组件总是会传）；给 `undefined` 会炸。 */
function noopToggle(): void {}
function noopKill(): void {}

export interface DeleteBotDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bot: { id: string; name: string } | null;
  /** 真正执行删除（`App.handleDeleteBot`）。失败必须**抛**，否则这里没法显示原因。 */
  onDelete: (botId: string, options: { purgeConversations: boolean }) => Promise<void>;
}

export const DeleteBotDialog: React.FC<DeleteBotDialogProps> = ({ open, onOpenChange, bot, onDelete }) => {
  // 铁律：默认不勾。**只有这里**能决定默认值，调用方没有口子传 defaultPurge。
  const { t } = useI18n();
  const [purgeConversations, setPurgeConversations] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // 「被占用」那一套状态：锁视图的列表、勾选、逐项失败与「列表已更新」都从这里出。
  const [phase, setPhase] = useState<DeletePhase>('confirm');
  const [lockers, setLockers] = useState<BotDirLocker[]>([]);
  const [selectedPids, setSelectedPids] = useState<number[]>([]);
  const [scanError, setScanError] = useState('');
  const [killError, setKillError] = useState('');
  const [killFailures, setKillFailures] = useState<KillLockersFailure[]>([]);
  const [stillLocked, setStillLocked] = useState(false);
  // 这一份列表是不是被截断（服务端每次扫的都可能不一样，所以每次 `showLocked` 都覆盖）。
  const [truncated, setTruncated] = useState(false);

  const resetAll = () => {
    setPurgeConversations(false);
    setError('');
    setBusy(false);
    setPhase('confirm');
    setLockers([]);
    setSelectedPids([]);
    setScanError('');
    setKillError('');
    setKillFailures([]);
    setStillLocked(false);
    setTruncated(false);
  };

  // 关掉就复位：下次打开还是「默认不勾」，不会记住上一次的勾；被占用的列表也不带过去。
  const handleOpenChange = (next: boolean) => {
    if (!next) resetAll();
    onOpenChange(next);
  };

  /** 切到锁视图。`refreshed` = 结束进程之后的自动重试又 409：要提示「列表已更新」。 */
  const showLocked = (locked: BotDirLockedError, refreshed: boolean) => {
    setLockers(locked.lockers);
    // 每次换新列表都清空勾选（旧 pid 可能已经不在了，更不该默认勾上）。
    setSelectedPids(defaultSelectedPids(locked.lockers));
    setScanError(locked.scanError ?? '');
    setStillLocked(refreshed);
    // `=== true`：`isBotDirLockedError` 认形状而不只认 `instanceof`，隔一个模块实例拿到的旧对象可能没这个字段。
    setTruncated(locked.truncated === true);
    setPhase('locked');
  };

  const handleConfirm = async () => {
    if (!bot || busy) return;
    setBusy(true);
    setError('');
    setKillError('');
    setKillFailures([]);
    setStillLocked(false);
    try {
      await onDelete(bot.id, { purgeConversations });
      handleOpenChange(false);
    } catch (err) {
      if (isBotDirLockedError(err)) {
        // 不是失败：Bot 还在，但原因可操作 —— 换成锁视图，让用户挑进程。
        showLocked(err, false);
        setBusy(false);
        return;
      }
      // 失败留在弹窗里：Bot 还在原地，关掉会让人以为删掉了。
      setError(err instanceof Error && err.message ? err.message : t('dialogs.botData.deleteFailed'));
      setBusy(false);
    }
  };

  const handleKillSelected = async () => {
    if (!bot || phase === 'killing' || selectedPids.length === 0) return;
    setPhase('killing');
    setKillError('');
    setKillFailures([]);
    setError('');
    setStillLocked(false);
    let outcome: KillThenDeleteResult;
    try {
      outcome = await killLockersThenDelete({
        botId: bot.id,
        pids: selectedPids,
        lockers,
        // 同一次删除：勾选在锁视图里是禁用的，这里原样带上（不重置、不改成默认）。
        retryDelete: () => onDelete(bot.id, { purgeConversations }),
      });
    } catch (err) {
      // kill 请求本身失败（400/500/断网）：原因留在锁视图里，用户可以再试。
      setKillError(err instanceof Error && err.message ? err.message : t('dialogs.botData.lockerKillFailed'));
      setPhase('locked');
      return;
    }
    setKillFailures(outcome.failures);
    if (outcome.deleted) {
      handleOpenChange(false);
      return;
    }
    if (outcome.locked) {
      showLocked(outcome.locked, true);
      return;
    }
    setError(outcome.error?.message || t('dialogs.botData.deleteFailed'));
    setPhase('locked');
  };

  const handleToggleLocker = (pid: number) => {
    // 能不能勾、到没到上限，全在纯函数里（视图的 disabled 与实际行为同一份判定）。
    setSelectedPids((prev) => toggleLockerSelection(lockers, prev, pid));
  };

  return (
    <DeleteBotView
      open={open}
      onOpenChange={handleOpenChange}
      botName={bot?.name ?? ''}
      purgeConversations={purgeConversations}
      onPurgeChange={setPurgeConversations}
      onConfirm={handleConfirm}
      busy={busy}
      error={error}
      phase={phase}
      lockers={lockers}
      selectedPids={selectedPids}
      onToggleLocker={handleToggleLocker}
      onKillSelected={handleKillSelected}
      scanError={scanError}
      killError={killError}
      killFailures={killFailures}
      stillLocked={stillLocked}
      truncated={truncated}
    />
  );
};

// ------------------------------------------------------------------ 导出

export type ExportStatus = 'idle' | 'busy' | 'error';

export interface ExportBotViewProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  botName: string;
  status: ExportStatus;
  /** 上一次导出的**实际文件名**（来自响应头）与来源：界面上也看得见「名字不是前端拼的」。 */
  saved?: BotExportFile | null;
  error?: string;
  onExport: () => void | Promise<void>;
}

export const ExportBotView: React.FC<ExportBotViewProps> = ({
  open,
  onOpenChange,
  botName,
  status,
  saved = null,
  error = '',
  onExport,
}) => {
  const { t } = useI18n();
  const busy = status === 'busy';
  return (
    <Shell
      open={open}
      onOpenChange={onOpenChange}
      tone="neutral"
      icon={<Download className="w-4 h-4" />}
      title={t('dialogs.botData.exportTitle', { name: botName })}
      footer={
        <>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <button
            type="button"
            data-testid="bot-export-start"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void onExport()}
            className="inline-flex items-center justify-center font-medium select-none whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-brand)_40%,transparent)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-canvas)] disabled:opacity-50 disabled:pointer-events-none cursor-pointer bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] border border-transparent shadow-xs hover:brightness-110 active:brightness-95 h-8 px-3 text-xs rounded-[var(--radius-sm)] gap-1.5"
          >
            {busy ? (
              <span
                className="size-3.5 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent opacity-80"
                aria-hidden="true"
              />
            ) : null}
            <span>{busy ? t('dialogs.botData.exporting') : t('dialogs.botData.exportBtn')}</span>
          </button>
        </>
      }
    >
      <p>{t('dialogs.botData.exportDesc1')}</p>
      <p className="mt-1.5 text-[var(--text-muted)]">{t('dialogs.botData.exportDesc2')}</p>

      {saved ? (
        <Surface
          variant="inset"
          data-testid="bot-export-saved"
          className="mt-3 rounded-[var(--radius-md)] border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-emerald-700 dark:text-emerald-300"
        >
          {t('dialogs.botData.exportStarted', { filename: saved.filename })}
          {saved.fromHeader ? '' : t('dialogs.botData.exportFallbackName')}
        </Surface>
      ) : null}

      {status === 'error' && error ? (
        <p data-testid="bot-export-error" role="alert" className="mt-2.5 text-rose-600 dark:text-rose-400">
          {error}
        </p>
      ) : null}
    </Shell>
  );
};

export interface ExportBotDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bot: { id: string; name: string } | null;
}

export const ExportBotDialog: React.FC<ExportBotDialogProps> = ({ open, onOpenChange, bot }) => {
  const { t } = useI18n();
  const [status, setStatus] = useState<ExportStatus>('idle');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<BotExportFile | null>(null);

  const handleExport = async () => {
    if (!bot || status === 'busy') return;
    setStatus('busy');
    setError('');
    setSaved(null);
    try {
      setSaved(await exportBotZip(bot.id));
      setStatus('idle');
    } catch (err) {
      // 500 / 404 / 断网都要有一行：导出失败时用户手里什么都没有，静默关掉就是「点了没反应」。
      setError(err instanceof Error && err.message ? err.message : t('dialogs.botData.exportFailed'));
      setStatus('error');
    }
  };

  return (
    <ExportBotView
      open={open}
      onOpenChange={onOpenChange}
      botName={bot?.name ?? ''}
      status={status}
      saved={saved}
      error={error}
      onExport={handleExport}
    />
  );
};
