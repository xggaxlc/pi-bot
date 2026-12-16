import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, Check, Copy, KeyRound, Loader2, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { api } from '../../lib/api/client';
import { copyText } from '../../lib/clipboard';
import { formatShortDateTime, useI18n } from '../../lib/i18n';
import type { ExternalMcpTokenView } from '../../types';

interface TokensResponse {
  tokens?: ExternalMcpTokenView[];
}

interface CreateResponse extends ExternalMcpTokenView {
  token?: string;
}

const btnClass =
  'px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default';

const endpointPlaceholder = 'http://<host>:<port>/mcp';

function initialEndpoint(): string {
  if (typeof window === 'undefined') return endpointPlaceholder;
  const origin = window.location?.origin;
  if (!origin || origin === 'null') return endpointPlaceholder;
  return `${origin}/mcp`;
}

/**
 * 设置 → MCP 服务里的「外部接入（MCP）」分区：管理外部客户端的长期令牌，并给出接入地址与客户端示例。
 * 令牌明文只在创建成功时显示一次，之后列表只有备注名/时间；撤销后对应令牌立即失效（/mcp 返回 401）。
 */
export function ExternalMcpSection() {
  const { t, locale } = useI18n();
  const [tokens, setTokens] = useState<ExternalMcpTokenView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [label, setLabel] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [created, setCreated] = useState<{ token: string; label: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [revokingId, setRevokingId] = useState('');
  const [revokeError, setRevokeError] = useState('');
  const [endpoint] = useState(initialEndpoint);

  const reload = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await api<TokensResponse>('/api/external-mcp/tokens', { cache: 'no-store' });
      setTokens(Array.isArray(data.tokens) ? data.tokens : []);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : t('settings.externalMcp.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleCreate = useCallback(async () => {
    if (creating) return;
    setCreating(true);
    setCreateError('');
    setCopied(false);
    try {
      const data = await api<CreateResponse>('/api/external-mcp/tokens', {
        method: 'POST',
        body: { label: label.trim() },
      });
      if (typeof data.token === 'string' && data.token) {
        setCreated({ token: data.token, label: data.label ?? label.trim() });
        setLabel('');
        await reload();
      }
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : t('settings.externalMcp.createFailed'));
    } finally {
      setCreating(false);
    }
  }, [creating, label, reload, t]);

  const handleCopy = useCallback(async () => {
    if (!created?.token) return;
    const ok = await copyText(created.token);
    setCopied(ok);
  }, [created]);

  const handleRevoke = useCallback(
    async (id: string) => {
      if (!id || revokingId) return;
      setRevokingId(id);
      setRevokeError('');
      try {
        await api(`/api/external-mcp/tokens/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: {} });
        if (created && tokens.find((token) => token.id === id)?.label === created.label) {
          // 明文只保留在创建那一次；撤销后不再让它留在界面上。
          setCreated(null);
        }
        await reload();
      } catch (error) {
        setRevokeError(error instanceof Error ? error.message : t('settings.externalMcp.revokeFailed'));
      } finally {
        setRevokingId('');
      }
    },
    [created, reload, revokingId, t, tokens],
  );

  const claudeExample = [
    'export PI_BOT_MCP_TOKEN="pbm_..."',
    '{',
    '  "mcpServers": {',
    '    "pi-bot": {',
    '      "type": "http",',
    `      "url": "${endpoint}",`,
    '      "headers": { "Authorization": "Bearer ${PI_BOT_MCP_TOKEN}" }',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const codexExample = [
    'export PI_BOT_MCP_TOKEN="pbm_..."',
    '',
    '[mcp_servers.pi-bot]',
    `url = "${endpoint}"`,
    'bearer_token_env_var = "PI_BOT_MCP_TOKEN"',
  ].join('\n');

  return (
    <section
      className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-3"
      data-testid="external-mcp-section"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
            <KeyRound className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
            <span>{t('settings.externalMcp.title')}</span>
          </h3>
          <p className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-relaxed">
            {t('settings.externalMcp.desc')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void reload()}
          disabled={loading}
          className="p-1.5 rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          title={t('settings.externalMcp.refresh')}
          aria-label={t('settings.externalMcp.refresh')}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 space-y-1">
        <div className="text-[11px] font-medium text-[var(--text-secondary)]">
          {t('settings.externalMcp.endpointLabel')}
        </div>
        <code
          className="block text-[11.5px] text-[var(--text-primary)] break-all select-all"
          data-testid="external-mcp-endpoint"
        >
          {endpoint}
        </code>
        <div className="text-[11px] text-[var(--text-muted)] leading-relaxed">
          {t('settings.externalMcp.endpointHint')}
        </div>
      </div>

      {loadError && (
        <div
          role="alert"
          className="px-2.5 py-1.5 rounded-[var(--radius-md)] bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 text-[11px] flex items-center gap-1.5"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span className="break-all">{loadError}</span>
        </div>
      )}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          void handleCreate();
        }}
        autoComplete="off"
        className="flex flex-col sm:flex-row gap-1.5 sm:items-center"
      >
        <input
          type="text"
          value={label}
          maxLength={40}
          onChange={(event) => setLabel(event.target.value)}
          placeholder={t('settings.externalMcp.labelPlaceholder')}
          aria-label={t('settings.externalMcp.labelAria')}
          className="min-w-0 flex-1 px-2.5 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-brand)]"
          data-testid="external-mcp-label-input"
        />
        <button
          type="submit"
          disabled={creating}
          className="px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-brand)] hover:opacity-90 text-[var(--accent-brand-fg)] text-xs font-medium flex items-center justify-center gap-1.5 shadow-[var(--shadow-xs)] transition-opacity whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          data-testid="external-mcp-create"
        >
          {creating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
          <span>{creating ? t('settings.externalMcp.creating') : t('settings.externalMcp.create')}</span>
        </button>
      </form>

      {createError && (
        <div role="alert" className="text-[11px] text-rose-600 dark:text-rose-400 flex items-center gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{createError}</span>
        </div>
      )}

      {created && (
        <div
          className="rounded-[var(--radius-md)] border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/70 dark:bg-emerald-950/30 px-3 py-2 space-y-1.5"
          data-testid="external-mcp-created"
        >
          <div className="text-[11.5px] font-medium text-emerald-800 dark:text-emerald-200">
            {t('settings.externalMcp.createdTitle')}
          </div>
          <div className="flex items-center gap-1.5">
            <code
              className="min-w-0 flex-1 text-[11.5px] text-[var(--text-primary)] break-all select-all"
              data-testid="external-mcp-created-token"
            >
              {created.token}
            </code>
            <button
              type="button"
              onClick={() => void handleCopy()}
              className={`${btnClass} inline-flex items-center gap-1 shrink-0`}
              data-testid="external-mcp-copy-token"
            >
              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? t('settings.externalMcp.copied') : t('settings.externalMcp.copy')}</span>
            </button>
          </div>
          <div className="text-[11px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.externalMcp.createdHint')}
          </div>
        </div>
      )}

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t('settings.externalMcp.tokensTitle')}
          </span>
          <span className="text-[11px] text-[var(--text-muted)]">{t('settings.externalMcp.tokensCount', { count: tokens.length })}</span>
        </div>
        {revokeError && (
          <div role="alert" className="text-[11px] text-rose-600 dark:text-rose-400 flex items-center gap-1.5">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span>{revokeError}</span>
          </div>
        )}
        {loading && tokens.length === 0 ? (
          <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)] py-1">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>{t('settings.externalMcp.loading')}</span>
          </div>
        ) : tokens.length === 0 ? (
          <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.externalMcp.noTokens')}
          </p>
        ) : (
          <ul className="space-y-1.5">
            {tokens.map((token) => (
              <li
                key={token.id}
                className="flex items-center gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs"
                data-testid={`external-mcp-token-${token.id}`}
              >
                <span className="min-w-0 flex-1 truncate font-medium text-[var(--text-primary)]">{token.label}</span>
                <span className="text-[10.5px] text-[var(--text-muted)] whitespace-nowrap tabular-nums">
                  {formatShortDateTime(new Date(token.createdAt), false, locale)}
                </span>
                <button
                  type="button"
                  disabled={revokingId === token.id}
                  onClick={() => void handleRevoke(token.id)}
                  className={`${btnClass} inline-flex items-center gap-1 shrink-0`}
                  data-testid={`external-mcp-revoke-${token.id}`}
                >
                  {revokingId === token.id ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="w-3.5 h-3.5" />
                  )}
                  <span>{t('settings.externalMcp.revoke')}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
        <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-2.5 space-y-1 min-w-0">
          <div className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t('settings.externalMcp.claudeTitle')}
          </div>
          <div className="text-[10.5px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.externalMcp.claudeHint')}
          </div>
          <pre className="text-[10.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-all select-all font-mono" data-testid="external-mcp-claude-example">
            {claudeExample}
          </pre>
        </div>
        <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-2.5 space-y-1 min-w-0">
          <div className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t('settings.externalMcp.codexTitle')}
          </div>
          <div className="text-[10.5px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.externalMcp.codexHint')}
          </div>
          <pre className="text-[10.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-all select-all font-mono" data-testid="external-mcp-codex-example">
            {codexExample}
          </pre>
        </div>
      </div>
    </section>
  );
}
