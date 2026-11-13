import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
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
import type { McpServerInput, McpServerStatus } from '../../types';

interface EditMcpModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  server?: McpServerStatus | null;
  onSaved: (serverId?: string) => void | Promise<void>;
}

const ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

export function parseEnvString(str: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = str.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const k = trimmed.slice(0, eqIdx).trim();
      const v = trimmed.slice(eqIdx + 1).trim();
      if (k) result[k] = v;
    }
  }
  return result;
}

export function stringifyEnv(env?: Record<string, string>): string {
  if (!env) return '';
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

export function parseHeadersString(str: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = str.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx > 0) {
      const k = trimmed.slice(0, colonIdx).trim();
      const v = trimmed.slice(colonIdx + 1).trim();
      if (k) result[k] = v;
    }
  }
  return result;
}

export function stringifyHeaders(headers?: Record<string, string>): string {
  if (!headers) return '';
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

export const EditMcpModal: React.FC<EditMcpModalProps> = ({
  open,
  onOpenChange,
  server,
  onSaved,
}) => {
  const isCreate = !server;

  const [mode, setMode] = useState<'form' | 'json'>('form');

  // Form Fields
  const [name, setName] = useState('');
  const [type, setType] = useState<'stdio' | 'sse'>('stdio');
  const [command, setCommand] = useState('');
  const [argsStr, setArgsStr] = useState('');
  const [envStr, setEnvStr] = useState('');
  const [url, setUrl] = useState('');
  const [headersStr, setHeadersStr] = useState('');

  // JSON Quick Paste Field
  const [rawJson, setRawJson] = useState('');
  const [jsonError, setJsonError] = useState<string | null>(null);

  // Submit State
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Sync state when opened or changed
  useEffect(() => {
    if (open) {
      setError(null);
      setJsonError(null);
      if (server) {
        setName(server.name);
        setType(server.type);
        setCommand(server.command || '');
        setArgsStr((server.args || []).join(' '));
        setEnvStr(stringifyEnv(server.env));
        setUrl(server.url || '');
        setHeadersStr(stringifyHeaders(server.headers));

        const initialJsonObj: Record<string, unknown> = {};
        if (server.type === 'stdio') {
          initialJsonObj[server.name] = {
            command: server.command,
            args: server.args,
            ...(server.env && Object.keys(server.env).length > 0 ? { env: server.env } : {}),
          };
        } else {
          initialJsonObj[server.name] = {
            url: server.url,
            ...(server.headers && Object.keys(server.headers).length > 0 ? { headers: server.headers } : {}),
          };
        }
        setRawJson(JSON.stringify(initialJsonObj, null, 2));
      } else {
        setName('');
        setType('stdio');
        setCommand('');
        setArgsStr('');
        setEnvStr('');
        setUrl('');
        setHeadersStr('');
        setRawJson('');
      }
      setMode('form');
    }
  }, [open, server]);

  const handleJsonChange = (val: string) => {
    setRawJson(val);
    setJsonError(null);
    if (!val.trim()) return;

    try {
      const parsed = JSON.parse(val);
      if (!parsed || typeof parsed !== 'object') {
        setJsonError('请输入有效的 JSON 对象');
        return;
      }

      let targetKey = '';
      let targetConfig: any = parsed;

      // Case 1: Wrapped in "mcpServers": { "name": { ... } }
      if (parsed.mcpServers && typeof parsed.mcpServers === 'object') {
        const keys = Object.keys(parsed.mcpServers);
        if (keys.length > 0) {
          targetKey = keys[0];
          targetConfig = parsed.mcpServers[targetKey];
        }
      }
      // Case 2: Wrapped in { "name": { "command": ... } }
      else if (!parsed.command && !parsed.url && Object.keys(parsed).length === 1) {
        const keys = Object.keys(parsed);
        targetKey = keys[0];
        targetConfig = parsed[targetKey];
      }

      if (targetConfig && typeof targetConfig === 'object') {
        if (targetKey && isCreate) {
          setName(targetKey);
        }
        if (typeof targetConfig.command === 'string') {
          setType('stdio');
          setCommand(targetConfig.command);
          if (Array.isArray(targetConfig.args)) {
            setArgsStr(targetConfig.args.map(String).join(' '));
          }
          if (targetConfig.env && typeof targetConfig.env === 'object') {
            setEnvStr(stringifyEnv(targetConfig.env));
          }
        } else if (typeof targetConfig.url === 'string') {
          setType('sse');
          setUrl(targetConfig.url);
          if (targetConfig.headers && typeof targetConfig.headers === 'object') {
            setHeadersStr(stringifyHeaders(targetConfig.headers));
          }
        }
      }
    } catch {
      // Invalid JSON typing in progress, don't scream immediately
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = name.trim();
    if (!id) {
      setError('服务名称 / ID 不能为空');
      return;
    }
    if (!ID_REGEX.test(id)) {
      setError('服务 ID 只允许英文字母、数字、下划线与连字符（最多 64 位）');
      return;
    }

    const payload: McpServerInput = {};

    if (type === 'stdio') {
      const cmd = command.trim();
      if (!cmd) {
        setError('命令 (command) 不能为空');
        return;
      }
      payload.command = cmd;

      // Parse args: support space-separated or shell-like arguments
      if (argsStr.trim()) {
        const matchArgs = argsStr.match(/(?:[^\s"]+|"[^"]*")+/g);
        payload.args = matchArgs
          ? matchArgs.map((a) => a.replace(/^"(.*)"$/, '$1'))
          : argsStr.split(/\s+/).filter(Boolean);
      } else {
        payload.args = [];
      }

      if (envStr.trim()) {
        payload.env = parseEnvString(envStr);
      }
    } else {
      const sseUrl = url.trim();
      if (!sseUrl) {
        setError('URL 地址不能为空');
        return;
      }
      if (!/^https?:\/\//i.test(sseUrl)) {
        setError('URL 地址必须以 http:// 或 https:// 开头');
        return;
      }
      payload.url = sseUrl;

      if (headersStr.trim()) {
        payload.headers = parseHeadersString(headersStr);
      }
    }

    setSubmitting(true);
    setError(null);

    try {
      await upsertMcpServer(id, payload);
      await onSaved(id);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存 MCP 服务失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/45 backdrop-blur-xs z-50 animate-in fade-in-0 duration-150" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[calc(100vw-2rem)] sm:w-full max-w-lg bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-2xl shadow-[var(--shadow-lg)] border border-[var(--border-subtle)] z-50 flex flex-col max-h-[85vh] sm:max-h-[90vh] overflow-hidden outline-none animate-in fade-in-0 zoom-in-95 duration-150">
          {/* Header */}
          <div className="p-4 sm:p-5 border-b border-[var(--border-subtle)] flex items-center justify-between shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] flex items-center justify-center shrink-0 shadow-[var(--shadow-xs)]">
                <Wrench className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <Dialog.Title className="text-sm font-semibold text-[var(--text-primary)] tracking-tight truncate leading-tight">
                  {isCreate ? '添加 MCP 服务' : `编辑 MCP 服务 · ${server.name}`}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-[var(--text-muted)] mt-0.5 truncate leading-none">
                  挂载外部 MCP Server 并自动暴露原生工具
                </Dialog.Description>
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-full p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {/* Mode Switcher */}
          <div className="px-4 sm:px-5 pt-3 pb-0 shrink-0">
            <div className="flex gap-1 p-0.5 bg-[var(--bg-surface-2)] border border-[var(--border-subtle)] rounded-lg text-xs font-medium">
              <button
                type="button"
                onClick={() => setMode('form')}
                className={`flex-1 py-1.5 rounded-md flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  mode === 'form' ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <FileCode className="w-3.5 h-3.5" />
                <span>表单配置</span>
              </button>
              <button
                type="button"
                onClick={() => setMode('json')}
                className={`flex-1 py-1.5 rounded-md flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  mode === 'json' ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Code2 className="w-3.5 h-3.5" />
                <span>JSON 快捷粘贴</span>
              </button>
            </div>
          </div>

          {/* Body */}
          <form id="mcp-form" onSubmit={handleSubmit} className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-5 space-y-4 text-xs">
            {error && (
              <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-xl flex items-start gap-2 text-red-700 dark:text-red-300">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-500 dark:text-red-400" />
                <div className="flex-1 text-[11px] leading-relaxed break-all">{error}</div>
              </div>
            )}

            {mode === 'json' ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[var(--text-muted)]">
                  <span className="font-medium text-[var(--text-secondary)]">配置 JSON 正文</span>
                  <span className="text-[11px] text-[var(--text-muted)]">支持 Claude Desktop / Cursor 格式</span>
                </div>
                <textarea
                  value={rawJson}
                  onChange={(e) => handleJsonChange(e.target.value)}
                  placeholder={`例如:\n{\n  "sqlite": {\n    "command": "uvx",\n    "args": ["mcp-server-sqlite", "--db-path", "test.db"]\n  }\n}`}
                  rows={10}
                  className="w-full px-3 py-2.5 font-mono text-xs border border-[var(--border-subtle)] rounded-xl bg-[var(--bg-surface-2)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:bg-[var(--bg-surface)] focus:outline-none focus:border-[var(--border-strong)] transition-colors leading-relaxed resize-y"
                />
                {jsonError && <p className="text-[11px] text-red-600 dark:text-red-400">{jsonError}</p>}
                <p className="text-[11px] text-[var(--text-muted)] leading-normal">
                  提示：在此处粘贴标准 MCP 服务配置对象后，系统将自动识别命令、参数或端点并同步填入表单。
                </p>
              </div>
            ) : (
              <>
                {/* Server ID */}
                <div className="space-y-1">
                  <label className="block font-medium text-[var(--text-secondary)]">
                    服务标识 (ID / 名称) <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    disabled={!isCreate}
                    placeholder="例如: filesystem, sqlite, github"
                    className="w-full h-8 px-2.5 text-xs border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-lg focus:outline-none focus:border-[var(--border-strong)] disabled:bg-[var(--bg-surface-2)] disabled:text-[var(--text-muted)] transition-colors"
                  />
                  <p className="text-[11px] text-[var(--text-muted)]">
                    工具名称将加上此前缀，如 <code className="text-[var(--text-primary)] bg-[var(--bg-surface-2)] px-1 py-0.5 rounded">mcp_{name || 'name'}_tool</code>
                  </p>
                </div>

                {/* Protocol Type */}
                <div className="space-y-1">
                  <label className="block font-medium text-[var(--text-secondary)]">通信协议</label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setType('stdio')}
                      className={`p-2.5 rounded-xl border text-left flex items-start gap-2.5 transition-colors cursor-pointer ${
                        type === 'stdio'
                          ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <Terminal className="w-4 h-4 mt-0.5 shrink-0 text-[var(--text-secondary)]" />
                      <div>
                        <div className="font-medium text-xs">Stdio (本地子进程)</div>
                        <div className="text-[11px] text-[var(--text-muted)] mt-0.5">运行 npx、uvx、python 命令行</div>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setType('sse')}
                      className={`p-2.5 rounded-xl border text-left flex items-start gap-2.5 transition-colors cursor-pointer ${
                        type === 'sse'
                          ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <Globe className="w-4 h-4 mt-0.5 shrink-0 text-[var(--text-secondary)]" />
                      <div>
                        <div className="font-medium text-xs">SSE (远程 HTTP 端点)</div>
                        <div className="text-[11px] text-[var(--text-muted)] mt-0.5">连接远端服务器 MCP 端点</div>
                      </div>
                    </button>
                  </div>
                </div>

                {type === 'stdio' ? (
                  <>
                    {/* Command */}
                    <div className="space-y-1">
                      <label className="block font-medium text-[var(--text-secondary)]">
                        执行命令 (Command) <span className="text-red-500">*</span>
                      </label>
                      <input
                        type="text"
                        value={command}
                        onChange={(e) => setCommand(e.target.value)}
                        placeholder="例如: npx, uvx, node, python"
                        className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-lg focus:outline-none focus:border-[var(--border-strong)] transition-colors"
                      />
                    </div>

                    {/* Arguments */}
                    <div className="space-y-1">
                      <label className="block font-medium text-[var(--text-secondary)]">
                        参数列表 (Arguments)
                      </label>
                      <input
                        type="text"
                        value={argsStr}
                        onChange={(e) => setArgsStr(e.target.value)}
                        placeholder='例如: -y @modelcontextprotocol/server-filesystem "/path/to/dir"'
                        className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-lg focus:outline-none focus:border-[var(--border-strong)] transition-colors"
                      />
                      <p className="text-[11px] text-[var(--text-muted)]">空格分隔；带空格路径请用双引号包裹</p>
                    </div>

                    {/* Environment Variables */}
                    <div className="space-y-1">
                      <label className="block font-medium text-[var(--text-secondary)]">
                        环境变量 (Environment Variables)
                      </label>
                      <textarea
                        value={envStr}
                        onChange={(e) => setEnvStr(e.target.value)}
                        placeholder="KEY=VALUE（每行一个）&#10;DEBUG=1&#10;API_TOKEN=xxx"
                        rows={3}
                        className="w-full px-2.5 py-2 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-lg focus:outline-none focus:border-[var(--border-strong)] transition-colors resize-y leading-tight"
                      />
                    </div>
                  </>
                ) : (
                  <>
                    {/* URL */}
                    <div className="space-y-1">
                      <label className="block font-medium text-[var(--text-secondary)]">
                        端点 URL (Endpoint) <span className="text-red-500">*</span>
                      </label>
                      <input
                        type="text"
                        value={url}
                        onChange={(e) => setUrl(e.target.value)}
                        placeholder="例如: https://mcp.example.com/sse"
                        className="w-full h-8 px-2.5 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-lg focus:outline-none focus:border-[var(--border-strong)] transition-colors"
                      />
                    </div>

                    {/* Headers */}
                    <div className="space-y-1">
                      <label className="block font-medium text-[var(--text-secondary)]">
                        请求头 (HTTP Headers)
                      </label>
                      <textarea
                        value={headersStr}
                        onChange={(e) => setHeadersStr(e.target.value)}
                        placeholder="Header: Value（每行一个）&#10;Authorization: Bearer my-secret-token"
                        rows={3}
                        className="w-full px-2.5 py-2 text-xs font-mono border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] rounded-lg focus:outline-none focus:border-[var(--border-strong)] transition-colors resize-y leading-tight"
                      />
                    </div>
                  </>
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
              className="px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              取消
            </button>
            <button
              type="submit"
              form="mcp-form"
              disabled={submitting}
              className="px-4 py-1.5 text-xs font-medium bg-[var(--accent-brand)] text-[var(--accent-brand-fg)] hover:opacity-90 disabled:opacity-50 rounded-lg shadow-[var(--shadow-xs)] flex items-center gap-1.5 transition-opacity whitespace-nowrap shrink-0 cursor-pointer"
            >
              {submitting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>正在连接挂载…</span>
                </>
              ) : (
                <>
                  <Check className="w-3.5 h-3.5" />
                  <span>{isCreate ? '添加并连接' : '保存更新'}</span>
                </>
              )}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
