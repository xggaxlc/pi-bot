import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Copy, Download } from 'lucide-react';
import { api } from '../../lib/api/client';
import { useI18n } from '../../lib/i18n';
import { copyText } from '../../lib/clipboard';

interface PackageInfo {
  version: string;
  extId: string;
  filename: string;
  localPath: string;
  downloadUrl: string;
}

const btnClass =
  'px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default';

/**
 * 浏览器扩展安装包：给任意机器（包括没有平台服务器文件系统的远程机器）下载当前
 * 部署版本的 zip；下载端点走平台登录鉴权。同机用户仍可复制本机目录路径直接加载。
 */
export function BrowserExtensionPackageCard(): React.ReactElement {
  const { t } = useI18n();
  const [packageInfo, setPackageInfo] = useState<PackageInfo | undefined>(undefined);
  const [packageError, setPackageError] = useState('');
  const [copiedPath, setCopiedPath] = useState(false);
  const [copyFailedPath, setCopyFailedPath] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const info = await api<PackageInfo & { ok: boolean }>('/api/ext/extension/info', { cache: 'no-store' });
        if (!cancelled) {
          setPackageInfo(info);
          setPackageError('');
        }
      } catch {
        if (!cancelled) setPackageError(t('settings.browser.downloadFailed'));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [t]);

  const copyLocalPath = useCallback(async () => {
    const localPath = packageInfo?.localPath;
    if (!localPath) return;
    // 统一走 `lib/clipboard`：非安全上下文也能复制；失败显示「复制失败」而不是静默。
    const ok = await copyText(localPath);
    setCopiedPath(ok);
    setCopyFailedPath(!ok);
    window.setTimeout(() => {
      setCopiedPath(false);
      setCopyFailedPath(false);
    }, ok ? 1500 : 2200);
  }, [packageInfo?.localPath]);

  return (
    <div
      className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 shadow-[var(--shadow-xs)] space-y-2"
      data-testid="browser-extension-package"
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="text-xs font-medium text-[var(--text-secondary)]">{t('settings.browser.downloadTitle')}</div>
        <span className="text-[11px] text-[var(--text-muted)]">
          {t('settings.browser.extensionVersion', { version: packageInfo?.version ?? '—' })}
        </span>
      </div>
      <p className="text-xs text-[var(--text-muted)] leading-relaxed">{t('settings.browser.downloadDesc')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <a
          href={packageInfo?.downloadUrl ?? '/api/ext/extension/download'}
          download={packageInfo?.filename}
          className={btnClass}
          data-testid="browser-extension-download"
        >
          <Download className="size-3.5 inline mr-1" />
          {t('settings.browser.download')}
        </a>
        {packageInfo?.localPath && (
          <button
            type="button"
            onClick={() => void copyLocalPath()}
            className={btnClass}
            title={copyFailedPath ? t('common.copyFailedHint') : packageInfo.localPath}
            data-testid="browser-extension-copy-path"
          >
            {copiedPath ? (
              <CheckCircle2 className="size-3.5 inline mr-1" />
            ) : copyFailedPath ? (
              <AlertCircle className="size-3.5 inline mr-1 text-rose-600 dark:text-rose-400" />
            ) : (
              <Copy className="size-3.5 inline mr-1" />
            )}
            {copiedPath
              ? t('settings.browser.copied')
              : copyFailedPath
                ? t('common.copyFailed')
                : t('settings.browser.copyLocalPath')}
          </button>
        )}
      </div>
      <p className="text-xs text-[var(--text-muted)] leading-relaxed">{t('settings.browser.downloadHint')}</p>
      {packageInfo?.localPath && (
        <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">{t('settings.browser.installHint')}</p>
      )}
      {packageError && (
        <p className="flex items-center gap-1.5 text-[11px] text-rose-600 dark:text-rose-400">
          <AlertCircle className="size-3.5" />
          {packageError}
        </p>
      )}
    </div>
  );
}
