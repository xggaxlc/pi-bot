import React, { useId, useState } from 'react';
import { AlertCircle, Eye, EyeOff, ShieldCheck, Trash2 } from 'lucide-react';
import { secretInputMaskStyle, secretInputType } from '../../../lib/secretInput';
import type { SecretMeta } from '../../../types';

export const McpSecretsSection: React.FC<{
  secrets: SecretMeta[];
  loading: boolean;
  onSaveSecret?: (input: { name: string; value: string; label?: string }) => Promise<void>;
  onDeleteSecret?: (name: string) => Promise<void>;
}> = ({ secrets, loading, onSaveSecret, onDeleteSecret }) => {
  const nameInputId = useId();
  const valueInputId = useId();
  const labelInputId = useId();
  const [varName, setVarName] = useState('');
  const [varValue, setVarValue] = useState('');
  const [showValue, setShowValue] = useState(false);
  const [varLabel, setVarLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [deletingName, setDeletingName] = useState<string | null>(null);
  const [secretError, setSecretError] = useState<string | null>(null);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSaveSecret) return;
    const trimmedName = varName.trim().toUpperCase();
    if (!trimmedName || !varValue) return;
    setSaving(true);
    setSecretError(null);
    try {
      await onSaveSecret({
        name: trimmedName,
        value: varValue,
        ...(varLabel.trim() ? { label: varLabel.trim() } : {}),
      });
      setVarName('');
      setVarValue('');
      setShowValue(false);
      setVarLabel('');
    } catch (err) {
      setSecretError(err instanceof Error ? err.message : '保存凭据变量失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (name: string) => {
    if (!onDeleteSecret) return;
    setDeletingName(name);
    setSecretError(null);
    try {
      await onDeleteSecret(name);
    } catch (err) {
      setSecretError(err instanceof Error ? err.message : '删除凭据变量失败');
    } finally {
      setDeletingName(null);
    }
  };

  return (
    <section className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-2.5">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
            <span>MCP 凭据变量（隔离存储）</span>
          </h3>
          <p className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-relaxed">
            在 MCP 的请求头 / 环境变量 / OAuth 配置中写 <code className="px-1 py-0.5 rounded bg-[var(--bg-surface-2)] text-[var(--text-primary)]">{'${变量名}'}</code> 即可引用；明文保存在隔离区，Bot 无法直接读取。
          </p>
        </div>
      </div>

      {secretError && (
        <div
          role="alert"
          className="px-2.5 py-1.5 rounded-[var(--radius-md)] bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 text-[11px] flex items-center gap-1.5"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span className="break-all">{secretError}</span>
        </div>
      )}

      {onSaveSecret && (
        <form onSubmit={handleSave} autoComplete="off" className="grid grid-cols-1 sm:grid-cols-12 gap-1.5 items-center">
          <input
            id={nameInputId}
            name="mcp-secret-name"
            type="text"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            data-1p-ignore="true"
            data-lpignore="true"
            data-bwignore="true"
            aria-label="凭据变量名"
            value={varName}
            onChange={(e) => setVarName(e.target.value)}
            placeholder="变量名，如 EXA_API_KEY"
            className="sm:col-span-4 h-7 px-2 text-[11px] font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] rounded-md focus:outline-none focus:border-[var(--border-strong)]"
          />
          <div className="relative sm:col-span-4 flex items-center">
            <input
              id={valueInputId}
              name="mcp-secret-value"
              type={secretInputType(!showValue)}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              data-1p-ignore="true"
              data-lpignore="true"
              data-bwignore="true"
              aria-label="凭据值"
              style={secretInputMaskStyle(!showValue)}
              value={varValue}
              onChange={(e) => setVarValue(e.target.value)}
              placeholder="凭据值（保存后不回显）"
              className="w-full h-7 pl-2 pr-7 text-[11px] font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] rounded-md focus:outline-none focus:border-[var(--border-strong)]"
            />
            <button
              type="button"
              onClick={() => setShowValue((prev) => !prev)}
              aria-pressed={showValue}
              aria-label={showValue ? '隐藏凭据值' : '显示凭据值'}
              className="absolute right-1.5 p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {showValue ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
            </button>
          </div>
          <input
            id={labelInputId}
            name="mcp-secret-label"
            type="text"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            data-1p-ignore="true"
            data-lpignore="true"
            data-bwignore="true"
            aria-label="凭据备注"
            value={varLabel}
            onChange={(e) => setVarLabel(e.target.value)}
            placeholder="备注（可选）"
            className="sm:col-span-2 h-7 px-2 text-[11px] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-md focus:outline-none focus:border-[var(--border-strong)]"
          />
          <button
            type="submit"
            disabled={saving || !varName.trim() || !varValue}
            className="sm:col-span-2 h-7 px-2.5 rounded-md bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-[11px] font-medium hover:opacity-90 disabled:opacity-50 whitespace-nowrap cursor-pointer"
          >
            {saving ? '保存中…' : '保存变量'}
          </button>
        </form>
      )}

      {loading ? (
        <div className="text-[11px] text-[var(--text-muted)]">加载凭据变量中…</div>
      ) : secrets.length === 0 ? (
        <div className="text-[11px] text-[var(--text-muted)]">暂未保存 MCP 凭据变量（也可直接引用进程环境变量）。</div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {secrets.map((sec) => (
            <div
              key={sec.name}
              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[11px]"
              title={sec.label || sec.name}
            >
              <code className="font-mono font-medium text-[var(--text-primary)]">{`\${${sec.name}}`}</code>
              {sec.label && <span className="text-[var(--text-muted)] truncate max-w-[140px]">· {sec.label}</span>}
              {onDeleteSecret && (
                <button
                  type="button"
                  onClick={() => void handleDelete(sec.name)}
                  disabled={deletingName === sec.name}
                  className="text-[var(--text-muted)] hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer disabled:opacity-50"
                  aria-label={`删除变量 ${sec.name}`}
                  title="删除变量"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
