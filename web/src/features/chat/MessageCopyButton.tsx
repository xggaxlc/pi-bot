import React, { useState, useRef, useEffect, useCallback } from 'react';
import { Copy, Check, AlertCircle } from 'lucide-react';
import { Hint } from '../../components/Tooltip';
import { cleanMessageText } from '../../lib/messageText';
import { useI18n } from '../../lib/i18n';
import { copyText } from '../../lib/clipboard';

export interface MessageCopyButtonProps {
  text: string;
  isBot?: boolean;
}

export const MessageCopyButton: React.FC<MessageCopyButtonProps> = React.memo(({
  text,
  isBot = false,
}) => {
  const { t } = useI18n();
  // 三态：idle / copied / failed。以前只有「成功」和「什么也没发生」——
  // 非安全上下文（局域网 http）点了没反应，写失败也谎报「已复制」。
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    const content = cleanMessageText(text, isBot);
    const ok = await copyText(content);
    setCopyState(ok ? 'copied' : 'failed');
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopyState('idle');
      timerRef.current = null;
    }, ok ? 2000 : 1800);
  }, [text, isBot]);

  // 失败时按钮只有图标，靠 aria-label / title / tooltip 把「复制失败 + 手动选中」说清楚。
  const hint =
    copyState === 'copied'
      ? t('chat.copy.copied')
      : copyState === 'failed'
        ? t('common.copyFailedHint')
        : t('chat.copy.copyAll');
  const label =
    copyState === 'copied'
      ? t('chat.copy.copied')
      : copyState === 'failed'
        ? t('common.copyFailed')
        : t('chat.copy.copyAll');

  return (
    <Hint label={hint}>
      <button
        type="button"
        onClick={handleCopy}
        aria-label={label}
        title={hint}
        data-copied={copyState === 'copied' ? '' : undefined}
        data-copy-failed={copyState === 'failed' ? '' : undefined}
        className="min-w-6 min-h-6 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] rounded-[var(--radius-xs)] p-1 transition-colors cursor-pointer inline-flex items-center justify-center"
      >
        {copyState === 'copied' ? (
          <Check aria-hidden="true" className="w-3.5 h-3.5 text-[var(--accent-brand-fill,var(--accent-brand))]" />
        ) : copyState === 'failed' ? (
          <AlertCircle aria-hidden="true" className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
        ) : (
          <Copy aria-hidden="true" className="w-3.5 h-3.5" />
        )}
      </button>
    </Hint>
  );
});
