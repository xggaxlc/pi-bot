import React from 'react';
import { FileText } from 'lucide-react';
import type { PromptPreviewView } from '../../types';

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
    : '时间未知';
  const round = typeof preview.seq === 'number' && preview.seq > 0 ? `#${preview.seq}` : '—';
  return `${round} · ${clock} · ${preview.text.length} 字符`;
}

/**
 * 开发者视图里的「本轮提示词」（T-i / R-18）。
 *
 * 三条纪律：
 * 1. **只在开发者视图出现**：`developerMode` 关着就返回 `null`（不是 `hidden`、不是 `display:none` —— DOM 里没有）；
 * 2. **正文原样显示**：`preview.text` 是服务端从转录里读回、provider 真正收到的那一份，这里不拼、不裁、不改写
 *    （`white-space: pre-wrap` 保留换行）；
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
  if (!developerMode) return null;

  const text = preview?.text ?? '';
  const label = promptPreviewLabel(preview);

  return (
    <div data-ui="prompt-preview" className="pt-2 border-t border-[var(--border-subtle)] space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="flex items-center gap-1 text-[var(--text-secondary)] font-medium shrink-0">
          <FileText className="w-3 h-3 text-[var(--text-muted)]" />
          本轮提示词
        </span>
        <span className="font-mono text-[10px] text-[var(--text-muted)] truncate" data-ui="prompt-preview-meta">
          {label || (loading ? '读取中…' : '')}
        </span>
      </div>

      {error ? (
        <div className="p-2 bg-rose-500/10 border border-rose-500/20 rounded-[var(--radius-md)] text-[10.5px] text-rose-700 dark:text-rose-300">
          读取本轮提示词失败：{error}
        </div>
      ) : text ? (
        <pre
          data-ui="prompt-preview-text"
          className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2 text-[10.5px] leading-relaxed text-[var(--text-secondary)] font-mono"
        >
          {text}
        </pre>
      ) : loading ? (
        <div className="text-[10.5px] text-[var(--text-muted)] px-0.5">读取中…</div>
      ) : preview?.empty === 'unavailable' ? (
        <div className="p-2 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[var(--radius-md)] text-[10.5px] text-[var(--text-muted)]">
          读不到这一轮的提示词（会话不可读）。
        </div>
      ) : (
        <div className="p-2 bg-[var(--bg-surface)] border border-[var(--border-subtle)] rounded-[var(--radius-md)] text-[10.5px] text-[var(--text-muted)]">
          这个会话还没有跑过任何一轮。
        </div>
      )}
    </div>
  );
};
