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
    permissionMode: 'follow_policy',
    recommended: true,
    hint: '默认参数已填好，直接保存即可。保存后点击列表中的「授权登录」完成 Google 登录（支持本机浏览器或远程授权码），仅限个人自用。',
  },
  {
    id: 'codex',
    name: 'OpenAI Codex',
    command: 'codex-acp',
    args: [],
    description:
      'OpenAI Codex 编码智能体（已内置适配器），自动沿用本机 Codex CLI 模型与自定义服务商配置',
    permissionMode: 'follow_policy',
    hint: '适配器已内置于 pi-bot，保存即用。未登录 ChatGPT 订阅时会自动沿用 ~/.codex/config.toml 中已配置的模型与服务商；也可在下方「高级设置」通过环境变量或 -c 参数单独覆盖。',
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy Code',
    command: 'codebuddy',
    args: ['--acp'],
    description:
      '腾讯云 CodeBuddy Code 官方编码智能体，支持多模型与深度思考档位切换、工具权限受控与端到端编码任务',
    permissionMode: 'follow_policy',
    hint: '需先在本机安装 CodeBuddy Code CLI（codebuddy 在 PATH 中可用）。若本机已授权登录，保存后直接点「测试」即可使用；也可点「授权登录」或在下方「高级设置」配置 CODEBUDDY_API_KEY 与 CODEBUDDY_INTERNET_ENVIRONMENT（中国版 internal / iOA 版 ioa / 海外版留空）。',
  },
];
