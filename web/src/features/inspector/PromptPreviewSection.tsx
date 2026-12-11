import React, { useState } from 'react';
import { AlertTriangle, Check, ChevronRight, Copy } from 'lucide-react';
import type { PromptPreviewView } from '../../types';
import { copyText } from '../../lib/clipboard';
import { t as translate, useI18n } from '../../lib/i18n';

interface PromptPreviewSectionProps {
  /**
   * 开发者视图开关（`ui.showTools`，见 `ChatArea` 的 `showTools` / `App.tsx` 的 `activeShowTools`）。
   * 关着时返回 `null`：普通视图的 DOM 里**一个字节都没有**（判据是 `test/prompt-preview.test.ts` 的反控）。
   */
  developerMode?: boolean;
  preview?: PromptPreviewView | null;
  loading?: boolean;
  /** 读失败时的人话；有它就画错误行，不画正文（不吞异常）。 */
  error?: string | null;
}

/**
 * 「这是哪一轮」的旁证：时间 + entry 序号 + 字符数。
 *
 * 两件事都不许在这里做：不许改正文、不许按段重拼 —— 它只是给人确认「看到的是刚跑完的那一轮」。
 * 时间用本地时钟（开发者在自己的机器上看；`at === 0` 就是记录里没时间，如实说不知道）。
 */
export function promptPreviewLabel(preview: PromptPreviewView | null | undefined): string {
  if (!preview?.text) return '';
  const at = typeof preview.at === 'number' && preview.at > 0 ? new Date(preview.at) : null;
  const clock = at
    ? `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')} ${String(
        at.getHours(),
      ).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}:${String(at.getSeconds()).padStart(2, '0')}`
    : translate('ws.prompt.unknownTime');
  const round = typeof preview.seq === 'number' && preview.seq > 0 ? `#${preview.seq}` : '—';
  return `${round} · ${clock} · ${translate('ws.prompt.charsCount', { len: preview.text.length })}`;
}

/** 系统提示词的元信息标签（字符数）。 */
export function systemPromptPreviewLabel(preview: PromptPreviewView | null | undefined): string {
  if (!preview?.systemPrompt) return '';
  return translate('ws.prompt.charsCount', { len: preview.systemPrompt.length });
}

/**
 * 开发者视图里的「本轮提示词」与「系统提示词」（T-i / R-18）。
 *
 * 三条纪律：
 * 1. **只在开发者视图出现**：`developerMode` 关着就返回 `null`（不是 `hidden`、不是 `display:none` —— DOM 里没有）；
 * 2. **正文原样显示**：`preview.text` 与 `preview.systemPrompt` 是服务端从转录里读回、provider 真正收到的那一份，
 *    这里不拼、不裁、不改写（`white-space: pre-wrap` 保留换行）；
 * 3. **查看不是留档**：这个组件不写任何地方，也不发写请求。
 *
 * 纯展示、无 effect：请求在 `RuntimeSection` 里发，所以 `renderUi` 能直接渲染它（`test/helpers/web.ts`）。
 */
export const PromptPreviewSection: React.FC<PromptPreviewSectionProps> = ({
  developerMode = false,
  preview,
  loading = false,
  error = null,
}) => {
  const { t } = useI18n();
  const [copyFeedback, setCopyFeedback] = useState<{ target: 'turn' | 'system'; ok: boolean } | null>(null);

  if (!developerMode) return null;

  const text = preview?.text ?? '';
  const systemPrompt = preview?.systemPrompt ?? '';
  const label = promptPreviewLabel(preview);
  const systemLabel = systemPromptPreviewLabel(preview);

  /**
   * 复制整段提示词。以前 `navigator.clipboard` 不存在就直接 `return`、reject 也没人管 —— 用户看到的是
   * 「点了没反应」。现在统一走 `copyText`，成功显示「已复制」，失败显示「复制失败」并说明可以手动选中。
   */
  const handleCopy = (value: string, target: 'turn' | 'system', e?: React.MouseEvent) => {
    e?.preventDefault();
    e?.stopPropagation();
    if (!value) return;
    void copyText(value).then((ok) => {
      setCopyFeedback({ target, ok });
      setTimeout(() => {
        setCopyFeedback((prev) => (prev?.target === target ? null : prev));
      }, ok ? 1500 : 4000);
    });
  };

  return (
    <div data-ui="prompt-preview" className="pt-2 border-t border-[var(--border-subtle)] space-y-2">
      {/* 1. 系统提示词（默认折叠，点击展开全文，方便对比优化） */}
      {systemPrompt ? (
        <details
          data-ui="system-prompt-preview"
          className="group rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden"
        >
          <summary className="flex items-center justify-between gap-2 px-2 py-1.5 text-[11px] cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden hover:bg-[var(--bg-hover)] transition-colors">
            <span className="flex items-center gap-1.5 text-[var(--text-secondary)] font-medium shrink-0">
              <ChevronRight className="w-3 h-3 text-[var(--text-muted)] transition-transform group-open:rotate-90 shrink-0" />
              <span>{t('ws.prompt.systemTitle')}</span>
            </span>
            <span className="flex items-center gap-1.5 min-w-0">
              <span
                className="font-mono text-[10px] text-[var(--text-muted)] truncate"
                data-ui="system-prompt-meta"
              >
                {systemLabel}
              </span>
              <button
                type="button"
                aria-label={t('ws.prompt.copySystemAria')}
                onClick={(e) => handleCopy(systemPrompt, 'system', e)}
                title={copyFeedback?.target === 'system' && !copyFeedback.ok ? t('ws.prompt.copyFailedHint') : undefined}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-2)] transition-colors cursor-pointer shrink-0"
              >
                {copyFeedback?.target === 'system' ? (
                  copyFeedback.ok ? (
                    <>
                      <Check className="w-2.5 h-2.5 text-emerald-500" />
                      <span>{t('ws.prompt.copied')}</span>
                    </>
                  ) : (
                    <>
                      <AlertTriangle className="w-2.5 h-2.5 text-amber-500" />
                      <span>{t('ws.prompt.copyFailed')}</span>
                    </>
                  )
                ) : (
                  <>
                    <Copy className="w-2.5 h-2.5" />
                    <span>{t('ws.prompt.copy')}</span>
                  </>
                )}
              </button>
            </span>
          </summary>
          <pre
            data-ui="system-prompt-text"
            className="max-h-64 overflow-auto whitespace-pre-wrap break-words border-t border-[var(--border-subtle)] p-2 text-[10.5px] leading-relaxed text-[var(--text-secondary)] font-mono"
          >
            {systemPrompt}
          </pre>
        </details>
      ) : null}

      {/* 2. 本轮提示词（有正文时默认折叠，点击展开全文；报错/空态直接提示） */}
      {error ? (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-[var(--text-secondary)] font-medium shrink-0">
              {t('ws.prompt.turnTitle')}
            </span>
          </div>
          <div className="p-2 bg-rose-500/10 border border-rose-500/20 rounded-[var(--radius-md)] text-[10.5px] text-rose-700 dark:text-rose-300">
            {t('ws.prompt.loadErrorPrefix')}{error}
          </div>
        </div>
      ) : text ? (
        <details
          data-ui="turn-prompt-preview"
          className="group rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden"
        >
          <summary className="flex items-center justify-between gap-2 px-2 py-1.5 text-[11px] cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden hover:bg-[var(--bg-hover)] transition-colors">
            <span className="flex items-center gap-1.5 text-[var(--text-secondary)] font-medium shrink-0">
              <ChevronRight className="w-3 h-3 text-[var(--text-muted)] transition-transform group-open:rotate-90 shrink-0" />
              <span>{t('ws.prompt.turnTitle')}</span>
            </span>
            <span className="flex items-center gap-1.5 min-w-0">
              <span className="font-mono text-[10px] text-[var(--text-muted)] truncate" data-ui="prompt-preview-meta">
                {label}
              </span>
              <button
                type="button"
                aria-label={t('ws.prompt.copyTurnAria')}
                onClick={(e) => handleCopy(text, 'turn', e)}
                title={copyFeedback?.target === 'turn' && !copyFeedback.ok ? t('ws.prompt.copyFailedHint') : undefined}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-2)] transition-colors cursor-pointer shrink-0"
              >
                {copyFeedback?.target === 'turn' ? (
                  copyFeedback.ok ? (
                    <>
                      <Check className="w-2.5 h-2.5 text-emerald-500" />
                      <span>{t('ws.prompt.copied')}</span>
                    </>
                  ) : (
                    <>
                      <AlertTriangle className="w-2.5 h-2.5 text-amber-500" />
                      <span>{t('ws.prompt.copyFailed')}</span>
                    </>
                  )
                ) : (
                  <>
                    <Copy className="w-2.5 h-2.5" />
                    <span>{t('ws.prompt.copy')}</span>
                  </>
                )}
              </button>
            </span>
          </summary>
          <pre
            data-ui="prompt-preview-text"
            className="max-h-48 overflow-auto whitespace-pre-wrap break-words border-t border-[var(--border-subtle)] p-2 text-[10.5px] leading-relaxed text-[var(--text-secondary)] font-mono"
          >
            {text}
          </pre>
        </details>
      ) : (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-[var(--text-secondary)] font-medium shrink-0">
              {t('ws.prompt.turnTitle')}
            </span>
            <span className="font-mono text-[10px] text-[var(--text-muted)] truncate" data-ui="prompt-preview-meta">
              {loading ? t('ws.project.loadingShort') : ''}
            </span>
          </div>
          {loading ? (
            <div className="text-[10.5px] text-[var(--text-muted)] px-0.5">{t('ws.project.loadingShort')}</div>
          ) : preview?.empty === 'unavailable' ? (
            <p className="py-0.5 text-[11px] text-[var(--text-muted)]">
              {t('ws.prompt.unavailable')}
            </p>
          ) : (
            <p className="py-0.5 text-[11px] text-[var(--text-muted)]">
              {t('ws.prompt.noTurnsYet')}
            </p>
          )}
        </div>
      )}
    </div>
  );
};
