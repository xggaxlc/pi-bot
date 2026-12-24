import type { MessageKey } from '../en';
import { zhHansCommon } from './common';
import { zhHansShell } from './shell';
import { zhHansDialogs } from './dialogs';
import { zhHansChat } from './chat';
import { zhHansChatProcess } from './chatProcess';
import { zhHansChatTools } from './chatTools';
import { zhHansWorkspace } from './workspace';
import { zhHansWorkspacePanels } from './workspacePanels';
import { zhHansSettingsCore } from './settingsCore';
import { zhHansSettingsIntegrations } from './settingsIntegrations';
import { zhHansSettingsTransfer } from './settingsTransfer';
import { zhHansSettingsProviders } from './settingsProviders';
import { zhHansSwarm } from './swarm';
import { zhHansFeishu } from './feishu';

export const zhHansMessages: Record<MessageKey, string> = {
  ...zhHansCommon,
  ...zhHansShell,
  ...zhHansDialogs,
  ...zhHansChat,
  ...zhHansChatProcess,
  ...zhHansChatTools,
  ...zhHansWorkspace,
  ...zhHansWorkspacePanels,
  ...zhHansSettingsCore,
  ...zhHansSettingsIntegrations,
  ...zhHansSettingsTransfer,
  ...zhHansSettingsProviders,
  ...zhHansSwarm,
  ...zhHansFeishu,
};
