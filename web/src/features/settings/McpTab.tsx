import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Boxes,
  Check,
  ChevronDown,
  ChevronRight,
  Globe,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react';
import { deleteMcpServer, listMcpServers, testMcpServer } from '../../lib/api';
import type { McpServerStatus } from '../../types';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { EditMcpModal } from './EditMcpModal';

export const McpTab: React.FC = () => {
  const [servers, setServers] = useState<McpServerStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Edit/Add modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<McpServerStatus | null>(null);

  // Delete confirm dialog
  const [confirmDeleteState, setConfirmDeleteState] = useState<{
    open: boolean;
    server: McpServerStatus | null;
    loading: boolean;
  }>({
    open: false,
    server: null,
    loading: false,
  });

  // Re-testing state
  const [testingName, setTestingName] = useState<string | null>(null);
  const [testResultMsg, setTestResultMsg] = useState<Record<string, { ok: boolean; msg: string } | undefined>>({});

  // Expanded tool list state for cards
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  const loadList = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const data = await listMcpServers();
      setServers(Array.isArray(data) ? data : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '获取 MCP 服务列表失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadList();
  }, [loadList]);

  const handleTest = async (server: McpServerStatus) => {
    setTestingName(server.name);
    setTestResultMsg((prev) => ({ ...prev, [server.name]: undefined }));
    try {
      const res = await testMcpServer(server.name);
      if (res.ok) {
        const toolCount = res.status?.tools?.length ?? 0;
        setTestResultMsg((prev) => ({
          ...prev,
          [server.name]: { ok: true, msg: `连接正常，已同步 ${toolCount} 个工具` },
        }));
        await loadList(true);
      } else {
        setTestResultMsg((prev) => ({
          ...prev,
          [server.name]: { ok: false, msg: res.error || '连接失败' },
        }));
      }
    } catch (err) {
      setTestResultMsg((prev) => ({
        ...prev,
        [server.name]: {
          ok: false,
          msg: err instanceof Error ? err.message : '连接请求发生异常',
        },
      }));
    } finally {
      setTestingName(null);
    }
  };

  const handleDeleteConfirm = async () => {
    const s = confirmDeleteState.server;
    if (!s) return;
    setConfirmDeleteState((prev) => ({ ...prev, loading: true }));
    setError(null);
    try {
      await deleteMcpServer(s.name);
      setConfirmDeleteState({ open: false, server: null, loading: false });
      await loadList(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败');
      setConfirmDeleteState((prev) => ({ ...prev, loading: false }));
    }
  };

  const toggleToolsExpand = (name: string) => {
    setExpandedTools((prev) => ({ ...prev, [name]: !prev[name] }));
  };

  return (
    <div className="space-y-4">
      {/* Top Description & Action Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-zinc-100">
        <div>
          <h2 className="text-sm font-semibold text-zinc-900 tracking-tight flex items-center gap-1.5">
            <Boxes className="w-4 h-4 text-zinc-700" />
            <span>模型上下文协议 (MCP) 服务</span>
          </h2>
          <p className="text-[11.5px] text-zinc-500 mt-0.5 leading-relaxed">
            挂载外部任意 MCP Server（本地 Stdio 或远程 SSE 端点），自动将其暴露的工具注册为 Bot 原生能力。
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => loadList(true)}
            disabled={refreshing || loading}
            className="p-1.5 rounded-lg border border-zinc-200 text-zinc-600 hover:bg-zinc-100 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            title="刷新服务列表"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => {
              setEditingServer(null);
              setModalOpen(true);
            }}
            className="px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-white text-xs font-medium flex items-center gap-1.5 shadow-xs transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>添加 MCP 服务</span>
          </button>
        </div>
      </div>

      {/* Error alert */}
      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-xl flex items-center justify-between gap-2 text-red-700 text-xs">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-500 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => loadList(true)}
            className="underline hover:no-underline font-medium text-xs shrink-0"
          >
            重试
          </button>
        </div>
      )}

      {/* Loading state */}
      {loading ? (
        <div className="py-12 flex flex-col items-center justify-center gap-2 text-zinc-400">
          <Loader2 className="w-5 h-5 animate-spin" />
          <span className="text-xs">加载 MCP 服务中…</span>
        </div>
      ) : servers.length === 0 ? (
        /* Empty State */
        <div className="py-12 px-4 border border-dashed border-zinc-200 rounded-2xl flex flex-col items-center justify-center text-center bg-zinc-50/50">
          <div className="w-10 h-10 rounded-2xl bg-zinc-100 flex items-center justify-center text-zinc-400 mb-3">
            <Boxes className="w-5 h-5" />
          </div>
          <h3 className="text-xs font-medium text-zinc-800">暂未配置 MCP 服务</h3>
          <p className="text-[11px] text-zinc-400 max-w-sm mt-1 mb-4 leading-relaxed">
            点击上方按钮添加你的第一个 MCP 服务，或直接在对话中让 Bot 帮你修改 <code className="bg-zinc-200/60 px-1 py-0.5 rounded text-zinc-700">~/.pi-bot/mcp.json</code> 代配。
          </p>
          <button
            type="button"
            onClick={() => {
              setEditingServer(null);
              setModalOpen(true);
            }}
            className="px-3.5 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 transition-colors shadow-xs"
          >
            立即添加
          </button>
        </div>
      ) : (
        /* Server Cards List */
        <div className="space-y-3">
          {servers.map((s) => {
            const isStdio = s.type === 'stdio';
            const tools = s.tools || [];
            const isToolsExpanded = Boolean(expandedTools[s.name]);
            const testMsg = testResultMsg[s.name];
            const isTesting = testingName === s.name;

            return (
              <div
                key={s.name}
                className="border border-zinc-200 rounded-2xl p-4 bg-white shadow-2xs hover:border-zinc-300 transition-all space-y-3"
              >
                {/* Card Header */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="w-7 h-7 rounded-lg bg-zinc-100 text-zinc-700 flex items-center justify-center shrink-0">
                      {isStdio ? <Terminal className="w-3.5 h-3.5" /> : <Globe className="w-3.5 h-3.5" />}
                    </div>
                    <div className="min-w-0 flex items-center gap-2">
                      <span className="font-semibold text-xs text-zinc-900 truncate">
                        {s.name}
                      </span>
                      <span className="px-1.5 py-0.5 rounded-md bg-zinc-100 text-[10px] font-mono text-zinc-600 border border-zinc-200/60 shrink-0">
                        {isStdio ? 'stdio 命令行' : 'sse 远程端点'}
                      </span>
                    </div>
                  </div>

                  {/* Status Indicator */}
                  <div className="flex items-center gap-2 shrink-0">
                    {s.connected ? (
                      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/60 whitespace-nowrap shrink-0">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                        <span>已连接 ({tools.length} 个工具)</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium bg-rose-50 text-rose-700 border border-rose-200/60 whitespace-nowrap shrink-0">
                        <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                        <span>未连接</span>
                      </span>
                    )}
                  </div>
                </div>

                {/* Command or URL snippet */}
                <div className="px-3 py-2 rounded-xl bg-zinc-50 border border-zinc-100 font-mono text-[11px] text-zinc-700 break-all select-all flex items-center gap-2">
                  <span className="text-zinc-400 select-none">$</span>
                  <span className="truncate">
                    {isStdio
                      ? `${s.command || ''} ${(s.args || []).join(' ')}`.trim()
                      : s.url || ''}
                  </span>
                </div>

                {/* Error Banner if any */}
                {s.error && !s.connected && (
                  <div className="p-2.5 bg-rose-50/60 border border-rose-100 rounded-xl flex items-start gap-2 text-rose-700 text-[11px]">
                    <AlertTriangle className="w-3.5 h-3.5 text-rose-500 shrink-0 mt-0.5" />
                    <span className="break-all">{s.error}</span>
                  </div>
                )}

                {/* Dynamic Test Result Message */}
                {testMsg && (
                  <div
                    className={`p-2.5 rounded-xl border flex items-start gap-2 text-[11px] ${
                      testMsg.ok
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                        : 'bg-rose-50 border-rose-200 text-rose-800'
                    }`}
                  >
                    {testMsg.ok ? (
                      <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                    ) : (
                      <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0 mt-0.5" />
                    )}
                    <span className="break-all">{testMsg.msg}</span>
                  </div>
                )}

                {/* Tool Chips Section */}
                {tools.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    <button
                      type="button"
                      onClick={() => toggleToolsExpand(s.name)}
                      className="text-[11px] font-medium text-zinc-600 hover:text-zinc-900 flex items-center gap-1 transition-colors"
                    >
                      {isToolsExpanded ? (
                        <ChevronDown className="w-3.5 h-3.5 text-zinc-400" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 text-zinc-400" />
                      )}
                      <span>已注册的原生工具 ({tools.length})</span>
                    </button>

                    {isToolsExpanded && (
                      <div className="flex flex-wrap gap-1.5 p-2 bg-zinc-50 rounded-xl border border-zinc-100 text-[11px] max-h-56 overflow-y-auto overscroll-contain">
                        {tools.map((t) => (
                          <div
                            key={t.name}
                            className="group relative inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white border border-zinc-200/80 text-zinc-800 hover:border-zinc-400 transition-colors shadow-2xs"
                            title={t.description || t.name}
                          >
                            <Wrench className="w-3 h-3 text-zinc-400" />
                            <span className="font-mono text-[10.5px] font-medium text-zinc-700">
                              {t.name}
                            </span>
                            {t.description && (
                              <span className="text-zinc-400 text-[10px] max-w-[120px] truncate hidden sm:inline">
                                · {t.description}
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Actions Footer */}
                <div className="pt-2 border-t border-zinc-100 flex items-center justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleTest(s)}
                    disabled={isTesting}
                    className="px-2.5 py-1 text-[11px] font-medium text-zinc-700 hover:bg-zinc-100 rounded-lg flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    {isTesting ? (
                      <Loader2 className="w-3 h-3 animate-spin text-zinc-500" />
                    ) : (
                      <RefreshCw className="w-3 h-3 text-zinc-500" />
                    )}
                    <span>测试连接</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setEditingServer(s);
                      setModalOpen(true);
                    }}
                    className="px-2.5 py-1 text-[11px] font-medium text-zinc-700 hover:bg-zinc-100 rounded-lg flex items-center gap-1 transition-colors whitespace-nowrap shrink-0"
                  >
                    <Pencil className="w-3 h-3 text-zinc-500" />
                    <span>编辑</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setConfirmDeleteState({
                        open: true,
                        server: s,
                        loading: false,
                      });
                    }}
                    className="px-2.5 py-1 text-[11px] font-medium text-rose-600 hover:bg-rose-50 rounded-lg flex items-center gap-1 transition-colors whitespace-nowrap shrink-0"
                  >
                    <Trash2 className="w-3 h-3 text-rose-500" />
                    <span>删除</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Edit/Create Modal */}
      <EditMcpModal
        open={modalOpen}
        onOpenChange={setModalOpen}
        server={editingServer}
        onSaved={async () => {
          await loadList(true);
        }}
      />

      {/* Delete Confirmation Dialog */}
      <ConfirmDialog
        open={confirmDeleteState.open}
        onOpenChange={(open) => {
          if (!open) {
            setConfirmDeleteState({ open: false, server: null, loading: false });
          }
        }}
        title={`删除 MCP 服务「${confirmDeleteState.server?.name ?? ''}」`}
        description="确定要删除此 MCP 服务吗？相关的工具连接将断开并从所有 Bot 中解绑。"
        confirmText="确认删除"
        variant="danger"
        loading={confirmDeleteState.loading}
        onConfirm={handleDeleteConfirm}
      />
    </div>
  );
};
