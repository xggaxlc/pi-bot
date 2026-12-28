import React from 'react';
import { useI18n } from '../lib/i18n';

/** 凭据全是空白时的提示：可以保存，但输出里不会打码（见 `buildRedactionNeedles`）。 */
export const BlankSecretNotice: React.FC<{ value: string }> = ({ value }) => {
  const { t } = useI18n();
  if (!value || value.trim()) return null;
  return (
    <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]" role="status">
      {t('dialogs.secretInput.blankNotice')}
    </p>
  );
};
