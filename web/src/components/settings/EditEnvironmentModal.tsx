import React, { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  Folder,
  Key,
  Loader2,
  Server,
  Terminal,
  User,
  X,
} from 'lucide-react';
import { upsertEnvironment } from '../../lib/api';
import type { RemoteEnvironment, RemoteEnvironmentInput } from '../../types';

interface EditEnvironmentModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environment?: RemoteEnvironment | null;
  onSaved: () => void | Promise<void>;
}

const ID_REGEX = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const EditEnvironmentModal: React.FC<EditEnvironmentModalProps> = ({
  open,
  onOpenChange,
  environment,
  onSaved,
}) => {
  const isCreate = !environment;

  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState(22);
  const [user, setUser] = useState('');
  const [identityFile, setIdentityFile] = useState('');
  const [cwd, setCwd] = useState('');

  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) {
      setError(null);
      return;
    }

    if (environment) {
      setId(environment.id);
      setName(environment.name || '');
      setDescription(environment.description || '');
      setHost(environment.host || '');
      setPort(environment.port || 22);
      setUser(environment.user || '');
      setIdentityFile('');
      setCwd(environment.cwd || '');
    } else {
      setId('');
      setName('');
      setDescription('');
      setHost('');
      setPort(22);
      setUser('root');
      setIdentityFile('');
      setCwd('/root');
    }
    setError(null);
  }, [open, environment]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;

    const trimmedId = id.trim();
    const trimmedName = name.trim();
    const trimmedHost = host.trim();
    const trimmedUser = user.trim();
    const trimmedCwd = cwd.trim();
    const trimmedIdentityFile = identityFile.trim();

    if (!trimmedId) {
      setError('机器标识 (ID) 不能为空');
      return;
    }

    if (!ID_REGEX.test(trimmedId)) {
      setError('机器标识格式不合法：仅支持小写字母、数字和连字符，且以字母或数字开头，长度 1-63 位');
      return;
    }

    if (!trimmedName) {
      setError('显示名称不能为空');
      return;
    }

    if (!trimmedHost) {
      setError('主机地址不能为空');
      return;
    }

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError('端口必须是 1 到 65535 之间的整数');
      return;
    }

    if (!trimmedUser) {
      setError('用户名不能为空');
      return;
    }

    if (!trimmedCwd) {
      setError('默认工作目录不能为空');
      return;
    }

    // 绝对路径校验（POSIX 或 Windows 盘符路径）
    const isPosixAbsolute = trimmedCwd.startsWith('/');
    const isWinAbsolute = /^[a-zA-Z]:[/\\]/.test(trimmedCwd);
    if (!isPosixAbsolute && !isWinAbsolute) {
      setError('默认工作目录 (CWD) 必须是绝对路径（如 /home/ubuntu 或 /opt/app）');
      return;
    }

    const payload: RemoteEnvironmentInput = {
      name: trimmedName,
      description: description.trim(),
      host: trimmedHost,
      port,
      user: trimmedUser,
      cwd: trimmedCwd,
    };

    if (trimmedIdentityFile) {
      payload.identityFile = trimmedIdentityFile;
    } else if (isCreate) {
      // 新建时留空不配置
    } else if (environment?.hasIdentityFile) {
      // 编辑时留空代表保持原私钥不变（服务端会合并 existing.identityFile）
    }

    setSaving(true);
    setError(null);

    try {
      await upsertEnvironment(trimmedId, payload);
      await onSaved();
      onOpenChange(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg || '保存远程机器配置失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in duration-150" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[92vw] sm:w-[540px] max-h-[88vh] bg-white rounded-2xl shadow-2xl z-50 flex flex-col border border-zinc-200/90 outline-none animate-in zoom-in-95 duration-150 overscroll-contain p-4 sm:p-5">
          {/* Header */}
          <div className="flex items-start justify-between pb-3 border-b border-zinc-100 shrink-0">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-zinc-100 flex items-center justify-center text-zinc-700 shrink-0">
                <Server className="w-4 h-4" />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-zinc-900 tracking-tight leading-none">
                  {isCreate ? '添加远程机器' : '编辑远程机器'}
                </Dialog.Title>
                <Dialog.Description className="text-[11px] text-zinc-400 mt-1">
                  {isCreate
                    ? '配置通过 SSH 连接的全局远程服务器节点'
                    : `正在修改远程机器 [${environment?.id}] 的配置`}
                </Dialog.Description>
              </div>
            </div>

            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-full p-1.5 text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors"
                aria-label="关闭"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {/* Form Content */}
          <form onSubmit={handleSubmit} className="flex-1 flex flex-col min-h-0 overflow-hidden">
            <div className="flex-1 overflow-y-auto min-h-0 space-y-3.5 py-3 pr-1 text-xs">
              {/* Error notice */}
              {error && (
                <div className="flex items-start gap-2 p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs animate-in fade-in duration-150">
                  <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                  <div className="flex-1 leading-snug">{error}</div>
                </div>
              )}

              {/* 机器标识 & 显示名称 */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-zinc-700 mb-1">
                    机器标识 (ID) <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={id}
                    onChange={(e) => setId(e.target.value.toLowerCase())}
                    disabled={!isCreate}
                    placeholder="如 dev-vps 或 build-node"
                    className={`w-full h-8 px-2.5 rounded-lg border text-xs font-mono transition-all ${
                      isCreate
                        ? 'border-zinc-200 bg-white text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-zinc-200'
                        : 'border-zinc-200/80 bg-zinc-50 text-zinc-500 cursor-not-allowed select-none'
                    }`}
                  />
                  <span className="text-[10px] text-zinc-400 mt-0.5 block">
                    {isCreate ? '创建后不可修改，仅限小写字母/数字/连字符' : '唯一机器 ID，不可更改'}
                  </span>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-zinc-700 mb-1">
                    显示名称 (Name) <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="如 开发测试机 / 生产构建节点"
                    className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-zinc-200 transition-all"
                  />
                  <span className="text-[10px] text-zinc-400 mt-0.5 block">界面的友好展示名</span>
                </div>
              </div>

              {/* 用途描述 (给模型看的提示) */}
              <div>
                <label className="block text-[11px] font-medium text-zinc-700 mb-1">
                  用途描述 (Description)
                </label>
                <textarea
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="如 用于部署 Node.js 后端与运行 Docker 容器（注入系统提示，引导模型选择合适机器）"
                  className="w-full p-2 rounded-lg border border-zinc-200 bg-white text-xs text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-zinc-200 transition-all resize-none leading-relaxed"
                />
              </div>

              {/* 主机地址与端口 */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-[11px] font-medium text-zinc-700 mb-1">
                    主机地址 (Host) <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder="如 192.168.1.100 或 dev.example.com"
                    className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs font-mono text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-zinc-200 transition-all"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-zinc-700 mb-1">
                    端口 (Port) <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={port}
                    onChange={(e) => setPort(Number(e.target.value))}
                    placeholder="22"
                    className="w-full h-8 px-2.5 rounded-lg border border-zinc-200 bg-white text-xs font-mono text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-zinc-200 transition-all"
                  />
                </div>
              </div>

              {/* 用户名与工作目录 */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-zinc-700 mb-1">
                    用户名 (User) <span className="text-red-500">*</span>
                  </label>
                  <div className="relative">
                    <User className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={user}
                      onChange={(e) => setUser(e.target.value)}
                      placeholder="如 ubuntu 或 root"
                      className="w-full h-8 pl-8 pr-2.5 rounded-lg border border-zinc-200 bg-white text-xs font-mono text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-zinc-200 transition-all"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-zinc-700 mb-1">
                    默认工作目录 (CWD) <span className="text-red-500">*</span>
                  </label>
                  <div className="relative">
                    <Folder className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={cwd}
                      onChange={(e) => setCwd(e.target.value)}
                      placeholder="如 /home/ubuntu 或 /opt/app"
                      className="w-full h-8 pl-8 pr-2.5 rounded-lg border border-zinc-200 bg-white text-xs font-mono text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-zinc-200 transition-all"
                    />
                  </div>
                </div>
              </div>

              {/* 本地私钥路径 (Identity File) */}
              <div>
                <label className="block text-[11px] font-medium text-zinc-700 mb-1">
                  本地私钥路径 (Identity File)
                </label>
                <div className="relative">
                  <Key className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={identityFile}
                    onChange={(e) => setIdentityFile(e.target.value)}
                    placeholder={
                      !isCreate && environment?.hasIdentityFile
                        ? '已配置私钥（留空保持不变，填写新路径覆盖）'
                        : '可选，支持 ~/.ssh/id_rsa 或绝对路径'
                    }
                    className="w-full h-8 pl-8 pr-2.5 rounded-lg border border-zinc-200 bg-white text-xs font-mono text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-zinc-200 transition-all"
                  />
                </div>
                <span className="text-[10px] text-zinc-400 mt-1 block">
                  服务端主机上的私钥文件路径，若省略则尝试通过 SSH 默认凭据或 ssh-agent 认证
                </span>
              </div>
            </div>

            {/* Footer */}
            <div className="pt-3 border-t border-zinc-100 flex items-center justify-end gap-2 shrink-0">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="px-3 py-1.5 rounded-lg text-xs font-medium text-zinc-600 hover:bg-zinc-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-50 transition-colors shadow-2xs whitespace-nowrap shrink-0 cursor-pointer"
              >
                {saving && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
                <span>{isCreate ? '添加机器' : '保存设置'}</span>
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
