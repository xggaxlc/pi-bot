import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SendMode } from '../../types';
import { FILE_ACCEPT, PASTE_FILE_CHARS, pasteFileName } from '../../lib/attachments';
import { draftStorageKey, readDraft, writeDraft } from '../../lib/drafts';
import { Plus, Send, Square } from 'lucide-react';
import { Hint } from '../../components/Tooltip';

// 与旧实现一致：单行 38px，最多长到 180px。
const MIN_HEIGHT = 38;
const MAX_HEIGHT = 180;

/**
 * 检测当前运行环境是否为触摸设备（如移动端手机、平板）。
 * 依据标准 Web API：
 * 1. window 中存在 ontouchstart
 * 2. navigator.maxTouchPoints > 0
 * 3. 匹配媒体查询 (pointer: coarse)
 */
export function isTouchDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return (
    'ontouchstart' in window ||
    (typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 0) ||
    (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches)
  );
}

export type ComposerActionState =
  | 'idle'
  | 'running-empty'
  | 'running-with-content';

/**
 * 操作区三态状态机：
 * - idle: Bot 空闲（状态 A）
 * - running-empty: Bot 运行中且输入框无内容（状态 B）
 * - running-with-content: Bot 运行中且输入框有内容（状态 C）
 */
export function getComposerActionState(
  running: boolean,
  hasContent: boolean,
): ComposerActionState {
  if (!running) return 'idle';
  return hasContent ? 'running-with-content' : 'running-empty';
}

export interface EnterKeyDecisionParams {
  isTouch: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  isComposing: boolean;
  keyCode?: number;
}

export type EnterKeyAction = 'send' | 'newline' | 'ignore';

/**
 * Enter 按键行为决策：
 * - 触摸/移动设备放行默认换行（newline），依靠发送按钮发送
 * - 桌面端 Shift+Enter 换行（newline）
 * - 桌面端 IME 选词中忽略（ignore）
 * - 桌面端 Enter / Ctrl+Enter / Cmd+Enter 发送（send）
 */
export function decideEnterKeyAction(params: EnterKeyDecisionParams): EnterKeyAction {
  // 触摸设备（手机、平板等）放行 Enter 默认行为插入换行，依靠右下角按钮发送
  if (params.isTouch) return 'newline';

  const modifier = params.metaKey || params.ctrlKey;
  // 桌面端 Shift+Enter 换行。带 Ctrl/Cmd 的组合键仍是发送。
  if (params.shiftKey && !modifier) return 'newline';

  // 中文等输入法用 Enter 确认选词，这时不能把半截文字发出去。
  if (params.isComposing || params.keyCode === 229) return 'ignore';

  return 'send';
}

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
  /**
   * 当前数据目录里有没有可用模型（`/api/models` 为空）。`false` 时：不发请求，输入区上方给一张引导卡（G-14，
   * D152）。默认 `true`：没传就等于「不知道」，行为与以前一致，不拿一个未确认的前提砸掉正常发送。
   */
  modelsAvailable?: boolean;
  /** 引导卡上的按钮：打开设置的「模型厂商」页。未传则不渲染按钮，卡片仍是可读的。 */
  onOpenProviders?: () => void;
  /**
   * 当前 Bot 的 id。草稿按它分开存（`pibot:draft:<botId>`），切换 Bot 不会把上一个 Bot 的草稿带过去。
   * 没有 activeBot 时为空：文字只留在内存里，发送按钮不可用，行为与旧实现一致。
   */
  draftKey?: string;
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
  modelsAvailable = true,
  onOpenProviders,
  draftKey,
}) => {
  const [text, setText] = useState(() => readDraft(draftKey));
  // 记住当前 `text` 属于哪个 Bot。ChatInputBar 不会随 Bot 切换卸载，所以草稿必须显式换手。
  const currentKeyRef = useRef<string | undefined>(draftKey);
  const textRef = useRef(text);
  textRef.current = text;
  // 切换草稿 / 首次挂载后要按内容重算一次高度（长草稿不能显示成单行，空草稿不能撑高）。
  const measureAfterSwapRef = useRef(true);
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

  /** 同步量一次高度（切换草稿时用：不能等下一帧，否则新草稿会先以单行高度闪一下）。 */
  const measureHeightNow = () => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, MIN_HEIGHT), MAX_HEIGHT)}px`;
  };

  // 换了 Bot：先把当前文字落到旧 key，再载入新 key 的草稿。layout effect 在绘制前跑，界面上不会闪旧草稿。
  useLayoutEffect(() => {
    const previous = currentKeyRef.current;
    if (previous === draftKey) return;
    currentKeyRef.current = draftKey;
    const pending = textRef.current;
    writeDraft(previous, pending);
    const restored = readDraft(draftKey);
    // 无 activeBot 时打的字没有 key 可存：切到有 Bot 的输入框时别把它吞掉（新 Bot 无草稿才沿用）。
    const previousHadStorage = draftStorageKey(previous) !== null;
    measureAfterSwapRef.current = true;
    setText(!previousHadStorage && restored === '' ? pending : restored);
  }, [draftKey]);

  // 只在「换过草稿 / 首挂载」时同步量一次高度；平常按键走 adjustHeight 的 rAF 合并，这里直接返回。
  useLayoutEffect(() => {
    if (!measureAfterSwapRef.current) return;
    measureAfterSwapRef.current = false;
    measureHeightNow();
  }, [text]);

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
    const value = e.target.value;
    setText(value);
    // 边打边存：草稿要能扛住刷新，不能只在切 Bot 时才落盘。
    writeDraft(draftKey, value);
    adjustHeight();
  };

  const hasContent = text.trim().length > 0 || pendingCount > 0;

  const submit = async (mode?: SendMode) => {
    const trimmed = text.trim();
    // 没配模型时不发请求：后端会回 400，但先拦住能省一次往返和一条错误气泡（G-14）。
    if (modelsAvailable === false) return;
    if ((!trimmed && pendingCount === 0) || sending || disabled) return;
    // 记住这条消息属于哪个 Bot：发送期间用户可能已经切走。
    const submittedKey = draftKey;
    try {
      await onSend(trimmed, mode);
      // 发出去了就把该 Bot 的草稿删掉，刷新后不会再冒出来。失败时文本留着，用户直接重试即可。
      writeDraft(submittedKey, '');
      // 已经切到别的 Bot 时输入框里是新 Bot 的文字/草稿，不能顺手清掉。
      if (currentKeyRef.current === submittedKey) {
        setText('');
        resetHeight();
      }
    } catch {
      // 上层已把附件恢复回来，这里只需保住文本。
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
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
    <div className="space-y-2">
      {modelsAvailable === false && (
        <div
          data-testid="no-model-guide"
          className="rounded-2xl border border-amber-200 bg-amber-50/70 px-3 py-2.5 text-amber-900"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-medium">还没有可用的模型</p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-amber-800">
                先在设置 → 模型厂商里添加一个，再来聊天。
              </p>
            </div>
            {onOpenProviders && (
              <button
                type="button"
                onClick={onOpenProviders}
                className="shrink-0 rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-medium text-amber-900 hover:bg-amber-100"
              >
                去设置
              </button>
            )}
          </div>
        </div>
      )}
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
          {!running ? (
            /* 状态 A：Bot 空闲（!running）：单一发送按钮（有文本时绿色高亮，空时灰色不可点） */
            <Hint label="发送">
              <button
                type="button"
                onClick={() => void submit()}
                disabled={!hasContent || sending || modelsAvailable === false}
                aria-label="发送"
                className={`w-8 h-8 sm:w-7 sm:h-7 rounded-full flex items-center justify-center transition-all ${
                  hasContent && !sending && modelsAvailable !== false
                    ? 'bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white shadow-xs cursor-pointer'
                    : 'bg-zinc-100 text-zinc-300 cursor-not-allowed'
                }`}
              >
                <Send className="w-3.5 h-3.5" />
                <span className="sr-only">发送</span>
              </button>
            </Hint>
          ) : !hasContent ? (
            /* 状态 B：Bot 运行中且输入框无内容（running && !hasContent）：单一【停止生成】按钮（黑色/深灰底色圆形，居右，点击终止当前轮次） */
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
            /* 状态 C：Bot 运行中且用户输入了内容（running && hasContent）：双按钮并存，权责分明 */
            <>
              {/* 辅助按钮：【停止生成】（中性浅灰，随时可叫停） */}
              <Hint label="停止生成">
                <button
                  type="button"
                  onClick={() => void onAbort?.()}
                  aria-label="停止生成"
                  className="w-8 h-8 sm:w-7 sm:h-7 rounded-full flex items-center justify-center transition-all bg-zinc-100 hover:bg-zinc-200 active:bg-zinc-300 text-zinc-700 cursor-pointer"
                >
                  <Square className="w-3 h-3 fill-current" />
                  <span className="sr-only">停止生成</span>
                </button>
              </Hint>
              {/* 主操作按钮：【排队发送】（醒目琥珀色，带提示“加入排队”，点击入队绝不掐死当前 Bot） */}
              <Hint label="加入排队">
                <button
                  type="button"
                  onClick={() => void submit('followUp')}
                  disabled={sending || modelsAvailable === false}
                  aria-label="加入排队"
                  className={`w-8 h-8 sm:w-7 sm:h-7 rounded-full flex items-center justify-center transition-all ${
                    sending
                      ? 'bg-amber-300 text-white cursor-not-allowed'
                      : 'bg-amber-500 hover:bg-amber-600 active:bg-amber-700 text-white shadow-xs cursor-pointer'
                  }`}
                >
                  <Send className="w-3.5 h-3.5" />
                  <span className="sr-only">加入排队</span>
                </button>
              </Hint>
            </>
          )}
        </div>
      </div>
      {attachError && (
        <p role="alert" className="px-2 pt-1.5 text-[11px] text-red-600">{attachError}</p>
      )}
      </div>
    </div>
  );
};
