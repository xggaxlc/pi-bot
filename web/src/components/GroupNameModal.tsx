import React, { useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X, FolderPlus, Pencil } from 'lucide-react';

/** `create` 与 `rename` 共用同一套表单 UI，只换标题、初始值和文案。 */
export type GroupNameModalMode = 'create' | 'rename';

interface GroupNameModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode?: GroupNameModalMode;
  /** 初始名称，重命名时传入当前分组名。 */
  initialName?: string;
  /** 抛错时弹窗保持打开并展示错误信息。 */
  onSubmit: (name: string) => Promise<void>;
}

/** 与 store.createGroup / renameGroup 的上限保持一致。 */
const MAX_NAME_LENGTH = 40;

const COPY = {
  create: {
    title: '新建文件夹 / 分组',
    label: '文件夹名称',
    placeholder: '例如：服务器运维、日常助理、测试环境…',
    submit: '创建',
    submitting: '创建中…',
  },
  rename: {
    title: '重命名文件夹 / 分组',
    label: '新的文件夹名称',
    placeholder: '例如：服务器运维、日常助理、测试环境…',
    submit: '保存',
    submitting: '保存中…',
  },
} as const;

interface GroupNameFormProps {
  copy: (typeof COPY)[GroupNameModalMode];
  initialName: string;
  inputRef: React.RefObject<HTMLInputElement>;
  onOpenChange: (open: boolean) => void;
  onSubmit: (name: string) => Promise<void>;
}

/**
 * 表单按「每次打开重新挂载」设计（Radix 关闭时会卸载 content），
 * 因此 name 直接从 initialName 初始化，不需要 open 变化时同步状态的 effect。
 */
const GroupNameForm: React.FC<GroupNameFormProps> = ({
  copy,
  initialName,
  inputRef,
  onOpenChange,
  onSubmit,
}) => {
  const [name, setName] = useState(initialName);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmed = name.trim();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmed || loading) return;

    setLoading(true);
    setError(null);
    try {
      await onSubmit(trimmed);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="mt-4 space-y-4 text-xs">
      <div>
        <label className="block font-semibold text-zinc-700 mb-1.5">{copy.label}</label>
        <input
          ref={inputRef}
          type="text"
          required
          maxLength={MAX_NAME_LENGTH}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={copy.placeholder}
          className="w-full px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50 focus:bg-white focus:border-zinc-400 outline-none text-zinc-800"
        />
      </div>

      {error && (
        <div className="px-3 py-2 rounded-xl border border-rose-100 bg-rose-50 text-rose-700">
          {error}
        </div>
      )}

      <div className="pt-2 flex justify-end gap-2">
        <Dialog.Close asChild>
          <button
            type="button"
            disabled={loading}
            className="px-3.5 py-1.5 rounded-xl border border-zinc-200 text-zinc-600 hover:bg-zinc-50 font-medium disabled:opacity-50"
          >
            取消
          </button>
        </Dialog.Close>
        <button
          type="submit"
          disabled={loading || !trimmed}
          className="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold transition-colors disabled:opacity-50"
        >
          {loading ? copy.submitting : copy.submit}
        </button>
      </div>
    </form>
  );
};

export const GroupNameModal: React.FC<GroupNameModalProps> = ({
  open,
  onOpenChange,
  mode = 'create',
  initialName = '',
  onSubmit,
}) => {
  const copy = COPY[mode];
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 backdrop-blur-xs z-50 animate-in fade-in" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] sm:w-[90vw] max-w-[360px] bg-white rounded-2xl shadow-xl z-50 p-4 sm:p-5 border border-zinc-200 outline-none"
          onOpenAutoFocus={(event) => {
            // 打开即聚焦并全选，便于直接覆盖输入
            event.preventDefault();
            inputRef.current?.focus();
            inputRef.current?.select();
          }}
        >
          <div className="flex items-center justify-between pb-3 border-b border-zinc-100">
            <Dialog.Title className="text-sm font-bold text-zinc-900 flex items-center gap-2">
              {mode === 'rename' ? (
                <Pencil className="w-4 h-4 text-emerald-600" />
              ) : (
                <FolderPlus className="w-4 h-4 text-emerald-600" />
              )}
              <span>{copy.title}</span>
            </Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                className="p-1 rounded-full text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          <GroupNameForm
            key={`${mode}:${initialName}`}
            copy={copy}
            initialName={initialName}
            inputRef={inputRef}
            onOpenChange={onOpenChange}
            onSubmit={onSubmit}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
