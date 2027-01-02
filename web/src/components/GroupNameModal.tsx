import React, { useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X, FolderPlus, Pencil } from 'lucide-react';
import { DIALOG_EXIT_MS, usePresence } from '../lib/usePresence';
import { useSheetSwipeDismiss } from '../lib/useSheetSwipeDismiss';
import { type MessageKey, useI18n } from '../lib/i18n';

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

function getGroupCopy(mode: GroupNameModalMode, t: (k: MessageKey) => string) {
  return mode === 'create'
    ? {
        title: t('dialogs.groupName.createTitle'),
        label: t('dialogs.groupName.createLabel'),
        placeholder: t('dialogs.groupName.placeholder'),
        submit: t('dialogs.groupName.createBtn'),
        submitting: t('dialogs.groupName.creatingBtn'),
      }
    : {
        title: t('dialogs.groupName.renameTitle'),
        label: t('dialogs.groupName.renameLabel'),
        placeholder: t('dialogs.groupName.placeholder'),
        submit: t('common.save'),
        submitting: t('common.saving'),
      };
}

interface GroupNameFormProps {
  copy: ReturnType<typeof getGroupCopy>;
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
  const { t } = useI18n();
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
    <form onSubmit={handleSubmit} className="px-5 py-4 space-y-4 text-xs">
      <div>
        <label className="block font-semibold text-[var(--text-primary)] mb-1.5">{copy.label}</label>
        <input
          ref={inputRef}
          type="text"
          required
          maxLength={MAX_NAME_LENGTH}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={copy.placeholder}
          className="w-full px-3 py-2 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] focus:border-[var(--border-strong)] focus:ring-2 focus:ring-[var(--border-subtle)] outline-none text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors"
        />
      </div>

      {error && (
        <div role="alert" className="px-3 py-2 rounded-[var(--radius-md)] border border-rose-500/20 bg-rose-500/10 text-rose-600 dark:text-rose-400">
          {error}
        </div>
      )}

      <div className="pt-2 flex justify-end gap-2 pb-safe">
        <Dialog.Close asChild>
          <button
            type="button"
            disabled={loading}
            className="h-8 px-3 rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] text-xs font-medium disabled:opacity-50 transition-colors cursor-pointer"
          >
            {t('common.cancel')}
          </button>
        </Dialog.Close>
        <button
          type="submit"
          disabled={loading || !trimmed}
          className="h-8 px-3.5 rounded-[var(--radius-md)] bg-[var(--accent-brand-fill,var(--accent-brand))] text-[var(--accent-brand-fg)] hover:opacity-90 text-xs font-semibold transition-opacity disabled:opacity-45 cursor-pointer"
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
  const { t } = useI18n();
  const copy = getGroupCopy(mode, t);
  const inputRef = useRef<HTMLInputElement>(null);
  const { present, visible } = usePresence(open, DIALOG_EXIT_MS);
  const swipe = useSheetSwipeDismiss({
    enabled: visible,
    onDismiss: () => onOpenChange(false),
  });

  if (!present) return null;

  return (
    <Dialog.Root open={visible} onOpenChange={onOpenChange}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          ref={swipe.overlayRef}
          forceMount
          className="fixed inset-0 bg-black/40 backdrop-blur-[2px] z-50 data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
        />
        <Dialog.Content
          ref={swipe.sheetRef}
          forceMount
          data-mobile-sheet="true"
          onTouchStart={swipe.handleTouchStart}
          onTouchEnd={swipe.handleTouchEnd}
          onTouchCancel={swipe.handleTouchCancel}
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[94vw] sm:w-[90vw] max-w-[380px] bg-[var(--bg-elevated)] text-[var(--text-primary)] rounded-[var(--radius-xl)] shadow-[var(--shadow-lg)] z-50 border border-[var(--border-subtle)] outline-none overflow-hidden data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out data-[state=closed]:pointer-events-none max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:right-0 max-sm:translate-x-0 max-sm:translate-y-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-t-[var(--radius-xl)] max-sm:rounded-b-none max-sm:border-b-0 max-sm:data-[state=open]:animate-sheet-bottom max-sm:data-[state=closed]:animate-sheet-bottom-out"
          onOpenAutoFocus={(event) => {
            // 打开即聚焦并全选，便于直接覆盖输入
            event.preventDefault();
            inputRef.current?.focus();
            inputRef.current?.select();
          }}
        >
          <div
            data-sheet-handle=""
            aria-hidden="true"
            className="sm:hidden flex justify-center pt-2 pb-1 flex-shrink-0 touch-none"
          >
            <span className="h-1 w-9 rounded-full bg-[var(--border-strong)]" />
          </div>
          <div data-sheet-handle="" className="flex items-center justify-between px-5 py-4 max-sm:pt-2 border-b border-[var(--border-subtle)]">
            <Dialog.Title className="text-[15px] font-semibold text-[var(--text-primary)] flex items-center gap-2 tracking-[-0.01em]">
              {mode === 'rename' ? (
                <Pencil className="w-4 h-4 text-[var(--accent-brand)]" />
              ) : (
                <FolderPlus className="w-4 h-4 text-[var(--accent-brand)]" />
              )}
              <span>{copy.title}</span>
            </Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label={t('common.close')}
                className="p-1.5 rounded-[var(--radius-sm)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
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
