import React, { useRef, useState } from 'react';
import type { AcpAgentStatus, SendMode, SkillEntry } from '../../types';
import {
  directoryDropError,
  getEmptyDropError,
  extractDroppedFiles,
  FILE_ACCEPT,
  hasFileDataTransfer,
  PASTE_FILE_CHARS,
  pasteFileName,
} from '../../lib/attachments';
import { decideRestore, decideSubmitClear } from '../../lib/composerSubmit';
import { writeDraft } from '../../lib/drafts';
import {
  matchExtensionSlashInput,
  renderCommandPrompt,
  type ResolvedExtensionCommand,
} from '../../lib/extensionCommands';
import { Plus, Upload } from 'lucide-react';
import { Hint } from '../../components/Tooltip';
import { usePresence } from '../../lib/usePresence';
import { ComposerActionButtons, NoModelGuideCard } from './composer/ComposerActionButtons';
import { decideEnterKeyAction, isTouchDevice } from './composer/inputPolicy';
import { useComposerPrefill, useComposerText, type ComposerHandle } from './composer/useComposerText';
import { useComposerSlash, type SlashActionContext } from './composer/useComposerSlash';
import { useI18n } from '../../lib/i18n';

export { decideEnterKeyAction, getComposerActionState, isTouchDevice } from './composer/inputPolicy';
export type { ComposerActionState, EnterKeyAction, EnterKeyDecisionParams } from './composer/inputPolicy';
export type { ComposerHandle } from './composer/useComposerText';

interface ComposerProps {
  /** 没有 activeBot 时：发送按钮不生效（输入框仍可打字，与旧实现一致）。 */
  disabled?: boolean;
  /** 发送中：按钮禁用。 */
  sending: boolean;
  /** 待发附件数量，只参与「有没有内容」「能不能发」的判断。 */
  pendingCount: number;
  /** 有附件还在准备（解码 / 压缩）：发送按钮换成置灰的「处理中…」。 */
  preparing?: boolean;
  placeholder?: string;
  /** 取文本 → 交给上层发送；返回的 Promise reject 表示没发出去，文本留在输入框里。 */
  onSend: (text: string, mode?: SendMode) => Promise<void> | void;
  /** 拖拽 / 粘贴 / 选择框挑到的文件，交给上层的 addFiles 处理。 */
  onFiles: (files: File[], directories?: string[]) => void;
  /** 拖拽动作未能得到可用文件时（例如空拖放或仅拖入文件夹）提示用户。 */
  onDropRejected?: (message: string) => void;
  /** 附件错误提示（上层状态，只读）。 */
  attachError?: string;
  /**
   * 提示旁的动作按钮（例如「重试解码」）。上层渲染好传进来 —— 本组件不碰附件状态。
   * 只在 `attachError` 非空时显示。
   */
  attachErrorAction?: React.ReactNode;
  /** 正在生成：决定是否显示停止生成按钮。 */
  running?: boolean;
  /** 停止生成回调。 */
  onAbort?: () => Promise<void> | void;
  /** 待发附件列表与模型选择器由 ChatArea 渲染后插进来：它们的状态不搬进本组件，输入时也就不会重渲染。 */
  attachments?: React.ReactNode;
  modelSelector?: React.ReactNode;
  /**
   * 当前数据目录里有没有可用模型（`/api/models` 为空）。`false` 时：不发请求，输入区上方给一张引导卡（G-14，
   * D152）。默认 `true`：没传就等于「不知道」，行为与以前一致，不拿一个未确认的前提砸掉正常发送。
   */
  modelsAvailable?: boolean;
  /** 引导卡上的按钮：打开设置的「模型厂商」页。未传则不渲染按钮，卡片仍是可读的。 */
  onOpenProviders?: () => void;
  /** 斜杠快捷命令回调（不传则对应命令不拦截普通发送）。 */
  onSlashNewTopic?: (ctx: SlashActionContext) => void;
  onSlashStopAll?: (ctx: SlashActionContext) => void;
  onSlashSchedule?: () => void;
  onSlashSettings?: () => void;
  /** 当前 Bot 可用的技能列表（用于 `/skill:<name>` 自动补全）。 */
  slashSkills?: readonly SkillEntry[];
  slashSkillsLoading?: boolean;
  /** 斜杠菜单打开时触发一次刷新，及时拾取会话中新保存的技能。 */
  onSlashMenuOpen?: () => void;
  /** 当前智能体启用扩展声明的斜杠命令。 */
  extensionCommands?: readonly ResolvedExtensionCommand[];
  onRunExtensionCommand?: (command: ResolvedExtensionCommand, args: string) => Promise<void> | void;
  /** 全局已启用的外部 ACP 智能体（用于 `/<agentId>` 补全）。 */
  acpAgents?: readonly AcpAgentStatus[];
  /** 外部（例如 CommandPalette）请求预填到输入框并聚焦的文本。 */
  prefillRequest?: { seq: number; text: string } | null;
  /**
   * 当前 Bot 的 id。草稿按它分开存（`pibot:draft:<botId>`），切换 Bot 不会把上一个 Bot 的草稿带过去。
   * 没有 activeBot 时为空：文字只留在内存里，发送按钮不可用，行为与旧实现一致。
   */
  draftKey?: string;
  inputRef?: React.RefObject<HTMLTextAreaElement>;
  composerHandleRef?: React.MutableRefObject<ComposerHandle | null>;
  queueEditMode?: { busy: boolean; busyAction?: boolean } | null;
}

/**
 * 输入区。**输入状态（text / 高度 / 拖拽态）只存在于这里**，所以一次按键只重渲染这一个组件，
 * 不会牵动 ChatArea 里几百条历史消息。发送逻辑（乐观更新、队列、附件上传）仍归 ChatArea。
 */
export const Composer: React.FC<ComposerProps> = ({
  disabled = false,
  sending,
  pendingCount,
  preparing = false,
  placeholder,
  onSend,
  onFiles,
  onDropRejected,
  attachError,
  attachErrorAction,
  running = false,
  onAbort,
  attachments,
  modelSelector,
  modelsAvailable = true,
  onOpenProviders,
  onSlashNewTopic,
  onSlashStopAll,
  onSlashSchedule,
  onSlashSettings,
  slashSkills = [],
  slashSkillsLoading = false,
  onSlashMenuOpen,
  extensionCommands = [],
  onRunExtensionCommand,
  acpAgents = [],
  prefillRequest = null,
  draftKey,
  inputRef,
  composerHandleRef,
  queueEditMode = null,
}) => {
  const { t } = useI18n();
  const [dragging, setDragging] = useState(false);
  const draggingOverlay = usePresence(dragging, 120);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const {
    text,
    setText,
    textRef,
    currentKeyRef,
    textareaRef,
    resetHeight,
    adjustHeight,
    handleChange,
    handleSelect,
    slashCursor,
    setSlashCursor,
    slashCursorRef,
    pendingSelectionRef,
    slashDismissed,
    setSlashDismissed,
    slashIndex,
    setSlashIndex,
  } = useComposerText({ draftKey, inputRef, composerHandleRef });
  const submitRef = useRef<(mode?: SendMode, overrideText?: string) => Promise<void> | void>(() => {});
  const {
    slashActionItems,
    executeSlashAction,
    slashOpen,
    slashListboxId,
    activeSlashIndex,
    handleMenuKeyDown,
    slashMenu,
  } = useComposerSlash({
    text,
    setText,
    textRef,
    slashCursor,
    setSlashCursor,
    slashCursorRef,
    pendingSelectionRef,
    draftKey,
    textareaRef,
    adjustHeight,
    resetHeight,
    slashDismissed,
    setSlashDismissed,
    slashIndex,
    setSlashIndex,
    onSlashNewTopic,
    onSlashStopAll,
    onSlashSchedule,
    onSlashSettings,
    extensionCommands,
    acpAgents,
    slashSkills,
    slashSkillsLoading,
    onSlashMenuOpen,
    running,
    submitRef,
  });

  const hasContent = text.trim().length > 0 || pendingCount > 0;

  const submit = async (mode?: SendMode, overrideText?: string) => {
    const trimmed = (overrideText ?? text).trim();
    if (pendingCount === 0) {
      const lower = trimmed.toLowerCase();
      const matchedAction = slashActionItems.find((item) => item.command === lower);
      if (matchedAction) {
        executeSlashAction(matchedAction, { standalone: true });
        return;
      }
    }
    const extMatch = matchExtensionSlashInput(trimmed, extensionCommands);

    // 纯后端动作型扩展命令（仅声明 actionId，无 promptTemplate）：不经过模型发送管线，直接调用扩展动作接口（保留待发附件不动）。
    if (extMatch && extMatch.command.actionId && !extMatch.command.promptTemplate) {
      if (sending || disabled || !onRunExtensionCommand) return;
      const submittedKey = draftKey;
      const submittedText = trimmed;
      const clearDecision = decideSubmitClear({
        currentKey: currentKeyRef.current,
        submittedKey,
        currentText: textRef.current,
      });
      if (clearDecision.shouldClearDraft) {
        writeDraft(submittedKey, '');
      }
      if (clearDecision.shouldClearInput) {
        setText('');
        textRef.current = '';
        slashCursorRef.current = 0;
        pendingSelectionRef.current = null;
        setSlashCursor(0);
        resetHeight();
      }
      try {
        await onRunExtensionCommand(extMatch.command, extMatch.args);
      } catch {
        const restoreDecision = decideRestore({
          currentKey: currentKeyRef.current,
          submittedKey,
          currentText: textRef.current,
          submittedText,
        });
        if (restoreDecision.shouldRestore && restoreDecision.textToRestore !== undefined) {
          setText(restoreDecision.textToRestore);
          textRef.current = restoreDecision.textToRestore;
          slashCursorRef.current = restoreDecision.textToRestore.length;
          pendingSelectionRef.current = null;
          setSlashCursor(restoreDecision.textToRestore.length);
          writeDraft(submittedKey, restoreDecision.textToRestore);
          adjustHeight();
        }
      }
      return;
    }

    // 没配模型时不发请求：后端会回 400，但先拦住能省一次往返和一条错误气泡（G-14）。
    if (modelsAvailable === false) return;
    if ((!trimmed && pendingCount === 0) || sending || disabled) return;
    const outboundText =
      extMatch && extMatch.command.promptTemplate
        ? renderCommandPrompt(extMatch.command.promptTemplate, extMatch.args)
        : trimmed;
    if (!outboundText && pendingCount === 0) return;
    // 记住这条消息属于哪个 Bot 与发送内容：发送期间用户可能已经切走或输入新文本。
    const submittedKey = draftKey;
    const submittedText = trimmed;

    // 乐观清空：按下发送后立即清空草稿与输入框，避免网络慢时文字一直残留让用户误以为没发出去。
    const clearDecision = decideSubmitClear({
      currentKey: currentKeyRef.current,
      submittedKey,
      currentText: textRef.current,
    });
    if (clearDecision.shouldClearDraft) {
      writeDraft(submittedKey, '');
    }
    if (clearDecision.shouldClearInput) {
      setText('');
      textRef.current = '';
      slashCursorRef.current = 0;
      pendingSelectionRef.current = null;
      setSlashCursor(0);
      resetHeight();
    }

    try {
      await onSend(outboundText, mode);
    } catch {
      // 上层已把附件恢复回来，这里保住文本：仅在仍在同一个 Bot 且用户未输入新文本时回填。
      const restoreDecision = decideRestore({
        currentKey: currentKeyRef.current,
        submittedKey,
        currentText: textRef.current,
        submittedText,
      });
      if (restoreDecision.shouldRestore && restoreDecision.textToRestore !== undefined) {
        setText(restoreDecision.textToRestore);
        textRef.current = restoreDecision.textToRestore;
        slashCursorRef.current = restoreDecision.textToRestore.length;
        pendingSelectionRef.current = null;
        setSlashCursor(restoreDecision.textToRestore.length);
        writeDraft(submittedKey, restoreDecision.textToRestore);
        adjustHeight();
      }
    }
  };

  submitRef.current = submit;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (handleMenuKeyDown(e)) return;
    if (e.key !== 'Enter') return;
    const action = decideEnterKeyAction({
      isTouch: isTouchDevice(),
      shiftKey: e.shiftKey,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      isComposing: e.nativeEvent.isComposing,
      keyCode: e.keyCode,
    });
    if (action === 'newline') return;
    e.preventDefault();
    if (action === 'send') {
      void submit(running ? 'followUp' : undefined);
    }
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const data = event.clipboardData;
    if (!data) return;
    const files: File[] = [];
    for (const item of Array.from(data.items)) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (data.files && data.files.length > files.length) {
      files.length = 0;
      files.push(...Array.from(data.files));
    }
    if (files.length > 0) {
      event.preventDefault();
      onFiles(files);
      return;
    }
    const pasted = data.getData('text/plain');
    if (pasted.length >= PASTE_FILE_CHARS) {
      event.preventDefault();
      onFiles([new File([pasted], pasteFileName(), { type: 'text/plain' })]);
    }
  };

  useComposerPrefill({
    prefillRequest,
    textRef,
    setText,
    slashCursorRef,
    setSlashCursor,
    pendingSelectionRef,
    setSlashDismissed,
    setSlashIndex,
    currentKeyRef,
    textareaRef,
  });

  return (
    <div className="space-y-2 relative">
      {modelsAvailable === false && <NoModelGuideCard onOpenProviders={onOpenProviders} />}

      {slashMenu}

      <div
        className={`relative flex flex-col bg-[var(--bg-elevated)] rounded-[var(--radius-lg)] border transition-[border-color,box-shadow] p-2.5 ${
          dragging
            ? 'border-[var(--accent-brand)] ring-2 ring-[var(--accent-brand-soft)] shadow-md'
            : 'border-[var(--border-subtle)] shadow-sm focus-within:border-[var(--border-strong)] focus-within:shadow-md'
        }`}
        onDragOver={(event) => {
          if (!hasFileDataTransfer(event.dataTransfer)) return;
          event.preventDefault();
          try {
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
          } catch {
            // ignore read-only dataTransfer in synthetic events
          }
          setDragging(true);
        }}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node)) return;
          setDragging(false);
        }}
        onDrop={(event) => {
          const result = extractDroppedFiles(event.dataTransfer);
          if (!dragging && !result.hasFileTransfer) return;
          event.preventDefault();
          setDragging(false);
          if (result.files.length > 0) {
            onFiles(result.files, result.directories);
            return;
          }
          if (result.directories.length > 0) {
            onDropRejected?.(directoryDropError(result.directories[0]));
            return;
          }
          onDropRejected?.(getEmptyDropError());
        }}
      >
        {draggingOverlay.present && (
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute inset-1 z-20 rounded-[var(--radius-md)] border-2 border-dashed border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] backdrop-blur-[1px] flex items-center justify-center gap-2 text-xs font-medium text-[var(--accent-brand-fill,var(--accent-brand))] transition-transform duration-150 ease-out ${
              draggingOverlay.visible ? 'animate-in fade-in scale-100' : 'animate-out fade-out scale-[0.98]'
            }`}
          >
            <Upload className="w-4 h-4" />
            <span>{t('chat.composer.dropToUpload')}</span>
          </div>
        )}

        {attachments}

        <div className="w-full">
          <label htmlFor="chat-input" className="sr-only">
            {placeholder ?? t('chat.composer.messageGroupAria')}
          </label>
          <textarea
            id="chat-input"
            ref={textareaRef}
            rows={1}
            value={text}
            onChange={handleChange}
            onSelect={handleSelect}
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            aria-autocomplete="list"
            aria-expanded={slashOpen}
            aria-controls={slashOpen ? slashListboxId : undefined}
            aria-activedescendant={slashOpen ? `${slashListboxId}-opt-${activeSlashIndex}` : undefined}
            className="w-full bg-transparent border-0 outline-none text-[15px] sm:text-[14px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] px-3 py-2 resize-none min-h-[38px] max-h-[180px] leading-relaxed"
          />
        </div>

        <div className="flex items-center justify-between pt-1.5 border-t border-[var(--border-subtle)] mt-1 pl-1 gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={FILE_ACCEPT}
              tabIndex={-1}
              className="sr-only"
              onChange={(event) => {
                onFiles(Array.from(event.target.files ?? []));
                event.target.value = '';
              }}
            />
            <Hint label={t('chat.composer.attachHint')}>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors flex-shrink-0 cursor-pointer"
                aria-label={t('chat.composer.attachHint')}
              >
                <Plus className="w-4 h-4" />
              </button>
            </Hint>
            {modelSelector}
          </div>

          <ComposerActionButtons
            running={running}
            hasContent={hasContent}
            sending={sending}
            modelsAvailable={modelsAvailable}
            preparing={preparing}
            queueEditMode={queueEditMode}
            onSubmit={() => void submit()}
            onFollowUp={() => void submit('followUp')}
            onAbort={() => void onAbort?.()}
          />
        </div>
        {attachError && (
          <p
            role="alert"
            className="px-2 pt-1.5 text-[11px] text-rose-600 dark:text-rose-400 flex items-center flex-wrap gap-y-1"
          >
            <span>{attachError}</span>
            {attachErrorAction}
          </p>
        )}
      </div>
    </div>
  );
};
