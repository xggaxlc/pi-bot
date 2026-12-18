/** 外部 MCP 接入暴露的 8 个工具定义（tools/list）。 */
export function buildExternalMcpToolDefinitions(): Array<Record<string, unknown>> {
  return [
    {
      name: 'list_bots',
      description: '列出平台上可协作的 Bot（id、名称、定位）。',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'get_bot',
      description: '查看单个 Bot 的详细资料：分组、模型、思考等级、当前在跑/排队任务数等公开信息。',
      inputSchema: {
        type: 'object',
        properties: {
          botId: { type: 'string', description: '目标 Bot id，可用 list_bots 查看。' },
        },
        required: ['botId'],
      },
    },
    {
      name: 'send_message',
      description: '给指定 Bot 的主对话发一条单向消息，不打断当前轮。',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: '目标 Bot id，可用 list_bots 查看。' },
          text: { type: 'string', description: '消息正文。' },
        },
        required: ['to', 'text'],
      },
    },
    {
      name: 'assign_task',
      description:
        '给指定 Bot 派任务，创建后立即返回 taskId；之后用 wait_task 等待结果（单次最多 30 秒）、get_task 查看状态、cancel_task 取消。',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: '目标 Bot id，可用 list_bots 查看。' },
          title: { type: 'string', description: '一句话标题。' },
          spec: { type: 'string', description: '自包含的任务说明书：需求、验收标准、相关文件路径。' },
          priority: {
            type: 'string',
            enum: ['low', 'normal', 'high'],
            description: 'low / normal / high，默认 normal。',
          },
        },
      },
    },
    {
      name: 'get_task',
      description: '查看外部派出的任务摘要：id、标题、状态、目标 Bot、进度、结果或错误、创建时间等。',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'assign_task 返回的任务 id。' },
        },
        required: ['taskId'],
      },
    },
    {
      name: 'wait_task',
      description:
        '等待任务到达终态，单次最多 30 秒；已完成返回结果文本，失败/超时返回错误文本，取消返回已取消，未完成返回当前状态与继续等待提示。',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'assign_task 返回的任务 id。' },
        },
        required: ['taskId'],
      },
    },
    {
      name: 'cancel_task',
      description: '取消外部派出的任务（仅限外部接入来源的任务），可选的取消原因。',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'assign_task 返回的任务 id。' },
          reason: { type: 'string', description: '取消原因，缺省为「外部接入取消」。' },
        },
        required: ['taskId'],
      },
    },
    {
      name: 'message_task',
      description:
        '给外部派出的任务追加说明或改需求（仅限外部接入来源的任务）。默认 interrupt：未开跑时撤回派单，在跑时打断当前轮立即处理；steer 在下一个工具边界改计划；followUp 等这一轮结束再说。',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'assign_task 返回的任务 id。' },
          text: { type: 'string', description: '要追加的话，可以借此改需求。' },
          mode: {
            type: 'string',
            enum: ['interrupt', 'steer', 'followUp'],
            description:
              '默认 interrupt：未开跑时撤回派单，在跑时打断当前轮立即处理；steer 在下一个工具边界改计划；followUp 等这一轮结束再说。',
          },
        },
        required: ['taskId', 'text'],
      },
    },
  ];
}

