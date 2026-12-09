import React from 'react';
import { Globe } from 'lucide-react';
import { useI18n, useLocalePreference, type LocalePreference } from '../lib/i18n';
import { cn } from '../lib/utils';
import { SegmentedControl, type SegmentedOption } from './SegmentedControl';

export interface LocaleSwitcherProps {
  size?: 'xs' | 'sm';
  className?: string;
}

export const LocaleSwitcher: React.FC<LocaleSwitcherProps> = ({
  size = 'sm',
  className,
}) => {
  const { preference, setPreference } = useLocalePreference();
  const { t } = useI18n();

  const options: readonly SegmentedOption<LocalePreference>[] = [
    {
      value: 'auto',
      label: t('settings.general.localeAuto'),
      icon: <Globe className="w-3 h-3" />,
      title: t('settings.general.localeAutoHint'),
    },
    { value: 'zh-Hans', label: '简体中文', title: '简体中文' },
    { value: 'zh-Hant', label: '繁體中文', title: '繁體中文' },
    { value: 'en', label: 'English', title: 'English' },
  ];

  return (
    <SegmentedControl
      value={preference}
      onChange={setPreference}
      options={options}
      size={size}
      aria-label={t('settings.general.localeAriaLabel')}
      className={cn('flex-wrap max-w-full', className)}
    />
  );
};
