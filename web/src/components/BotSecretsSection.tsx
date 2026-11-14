import React, { useEffect, useState } from 'react';
import { Eye, EyeOff, KeyRound, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { deleteBotSecret, listBotSecrets, putBotSecret } from '../lib/api';
import type { SecretMeta } from '../types';

export interface BotSecretsSectionProps {
  botId: string;
  active: boolean;
}

function formatMetaTime(ms?: number): string {
  if (!ms || ms <= 0) return '未使用';
  const d = new Date(ms);
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const BotSecretsSection: React.FC<BotSecretsSectionProps> = ({ botId, active }) => {
  const [secrets, setSecrets] = useState<SecretMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reloadSeq, setReloadSeq] = useState(0);

  const [nameDraft, setNameDraft] = useState('');
  const [labelDraft, setLabelDraft] = useState('');
  const [valueDraft, setValueDraft] = useState('');
  const [showValue, setShowValue] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingName, setDeletingName] = useState('');

  useEffect(() => {
    setNameDraft('');
    setLabelDraft('');
    setValueDraft('');
    setShowValue(false);
    setError('');
    setNotice('');
  }, [botId, active]);

  useEffect(() => {
    if (!active || !botId) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    listBotSecrets(botId)
      .then((res) => {
        if (!cancelled) setSecrets(res.secrets ?? []);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : '读取凭据列表失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, botId, reloadSeq]);

  const handleSave = async () => {
    const key = nameDraft.trim().toUpperCase();
    if (!key || !valueDraft.trim() || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await putBotSecret(botId, key, {
        value: valueDraft,
        ...(labelDraft.trim() ? { label: labelDraft.trim() } : {}),
      });
      setValueDraft('');
      setShowValue(false);
      setNameDraft('');
      setLabelDraft('');
      setNotice(`凭据 ${key} 已安全保存（仅显示元数据，原文不可查看）`);
      setReloadSeq((n) => n + 1);
    } catch (err) {
      setValueDraft('');
      setShowValue(false);
      setError(err instanceof Error ? err.message : '保存凭据失败');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (name: string) => {
    if (deletingName) return;
    setDeletingName(name);
    setError('');
    setNotice('');
    try {
      await deleteBotSecret(botId, name);
      setNotice(`已吊销凭据 ${name}`);
      setReloadSeq((n) => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除凭据失败');
    } finally {
      setDeletingName('');
    }
  };

  return (
    <section className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3.5" aria-labelledby="edit-bot-secrets">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <KeyRound className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          <h3 id="edit-bot-secrets" className="font-medium text-[var(--text-primary)]">
            隔离凭据库
          </h3>
          <span className="rounded-full bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
            {secrets.length} 项
          </span>
        </div>
        <button
          type="button"
          onClick={() => setReloadSeq((n) => n + 1)}
          disabled={loading}
          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>
      </div>

      <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
        仅在当前 Bot 的本地 bash 执行时注入环境变量，绝不写入数据库、对话上下文或日志；保存后无法再读取原文。
      </p>

      {error ? (
        <p className="text-[11px] text-rose-600 dark:text-rose-400 break-words" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="text-[11px] text-emerald-600 dark:text-emerald-400 break-words">{notice}</p>
      ) : null}

      {loading && secrets.length === 0 ? (
        <div className="space-y-1.5">
          {[0, 1].map((row) => (
            <div key={row} className="h-9 rounded-xl bg-[var(--bg-surface-2)] animate-pulse" />
          ))}
        </div>
      ) : secrets.length === 0 ? (
        <p className="rounded-xl border border-dashed border-[var(--border-subtle)] px-3 py-3 text-center text-[10.5px] text-[var(--text-muted)]">
          尚未保存任何隔离凭据。可通过下方表单预配置，或在对话中由 Bot 发起输入卡片收集。
        </p>
      ) : (
        <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {secrets.map((secret) => (
            <div key={secret.name} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <code className="font-mono font-medium text-[var(--text-primary)]">{secret.name}</code>
                  {secret.label ? (
                    <span className="text-[11px] text-[var(--text-secondary)] truncate">{secret.label}</span>
                  ) : null}
                </div>
                <div className="text-[10.5px] text-[var(--text-muted)]">
                  更新：{formatMetaTime(secret.updatedAt)} · 最近使用：{formatMetaTime(secret.lastUsedAt)}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setNameDraft(secret.name);
                    setLabelDraft(secret.label ?? '');
                    setValueDraft('');
                    setNotice('');
                    setError('');
                  }}
                  className="px-2 py-1 rounded-lg border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  轮换
                </button>
                <button
                  type="button"
                  onClick={() => handleDelete(secret.name)}
                  disabled={deletingName === secret.name}
                  aria-label={`吊销凭据 ${secret.name}`}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--border-subtle)] text-[11px] text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 disabled:opacity-50 cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                  吊销
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 space-y-2">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <input
            type="text"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value.toUpperCase())}
            placeholder="变量名（如 GITHUB_TOKEN）"
            aria-label="凭据变量名"
            spellCheck={false}
            className="px-2.5 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)]"
          />
          <input
            type="text"
            value={labelDraft}
            onChange={(e) => setLabelDraft(e.target.value)}
            placeholder="用途说明（可选）"
            aria-label="凭据用途说明"
            className="px-2.5 py-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)]"
          />
        </div>
        <div className="flex items-center gap-2">
          <div className="relative flex-1 flex items-center">
            <input
              type={showValue ? 'text' : 'password'}
              value={valueDraft}
              onChange={(e) => setValueDraft(e.target.value)}
              autoComplete="new-password"
              spellCheck={false}
              placeholder="输入凭据值（添加或更新）"
              aria-label="凭据值"
              className="w-full px-2.5 py-1.5 pr-8 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs font-mono text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] outline-none focus-visible:border-[var(--border-strong)]"
            />
            <button
              type="button"
              onClick={() => setShowValue((prev) => !prev)}
              aria-label={showValue ? '隐藏凭据值' : '显示凭据值'}
              className="absolute right-1.5 p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {showValue ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            </button>
          </div>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || !nameDraft.trim() || !valueDraft.trim()}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] text-xs font-medium hover:opacity-90 disabled:opacity-50 shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            {saving ? '保存中…' : '保存凭据'}
          </button>
        </div>
      </div>
    </section>
  );
};
