import React from 'react';
import { ChevronDown } from 'lucide-react';
import { MessageCopyButton } from '../MessageCopyButton';
import { useI18n } from '../../../lib/i18n';

export const USER_COLLAPSE_MAX_LINES = 6;
export const USER_COLLAPSE_MAX_CHARS = 280;

/** 超过 6 行或 280 字的长文本默认折叠。 */
export function isLongBubbleText(text: string): boolean {
  if (text.length > USER_COLLAPSE_MAX_CHARS) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > USER_COLLAPSE_MAX_LINES) return true;
    }
  }
  return false;
}

export interface CollapsibleTextBubbleProps {
  /** 新消息入场动效标记（仅实时新消息为 true，历史消息不播入场动画）。 */
  animateEnter?: boolean;
  /** 正文内容（按纯文本渲染，保留换行，不解析 Markdown 或 HTML）。 */
  text: string;
  /** 点击复制按钮时写入剪贴板的文本。 */
  copyText: string;
  /** 可选的前置内联元素（如用户斜杠指令徽章）。 */
  leading?: React.ReactNode;
}

/** 右侧用户风格纯文本气泡：长文默认折叠（展开/收起）并带悬浮复制按钮。 */
export const CollapsibleTextBubble: React.FC<CollapsibleTextBubbleProps> = ({
  text,
  copyText,
  leading,
  animateEnter = false,
}) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = React.useState(false);
  const collapsible = Boolean(text && isLongBubbleText(text));
  const isCollapsed = collapsible && !expanded;

  return (
    <div
      data-user-bubble-wrap=""
      className="relative flex w-fit max-w-[var(--user-bubble-max-w,min(85%,600px))] flex-col items-end min-w-0"
    >
      <div
        data-user-bubble=""
        data-animate-enter={animateEnter ? 'true' : undefined}
        className="relative min-w-0 max-w-full rounded-[var(--pb-user-bubble-radius,var(--radius-xl))] rounded-tr-[var(--pb-user-bubble-tail,var(--radius-xs))] bg-[var(--bg-user-bubble)] text-[var(--text-user-bubble,var(--text-primary))] border border-[var(--border-user-bubble,var(--border-subtle))] shadow-xs overflow-hidden"
      >
        <div
          className={
            isCollapsed
              ? 'px-[var(--user-bubble-px,1rem)] pt-[var(--user-bubble-py,0.625rem)] pb-8 max-h-[168px] overflow-hidden whitespace-pre-wrap text-[14px] leading-[1.6] break-words font-sans select-text'
              : 'px-[var(--user-bubble-px,1rem)] py-[var(--user-bubble-py,0.625rem)] whitespace-pre-wrap text-[14px] leading-[1.6] break-words font-sans select-text'
          }
        >
          {leading}
          {text}
        </div>
        {collapsible && (
          <div
            className={
              isCollapsed
                ? 'absolute inset-x-0 bottom-0 flex items-end justify-start px-[var(--user-bubble-px,1rem)] pt-10 pb-2 bg-gradient-to-t from-[var(--bg-user-bubble)] via-[color-mix(in_srgb,var(--bg-user-bubble)_95%,transparent)] to-transparent'
                : 'flex items-center justify-start px-[var(--user-bubble-px,1rem)] pb-2 pt-0.5'
            }
          >
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              aria-expanded={expanded}
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer select-none"
            >
              <span>{expanded ? t('chat.row.collapse') : t('chat.row.expand')}</span>
              <ChevronDown
                aria-hidden="true"
                className={`w-3.5 h-3.5 transition-transform duration-150 ${
                  expanded ? 'rotate-180' : 'rotate-0'
                }`}
              />
            </button>
          </div>
        )}
      </div>
      <div className="msg-actions-float-user msg-actions-reveal transition-opacity">
        <MessageCopyButton text={copyText} isBot={false} />
      </div>
    </div>
  );
};
