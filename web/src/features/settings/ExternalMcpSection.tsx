import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, Check, ChevronDown, Copy, Loader2, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { api } from '../../lib/api/client';
import { copyText } from '../../lib/clipboard';
import { formatShortDateTime, useI18n } from '../../lib/i18n';
import type { ExternalMcpOAuthClientView } from '../../types';

interface ClientsResponse {
  clients?: ExternalMcpOAuthClientView[];
}

const btnClass =
  'px-3 py-1.5 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default';

const endpointPlaceholder = 'https://<host>/mcp';

function initialEndpoint(): string {
  if (typeof window === 'undefined') return endpointPlaceholder;
  const origin = window.location?.origin;
  if (!origin || origin === 'null') return endpointPlaceholder;
  return `${origin}/mcp`;
}

/**
 * 设置 → MCP 服务里的「外部接入（MCP）」分区：展示 OAuth 2.1 接入地址、Claude Code / Codex 配置示例，
 * 以及已授权的外部 OAuth 客户端列表（支持查看授权时间并随时撤销）。
 */
export interface ExternalMcpSectionProps {
  /** 是否把 Claude Code / Codex 配置示例折叠在展开块中（默认展开以兼容独立设置页）。 */
  collapsibleExamples?: boolean;
}

export function ExternalMcpSection({ collapsibleExamples = false }: ExternalMcpSectionProps = {}): React.ReactElement {
  const { t, locale } = useI18n();
  const [clients, setClients] = useState<ExternalMcpOAuthClientView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [copiedEndpoint, setCopiedEndpoint] = useState(false);
  const [revokingId, setRevokingId] = useState('');
  const [revokeError, setRevokeError] = useState('');
  const [revokeConfirmId, setRevokeConfirmId] = useState('');
  const [endpoint] = useState(initialEndpoint);

  const reload = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await api<ClientsResponse>('/api/external-mcp/clients', { cache: 'no-store' });
      setClients(Array.isArray(data.clients) ? data.clients : []);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : t('settings.externalMcp.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleCopyEndpoint = useCallback(async () => {
    const ok = await copyText(endpoint);
    setCopiedEndpoint(ok);
  }, [endpoint]);

  const handleRevoke = useCallback(
    async (clientId: string) => {
      if (!clientId || revokingId) return;
      setRevokingId(clientId);
      setRevokeError('');
      try {
        await api('/api/external-mcp/clients/revoke', {
          method: 'POST',
          body: { clientId },
        });
        setRevokeConfirmId('');
        await reload();
      } catch (error) {
        setRevokeError(error instanceof Error ? error.message : t('settings.externalMcp.revokeFailed'));
      } finally {
        setRevokingId('');
      }
    },
    [reload, revokingId, t],
  );

  const claudeExample = [
    `claude mcp add --transport http pi-bot ${endpoint}`,
  ].join('\n');
  const codexExample = [
    '[mcp_servers.pi-bot]',
    `url = "${endpoint}"`,
  ].join('\n');

  return (
    <section
      className="rounded-[var(--radius-lg)] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 shadow-[var(--shadow-xs)] space-y-3"
      data-testid="external-mcp-section"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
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

      <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t('settings.externalMcp.endpointLabel')}
          </span>
          <button
            type="button"
            onClick={() => void handleCopyEndpoint()}
            className={`${btnClass} inline-flex items-center gap-1 shrink-0 py-1 px-2 text-[11px]`}
            data-testid="external-mcp-copy-endpoint"
          >
            {copiedEndpoint ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
            <span>{copiedEndpoint ? t('settings.externalMcp.copied') : t('settings.externalMcp.copy')}</span>
          </button>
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
        <div role="alert" className="text-[11px] text-rose-600 dark:text-rose-400 flex items-center gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      <div className="space-y-1.5" data-testid="external-mcp-clients">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t('settings.externalMcp.clientsTitle')}
          </span>
          <span className="text-[11px] text-[var(--text-muted)]">
            {t('settings.externalMcp.clientsCount', { count: clients.length })}
          </span>
        </div>
        {revokeError && (
          <div role="alert" className="text-[11px] text-rose-600 dark:text-rose-400 flex items-center gap-1.5">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span>{revokeError}</span>
          </div>
        )}
        {loading && clients.length === 0 ? (
          <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)] py-1">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>{t('settings.externalMcp.loading')}</span>
          </div>
        ) : clients.length === 0 ? (
          <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
            {t('settings.externalMcp.noClients')}
          </p>
        ) : (
          <ul className="space-y-1.5">
            {clients.map((client) => (
              <li
                key={client.clientId}
                className="flex flex-wrap sm:flex-nowrap items-center gap-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs"
                data-testid="external-mcp-client-row"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="truncate font-medium text-[var(--text-primary)]">{client.clientName}</span>
                    <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-mono uppercase bg-[var(--bg-surface-2)] text-[var(--text-muted)] border border-[var(--border-subtle)]">
                      {client.clientType === 'cimd'
                        ? t('settings.externalMcp.clientTypeCimd')
                        : t('settings.externalMcp.clientTypeDcr')}
                    </span>
                  </div>
                  <div className="text-[10.5px] text-[var(--text-muted)] truncate font-mono" title={client.clientId}>
                    {client.clientId}
                  </div>
                </div>
                <span className="text-[10.5px] text-[var(--text-muted)] whitespace-nowrap tabular-nums">
                  {formatShortDateTime(new Date(client.authorizedAt), false, locale)}
                </span>
                <button
                  type="button"
                  disabled={Boolean(revokingId)}
                  onClick={() => {
                    setRevokeError('');
                    setRevokeConfirmId(client.clientId);
                  }}
                  className={`${btnClass} inline-flex items-center gap-1 shrink-0`}
                  data-testid="external-mcp-revoke-client"
                >
                  {revokingId === client.clientId ? (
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
        {revokeConfirmId && clients.some((client) => client.clientId === revokeConfirmId) && (
          <div
            className="flex items-center gap-2 flex-wrap rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2.5 py-1.5"
            data-testid="external-mcp-revoke-confirm"
          >
            <span className="text-[11px] text-[var(--text-muted)] flex-1 min-w-0">
              {t('settings.externalMcp.revokeHint', {
                name: clients.find((client) => client.clientId === revokeConfirmId)?.clientName ?? revokeConfirmId,
              })}
            </span>
            <button
              type="button"
              disabled={Boolean(revokingId)}
              onClick={() => void handleRevoke(revokeConfirmId)}
              className={`${btnClass} inline-flex items-center gap-1`}
              data-testid="external-mcp-revoke-confirm-btn"
            >
              {revokingId === revokeConfirmId && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{t('settings.externalMcp.revokeConfirm')}</span>
            </button>
            <button
              type="button"
              disabled={Boolean(revokingId)}
              onClick={() => setRevokeConfirmId('')}
              className={btnClass}
            >
              {t('settings.externalMcp.cancel')}
            </button>
          </div>
        )}
      </div>

      {collapsibleExamples ? (
        <details
          className="group rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
          data-testid="external-mcp-examples-details"
        >
          <summary className="flex items-center justify-between gap-2 px-3 py-2 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
            <span>{t('settings.externalMcp.examplesSummary')}</span>
            <ChevronDown className="w-3.5 h-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 group-open:rotate-180" />
          </summary>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-2 px-2.5 pb-2.5">
            <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-2.5 space-y-1 min-w-0">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                {t('settings.externalMcp.claudeTitle')}
              </div>
              <div className="text-[10.5px] text-[var(--text-muted)] leading-relaxed">
                {t('settings.externalMcp.claudeHint')}
              </div>
              <pre
                className="text-[10.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-all select-all font-mono"
                data-testid="external-mcp-claude-example"
              >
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
              <pre
                className="text-[10.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-all select-all font-mono"
                data-testid="external-mcp-codex-example"
              >
                {codexExample}
              </pre>
            </div>
          </div>
        </details>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
          <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-2.5 space-y-1 min-w-0">
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">
              {t('settings.externalMcp.claudeTitle')}
            </div>
            <div className="text-[10.5px] text-[var(--text-muted)] leading-relaxed">
              {t('settings.externalMcp.claudeHint')}
            </div>
            <pre
              className="text-[10.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-all select-all font-mono"
              data-testid="external-mcp-claude-example"
            >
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
            <pre
              className="text-[10.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-all select-all font-mono"
              data-testid="external-mcp-codex-example"
            >
              {codexExample}
            </pre>
          </div>
        </div>
      )}
    </section>
  );
}
