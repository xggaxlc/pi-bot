import React from 'react';
import { KeyRound } from 'lucide-react';
import { SecretInput } from '../../../components/SecretInput';
import type { McpOAuthClientRegistration } from '../../../types';

export interface McpOAuthFieldsProps {
  oauthEnabled: boolean;
  onOAuthEnabledChange: (enabled: boolean) => void;
  oauthClientId: string;
  onOAuthClientIdChange: (value: string) => void;
  oauthClientSecret: string;
  onOAuthClientSecretChange: (value: string) => void;
  hasSavedClientSecret?: boolean;
  /** 用户动过该输入框（包括清空）。清空 + dirty 表示保存后会删除已保存的 secret（P4）。 */
  clientSecretDirty?: boolean;
  oauthScope: string;
  onOAuthScopeChange: (value: string) => void;
  oauthCallbackUrl: string;
  onOAuthCallbackUrlChange: (value: string) => void;
  oauthCallbackPort: string;
  onOAuthCallbackPortChange: (value: string) => void;
  oauthClientRegistration: McpOAuthClientRegistration;
  onOAuthClientRegistrationChange: (value: McpOAuthClientRegistration) => void;
  oauthAuthServerMetadataUrl: string;
  onOAuthAuthServerMetadataUrlChange: (value: string) => void;
}

/**
 * Client Secret 输入框。凭据框统一走 `SecretInput`：不是 `type="password"`（那是密码管理器眼里唯一的
 * 「登录密码字段」信号），`${VAR}` 引用保持明文（真值在隔离凭据库里）。
 */
const ClientSecretField: React.FC<{
  value: string;
  onChange: (value: string) => void;
  hasSavedClientSecret?: boolean;
  dirty?: boolean;
}> = ({ value, onChange, hasSavedClientSecret, dirty }) => (
  <SecretInput
    name="mcp-oauth-client-secret"
    value={value}
    onChange={onChange}
    revealVarRefs
    toggleLabel=" Client Secret"
    placeholder={
      hasSavedClientSecret
        ? dirty
          ? '将删除已保存的 Secret（留空提交即清除）'
          : '已保存（留空则保持不变）'
        : '${OAUTH_CLIENT_SECRET}'
    }
    toggleClassName="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
    className="w-full h-8 pl-2.5 pr-8 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)]"
  />
);

export const McpOAuthFields: React.FC<McpOAuthFieldsProps> = ({
  oauthEnabled,
  onOAuthEnabledChange,
  oauthClientId,
  onOAuthClientIdChange,
  oauthClientSecret,
  onOAuthClientSecretChange,
  hasSavedClientSecret,
  clientSecretDirty,
  oauthScope,
  onOAuthScopeChange,
  oauthCallbackUrl,
  onOAuthCallbackUrlChange,
  oauthCallbackPort,
  onOAuthCallbackPortChange,
  oauthClientRegistration,
  onOAuthClientRegistrationChange,
  oauthAuthServerMetadataUrl,
  onOAuthAuthServerMetadataUrlChange,
}) => (
  <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3 space-y-2.5">
    <label className="flex items-center justify-between gap-2 cursor-pointer select-none">
      <div className="flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
        <KeyRound className="w-3.5 h-3.5 text-[var(--text-muted)]" />
        <span>OAuth 2.0 认证（自动刷新令牌）</span>
      </div>
      <input
        type="checkbox"
        checked={oauthEnabled}
        onChange={(e) => onOAuthEnabledChange(e.target.checked)}
        className="rounded border-[var(--border-subtle)] accent-[var(--accent-brand)]"
      />
    </label>

    {oauthEnabled && (
      <div className="space-y-2.5 pt-1 border-t border-[var(--border-subtle)]">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div className="space-y-1">
            <label className="block text-[11px] text-[var(--text-secondary)]">Client ID（可选）</label>
            <input
              name="mcp-oauth-client-id"
              type="text"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={oauthClientId}
              onChange={(e) => onOAuthClientIdChange(e.target.value)}
              placeholder="留空则尝试动态客户端注册"
              className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)]"
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] text-[var(--text-secondary)]">Client Secret（推荐用变量）</label>
            <ClientSecretField
              value={oauthClientSecret}
              onChange={onOAuthClientSecretChange}
              hasSavedClientSecret={hasSavedClientSecret}
              dirty={clientSecretDirty}
            />
          </div>
        </div>

        <div className="space-y-1">
          <label className="block text-[11px] text-[var(--text-secondary)]">Scope（空格分隔，可选）</label>
          <input
            type="text"
            value={oauthScope}
            onChange={(e) => onOAuthScopeChange(e.target.value)}
            placeholder="例如: https://www.googleapis.com/auth/colaboratory"
            className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)]"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <div className="space-y-1 sm:col-span-2">
            <label className="block text-[11px] text-[var(--text-secondary)]">回调 URL（可选）</label>
            <input
              type="text"
              value={oauthCallbackUrl}
              onChange={(e) => onOAuthCallbackUrlChange(e.target.value)}
              placeholder="http://127.0.0.1/callback 或 https://.../api/mcp/oauth/callback"
              className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)]"
            />
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] text-[var(--text-secondary)]">回调端口（可选）</label>
            <input
              type="number"
              min={1}
              max={65535}
              value={oauthCallbackPort}
              onChange={(e) => onOAuthCallbackPortChange(e.target.value)}
              placeholder="自动"
              className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)]"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div className="space-y-1">
            <label className="block text-[11px] text-[var(--text-secondary)]">客户端注册策略</label>
            <select
              value={oauthClientRegistration}
              onChange={(e) => onOAuthClientRegistrationChange(e.target.value as McpOAuthClientRegistration)}
              className="w-full h-8 px-2 text-xs border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)]"
            >
              <option value="auto">auto（自动）</option>
              <option value="dcr">dcr（动态客户端注册）</option>
              <option value="cimd">cimd（Metadata Document）</option>
            </select>
          </div>
          <div className="space-y-1">
            <label className="block text-[11px] text-[var(--text-secondary)]">授权元数据 URL（可选）</label>
            <input
              type="text"
              value={oauthAuthServerMetadataUrl}
              onChange={(e) => onOAuthAuthServerMetadataUrlChange(e.target.value)}
              placeholder="https://accounts.google.com/.well-known/openid-configuration"
              className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-[var(--radius-md)] focus:outline-none focus:border-[var(--border-strong)]"
            />
          </div>
        </div>
      </div>
    )}
  </div>
);
