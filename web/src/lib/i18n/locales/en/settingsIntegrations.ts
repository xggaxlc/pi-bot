import { enSettingsAcp } from './settingsAcp';
import { enSettingsEnv } from './settingsEnv';
import { enSettingsMcp } from './settingsMcp';
import { enSettingsPlugins } from './settingsPlugins';

export const enSettingsIntegrations = {
  ...enSettingsAcp,
  ...enSettingsEnv,
  ...enSettingsMcp,
  ...enSettingsPlugins,
} as const;
