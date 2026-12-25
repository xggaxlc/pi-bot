import type { MessageKey } from '../en';
import { zhHantCommon } from './common';
import { zhHantShell } from './shell';
import { zhHantDialogs } from './dialogs';
import { zhHantChat } from './chat';
import { zhHantChatProcess } from './chatProcess';
import { zhHantChatTools } from './chatTools';
import { zhHantWorkspace } from './workspace';
import { zhHantWorkspacePanels } from './workspacePanels';
import { zhHantSettingsCore } from './settingsCore';
import { zhHantSettingsIntegrations } from './settingsIntegrations';
import { zhHantSettingsTransfer } from './settingsTransfer';
import { zhHantSettingsProviders } from './settingsProviders';
import { zhHantSwarm } from './swarm';
import { zhHantFeishu } from './feishu';

export const zhHantMessages: Record<MessageKey, string> = {
  ...zhHantCommon,
  ...zhHantShell,
  ...zhHantDialogs,
  ...zhHantChat,
  ...zhHantChatProcess,
  ...zhHantChatTools,
  ...zhHantWorkspace,
  ...zhHantWorkspacePanels,
  ...zhHantSettingsCore,
  ...zhHantSettingsIntegrations,
  ...zhHantSettingsTransfer,
  ...zhHantSettingsProviders,
  ...zhHantSwarm,
  ...zhHantFeishu,
};
