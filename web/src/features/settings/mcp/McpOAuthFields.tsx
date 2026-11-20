import React, { useState } from 'react';
import { Eye, EyeOff, KeyRound } from 'lucide-react';
import { secretInputMaskStyle, secretInputType } from '../../../lib/secretInput';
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

const CLIENT_SECRET_VAR_TYPING_RE = /^\$(?:\{(?:[A-Za-z_][A-Za-z0-9_]*)?\}?)?$/;

/**
 * Client Secret 输入框。不用 `type="password"`——那是密码管理器眼里唯一的「登录密码字段」信号；
 * 改成 text + `-webkit-text-security` 打码，再叠上各家忽略属性，不支持打码的浏览器由 helper 退回 password。
 */
const ClientSecretField: React.FC<{
  value: string;
  onChange: (value: string) => void;
  hasSavedClientSecret?: boolean;
  dirty?: boolean;
}> = ({ value, onChange, hasSavedClientSecret, dirty }) => {
  const [show, setShow] = useState(false);
  // `${VAR}` 引用本身不是机密（真值在隔离凭据库里），保持明文更好认；其余值一律打码。
  const varRef = Boolean(value) && CLIENT_SECRET_VAR_TYPING_RE.test(value.trim());
  const hidden = !show && !varRef;
  return (
    <div className="relative flex items-center">
      <input
        name="mcp-oauth-client-secret"
        type={secretInputType(hidden)}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        data-1p-ignore="true"
        data-lpignore="true"
        data-bwignore="true"
        style={secretInputMaskStyle(hidden)}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={
          hasSavedClientSecret
            ? dirty
              ? '将删除已保存的 Secret（留空提交即清除）'
              : '已保存（留空则保持不变）'
            : '${OAUTH_CLIENT_SECRET}'
        }
        className="w-full h-8 pl-2.5 pr-8 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-lg focus:outline-none focus:border-[var(--border-strong)]"
      />
      <button
        type="button"
        onClick={() => setShow((prev) => !prev)}
        aria-pressed={show}
        aria-label={show ? '隐藏 Client Secret' : '显示 Client Secret'}
        className="absolute right-1.5 p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
      >
        {show ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
      </button>
    </div>
  );
};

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
  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] p-3 space-y-2.5">
    <label className="flex items-center justify-between gap-2 cursor-pointer select-none">
      <div className="flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
        <KeyRound className="w-3.5 h-3.5 text-[var(--text-muted)]" />
        <span>OAuth 2.0 认证（自动刷新令牌）</span>
      </div>
      <input
        type="checkbox"
        checked={oauthEnabled}
        onChange={(e) => onOAuthEnabledChange(e.target.checked)}
        className="rounded border-[var(--border-subtle)]"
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
              className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-lg focus:outline-none focus:border-[var(--border-strong)]"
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
            className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-lg focus:outline-none focus:border-[var(--border-strong)]"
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
              className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-lg focus:outline-none focus:border-[var(--border-strong)]"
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
              className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-lg focus:outline-none focus:border-[var(--border-strong)]"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div className="space-y-1">
            <label className="block text-[11px] text-[var(--text-secondary)]">客户端注册策略</label>
            <select
              value={oauthClientRegistration}
              onChange={(e) => onOAuthClientRegistrationChange(e.target.value as McpOAuthClientRegistration)}
              className="w-full h-8 px-2 text-xs border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] rounded-lg focus:outline-none focus:border-[var(--border-strong)]"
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
              className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-lg focus:outline-none focus:border-[var(--border-strong)]"
            />
          </div>
        </div>
      </div>
    )}
  </div>
);
