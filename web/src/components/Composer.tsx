import React, { useEffect, useRef, useState } from 'react';
import type { SendMode } from '../types';
import { FILE_ACCEPT, PASTE_FILE_CHARS, pasteFileName } from '../lib/attachments';
import { Plus, Send, Square } from 'lucide-react';
import { Hint } from './Tooltip';

// 与旧实现一致：单行 38px，最多长到 180px。
const MIN_HEIGHT = 38;
const MAX_HEIGHT = 180;

interface ComposerProps {
  /** 没有 activeBot 时：发送按钮不生效（输入框仍可打字，与旧实现一致）。 */
  disabled?: boolean;
  /** 发送中：按钮禁用。 */
  sending: boolean;
  /** 待发附件数量，只参与「有没有内容」「能不能发」的判断。 */
  pendingCount: number;
  placeholder?: string;
  /** 取文本 → 交给上层发送；返回的 Promise reject 表示没发出去，文本留在输入框里。 */
  onSend: (text: string, mode?: SendMode) => Promise<void> | void;
  /** 拖拽 / 粘贴 / 选择框挑到的文件，交给上层的 addFiles 处理。 */
  onFiles: (files: File[]) => void;
  /** 附件错误提示（上层状态，只读）。 */
  attachError?: string;
  /** 正在生成：决定是否显示停止生成按钮。 */
  running?: boolean;
  /** 停止生成回调。 */
  onAbort?: () => Promise<void> | void;
  /** 待发附件列表与模型选择器由 ChatArea 渲染后插进来：它们的状态不搬进本组件，输入时也就不会重渲染。 */
  attachments?: React.ReactNode;
  modelSelector?: React.ReactNode;
}

/**
 * 输入区。**输入状态（text / 高度 / 拖拽态）只存在于这里**，所以一次按键只重渲染这一个组件，
 * 不会牵动 ChatArea 里几百条历史消息。发送逻辑（乐观更新、队列、附件上传）仍归 ChatArea。
 */
export const Composer: React.FC<ComposerProps> = ({
  disabled = false,
  sending,
  pendingCount,
  placeholder,
  onSend,
  onFiles,
  attachError,
  running = false,
  onAbort,
  attachments,
  modelSelector,
}) => {
  const [text, setText] = useState('');
  const [dragging, setDragging] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // 一帧内只量一次 scrollHeight：按键同步读它等于每次都强制布局。
  const frameRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    },
    [],
  );

  const resetHeight = () => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    if (textareaRef.current) textareaRef.current.style.height = `${MIN_HEIGHT}px`;
  };

  const adjustHeight = () => {
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = 'auto';
      const scrollH = el.scrollHeight;
      el.style.height = `${Math.min(Math.max(scrollH, MIN_HEIGHT), MAX_HEIGHT)}px`;
    });
  };

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setText(e.target.value);
    adjustHeight();
  };

  const hasContent = text.trim().length > 0 || pendingCount > 0;

  const submit = async (mode?: SendMode) => {
    const trimmed = text.trim();
    if ((!trimmed && pendingCount === 0) || sending || disabled) return;
    try {
      await onSend(trimmed, mode);
      // 只有发出去了才清空；失败时文本留着，用户直接重试即可。
      setText('');
      resetHeight();
    } catch {
      // 上层已把附件恢复回来，这里只需保住文本。
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter') return;
    const modifier = e.metaKey || e.ctrlKey;
    // Shift+Enter 换行。带 Ctrl/Cmd 的组合键仍是发送。
    if (e.shiftKey && !modifier) return;
    e.preventDefault();
    // 中文等输入法用 Enter 确认选词，这时不能把半截文字发出去。
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    void submit();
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
    if (files.length === 0) {
      for (const file of Array.from(data.files)) files.push(file);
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

  return (
    <div
      className={`relative flex flex-col bg-white rounded-3xl border shadow-xs transition-all p-2.5 ${
        dragging
          ? 'border-emerald-400 ring-2 ring-emerald-100'
          : 'border-zinc-200/90 focus-within:border-zinc-300 focus-within:shadow-sm'
      }`}
      onDragOver={(event) => {
        if (!event.dataTransfer?.types.includes('Files')) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node)) return;
        setDragging(false);
      }}
      onDrop={(event) => {
        if (!event.dataTransfer?.files?.length) return;
        event.preventDefault();
        setDragging(false);
        onFiles(Array.from(event.dataTransfer.files));
      }}
    >
      {attachments}

      <div className="w-full">
        <label htmlFor="chat-input" className="sr-only">
          {placeholder ?? '发消息'}
        </label>
        <textarea
          id="chat-input"
          ref={textareaRef}
          rows={1}
          value={text}
          onChange={handleChange}
          onPaste={handlePaste}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          className="w-full bg-transparent border-0 outline-none text-[15px] sm:text-[13.5px] text-zinc-800 placeholder:text-zinc-400 px-3 py-2 resize-none min-h-[38px] max-h-[180px] leading-relaxed"
        />
      </div>

      <div className="flex items-center justify-between pt-1 border-t border-zinc-100/80 mt-1 pl-1 gap-2">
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
          <Hint label="添加图片、文档或文件">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="w-7 h-7 rounded-full flex items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 transition-colors flex-shrink-0 cursor-pointer"
              aria-label="添加图片、文档或文件"
            >
              <Plus className="w-4 h-4" />
            </button>
          </Hint>
          {modelSelector}
        </div>

        <div className="flex items-center gap-1.5 flex-shrink-0">
          {running ? (
            <Hint label="停止生成">
              <button
                type="button"
                onClick={() => void onAbort?.()}
                aria-label="停止生成"
                className="w-8 h-8 sm:w-7 sm:h-7 rounded-full flex items-center justify-center transition-all bg-zinc-800 hover:bg-zinc-900 active:bg-black text-white shadow-xs cursor-pointer"
              >
                <Square className="w-3 h-3 fill-current" />
                <span className="sr-only">停止生成</span>
              </button>
            </Hint>
          ) : (
            <Hint label="发送">
              <button
                type="button"
                onClick={() => void submit()}
                disabled={!hasContent || sending}
                className={`w-8 h-8 sm:w-7 sm:h-7 rounded-full flex items-center justify-center transition-all ${
                  hasContent && !sending
                    ? 'bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white shadow-xs cursor-pointer'
                    : 'bg-zinc-100 text-zinc-300 cursor-not-allowed'
                }`}
              >
                <Send className="w-3.5 h-3.5" />
                <span className="sr-only">发送</span>
              </button>
            </Hint>
          )}
        </div>
      </div>
      {attachError && (
        <p role="alert" className="px-2 pt-1.5 text-[11px] text-red-600">{attachError}</p>
      )}
    </div>
  );
};
