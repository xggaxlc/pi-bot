import React, { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { draftStorageKey, readDraft, writeDraft } from '../../../lib/drafts';

export interface ComposerHandle {
  getText: () => string;
  setText: (nextText: string, options?: { focus?: boolean }) => void;
}

// 与旧实现一致：单行 38px，最多长到 180px。
const MIN_HEIGHT = 38;
const MAX_HEIGHT = 180;

/**
 * 输入框自己的文字、草稿换手和高度。
 * 斜杠菜单的开关状态也放在这里：切 Bot、外部 setText、预填都会顺手把它关掉，跟文字是同一次更新。
 */
export function useComposerText(params: {
  draftKey: string | undefined;
  inputRef?: React.RefObject<HTMLTextAreaElement>;
  composerHandleRef?: React.MutableRefObject<ComposerHandle | null>;
}): {
  text: string;
  setText: React.Dispatch<React.SetStateAction<string>>;
  textRef: React.MutableRefObject<string>;
  currentKeyRef: React.MutableRefObject<string | undefined>;
  textareaRef: React.RefObject<HTMLTextAreaElement>;
  resetHeight: () => void;
  adjustHeight: () => void;
  handleChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => void;
  handleSelect: (e: React.SyntheticEvent<HTMLTextAreaElement>) => void;
  slashCursor: number;
  setSlashCursor: React.Dispatch<React.SetStateAction<number>>;
  slashCursorRef: React.MutableRefObject<number>;
  pendingSelectionRef: React.MutableRefObject<number | null>;
  slashDismissed: boolean;
  setSlashDismissed: React.Dispatch<React.SetStateAction<boolean>>;
  slashIndex: number;
  setSlashIndex: React.Dispatch<React.SetStateAction<number>>;
} {
  const { draftKey, inputRef, composerHandleRef } = params;

  const [text, setText] = useState(() => readDraft(draftKey));
  const [slashCursor, setSlashCursor] = useState(text.length);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  // 记住当前 `text` 属于哪个 Bot。ChatInputBar 不会随 Bot 切换卸载，所以草稿必须显式换手。
  const currentKeyRef = useRef<string | undefined>(draftKey);
  const textRef = useRef(text);
  textRef.current = text;
  const slashCursorRef = useRef(slashCursor);
  slashCursorRef.current = slashCursor;
  const pendingSelectionRef = useRef<number | null>(null);
  // 切换草稿 / 首次挂载后要按内容重算一次高度（长草稿不能显示成单行，空草稿不能撑高）。
  const measureAfterSwapRef = useRef(true);
  const localTextareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = inputRef ?? localTextareaRef;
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
    const nextText = !previousHadStorage && restored === '' ? pending : restored;
    measureAfterSwapRef.current = true;
    pendingSelectionRef.current = null;
    slashCursorRef.current = nextText.length;
    setSlashCursor(nextText.length);
    setSlashDismissed(false);
    setSlashIndex(0);
    setText(nextText);
  }, [draftKey]);

  // 只在「换过草稿 / 首挂载」时同步量一次高度；平常按键走 adjustHeight 的 rAF 合并，这里直接返回。
  // 插入斜杠命令后也在提交完成时同步落位光标，避免被受控 textarea 弹回末尾。
  useLayoutEffect(() => {
    if (measureAfterSwapRef.current) {
      measureAfterSwapRef.current = false;
      measureHeightNow();
    }
    const pendingPos = pendingSelectionRef.current;
    if (pendingPos !== null) {
      pendingSelectionRef.current = null;
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pendingPos, pendingPos);
      }
    }
  }, [text, textareaRef]);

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

  useImperativeHandle(
    composerHandleRef,
    () => ({
      getText: () => textRef.current,
      setText: (nextValue: string, options?: { focus?: boolean }) => {
        textRef.current = nextValue;
        pendingSelectionRef.current = null;
        slashCursorRef.current = nextValue.length;
        setSlashCursor(nextValue.length);
        measureAfterSwapRef.current = true;
        setText(nextValue);
        setSlashDismissed(true);
        setSlashIndex(0);
        writeDraft(currentKeyRef.current, nextValue);
        if (options?.focus && typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            const el = textareaRef.current;
            if (!el) return;
            el.style.height = 'auto';
            el.style.height = `${Math.min(Math.max(el.scrollHeight, MIN_HEIGHT), MAX_HEIGHT)}px`;
            el.focus();
            el.setSelectionRange(nextValue.length, nextValue.length);
          });
        }
      },
    }),
    [textareaRef],
  );

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    const nextCursor =
      typeof e.target.selectionStart === 'number' ? e.target.selectionStart : value.length;
    textRef.current = value;
    slashCursorRef.current = nextCursor;
    pendingSelectionRef.current = null;
    setText(value);
    setSlashCursor(nextCursor);
    setSlashDismissed(false);
    setSlashIndex(0);
    // 边打边存：草稿要能扛住刷新，不能只在切 Bot 时才落盘。
    writeDraft(draftKey, value);
    adjustHeight();
  };

  const handleSelect = (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
    if (pendingSelectionRef.current !== null) return;
    const pos = e.currentTarget.selectionStart;
    if (typeof pos === 'number' && pos !== slashCursorRef.current) {
      slashCursorRef.current = pos;
      setSlashCursor(pos);
    }
  };

  return {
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
  };
}

export function useComposerPrefill(params: {
  prefillRequest: { seq: number; text: string } | null;
  textRef: React.MutableRefObject<string>;
  setText: React.Dispatch<React.SetStateAction<string>>;
  slashCursorRef?: React.MutableRefObject<number>;
  setSlashCursor?: React.Dispatch<React.SetStateAction<number>>;
  pendingSelectionRef?: React.MutableRefObject<number | null>;
  setSlashDismissed: React.Dispatch<React.SetStateAction<boolean>>;
  setSlashIndex: React.Dispatch<React.SetStateAction<number>>;
  currentKeyRef: React.MutableRefObject<string | undefined>;
  textareaRef: React.RefObject<HTMLTextAreaElement>;
}): void {
  const {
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
  } = params;
  const lastPrefillSeqRef = useRef(0);
  const prefillFrameRef = useRef<number | null>(null);
  useEffect(() => {
    if (!prefillRequest || prefillRequest.seq === lastPrefillSeqRef.current) return;
    lastPrefillSeqRef.current = prefillRequest.seq;
    const nextValue = prefillRequest.text;
    textRef.current = nextValue;
    if (slashCursorRef) slashCursorRef.current = nextValue.length;
    if (pendingSelectionRef) pendingSelectionRef.current = null;
    setSlashCursor?.(nextValue.length);
    setText(nextValue);
    setSlashDismissed(true);
    setSlashIndex(0);
    writeDraft(currentKeyRef.current, nextValue);
    if (typeof requestAnimationFrame === 'function') {
      if (prefillFrameRef.current !== null) cancelAnimationFrame(prefillFrameRef.current);
      prefillFrameRef.current = requestAnimationFrame(() => {
        prefillFrameRef.current = null;
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${Math.min(Math.max(el.scrollHeight, MIN_HEIGHT), MAX_HEIGHT)}px`;
        el.focus();
        el.setSelectionRange(nextValue.length, nextValue.length);
      });
    }
    return () => {
      if (prefillFrameRef.current !== null) {
        cancelAnimationFrame(prefillFrameRef.current);
        prefillFrameRef.current = null;
      }
    };
  }, [prefillRequest]);
}
