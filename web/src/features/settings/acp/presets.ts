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

export const ACP_PRESETS: readonly AcpPreset[] = [
  {
    id: 'antigravity',
    name: 'Google Antigravity',
    command: 'agy',
    args: ['acp'],
    description:
      'Google Antigravity 官方编码智能体，擅长复杂代码排查、多文件重构与端到端编程任务',
    permissionMode: 'auto_allow',
    recommended: true,
    hint: '默认参数已填好，直接保存即可。保存后点击列表中的「授权登录」完成 Google 登录（支持本机浏览器或远程授权码），仅限个人自用。',
  },
  {
    id: 'claude',
    name: 'Claude Agent (ACP)',
    command: 'npx',
    args: ['-y', '@zed-industries/claude-agent-acp'],
    description: 'Anthropic Claude Agent ACP 适配器',
    permissionMode: 'auto_allow',
    hint: '默认参数已填好，直接保存即可；首次启动会通过 npx 自动拉取官方适配器。',
  },
  {
    id: 'codex',
    name: 'Codex (ACP)',
    command: 'npx',
    args: ['-y', '@zed-industries/codex-acp'],
    description: 'OpenAI Codex CLI ACP 适配器',
    permissionMode: 'auto_allow',
    hint: '默认参数已填好，直接保存即可；首次启动会通过 npx 自动拉取官方适配器。',
  },
];
