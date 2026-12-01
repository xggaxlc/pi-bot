import type { AcpPermissionMode } from '../../../types';

export interface AcpPreset {
  id: string;
  name: string;
  command: string;
  args: string[];
  description: string;
  permissionMode: AcpPermissionMode;
  hint?: string;
}

export const ACP_PRESETS: readonly AcpPreset[] = [
  {
    id: 'antigravity',
    name: 'Google Antigravity',
    command: 'agy',
    args: ['acp'],
    description:
      'Google Antigravity 官方 ACP 智能体（可使用 Gemini 系列模型进行复杂代码库排查、多文件重构与端到端编程任务）',
    permissionMode: 'auto_allow',
    hint: '推荐：支持 Google 个人账号登录（本机浏览器或远程授权码），仅限个人自用，勿作纯模型代理或跨用户共享。',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    command: 'gemini',
    args: ['--experimental-acp'],
    description: 'Google Gemini CLI 外部编程智能体',
    permissionMode: 'auto_allow',
  },
  {
    id: 'claude',
    name: 'Claude Agent (ACP)',
    command: 'npx',
    args: ['-y', '@zed-industries/claude-agent-acp'],
    description: 'Anthropic Claude Agent ACP 适配器',
    permissionMode: 'auto_allow',
  },
  {
    id: 'codex',
    name: 'Codex (ACP)',
    command: 'npx',
    args: ['-y', '@zed-industries/codex-acp'],
    description: 'OpenAI Codex CLI ACP 适配器',
    permissionMode: 'auto_allow',
  },
];
