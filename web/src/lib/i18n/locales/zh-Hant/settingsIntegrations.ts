import { zhHantSettingsAcp } from './settingsAcp';
import { zhHantSettingsEnv } from './settingsEnv';
import { zhHantSettingsMcp } from './settingsMcp';
import { zhHantSettingsPlugins } from './settingsPlugins';

export const zhHantSettingsIntegrations = {
  ...zhHantSettingsAcp,
  ...zhHantSettingsEnv,
  ...zhHantSettingsMcp,
  ...zhHantSettingsPlugins,
};
