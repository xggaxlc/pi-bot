import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Copy, Terminal } from 'lucide-react';
import type { DesktopStatus } from '../../types';
import { cn } from '../../lib/utils';
import { Button } from '../../ui/Button';
import type { DesktopActionBusy } from './useDesktopConnection';
import { useI18n } from '../../lib/i18n';
import { copyText } from '../../lib/clipboard';

export interface DesktopSetupGuideProps {
  status: DesktopStatus;
  actionBusy: DesktopActionBusy;
  onRunSetup: () => void;
}

export const DesktopSetupGuide: React.FC<DesktopSetupGuideProps> = ({
  status,
  actionBusy,
  onRunSetup,
}) => {
  const { t } = useI18n();
  const [copiedCmd, setCopiedCmd] = useState<'cli' | 'apt' | null>(null);
  const [failedCmd, setFailedCmd] = useState<'cli' | 'apt' | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleCopyCommand = async (kind: 'cli' | 'apt', text: string) => {
    // 统一走 `lib/clipboard`：非安全上下文（局域网 http）退 execCommand，
    // 写不进去就把「复制失败」显示出来，不再点了没反应。
    const ok = await copyText(text);
    setCopiedCmd(ok ? kind : null);
    setFailedCmd(ok ? null : kind);
    if (typeof window !== 'undefined') {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedCmd((curr) => (curr === kind ? null : curr));
        setFailedCmd((curr) => (curr === kind ? null : curr));
        copyTimerRef.current = null;
      }, ok ? 1800 : 2200);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-6">
      <div className="max-w-xl mx-auto space-y-4">
        <div className="rounded-[var(--radius-xl)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 space-y-4 shadow-[var(--shadow-xs)]">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-[var(--radius-md)] bg-[var(--accent-brand-soft)] text-[var(--accent-brand)] flex items-center justify-center shrink-0">
              <Terminal className="w-4 h-4" />
            </div>
            <div className="space-y-1 min-w-0">
              <h4 className="text-sm font-semibold text-[var(--text-primary)]">{t('ws.desktop.setupTitle')}</h4>
              <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                {status.message || t('ws.desktop.setupDesc')}
              </p>
            </div>
          </div>

          {/* 依赖列表 */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-semibold text-[var(--text-muted)]">{t('ws.desktop.depsTitle')}</div>
            <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] divide-y divide-[var(--border-subtle)] bg-[var(--bg-surface)]">
              {status.dependencies.map((dep) => (
                <div key={dep.name} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                  <div className="min-w-0">
                    <div className="font-medium text-[var(--text-primary)]">{dep.name}</div>
                    <div className="text-[11px] font-mono text-[var(--text-muted)] truncate">
                      {dep.command} · {dep.packageHint}
                    </div>
                  </div>
                  <span
                    className={cn(
                      'shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium',
                      dep.installed
                        ? 'text-emerald-700 bg-emerald-500/10 border-emerald-500/20 dark:text-emerald-300'
                        : 'text-amber-700 bg-amber-500/10 border-amber-500/25 dark:text-amber-300',
                    )}
                  >
                    {dep.installed ? t('ws.desktop.depInstalled') : t('ws.desktop.depMissing')}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* 一键自动安装（免密 sudo 可用时） */}
          {status.passwordlessSudo ? (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                variant="primary"
                size="sm"
                loading={actionBusy === 'setup' || status.setup.state === 'running'}
                disabled={actionBusy !== null || status.setup.state === 'running'}
                onClick={onRunSetup}
              >
                <span>{t('ws.desktop.installAutoBtn')}</span>
              </Button>
              <span className="text-[11px] text-[var(--text-muted)]">{t('ws.desktop.installAutoHint')}</span>
            </div>
          ) : (
            <div className="rounded-[var(--radius-md)] bg-amber-500/10 border border-amber-500/25 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
              {t('ws.desktop.sudoHint')}
            </div>
          )}

          {/* 可复制的 CLI 命令 */}
          <div className="space-y-2">
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">{t('ws.desktop.cmdRecommended')}</div>
              <div className="flex items-center justify-between gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-3 py-2">
                <code className="text-xs font-mono text-[var(--text-primary)] select-all truncate">
                  {status.installCommand}
                </code>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => void handleCopyCommand('cli', status.installCommand)}
                  aria-label={t('ws.desktop.copyInstallAria')}
                >
                  {copiedCmd === 'cli' ? (
                    <Check className="w-3.5 h-3.5 text-emerald-500" />
                  ) : failedCmd === 'cli' ? (
                    <AlertCircle className="w-3.5 h-3.5 text-rose-500" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {copiedCmd === 'cli'
                      ? t('ws.project.copied')
                      : failedCmd === 'cli'
                        ? t('common.copyFailed')
                        : t('ws.prompt.copy')}
                  </span>
                </Button>
              </div>
            </div>

            {status.aptCommand && (
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-[var(--text-muted)]">{t('ws.desktop.cmdApt')}</div>
                <div className="flex items-center justify-between gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                  <code className="text-[11px] font-mono text-[var(--text-secondary)] select-all break-all">
                    {status.aptCommand}
                  </code>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => void handleCopyCommand('apt', status.aptCommand)}
                    aria-label={failedCmd === 'apt' ? t('common.copyFailed') : t('ws.desktop.copyAptAria')}
                    title={failedCmd === 'apt' ? t('common.copyFailedHint') : undefined}
                  >
                    {copiedCmd === 'apt' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-500" />
                    ) : failedCmd === 'apt' ? (
                      <AlertCircle className="w-3.5 h-3.5 text-rose-500" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </Button>
                </div>
              </div>
            )}
          </div>

          {/* 安装实时日志 */}
          {(status.setup.state !== 'idle' || status.setup.logs.length > 0 || status.setup.error) && (
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-[var(--text-secondary)]">{t('ws.desktop.installLog')}</span>
                <span className="text-[var(--text-muted)]">
                  {status.setup.state === 'running'
                    ? t('ws.desktop.installing')
                    : status.setup.state === 'succeeded'
                      ? t('ws.desktop.installSuccess')
                      : status.setup.state === 'failed'
                        ? t('ws.desktop.installFailed')
                        : ''}
                </span>
              </div>
              {status.setup.error && (
                <div className="rounded-[var(--radius-sm)] border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-700 dark:text-rose-300">
                  {status.setup.error}
                </div>
              )}
              <pre className="max-h-48 overflow-y-auto rounded-[var(--radius-md)] bg-[var(--bg-code,#191816)] text-[var(--text-code,#e7e5e4)] border border-[var(--border-code,var(--border-subtle))] p-3 text-[11px] font-mono leading-relaxed whitespace-pre-wrap break-all select-text">
                {status.setup.logs.length > 0 ? status.setup.logs.join('\n') : t('ws.desktop.waitingLog')}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
