import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Copy } from 'lucide-react';
import type { UiBlock } from '../../../types';
import { useI18n } from '../../../lib/i18n';
import { copyText } from '../../../lib/clipboard';

export const KvBlockView: React.FC<{ items: Extract<UiBlock, { type: 'kv' }>['items'] }> = ({ items }) => {
  const { t } = useI18n();
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [failedIdx, setFailedIdx] = useState<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = (value: string, idx: number) => {
    // 统一走 `lib/clipboard`：非安全上下文（局域网 http）也会退 execCommand；失败显示警示图标。
    void copyText(value).then((ok) => {
      setCopiedIdx(ok ? idx : null);
      setFailedIdx(ok ? null : idx);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopiedIdx((cur) => (cur === idx ? null : cur));
        setFailedIdx((cur) => (cur === idx ? null : cur));
      }, ok ? 1500 : 2200);
    });
  };

  return (
    <dl className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface)]" data-ui-block="kv">
      {items.map((item, idx) => (
        <div key={`${item.key}-${idx}`} className="flex items-center justify-between gap-3 px-2.5 py-1.5 text-xs">
          <dt className="text-[var(--text-muted)] shrink-0">{item.key}</dt>
          <dd className="flex items-center gap-1.5 min-w-0 text-right">
            <span className={`truncate text-[var(--text-primary)] ${item.monospace ? 'font-mono text-[11px]' : ''}`}>
              {item.value}
            </span>
            {item.copyable ? (
              <button
                type="button"
                onClick={() => handleCopy(item.value, idx)}
                aria-label={failedIdx === idx ? t('common.copyFailed') : t('ws.ext.copyKeyAria', { key: item.key })}
                title={failedIdx === idx ? t('common.copyFailedHint') : undefined}
                data-copy-failed={failedIdx === idx ? '' : undefined}
                className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
              >
                {copiedIdx === idx ? (
                  <Check className="w-3 h-3 text-emerald-500" />
                ) : failedIdx === idx ? (
                  <AlertCircle className="w-3 h-3 text-rose-500" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
              </button>
            ) : null}
          </dd>
        </div>
      ))}
    </dl>
  );
};
