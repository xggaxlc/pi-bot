import type { AcpAgentStatus, AcpPermissionMode } from '../../../types';
import { getAcpPresets, type AcpPreset } from './presets';

export const ACP_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function splitAcpArgsText(raw: string): string[] {
  return raw
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export interface AcpFormInitialState {
  mode: 'preset' | 'custom';
  id: string;
  name: string;
  description: string;
  command: string;
  argsText: string;
  cwd: string;
  permissionMode: AcpPermissionMode;
  defaultModel: string;
  defaultThinkingLevel: string;
  timeoutSec: string;
  existingEnvKeys: string[];
}

export function resolveInitialAcpFormState(
  agent: AcpAgentStatus | null | undefined,
  initialPreset: AcpPreset | null | undefined,
  configuredIds: ReadonlySet<string> | undefined,
): AcpFormInitialState {
  if (agent) {
    return {
      mode: 'custom',
      id: agent.id,
      name: agent.name,
      description: agent.description ?? '',
      command: agent.command,
      argsText: (agent.args ?? []).join(' '),
      cwd: agent.cwd ?? '',
      permissionMode: agent.permissionMode,
      defaultModel: agent.defaultModel ?? '',
      defaultThinkingLevel: agent.defaultThinkingLevel ?? '',
      timeoutSec: String(agent.timeoutSec ?? 600),
      existingEnvKeys: agent.envKeys ?? [],
    };
  }
  if (initialPreset) {
    return {
      mode: 'preset',
      id: initialPreset.id,
      name: initialPreset.name,
      description: initialPreset.description,
      command: initialPreset.command,
      argsText: initialPreset.args.join(' '),
      cwd: '',
      permissionMode: initialPreset.permissionMode,
      defaultModel: '',
      defaultThinkingLevel: '',
      timeoutSec: '600',
      existingEnvKeys: [],
    };
  }
  const firstAvailable = getAcpPresets().find((preset) => !configuredIds?.has(preset.id));
  if (firstAvailable) {
    return {
      mode: 'preset',
      id: firstAvailable.id,
      name: firstAvailable.name,
      description: firstAvailable.description,
      command: firstAvailable.command,
      argsText: firstAvailable.args.join(' '),
      cwd: '',
      permissionMode: firstAvailable.permissionMode,
      defaultModel: '',
      defaultThinkingLevel: '',
      timeoutSec: '600',
      existingEnvKeys: [],
    };
  }
  return {
    mode: 'custom',
    id: '',
    name: '',
    description: '',
    command: '',
    argsText: '',
    cwd: '',
    permissionMode: 'follow_policy',
    defaultModel: '',
    defaultThinkingLevel: '',
    timeoutSec: '600',
    existingEnvKeys: [],
  };
}
