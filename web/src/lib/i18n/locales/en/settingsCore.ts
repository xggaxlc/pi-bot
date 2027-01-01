import { enSettingsSecurity } from './settingsSecurity';
import { enSettingsData } from './settingsData';
import { enSettingsGeneral } from './settingsGeneral';

export const enSettingsCore = {
  ...enSettingsSecurity,
  ...enSettingsData,
  ...enSettingsGeneral,
} as const;
