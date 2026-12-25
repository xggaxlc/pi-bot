import { enCommon } from './common';
import { enShell } from './shell';
import { enDialogs } from './dialogs';
import { enChat } from './chat';
import { enChatProcess } from './chatProcess';
import { enChatTools } from './chatTools';
import { enWorkspace } from './workspace';
import { enWorkspacePanels } from './workspacePanels';
import { enSettingsCore } from './settingsCore';
import { enSettingsIntegrations } from './settingsIntegrations';
import { enSettingsTransfer } from './settingsTransfer';
import { enSettingsProviders } from './settingsProviders';
import { enSwarm } from './swarm';
import { enFeishu } from './feishu';

export const enMessages = {
  ...enCommon,
  ...enShell,
  ...enDialogs,
  ...enChat,
  ...enChatProcess,
  ...enChatTools,
  ...enWorkspace,
  ...enWorkspacePanels,
  ...enSettingsCore,
  ...enSettingsIntegrations,
  ...enSettingsTransfer,
  ...enSettingsProviders,
  ...enSwarm,
  ...enFeishu,
} as const;

export type MessageKey = keyof typeof enMessages;
