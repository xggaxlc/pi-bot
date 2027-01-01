import { zhHansSettingsSecurity } from './settingsSecurity';
import { zhHansSettingsData } from './settingsData';
import { zhHansSettingsGeneral } from './settingsGeneral';

export const zhHansSettingsCore = {
  ...zhHansSettingsSecurity,
  ...zhHansSettingsData,
  ...zhHansSettingsGeneral,
};
