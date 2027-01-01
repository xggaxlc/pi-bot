import { zhHantSettingsSecurity } from './settingsSecurity';
import { zhHantSettingsData } from './settingsData';
import { zhHantSettingsGeneral } from './settingsGeneral';

export const zhHantSettingsCore = {
  ...zhHantSettingsSecurity,
  ...zhHantSettingsData,
  ...zhHantSettingsGeneral,
};
