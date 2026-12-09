import { t } from '../../../lib/i18n';
import type { AcpPermissionMode } from '../../../types';

export interface AcpPreset {
  id: string;
  name: string;
  command: string;
  args: string[];
  description: string;
  permissionMode: AcpPermissionMode;
  recommended?: boolean;
  hint?: string;
}

export function getAcpPresets(): readonly AcpPreset[] {
  return [
    {
      id: 'antigravity',
      name: 'Google Antigravity',
      command: 'agy',
      args: ['acp'],
      description: t('acp.preset.agyDesc'),
      permissionMode: 'follow_policy',
      recommended: true,
      hint: t('acp.preset.agyHint'),
    },
    {
      id: 'codex',
      name: 'OpenAI Codex',
      command: 'codex-acp',
      args: [],
      description: t('acp.preset.codexDesc'),
      permissionMode: 'follow_policy',
      hint: t('acp.preset.codexHint'),
    },
    {
      id: 'codebuddy',
      name: 'CodeBuddy Code',
      command: 'codebuddy',
      args: ['--acp'],
      description: t('acp.preset.codebuddyDesc'),
      permissionMode: 'follow_policy',
      hint: t('acp.preset.codebuddyHint'),
    },
  ];
}

export const ACP_PRESETS: readonly AcpPreset[] = getAcpPresets();
