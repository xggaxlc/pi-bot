import { zhHansSettingsAcp } from './settingsAcp';
import { zhHansSettingsEnv } from './settingsEnv';
import { zhHansSettingsMcp } from './settingsMcp';
import { zhHansSettingsPlugins } from './settingsPlugins';

export const zhHansSettingsIntegrations = {
  ...zhHansSettingsAcp,
  ...zhHansSettingsEnv,
  ...zhHansSettingsMcp,
  ...zhHansSettingsPlugins,
};
