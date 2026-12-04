import React, { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AcpAgentStatus, SendMode, SkillEntry } from '../../types';
import {
  directoryDropError,
  EMPTY_DROP_ERROR,
  extractDroppedFiles,
  FILE_ACCEPT,
  hasFileDataTransfer,
  PASTE_FILE_CHARS,
  pasteFileName,
} from '../../lib/attachments';
import { draftStorageKey, readDraft, writeDraft } from '../../lib/drafts';
import { decideRestore, decideSubmitClear } from '../../lib/composerSubmit';
import {
  extractSlashQuery,
  filterSlashMenuItems,
  isSkillSlashQuery,
  type SlashMenuItem,
} from '../../lib/slashCommands';
import {
  matchExtensionSlashInput,
  renderCommandPrompt,
  type ResolvedExtensionCommand,
} from '../../lib/extensionCommands';
import { Clock, OctagonX, Plus, RotateCcw, Settings2, Upload } from 'lucide-react';
import { Hint } from '../../components/Tooltip';
import { usePresence } from '../../lib/usePresence';
import { ComposerActionButtons, NoModelGuideCard } from './composer/ComposerActionButtons';
import { SlashCommandMenu, type SlashActionItem } from './composer/SlashCommandMenu';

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

export interface ComposerHandle {
  getText: () => string;
  setText: (nextText: string, options?: { focus?: boolean }) => void;
}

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
  onSlashNewTopic?: () => void;
  onSlashStopAll?: () => void;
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
  const [text, setText] = useState(() => readDraft(draftKey));
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  // 记住当前 `text` 属于哪个 Bot。ChatInputBar 不会随 Bot 切换卸载，所以草稿必须显式换手。
  const currentKeyRef = useRef<string | undefined>(draftKey);
  const textRef = useRef(text);
  textRef.current = text;
  // 切换草稿 / 首次挂载后要按内容重算一次高度（长草稿不能显示成单行，空草稿不能撑高）。
  const measureAfterSwapRef = useRef(true);
  const [dragging, setDragging] = useState(false);
  const draggingOverlay = usePresence(dragging, 120);
  const localTextareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = inputRef ?? localTextareaRef;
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
    setSlashDismissed(false);
    setSlashIndex(0);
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

  const slashActionItems = useMemo<SlashActionItem[]>(() => {
    const items: SlashActionItem[] = [];
    if (onSlashNewTopic) {
      items.push({
        command: '/new',
        label: '新话题',
        description: '开启一个全新的对话上下文',
        icon: <RotateCcw className="w-3.5 h-3.5" />,
        run: onSlashNewTopic,
      });
    }
    if (onSlashStopAll) {
      items.push({
        command: '/stop',
        label: '全部停止',
        description: '停止当前所有进行中的工作',
        icon: <OctagonX className="w-3.5 h-3.5" />,
        run: onSlashStopAll,
      });
    }
    if (onSlashSchedule) {
      items.push({
        command: '/schedule',
        label: '定时任务',
        description: '查看并管理自动化定时任务',
        icon: <Clock className="w-3.5 h-3.5" />,
        run: onSlashSchedule,
      });
    }
    if (onSlashSettings) {
      items.push({
        command: '/settings',
        label: '设置',
        description: '配置模型厂商与偏好设置',
        icon: <Settings2 className="w-3.5 h-3.5" />,
        run: onSlashSettings,
      });
    }
    return items;
  }, [onSlashNewTopic, onSlashStopAll, onSlashSchedule, onSlashSettings]);

  const slashQuery = useMemo(() => extractSlashQuery(text), [text]);

  const filteredSlashItems = useMemo(
    () =>
      filterSlashMenuItems({
        query: slashQuery,
        actions: slashActionItems,
        extensionCommands,
        acpAgents,
        skills: slashSkills,
        skillsLoading: slashSkillsLoading,
      }),
    [slashQuery, slashActionItems, extensionCommands, acpAgents, slashSkills, slashSkillsLoading],
  );

  const slashOpen = !slashDismissed && filteredSlashItems.length > 0;
  const slashSkillEmpty = !slashDismissed && isSkillSlashQuery(slashQuery) && filteredSlashItems.length === 0;
  const slashMenuVisible = slashOpen || slashSkillEmpty;
  const activeSlashIndex =
    filteredSlashItems.length > 0
      ? Math.min(slashIndex, filteredSlashItems.length - 1)
      : 0;
  const hasSkillOptions = filteredSlashItems.some((item) => item.kind === 'skill');

  const slashListboxId = useId();
  const slashOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  slashOptionRefs.current.length = filteredSlashItems.length;
  const wasSlashVisibleRef = useRef(false);

  useEffect(() => {
    if (slashMenuVisible && !wasSlashVisibleRef.current) {
      onSlashMenuOpen?.();
    }
    wasSlashVisibleRef.current = slashMenuVisible;
  }, [slashMenuVisible, onSlashMenuOpen]);

  useEffect(() => {
    if (!slashOpen) return;
    slashOptionRefs.current[activeSlashIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [slashOpen, activeSlashIndex]);

  const insertSlashText = (nextValue: string, dismissMenu = false) => {
    textRef.current = nextValue;
    setText(nextValue);
    setSlashDismissed(dismissMenu);
    setSlashIndex(0);
    writeDraft(draftKey, nextValue);
    adjustHeight();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextValue.length, nextValue.length);
      });
    }
  };

  useImperativeHandle(
    composerHandleRef,
    () => ({
      getText: () => textRef.current,
      setText: (nextValue: string, options?: { focus?: boolean }) => {
        textRef.current = nextValue;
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

  const lastPrefillSeqRef = useRef(0);
  const prefillFrameRef = useRef<number | null>(null);
  useEffect(() => {
    if (!prefillRequest || prefillRequest.seq === lastPrefillSeqRef.current) return;
    lastPrefillSeqRef.current = prefillRequest.seq;
    const nextValue = prefillRequest.text;
    textRef.current = nextValue;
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

  const executeSlashAction = (action: SlashActionItem) => {
    writeDraft(draftKey, '');
    setText('');
    textRef.current = '';
    setSlashDismissed(false);
    setSlashIndex(0);
    resetHeight();
    action.run();
  };

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    textRef.current = value;
    setText(value);
    setSlashDismissed(false);
    setSlashIndex(0);
    // 边打边存：草稿要能扛住刷新，不能只在切 Bot 时才落盘。
    writeDraft(draftKey, value);
    adjustHeight();
  };

  const hasContent = text.trim().length > 0 || pendingCount > 0;

  const submit = async (mode?: SendMode, overrideText?: string) => {
    const trimmed = (overrideText ?? text).trim();
    if (pendingCount === 0) {
      const lower = trimmed.toLowerCase();
      const matchedAction = slashActionItems.find((item) => item.command === lower);
      if (matchedAction) {
        executeSlashAction(matchedAction);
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
        writeDraft(submittedKey, restoreDecision.textToRestore);
        adjustHeight();
      }
    }
  };

  const pickSlashItem = (item: SlashMenuItem<SlashActionItem>, trigger: 'enter' | 'tab' | 'click') => {
    if (item.kind === 'action') {
      executeSlashAction(item.action);
      return;
    }
    if (item.kind === 'skill-prefix') {
      insertSlashText('/skill:');
      return;
    }
    if (item.kind === 'acp-agent') {
      insertSlashText(`${item.command} `, true);
      return;
    }
    if (item.kind === 'ext-command') {
      if (trigger === 'tab' || item.extCommand.takesArgs) {
        insertSlashText(`${item.command} `, true);
        return;
      }
      if (trigger === 'enter' || (item.extCommand.actionId && !item.extCommand.promptTemplate)) {
        setSlashDismissed(false);
        setSlashIndex(0);
        void submit(running ? 'followUp' : undefined, item.command);
        return;
      }
      insertSlashText(`${item.command} `, true);
      return;
    }
    if (trigger === 'enter') {
      setSlashDismissed(false);
      setSlashIndex(0);
      void submit(running ? 'followUp' : undefined, item.command);
      return;
    }
    insertSlashText(`${item.command} `);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((slashOpen || slashSkillEmpty) && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashDismissed(true);
        return;
      }
    }
    if (slashOpen && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIndex((prev) => (prev + 1) % filteredSlashItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIndex((prev) => (prev - 1 + filteredSlashItems.length) % filteredSlashItems.length);
        return;
      }
      if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey) {
        const picked = filteredSlashItems[activeSlashIndex];
        if (picked) {
          e.preventDefault();
          pickSlashItem(picked, e.key === 'Tab' ? 'tab' : 'enter');
          return;
        }
      }
    }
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
    <div className="space-y-2 relative">
      {modelsAvailable === false && <NoModelGuideCard onOpenProviders={onOpenProviders} />}

      <SlashCommandMenu
        slashOpen={slashOpen}
        slashSkillEmpty={slashSkillEmpty}
        slashListboxId={slashListboxId}
        hasSkillOptions={hasSkillOptions}
        slashSkillsLoading={slashSkillsLoading}
        slashSkills={slashSkills}
        filteredSlashItems={filteredSlashItems}
        activeSlashIndex={activeSlashIndex}
        slashOptionRefs={slashOptionRefs}
        onHoverIndex={setSlashIndex}
        onPickItem={pickSlashItem}
      />

      <div
        className={`relative flex flex-col bg-[var(--bg-elevated)] rounded-[var(--radius-xl)] border transition-[border-color,box-shadow] p-2.5 ${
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
          onDropRejected?.(EMPTY_DROP_ERROR);
        }}
      >
        {draggingOverlay.present && (
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute inset-1 z-20 rounded-[var(--radius-lg)] border-2 border-dashed border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] backdrop-blur-[1px] flex items-center justify-center gap-2 text-xs font-medium text-[var(--accent-brand-fill,var(--accent-brand))] transition-transform duration-150 ease-out ${
              draggingOverlay.visible ? 'animate-in fade-in scale-100' : 'animate-out fade-out scale-[0.98]'
            }`}
          >
            <Upload className="w-4 h-4" />
            <span>松开以上传文件</span>
          </div>
        )}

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
            <Hint label="添加图片、文档或文件">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors flex-shrink-0 cursor-pointer"
                aria-label="添加图片、文档或文件"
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
