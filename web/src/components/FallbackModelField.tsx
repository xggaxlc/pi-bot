import React from 'react';
import { FALLBACK_MODEL_EXAMPLE, getFallbackModelHints } from '../lib/fallbackModel';
import { useI18n } from '../lib/i18n';

interface FallbackModelFieldProps {
  value: string;
  /** 校验失败的提示；空表示这一格没问题。 */
  error?: string;
  onChange: (value: string) => void;
}

/**
 * 「备用模型」输入框 + 三句说明（R-14 段 3 / G-8）。只做展示：
 * 校验与提交在 `lib/fallbackModel.ts`，弹窗负责把输入框的值传进来、把错误传回来。
 *
 * 单独成文件是为了让根测试能直接渲染**错误态**（`renderUi` 不跑 effect、不点按钮，
 * 弹窗里那份状态在服务端渲染时永远是初始值）。
 */
export const FallbackModelField: React.FC<FallbackModelFieldProps> = ({ value, error, onChange }) => {
  const { t } = useI18n();
  return (
  <div>
    <label htmlFor="edit-bot-fallback-model" className="block font-medium text-[var(--text-primary)] mb-1">
      {t('dialogs.fallback.label')}
    </label>
    <input
      id="edit-bot-fallback-model"
      name="fallbackModel"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={FALLBACK_MODEL_EXAMPLE}
      spellCheck={false}
      autoCapitalize="off"
      autoComplete="off"
      aria-invalid={error ? true : undefined}
      aria-describedby="edit-bot-fallback-model-hint"
      className="w-full px-3 py-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-mono text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-strong)] focus-visible:ring-2 focus-visible:ring-[var(--border-subtle)] placeholder:text-[var(--text-muted)] transition-colors"
    />
    <ul id="edit-bot-fallback-model-hint" className="mt-1 space-y-0.5 text-[11px] text-[var(--text-muted)] leading-relaxed">
      {getFallbackModelHints().map((hint) => (
        <li key={hint}>{hint}</li>
      ))}
    </ul>
    {error && (
      <p role="alert" className="mt-1 text-[11px] text-rose-600 dark:text-rose-400 leading-relaxed">
        {error}
      </p>
    )}
  </div>
  );
};
