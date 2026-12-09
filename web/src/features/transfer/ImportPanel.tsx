import React, { useCallback, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, ArrowRight, CheckCircle2, FileArchive, Loader2, Upload } from 'lucide-react';
import { commitTransfer, previewTransferZip } from './api';
import {
  ZIP_LIMIT_MIB,
  commitProgressText,
  confirmButtonLabel,
  initialImportState,
  previewCountsText,
  previewExpiryText,
  previewSourceText,
    resultBackupText,
  resultFailureHint,
  resultSummaryText,
  skippedText,
  transferErrorView,
  zipRejectView,
} from './logic';
import type { ImportPanelState } from './types';
import { useI18n } from '../../lib/i18n';

/**
 * 导入面板（规格 §5）：选 zip → 上传预览 → 二次确认 → 逐只创建 → 结果。
 *
 * 与导出面板同样的分层：{@link ImportPanelView} 是纯展示（状态进、HTML 出，SSR 能测），
 * {@link ImportPanel} 管状态与三个请求。**只有一个状态机**（`phase`），所以不会出现「预览还在 + 结果也出来」。
 */

export interface ImportPanelViewProps {
  state: ImportPanelState;
  /** 用户选了一个文件；父层做同步预判 + 上传预览。 */
  onPickFile: (file: File) => void;
  onConfirm: () => void;
  /** 「重新选择 / 再导入一个」：清空预览、token 与结果，回到选文件。 */
  onReset: () => void;
}

export const ImportPanelView: React.FC<ImportPanelViewProps> = ({ state, onPickFile, onConfirm, onReset }) => {
  const { t } = useI18n();
  const { phase, preview, result, error } = state;
  const previewing = phase === 'previewing';
  const committing = phase === 'committing';
  const busy = previewing || committing;
  const showConfirm = Boolean(preview) && !error?.reselect && phase !== 'done';

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // 清掉 value，才能再次选中同一个文件（重新上传时不用先选别的再选回来）。
    event.target.value = '';
    if (file) onPickFile(file);
  };

  return (
    <section
      data-testid="transfer-import"
      className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-[var(--shadow-xs)]"
    >
      <div className="px-4 pt-4 pb-2">
        <h3 className="text-xs font-semibold text-[var(--text-primary)]">{t('transfer.import.title')}</h3>
        <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
          {t('transfer.import.desc1')}
          <code className="mx-0.5 rounded bg-[var(--bg-hover)] px-1 text-[10.5px]">-2</code>
          <code className="mr-0.5 rounded bg-[var(--bg-hover)] px-1 text-[10.5px]">-3</code>
          {t('transfer.import.desc2')}
        </p>
      </div>

      {/* 选文件：label 包住隐藏 input，浏览器原生打开选择器，不需要 JS 触发。 */}
      <div className="flex flex-wrap items-center gap-2 px-4 pb-3">
        <label
          data-testid="transfer-import-select"
          className={`flex shrink-0 items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)] transition-colors ${
            busy ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-[var(--bg-hover)]'
          }`}
        >
          {previewing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
          <span>{preview ? t('transfer.import.reselect') : t('transfer.import.chooseZip')}</span>
          <input
            type="file"
            accept=".zip,application/zip"
            data-testid="transfer-import-input"
            className="sr-only"
            disabled={busy}
            onChange={handleFileChange}
          />
        </label>
        <span className="min-w-0 flex-1 truncate text-[10.5px] text-[var(--text-muted)]" data-testid="transfer-import-file-name">
          {state.fileName || t('transfer.import.noFile', { max: ZIP_LIMIT_MIB })}
        </span>
      </div>

      {previewing && (
        <p
          data-testid="transfer-import-previewing"
          role="status"
          className="mx-4 mb-3 flex items-center gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11px] text-[var(--text-secondary)]"
        >
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
          <span>{t('transfer.import.parsing')}</span>
        </p>
      )}

      {error && (
        <div
          role="alert"
          data-testid="transfer-import-error"
          className="mx-4 mb-3 rounded-[var(--radius-md)] border border-rose-200 bg-rose-50 p-2.5 text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="min-w-0">
              {/* 服务端原话原样显示，不改写（规格 §3.2：正文只有 code 与一句中文）。 */}
              <p className="text-[11.5px] leading-relaxed break-words">{error.message}</p>
              <p data-testid="transfer-import-error-hint" className="mt-0.5 text-[10.5px] leading-relaxed opacity-90">
                {error.hint}
              </p>
            </div>
          </div>
          <div className="mt-2 flex items-center gap-1.5">
            <button
              type="button"
              data-testid="transfer-import-reselect"
              onClick={onReset}
              className="cursor-pointer rounded-[var(--radius-sm)] border border-rose-300 bg-transparent px-2 py-0.5 text-[10.5px] font-medium text-rose-700 transition-colors hover:bg-rose-100 dark:border-rose-800 dark:text-rose-300 dark:hover:bg-rose-950/60"
            >
              {t('transfer.import.reselect')}
            </button>
          </div>
        </div>
      )}

      {preview && phase !== 'done' && (
        <div data-testid="transfer-import-preview" className="min-w-0">
          <div className="space-y-0.5 border-y border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2">
            <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">{previewSourceText(preview)}</p>
            <p className="text-[10.5px] text-[var(--text-muted)]">{previewExpiryText(preview.expiresAt)}</p>
          </div>

          {preview.warnings.length > 0 && (
            <ul data-testid="transfer-import-global-warnings" className="space-y-0.5 px-4 pt-2">
              {preview.warnings.map((warning) => (
                <li
                  key={warning}
                  data-testid="transfer-import-global-warning"
                  className="flex items-start gap-1.5 text-[10.5px] leading-relaxed text-[var(--text-muted)]"
                >
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                  <span className="min-w-0 break-words">{warning}</span>
                </li>
              ))}
            </ul>
          )}

          <ul className="max-h-[320px] divide-y divide-[var(--border-subtle)] overflow-y-auto overscroll-contain">
            {preview.bots.map((bot) => (
              <li
                key={`${bot.sourceId}->${bot.targetId}`}
                data-testid="transfer-import-bot"
                className="min-w-0 space-y-0.5 px-4 py-2.5"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="min-w-0 truncate text-[12px] font-medium text-[var(--text-primary)]">
                    {bot.name || bot.sourceId}
                  </span>
                  {bot.renamed && (
                    <span
                      data-testid="transfer-import-renamed"
                      className="shrink-0 rounded-full border border-amber-300 bg-amber-50 px-1.5 py-px text-[10px] text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300"
                    >
                      {t('transfer.renamedBadge')}
                    </span>
                  )}
                  {committing && (
                    <span data-testid="transfer-import-row-state" className="shrink-0 text-[10px] text-[var(--text-muted)]">
                      {t('transfer.import.waitingCreate')}
                    </span>
                  )}
                </div>
                <p className="flex min-w-0 flex-wrap items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
                  <span className="min-w-0 break-all text-[var(--text-secondary)]">{bot.sourceId}</span>
                  <ArrowRight className="h-3 w-3 shrink-0" />
                  <span data-testid="transfer-import-target" className="min-w-0 break-all text-[var(--text-primary)]">
                    {bot.targetId}
                  </span>
                </p>
                <p className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">
                  {previewCountsText(bot.counts)}
                </p>
                {bot.warnings.length > 0 && (
                  <ul className="space-y-0.5 pt-0.5">
                    {bot.warnings.map((warning) => (
                      <li
                        key={warning}
                        data-testid="transfer-import-warning"
                        className="flex items-start gap-1.5 text-[10.5px] leading-relaxed text-amber-700 dark:text-amber-300"
                      >
                        <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                        <span className="min-w-0 break-words">{warning}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {committing && (
        <p
          data-testid="transfer-import-committing"
          role="status"
          className="mx-4 mt-3 mb-3 flex items-start gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--text-secondary)]"
        >
          <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin" />
          <span>{commitProgressText(preview)}</span>
        </p>
      )}

      {result && phase === 'done' && (
        <div data-testid="transfer-import-result" className="min-w-0 space-y-2 px-4 py-3">
          <p className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-primary)]">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span data-testid="transfer-import-summary">{resultSummaryText(result)}</span>
          </p>

          {result.created.length > 0 && (
            <ul className="space-y-0.5">
              {result.created.map((item) => (
                <li
                  key={`created-${item.sourceId}`}
                  data-testid="transfer-import-created"
                  className="flex min-w-0 flex-wrap items-center gap-1 text-[11px] text-[var(--text-primary)]"
                >
                  <span className="min-w-0 break-all">{item.sourceId}</span>
                  <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                  <span className="min-w-0 break-all">{item.targetId}</span>
                </li>
              ))}
            </ul>
          )}

          {result.failed.length > 0 && (
            <ul className="space-y-0.5">
              {result.failed.map((item) => (
                <li
                  key={`failed-${item.sourceId}`}
                  data-testid="transfer-import-failed"
                  className="text-[11px] leading-relaxed text-rose-700 dark:text-rose-300"
                >
                  <span className="min-w-0 break-all font-medium">{item.sourceId}</span>
                  <span className="mx-1">·</span>
                  <span className="min-w-0 break-words">{item.error}</span>
                </li>
              ))}
            </ul>
          )}

          {result.skipped.length > 0 && (
            <ul className="space-y-0.5">
              {result.skipped.map((item) => (
                <li
                  key={`skipped-${item.sourceId}`}
                  data-testid="transfer-import-skipped"
                  className="text-[10.5px] leading-relaxed text-[var(--text-muted)]"
                >
                  <span className="break-all">{skippedText(item)}</span>
                </li>
              ))}
            </ul>
          )}

          {result.warnings.length > 0 && (
            <ul data-testid="transfer-import-result-warnings" className="space-y-0.5">
              {result.warnings.map((warning) => (
                <li
                  key={warning}
                  data-testid="transfer-import-result-warning"
                  className="flex items-start gap-1.5 text-[10.5px] leading-relaxed text-[var(--text-muted)]"
                >
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                  <span className="min-w-0 break-words">{warning}</span>
                </li>
              ))}
            </ul>
          )}

          <p data-testid="transfer-import-backup" className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">
            <FileArchive className="mr-1 inline h-3 w-3 align-[-2px]" />
            <span className="break-all">{resultBackupText(result)}</span>
          </p>

          {result.failed.length > 0 && (
            <p className="text-[10.5px] leading-relaxed text-amber-700 dark:text-amber-300">{resultFailureHint(result)}</p>
          )}
        </div>
      )}

      {/* 底部操作条：窄屏吸底；确认按钮**只在预览之后**出现（规格 §5）。 */}
      <div className="sticky bottom-0 z-10 flex items-center justify-between gap-2 rounded-b-[var(--radius-lg)] border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-elevated)_95%,transparent)] px-4 pt-2.5 pb-[calc(0.625rem_+_env(safe-area-inset-bottom,0px))] backdrop-blur-sm">
        <span className="min-w-0 truncate text-[10.5px] text-[var(--text-muted)]">
          {committing
            ? t('transfer.import.hintWriting')
            : phase === 'done'
              ? t('transfer.import.hintDone')
              : preview
                ? t('transfer.import.hintPreview')
                : t('transfer.import.hintDefault')}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          {showConfirm && (
            <button
              type="button"
              data-testid="transfer-import-confirm"
              onClick={onConfirm}
              disabled={committing}
              title={committing ? t('transfer.import.committingTitle') : undefined}
              className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-md)] bg-[var(--accent-brand)] px-3 py-1.5 text-xs font-medium text-[var(--accent-brand-fg)] shadow-[var(--shadow-xs)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span>{confirmButtonLabel(preview, committing)}</span>
            </button>
          )}
          {phase === 'done' && (
            <button
              type="button"
              data-testid="transfer-import-again"
              onClick={onReset}
              className="cursor-pointer whitespace-nowrap rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              {t('transfer.import.another')}
            </button>
          )}
        </div>
      </div>
    </section>
  );
};

/** 连服务的容器：一个状态机走完 选包 → 预览 → 确认 → 结果。 */
export const ImportPanel: React.FC<{ onImported?: () => void }> = ({ onImported }) => {
  const [state, setState] = useState<ImportPanelState>(initialImportState);
  const inFlightRef = useRef(false);

  const reset = useCallback(() => {
    inFlightRef.current = false;
    setState(initialImportState());
  }, []);

  const startPreview = useCallback(async (file: File) => {
    if (inFlightRef.current) return;
    const rejected = zipRejectView(file);
    if (rejected) {
      setState({ ...initialImportState(), fileName: file.name, phase: 'error', error: rejected });
      return;
    }
    inFlightRef.current = true;
    setState({ ...initialImportState(), fileName: file.name, phase: 'previewing' });
    try {
      const preview = await previewTransferZip(file);
      setState({ phase: 'preview', fileName: file.name, preview, result: null, error: null });
    } catch (error) {
      setState({
        phase: 'error',
        fileName: file.name,
        preview: null,
        result: null,
        error: transferErrorView(error),
      });
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  const confirm = useCallback(async () => {
    if (inFlightRef.current || !state.preview || state.phase === 'done') return;
    inFlightRef.current = true;
    setState((prev) => ({ ...prev, phase: 'committing', error: null }));
    try {
      const result = await commitTransfer(state.preview.token);
      setState((prev) => ({ ...prev, phase: 'done', result, error: null }));
      // 导入真的落盘了：让设置页重取一次 Bot 列表，「导出 Bot」里立刻能选到刚导入的那几只（复核 MI-3）。
      // 只在这个成功分支里调一次 —— 预览/渲染路径不碰，失败也不刷（没写进去就没有新 Bot）。
      onImported?.();
    } catch (error) {
      const view = transferErrorView(error);
      setState((prev) => ({
        ...prev,
        phase: 'error',
        // 过期 / 用过的 token 留着预览只会让用户再点一次确认，直接收起（错误提示里有「重新选择」）。
        preview: view.reselect ? null : prev.preview,
        error: view,
      }));
    } finally {
      inFlightRef.current = false;
    }
  }, [state.preview, state.phase, onImported]);

  return (
    <ImportPanelView
      state={state}
      onPickFile={(file) => void startPreview(file)}
      onConfirm={() => void confirm()}
      onReset={reset}
    />
  );
};
