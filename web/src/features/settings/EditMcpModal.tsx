import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Code2,
  FileCode,
  Globe,
  Loader2,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import { upsertMcpServer } from '../../lib/api';
import { resolveLocalizedText, useI18n, type LocalizedText } from '../../lib/i18n';
import { usePresence } from '../../lib/usePresence';
import type {
  McpOAuthClientRegistration,
  McpOAuthConfig,
  McpServerProtocol,
  McpServerStatus,
} from '../../types';
import { SegmentedControl } from '../../ui/SegmentedControl';
import {
  ID_REGEX,
  MCP_MASKED_SECRET,
  buildInitialMcpJson,
  buildMcpFormFieldsFromServer,
  buildMcpPayloadFromForm,
  hasPlaintextSecretWarning,
  parseEnvString,
  parseHeadersString,
  parseMcpJsonPaste,
  stringifyEnv,
  stringifyHeaders,
} from './mcp/mcpFormHelpers';
import { McpOAuthFields } from './mcp/McpOAuthFields';

export {
  hasPlaintextSecretWarning,
  parseEnvString,
  parseHeadersString,
  stringifyEnv,
  stringifyHeaders,
};

interface EditMcpModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  server?: McpServerStatus | null;
  onSaved: (serverId?: string) => void | Promise<void>;
}

export const EditMcpModal: React.FC<EditMcpModalProps> = ({
  open,
  onOpenChange,
  server,
  onSaved,
}) => {
  const { t } = useI18n();
  const isCreate = !server;

  const [mode, setMode] = useState<'form' | 'json'>('form');

  // Form Fields
  const initialFields = buildMcpFormFieldsFromServer(server);
  const [name, setName] = useState(server?.name ?? '');
  const [type, setType] = useState<'stdio' | 'sse'>(initialFields.type);
  const [command, setCommand] = useState(initialFields.command);
  const [argsStr, setArgsStr] = useState(initialFields.argsStr);
  const [envStr, setEnvStr] = useState(initialFields.envStr);
  const [cwd, setCwd] = useState(initialFields.cwd);
  const [url, setUrl] = useState(initialFields.url);
  const [headersStr, setHeadersStr] = useState(initialFields.headersStr);
  const [callTimeoutMs, setCallTimeoutMs] = useState(initialFields.callTimeoutMs ?? '');
  const [protocol, setProtocol] = useState<McpServerProtocol>(initialFields.protocol ?? 'auto');

  // OAuth Fields (HTTP / SSE)
  const initialHasMaskedSecret = server?.oauth?.clientSecret === MCP_MASKED_SECRET;
  const [oauthEnabled, setOauthEnabled] = useState(Boolean(server?.oauth));
  const [oauthClientId, setOauthClientId] = useState(server?.oauth?.clientId ?? '');
  const [oauthClientSecret, setOauthClientSecret] = useState(
    initialHasMaskedSecret ? '' : (server?.oauth?.clientSecret ?? ''),
  );
  const [hasSavedClientSecret, setHasSavedClientSecret] = useState(initialHasMaskedSecret);
  // P4: 用户动过 Client Secret 输入框（含清空）才算 dirty —— 未 dirty 提交哨兵由后端还原旧值，
  // dirty 且为空则提交空串，让后端删除已保存的 secret。
  const [oauthClientSecretDirty, setOauthClientSecretDirty] = useState(false);
  const [oauthScope, setOauthScope] = useState(server?.oauth?.scope ?? '');
  const [oauthCallbackUrl, setOauthCallbackUrl] = useState(server?.oauth?.callbackUrl ?? '');
  const [oauthCallbackPort, setOauthCallbackPort] = useState(
    server?.oauth?.callbackPort !== undefined ? String(server.oauth.callbackPort) : '',
  );
  const [oauthClientRegistration, setOauthClientRegistration] = useState<McpOAuthClientRegistration>(
    server?.oauth?.clientRegistration ?? 'auto',
  );
  const [oauthAuthServerMetadataUrl, setOauthAuthServerMetadataUrl] = useState(
    server?.oauth?.authServerMetadataUrl ?? '',
  );

  // JSON Quick Paste Field
  const [rawJson, setRawJson] = useState('');
  const [jsonError, setJsonError] = useState<LocalizedText | null>(null);

  // Submit State
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<LocalizedText | null>(null);

  const applyOAuthFields = (oauth?: McpOAuthConfig) => {
    if (!oauth) {
      setOauthEnabled(false);
      setOauthClientId('');
      setOauthClientSecret('');
      setHasSavedClientSecret(false);
      setOauthClientSecretDirty(false);
      setOauthScope('');
      setOauthCallbackUrl('');
      setOauthCallbackPort('');
      setOauthClientRegistration('auto');
      setOauthAuthServerMetadataUrl('');
      return;
    }
    const isMasked = oauth.clientSecret === MCP_MASKED_SECRET;
    setOauthEnabled(true);
    setOauthClientId(oauth.clientId || '');
    setOauthClientSecret(isMasked ? '' : (oauth.clientSecret || ''));
    setHasSavedClientSecret(isMasked);
    setOauthClientSecretDirty(false);
    setOauthScope(oauth.scope || '');
    setOauthCallbackUrl(oauth.callbackUrl || '');
    setOauthCallbackPort(oauth.callbackPort !== undefined ? String(oauth.callbackPort) : '');
    setOauthClientRegistration(oauth.clientRegistration || 'auto');
    setOauthAuthServerMetadataUrl(oauth.authServerMetadataUrl || '');
  };

  const handleOAuthClientSecretChange = (value: string) => {
    setOauthClientSecret(value);
    setOauthClientSecretDirty(true);
  };

  const buildPayloadFromForm = () =>
    buildMcpPayloadFromForm({
      type,
      command,
      argsStr,
      envStr,
      cwd,
      url,
      headersStr,
      callTimeoutMs,
      protocol,
      oauthEnabled,
      oauthClientId,
      oauthClientSecret,
      hasSavedClientSecret,
      oauthClientSecretDirty,
      oauthScope,
      oauthCallbackUrl,
      oauthCallbackPort,
      oauthClientRegistration,
      oauthAuthServerMetadataUrl,
    });

  // Sync state when opened or changed
  useEffect(() => {
    if (open) {
      setError(null);
      setJsonError(null);
      const next = buildMcpFormFieldsFromServer(server);
      setName(server?.name ?? '');
      setType(next.type);
      setCommand(next.command);
      setArgsStr(next.argsStr);
      setEnvStr(next.envStr);
      setCwd(next.cwd);
      setUrl(next.url);
      setHeadersStr(next.headersStr);
      setCallTimeoutMs(next.callTimeoutMs ?? '');
      setProtocol(next.protocol ?? 'auto');
      applyOAuthFields(server?.oauth);
      setRawJson(server ? buildInitialMcpJson(server) : '');
      setMode('form');
    }
  }, [open, server]);

  const handleSwitchMode = (nextMode: 'form' | 'json') => {
    if (nextMode === mode) return;
    if (nextMode === 'json') {
      const serverKey = name.trim() || 'my-mcp';
      const obj = buildPayloadFromForm();
      if (Object.keys(obj).length > 0 && (obj.command || obj.url)) {
        setRawJson(JSON.stringify({ [serverKey]: obj }, null, 2));
      }
      setJsonError(null);
    }
    setMode(nextMode);
  };

  const handleJsonChange = (val: string) => {
    setRawJson(val);
    setJsonError(null);
    if (!val.trim()) return;

    const result = parseMcpJsonPaste(val);
    if (!result.ok) {
      setJsonError(result.error);
      return;
    }
    if (result.targetKey && isCreate) {
      setName(result.targetKey);
    }
    setCallTimeoutMs(result.callTimeoutMs !== undefined ? String(result.callTimeoutMs) : '');
    setProtocol(result.protocol ?? 'auto');
    if (result.type === 'stdio') {
      setType('stdio');
      setCommand(result.command);
      setArgsStr(result.argsStr);
      setEnvStr(result.envStr);
      setCwd(result.cwd);
      applyOAuthFields(undefined);
    } else {
      setType('sse');
      setUrl(result.url);
      setHeadersStr(result.headersStr);
      applyOAuthFields(result.oauth);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === 'json' && jsonError) {
      setError(jsonError);
      return;
    }
    const id = name.trim();
    if (!id) {
      setError({ key: 'mcp.edit.errIdReq' });
      return;
    }
    if (!ID_REGEX.test(id)) {
      setError({ key: 'mcp.edit.errIdFmt' });
      return;
    }

    const payload = buildPayloadFromForm();

    if (callTimeoutMs.trim()) {
      const parsedTimeout = Number(callTimeoutMs.trim());
      if (!Number.isInteger(parsedTimeout) || parsedTimeout < 1000 || parsedTimeout > 600000) {
        setError({ key: 'mcp.edit.errTimeoutRange' });
        return;
      }
    }

    if (type === 'stdio') {
      if (!payload.command) {
        setError({ key: 'mcp.edit.errCmdReq' });
        return;
      }
    } else {
      if (!payload.url) {
        setError({ key: 'mcp.edit.errUrlReq' });
        return;
      }
      if (!/^https?:\/\//i.test(payload.url)) {
        setError({ key: 'mcp.edit.errUrlProto' });
        return;
      }
      if (oauthEnabled && oauthCallbackPort.trim()) {
        const parsedPort = Number(oauthCallbackPort.trim());
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
          setError({ key: 'mcp.edit.errCbPort' });
          return;
        }
      }
    }

    setSubmitting(true);
    setError(null);

    try {
      await upsertMcpServer(id, payload);
      await onSaved(id);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : { key: 'mcp.edit.saveFail' });
    } finally {
      setSubmitting(false);
    }
  };

  const { present, visible } = usePresence(open, 150);

  const showPlaintextWarning = hasPlaintextSecretWarning({
    type,
    envStr,
    headersStr,
    oauthEnabled,
    oauthClientSecret,
  });

  if (!present) return null;

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          forceMount
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[calc(100vw-2rem)] sm:w-full max-w-lg bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-[var(--shadow-lg)] border border-[var(--border-subtle)] z-50 flex flex-col max-h-[85vh] sm:max-h-[90vh] overflow-hidden outline-none data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none"
        >
          {/* Header */}
          <div className="p-4 sm:p-5 border-b border-[var(--border-subtle)] flex items-center justify-between shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-[var(--radius-md)] bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] flex items-center justify-center shrink-0 shadow-[var(--shadow-xs)]">
                <Wrench className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] tracking-tight truncate leading-tight">
                  {isCreate ? t('mcp.edit.titleCreate') : t('mcp.edit.titleEdit', { name: server.name })}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-[var(--text-muted)] mt-0.5 truncate leading-none">
                  {t('mcp.edit.subtitle')}
                </Dialog.Description>
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-full p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                aria-label={t('settings.closeAria')}
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {/* Mode Switcher */}
          <div className="px-4 sm:px-5 pt-3 pb-0 shrink-0">
            <div className="flex gap-1 p-0.5 bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] rounded-[var(--radius-sm)] text-xs font-medium">
              <button
                type="button"
                onClick={() => handleSwitchMode('form')}
                className={`flex-1 py-1.5 rounded-md flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  mode === 'form' ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <FileCode className="w-3.5 h-3.5" />
                <span>{t('mcp.edit.modeForm')}</span>
              </button>
              <button
                type="button"
                onClick={() => handleSwitchMode('json')}
                className={`flex-1 py-1.5 rounded-md flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  mode === 'json' ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Code2 className="w-3.5 h-3.5" />
                <span>{t('mcp.edit.modeJson')}</span>
              </button>
            </div>
          </div>

          {/* Body */}
          <form id="mcp-form" onSubmit={handleSubmit} autoComplete="off" className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-5 space-y-4 text-xs">
            {error && (
              <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-[var(--radius-md)] flex items-start gap-2 text-red-700 dark:text-red-300">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-500 dark:text-red-400" />
                <div className="flex-1 text-[11px] leading-relaxed break-all">{resolveLocalizedText(error, t)}</div>
              </div>
            )}

            {mode === 'json' ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[var(--text-muted)]">
                  <span className="font-medium text-[var(--text-secondary)]">{t('mcp.edit.jsonTitle')}</span>
                  <span className="text-[11px] text-[var(--text-muted)]">{t('mcp.edit.jsonHint')}</span>
                </div>
                <textarea
                  value={rawJson}
                  onChange={(e) => handleJsonChange(e.target.value)}
                  placeholder={t('mcp.edit.jsonPh')}
                  rows={10}
                  className="w-full px-3 py-2.5 font-mono text-xs border border-[var(--border-subtle)] rounded-[var(--radius-md)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:bg-[var(--bg-surface)] focus:outline-none focus:border-[var(--border-strong)] transition-colors leading-relaxed resize-y"
                />
                {jsonError && <p className="text-[11px] text-red-600 dark:text-red-400">{resolveLocalizedText(jsonError, t)}</p>}
                <p className="text-[11px] text-[var(--text-muted)] leading-normal">
                  {t('mcp.edit.jsonTip')}
                </p>
              </div>
            ) : (
              <>
                {/* Server ID */}
                <div className="space-y-1">
                  <label className="block font-medium text-[var(--text-secondary)]">
                    {t('mcp.edit.idLabel')} <span className="text-red-500">*</span>
                  </label>
                  <input
                    name="mcp-server-id"
                    type="text"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    disabled={!isCreate}
                    placeholder={t('mcp.edit.idPh')}
                    className="w-full h-8 px-2.5 text-xs border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)] disabled:bg-[var(--bg-surface-2)] disabled:text-[var(--text-muted)] transition-colors"
                  />
                  <p className="text-[11px] text-[var(--text-muted)]">
                    {t('mcp.edit.idPrefixHint')}<code className="text-[var(--text-primary)] bg-[var(--bg-surface-2)] px-1 py-0.5 rounded">mcp_{name || 'name'}_tool</code>
                  </p>
                </div>

                {/* Protocol Type */}
                <div className="space-y-1.5">
                  <label className="block font-medium text-[var(--text-secondary)]">{t('mcp.edit.protoLabel')}</label>
                  <SegmentedControl<'stdio' | 'sse'>
                    fullWidth
                    size="md"
                    value={type}
                    onChange={(next) => setType(next)}
                    options={[
                      {
                        value: 'stdio',
                        label: t('mcp.edit.stdioLabel'),
                        icon: <Terminal className="w-3.5 h-3.5" />,
                      },
                      {
                        value: 'sse',
                        label: t('mcp.edit.sseLabel'),
                        icon: <Globe className="w-3.5 h-3.5" />,
                      },
                    ]}
                  />
                  <p className="text-[11px] text-[var(--text-muted)]">
                    {type === 'stdio'
                      ? t('mcp.edit.stdioDesc')
                      : t('mcp.edit.sseDesc')}
                  </p>
                </div>

                {type === 'stdio' ? (
                  <>
                    {/* Command */}
                    <div className="space-y-1">
                      <label className="block font-medium text-[var(--text-secondary)]">
                        {t('mcp.edit.cmdLabel')} <span className="text-red-500">*</span>
                      </label>
                      <input
                        type="text"
                        value={command}
                        onChange={(e) => setCommand(e.target.value)}
                        placeholder={t('mcp.edit.cmdPh')}
                        className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)] transition-colors"
                      />
                    </div>

                    {/* Arguments */}
                    <div className="space-y-1">
                      <label className="block font-medium text-[var(--text-secondary)]">
                        {t('mcp.edit.argsLabel')}
                      </label>
                      <input
                        type="text"
                        value={argsStr}
                        onChange={(e) => setArgsStr(e.target.value)}
                        placeholder={t('mcp.edit.argsPh')}
                        className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)] transition-colors"
                      />
                      <p className="text-[11px] text-[var(--text-muted)]">{t('mcp.edit.argsHint')}</p>
                    </div>

                    {/* Working Directory */}
                    <div className="space-y-1">
                      <label className="block font-medium text-[var(--text-secondary)]">
                        {t('mcp.edit.cwdLabel')}
                      </label>
                      <input
                        type="text"
                        value={cwd}
                        onChange={(e) => setCwd(e.target.value)}
                        placeholder={t('mcp.edit.cwdPh')}
                        className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)] transition-colors"
                      />
                    </div>

                    {/* Environment Variables */}
                    <div className="space-y-1">
                      <label className="block font-medium text-[var(--text-secondary)]">
                        {t('mcp.edit.envLabel')}
                      </label>
                      <textarea
                        value={envStr}
                        onChange={(e) => setEnvStr(e.target.value)}
                        placeholder={t('mcp.edit.envPh')}
                        rows={3}
                        className="w-full px-2.5 py-2 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)] transition-colors resize-y leading-tight"
                      />
                      <p className="text-[11px] text-[var(--text-muted)]">
                        {t('mcp.edit.varRefHint1')}<code className="text-[var(--text-primary)] bg-[var(--bg-surface-2)] px-1 py-0.5 rounded">{t('mcp.edit.varRefHintVar')}</code>{t('mcp.edit.varRefHint2')}
                      </p>
                    </div>
                  </>
                ) : (
                  <>
                    {/* URL */}
                    <div className="space-y-1">
                      <label className="block font-medium text-[var(--text-secondary)]">
                        {t('mcp.edit.urlLabel')} <span className="text-red-500">*</span>
                      </label>
                      <input
                        type="text"
                        value={url}
                        onChange={(e) => setUrl(e.target.value)}
                        placeholder={t('mcp.edit.urlPh')}
                        className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)] transition-colors"
                      />
                    </div>

                    {/* Headers */}
                    <div className="space-y-1">
                      <label className="block font-medium text-[var(--text-secondary)]">
                        {t('mcp.edit.headersLabel')}
                      </label>
                      <textarea
                        value={headersStr}
                        onChange={(e) => setHeadersStr(e.target.value)}
                        placeholder={t('mcp.edit.headersPh')}
                        rows={3}
                        className="w-full px-2.5 py-2 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)] transition-colors resize-y leading-tight"
                      />
                      <p className="text-[11px] text-[var(--text-muted)]">
                        {t('mcp.edit.varRefHint1')}<code className="text-[var(--text-primary)] bg-[var(--bg-surface-2)] px-1 py-0.5 rounded">{t('mcp.edit.varRefHintVar')}</code>{t('mcp.edit.varRefHint2')}
                      </p>
                    </div>

                    <McpOAuthFields
                      oauthEnabled={oauthEnabled}
                      onOAuthEnabledChange={setOauthEnabled}
                      oauthClientId={oauthClientId}
                      onOAuthClientIdChange={setOauthClientId}
                      oauthClientSecret={oauthClientSecret}
                      onOAuthClientSecretChange={handleOAuthClientSecretChange}
                      hasSavedClientSecret={hasSavedClientSecret}
                      clientSecretDirty={oauthClientSecretDirty}
                      oauthScope={oauthScope}
                      onOAuthScopeChange={setOauthScope}
                      oauthCallbackUrl={oauthCallbackUrl}
                      onOAuthCallbackUrlChange={setOauthCallbackUrl}
                      oauthCallbackPort={oauthCallbackPort}
                      onOAuthCallbackPortChange={setOauthCallbackPort}
                      oauthClientRegistration={oauthClientRegistration}
                      onOAuthClientRegistrationChange={setOauthClientRegistration}
                      oauthAuthServerMetadataUrl={oauthAuthServerMetadataUrl}
                      onOAuthAuthServerMetadataUrlChange={setOauthAuthServerMetadataUrl}
                    />
                  </>
                )}

                {/* MCP Protocol */}
                <div className="space-y-1">
                  <label htmlFor="mcp-protocol" className="block font-medium text-[var(--text-secondary)]">
                    {t('mcp.edit.protocolLabel')}
                  </label>
                  <select
                    id="mcp-protocol"
                    name="mcp-protocol"
                    value={protocol}
                    onChange={(e) => setProtocol(e.target.value as McpServerProtocol)}
                    className="w-full h-8 px-2 text-xs border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)] transition-colors"
                  >
                    <option value="auto">{t('mcp.edit.protocolAuto')}</option>
                    <option value="2026-07-28">{t('mcp.edit.protocolStateless')}</option>
                  </select>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    {t('mcp.edit.protocolHint')}
                  </p>
                </div>

                {/* Call Timeout */}
                <div className="space-y-1">
                  <label className="block font-medium text-[var(--text-secondary)]">
                    {t('mcp.edit.timeoutLabel')}
                  </label>
                  <input
                    name="mcp-call-timeout-ms"
                    type="number"
                    min={1000}
                    max={600000}
                    step={1000}
                    value={callTimeoutMs}
                    onChange={(e) => setCallTimeoutMs(e.target.value)}
                    placeholder={t('mcp.edit.timeoutPh')}
                    className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)] transition-colors"
                  />
                  <p className="text-[11px] text-[var(--text-muted)]">
                    {t('mcp.edit.timeoutHint')}
                  </p>
                </div>

                {showPlaintextWarning && (
                  <div className="p-2.5 rounded-[var(--radius-md)] bg-amber-50/80 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 flex items-start gap-2 text-amber-800 dark:text-amber-200 text-[11px] leading-relaxed">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                    <span>
                      {t('mcp.edit.plaintextWarn1')}<code className="px-1 py-0.5 rounded bg-amber-100/80 dark:bg-amber-900/50">{t('mcp.edit.varRefHintVar')}</code>{t('mcp.edit.plaintextWarn2')}
                    </span>
                  </div>
                )}
              </>
            )}
          </form>

          {/* Footer */}
          <div className="p-3 sm:p-4 border-t border-[var(--border-subtle)] flex items-center justify-end gap-2 bg-[var(--bg-surface-2)] shrink-0">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              disabled={submitting}
              className="px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] rounded-[var(--radius-sm)] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              form="mcp-form"
              disabled={submitting}
              className="px-4 py-1.5 text-xs font-medium bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] hover:opacity-90 disabled:opacity-50 rounded-[var(--radius-sm)] shadow-[var(--shadow-xs)] flex items-center gap-1.5 transition-opacity whitespace-nowrap shrink-0 cursor-pointer"
            >
              {submitting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>{server?.enabled === false ? t('mcp.edit.saving') : t('mcp.edit.connecting')}</span>
                </>
              ) : (
                <>
                  <Check className="w-3.5 h-3.5" />
                  <span>{isCreate ? t('mcp.edit.addConnect') : t('mcp.edit.saveUpdate')}</span>
                </>
              )}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
