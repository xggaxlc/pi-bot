import type { McpToolDef } from '../types.js';

export function buildPlatformMcpToolDefinitions(): McpToolDef[] {
  return [
    {
      name: 'platform_mcp_list',
      description: [
        '列出 pi-bot 平台已接入的外部 MCP 服务及其工具（包含工具描述与参数 inputSchema，以及未连接或需 OAuth 登录的状态）。',
        '可传 `server` 或 `query` 精确筛选，避免一次返回过多工具定义；查到工具后用 `platform_mcp_call` 调用。',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          server: {
            type: 'string',
            description: '可选：只看指定的 MCP 服务名称。',
          },
          query: {
            type: 'string',
            description: '可选：按工具名或描述做不区分大小写的子串过滤。',
          },
          includeSchema: {
            type: 'boolean',
            description: '是否附带每个工具的 inputSchema，默认 true。',
          },
        },
      },
    },
    {
      name: 'platform_mcp_call',
      description: [
        '通过 pi-bot 平台代理调用已接入的外部 MCP 工具（复用平台已配置的 stdio/HTTP/OAuth 连接与凭据，兼容本机与远端通道如 cc-remote）。',
        '调用前请先用 `platform_mcp_list` 确认服务名、工具名及参数 schema；该调用受平台 `network` 安全策略与审批管控。',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          server: {
            type: 'string',
            description: '目标外部 MCP 服务名称（来自 platform_mcp_list）。',
          },
          tool: {
            type: 'string',
            description: '要调用的外部 MCP 工具原名。',
          },
          arguments: {
            type: 'object',
            description: '传递给目标工具的参数对象，默认 {}。',
          },
        },
        required: ['server', 'tool'],
      },
    },
  ];
}
