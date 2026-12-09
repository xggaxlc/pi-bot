import React, { useState, useRef, useEffect, useCallback } from 'react';
import { Copy, Check } from 'lucide-react';
import { Hint } from '../../components/Tooltip';
import { cleanMessageText } from '../../lib/messageText';
import { useI18n } from '../../lib/i18n';

export interface MessageCopyButtonProps {
  text: string;
  isBot?: boolean;
}

export const MessageCopyButton: React.FC<MessageCopyButtonProps> = React.memo(({
  text,
  isBot = false,
}) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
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
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(content);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = content;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }

      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 2000);
    } catch (err) {
      console.error('Failed to copy text:', err);
    }
  }, [text, isBot]);

  return (
    <Hint label={copied ? t('chat.copy.copied') : t('chat.copy.copyAll')}>
      <button
        type="button"
        onClick={handleCopy}
        aria-label={copied ? t('chat.copy.copied') : t('chat.copy.copyAll')}
        data-copied={copied ? '' : undefined}
        className="min-w-6 min-h-6 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] rounded-[var(--radius-xs)] p-1 transition-colors cursor-pointer inline-flex items-center justify-center"
      >
        {copied ? (
          <Check aria-hidden="true" className="w-3.5 h-3.5 text-[var(--accent-brand-fill,var(--accent-brand))]" />
        ) : (
          <Copy aria-hidden="true" className="w-3.5 h-3.5" />
        )}
      </button>
    </Hint>
  );
});
