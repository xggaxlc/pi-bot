import { EventEmitter } from 'node:events';
import path from 'node:path';
import {
  createAgentSession,
  SessionManager,
  SettingsManager,
  DefaultResourceLoader,
  getAgentDir,
} from '@earendil-works/pi-coding-agent';
import { ProjectStorage, DEFAULT_BOTS } from './storage.js';
import { ModelManager } from './model-runtime.js';
import { AgentRole, ChatMessage, DelegatedTask, ServerEvent, ToolCallRecord, ThinkingLevel, BotProfile } from './types.js';
import {
  createReadTool,
  createWriteTool,
  createEditTool,
  createListDirTool,
  createRunCommandTool,
  createWebSearchTool,
  createDelegateTaskTool,
} from './tools/index.js';

export class AgentTeamCoordinator extends EventEmitter {
  private storage: ProjectStorage;
  private modelManager: ModelManager;
  private activeSessions: Map<string, any> = new Map(); // key: `${projectId}:${role}:${modelId}:${thinkingLevel}`
  private runningTasks: Set<string> = new Set();

  constructor(storage: ProjectStorage, modelManager: ModelManager) {
    super();
    this.storage = storage;
    this.modelManager = modelManager;
  }

  public broadcast(event: ServerEvent) {
    this.emit('event', event);
  }

  public resetProjectSessions(projectId: string) {
    for (const key of this.activeSessions.keys()) {
      if (key.startsWith(`${projectId}:`)) {
        const session = this.activeSessions.get(key);
        try {
          session?.dispose();
        } catch {}
        this.activeSessions.delete(key);
      }
    }
  }

  private getSystemPromptForRole(role: string, projectName: string, projectPath: string): string {
    const bot = this.storage.getBot(role) || DEFAULT_BOTS.find((b) => b.id === role);
    if (bot && bot.systemPrompt) {
      return `${bot.systemPrompt}

【当前物理运行上下文】
- 所属项目: ${projectName}
- 项目根目录: ${projectPath}
- 严谨务实，不凭空捏造不存在的文件，读写操作前尽量先审查。`;
    }

    if (role === 'pm') {
      return `你当前是项目【${projectName}】专属的【PM（产品经理/技术负责人）】。
项目物理根目录: ${projectPath}

【你的职责】
1. 深入倾听用户需求，提供高层次的系统设计、技术方案、架构规划与任务拆解。
2. ⚡【关键机制 - 异步非阻塞委派】：
   - 当遇到具体的代码编写、文件创建/修改、重构、命令执行或测试验证时，你【必须】调用工具 \`delegate_task\` 将子任务指派给 Dev、Tester 或其他专职 Bot。
   - 委派成功后，工具会返回任务已在后台启动。你【不需要也不应该】同步阻塞等待 Dev 执行完几分钟的代码，而是立即向用户汇报：“已将任务 #XXX 成功委派给 Dev，Dev 正在后台编写并执行代码。在此期间您可以继续与我交流其他想法、或者探讨后续规划。”
   - 严禁替 Dev 伪造虚假的代码修改过程，所有代码必须由 Dev 真实操作。
3. 语言友好、精炼、结构清晰。`;
    }

    if (role === 'dev') {
      return `你当前是项目【${projectName}】专属的【Developer（研发工程师）】。
项目物理根目录: ${projectPath}

【你的职责】
1. 负责具体的功能开发、Bug 修复、代码阅读与代码重构。
2. 熟练运用工具：
   - \`read_file\`：阅读项目源码文件；
   - \`write_file\`：创建或覆盖文件；
   - \`edit_file\`：精准替换已有文件中的代码段；
   - \`list_dir\`：列出目录结构；
   - \`run_command\`：在当前项目根目录下运行工程命令（如 npm test, git, build 等）。
3. 遵循代码整洁之道，每一步修改要严谨可靠，完成后给出清晰的交付报告。`;
    }

    // Default tester or general bot
    return `你当前是项目【${projectName}】专属的智能体助理【${role}】。
项目物理根目录: ${projectPath}

【你的职责】
1. 协助用户分析项目、执行命令与验证工作。
2. 针对需求进行专业解答与操作，输出结构清晰的交付报告。`;
  }

  private async getOrCreateSession(
    projectId: string,
    role: string,
    overrideModelId?: string,
    overrideThinkingLevel?: ThinkingLevel
  ) {
    const project = this.storage.getProject(projectId);
    if (!project) {
      throw new Error(`Project ${projectId} not found`);
    }

    const bot = this.storage.getBot(role) || DEFAULT_BOTS.find((b) => b.id === role);
    const configuredModelId = overrideModelId || bot?.modelId || project.roles?.[role]?.modelId;
    const targetThinking: ThinkingLevel = overrideThinkingLevel || bot?.thinkingLevel || project.roles?.[role]?.thinkingLevel || 'off';
    const sessionKey = `${projectId}:${role}:${configuredModelId || 'default'}:${targetThinking}`;

    if (this.activeSessions.has(sessionKey)) {
      const existing = this.activeSessions.get(sessionKey);
      try {
        existing?.setThinkingLevel(targetThinking as any);
      } catch {}
      return existing;
    }

    const model = this.modelManager.selectModelForRole(role as AgentRole, configuredModelId);
    const modelRuntime = this.modelManager.getRuntime();

    // Tools setup based on bot permissions
    const customTools: any[] = [];
    const toolNames: string[] = [];
    const allowedTools = bot?.tools || ['read_file', 'list_dir', 'web_search', 'run_command', 'write_file', 'edit_file'];

    if (allowedTools.includes('read_file')) {
      customTools.push(createReadTool(project.path));
      toolNames.push('read_file');
    }
    if (allowedTools.includes('list_dir')) {
      customTools.push(createListDirTool(project.path));
      toolNames.push('list_dir');
    }
    if (allowedTools.includes('web_search')) {
      customTools.push(createWebSearchTool());
      toolNames.push('web_search');
    }
    if (allowedTools.includes('write_file')) {
      customTools.push(createWriteTool(project.path));
      toolNames.push('write_file');
    }
    if (allowedTools.includes('edit_file')) {
      customTools.push(createEditTool(project.path));
      toolNames.push('edit_file');
    }
    if (allowedTools.includes('run_command')) {
      customTools.push(createRunCommandTool(project.path));
      toolNames.push('run_command');
    }
    if (allowedTools.includes('delegate_task') || role === 'pm') {
      const delegateTool = createDelegateTaskTool(async (params) => {
        return this.startDelegatedTask(project.id, role, params.targetRole, params.title, params.instructions);
      });
      customTools.push(delegateTool);
      toolNames.push('delegate_task');
    }

    const systemPrompt = this.getSystemPromptForRole(role, project.name, project.path);
    const loader = new DefaultResourceLoader({
      cwd: project.path,
      agentDir: getAgentDir(),
      systemPromptOverride: () => systemPrompt,
      appendSystemPromptOverride: () => [],
    });
    await loader.reload();

    const sessionDir = path.join(process.cwd(), 'data', 'projects', projectId, 'sessions', role);

    const { session } = await createAgentSession({
      cwd: project.path,
      model,
      thinkingLevel: targetThinking as any,
      modelRuntime,
      resourceLoader: loader,
      tools: toolNames,
      customTools,
      sessionManager: SessionManager.create(project.path, sessionDir),
      settingsManager: SettingsManager.inMemory(),
    });

    this.activeSessions.set(sessionKey, session);
    return session;
  }

  // Handle user sending message to a specific bot/role
  public async handleUserMessage(
    projectId: string,
    role: string,
    content: string,
    overrideModelId?: string,
    overrideThinkingLevel?: ThinkingLevel
  ): Promise<ChatMessage> {
    const project = this.storage.getProject(projectId);
    if (!project) throw new Error('Project not found');

    const bot = this.storage.getBot(role) || DEFAULT_BOTS.find((b) => b.id === role);

    // 1. Save user message
    const userMsg: ChatMessage = {
      id: 'msg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
      projectId,
      role: 'user',
      targetRole: role,
      content,
      timestamp: Date.now(),
    };
    this.storage.saveMessage(projectId, userMsg);
    this.broadcast({ type: 'message', projectId, data: userMsg });

    // 2. Prepare Assistant Message container
    const botMsgId = 'msg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const botMsg: ChatMessage = {
      id: botMsgId,
      projectId,
      role,
      targetRole: role,
      senderName: bot?.name || role,
      content: '',
      thinking: '',
      toolCalls: [],
      timestamp: Date.now(),
    };

    // Update status
    this.broadcast({
      type: 'agent_status',
      projectId,
      data: { role, status: 'busy' },
    });

    try {
      const session = await this.getOrCreateSession(projectId, role, overrideModelId, overrideThinkingLevel);

      const toolCallMap = new Map<string, ToolCallRecord>();

      const unsubscribe = session.subscribe((event: any) => {
        if (event.type === 'message_update') {
          const e = event.assistantMessageEvent;
          if (e.type === 'text_delta') {
            botMsg.content += e.delta;
            this.broadcast({
              type: 'message_chunk',
              projectId,
              data: { messageId: botMsgId, delta: e.delta, role },
            });
          } else if (e.type === 'thinking_delta') {
            botMsg.thinking = (botMsg.thinking || '') + e.delta;
            this.broadcast({
              type: 'message_chunk',
              projectId,
              data: { messageId: botMsgId, thinkingDelta: e.delta, role },
            });
          }
        } else if (event.type === 'tool_execution_start') {
          const rec: ToolCallRecord = {
            id: event.toolCallId || 'tc-' + Date.now(),
            name: event.toolName,
            params: event.args,
            status: 'running',
          };
          toolCallMap.set(rec.id, rec);
          botMsg.toolCalls = Array.from(toolCallMap.values());
          this.broadcast({
            type: 'tool_call',
            projectId,
            data: { messageId: botMsgId, toolCall: rec, role },
          });
        } else if (event.type === 'tool_execution_end') {
          const rec = toolCallMap.get(event.toolCallId);
          if (rec) {
            rec.status = event.isError ? 'error' : 'success';
            rec.result = event.result;
            rec.durationMs = event.durationMs;
            botMsg.toolCalls = Array.from(toolCallMap.values());
            this.broadcast({
              type: 'tool_call',
              projectId,
              data: { messageId: botMsgId, toolCall: rec, role },
            });
          }
        }
      });

      try {
        await session.prompt(content);
      } finally {
        unsubscribe();
      }

      this.storage.saveMessage(projectId, botMsg);
      this.broadcast({ type: 'message', projectId, data: botMsg });
      return botMsg;
    } catch (err: any) {
      console.error(`Error in session prompt for ${role}:`, err);
      botMsg.content += `\n[执行异常: ${err.message}]`;
      this.storage.saveMessage(projectId, botMsg);
      this.broadcast({ type: 'message', projectId, data: botMsg });
      return botMsg;
    } finally {
      this.broadcast({
        type: 'agent_status',
        projectId,
        data: { role, status: 'idle' },
      });
    }
  }

  // Start background asynchronous task delegation (PM/Bot -> Dev/Tester/Any Bot)
  public async startDelegatedTask(
    projectId: string,
    fromRole: string,
    targetRole: string,
    title: string,
    instructions: string
  ): Promise<{ taskId: string; message: string }> {
    const taskId = 'task-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const task: DelegatedTask = {
      id: taskId,
      projectId,
      title,
      description: instructions,
      fromRole,
      assignedTo: targetRole,
      status: 'pending',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      logs: [`[${new Date().toLocaleTimeString()}] 任务已由 ${fromRole.toUpperCase()} 创建并委派给 ${targetRole.toUpperCase()}`],
    };

    this.storage.saveTask(projectId, task);
    this.broadcast({ type: 'task_update', projectId, data: task });

    // Also record a communication bubble in the chat to make bot interaction explicit
    const delegationNotice: ChatMessage = {
      id: 'msg-del-' + Date.now().toString(36),
      projectId,
      role: fromRole,
      targetRole,
      content: `已将任务 **${title}** 委派给 @${targetRole.toUpperCase()} 并在后台独立执行。`,
      delegation: {
        taskId,
        fromRole,
        toRole: targetRole,
        title,
        instructions,
        status: 'delegated',
      },
      timestamp: Date.now(),
      taskId,
    };
    this.storage.saveMessage(projectId, delegationNotice);
    this.broadcast({ type: 'message', projectId, data: delegationNotice });

    // Launch background worker without awaiting!
    setImmediate(() => {
      this.executeBackgroundTask(task).catch((err) => {
        console.error(`Background task ${task.id} failed:`, err);
      });
    });

    return {
      taskId,
      message: `子任务 #${taskId} 已派发给 ${targetRole.toUpperCase()}，后台正在独立执行中。`,
    };
  }

  // Background worker for delegated tasks
  private async executeBackgroundTask(task: DelegatedTask) {
    if (this.runningTasks.has(task.id)) return;
    this.runningTasks.add(task.id);

    task.status = 'running';
    task.updatedAt = Date.now();
    task.logs.push(`[${new Date().toLocaleTimeString()}] ${task.assignedTo.toUpperCase()} 已接单并开始独立分析执行...`);
    this.storage.saveTask(task.projectId, task);
    this.broadcast({ type: 'task_update', projectId: task.projectId, data: task });

    this.broadcast({
      type: 'agent_status',
      projectId: task.projectId,
      data: { role: task.assignedTo, status: 'busy' },
    });

    try {
      const session = await this.getOrCreateSession(task.projectId, task.assignedTo);

      let taskOutput = '';
      const unsubscribe = session.subscribe((event: any) => {
        if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
          taskOutput += event.assistantMessageEvent.delta;
        } else if (event.type === 'tool_execution_start') {
          const log = `[${new Date().toLocaleTimeString()}] 调用工具: ${event.toolName} ${JSON.stringify(event.args || {})}`;
          task.logs.push(log);
          task.progress = `正在执行: ${event.toolName}`;
          task.updatedAt = Date.now();
          this.storage.saveTask(task.projectId, task);
          this.broadcast({ type: 'task_update', projectId: task.projectId, data: task });
        } else if (event.type === 'tool_execution_end') {
          const log = `[${new Date().toLocaleTimeString()}] 工具 ${event.toolName} 完成 (${event.durationMs || 0}ms)`;
          task.logs.push(log);
          task.updatedAt = Date.now();
          this.storage.saveTask(task.projectId, task);
          this.broadcast({ type: 'task_update', projectId: task.projectId, data: task });
        }
      });

      const promptText = `【来自 ${task.fromRole.toUpperCase()} 的委派任务 #${task.id}】
任务标题: ${task.title}
任务要求:
${task.description}

请使用你拥有的读写文件、命令执行等工具完成此任务。完成后请输出详尽的交付验收说明。`;

      try {
        await session.prompt(promptText);
      } finally {
        unsubscribe();
      }

      task.status = 'completed';
      task.result = taskOutput || '任务执行完毕，无额外输出。';
      task.completedAt = Date.now();
      task.updatedAt = Date.now();
      task.logs.push(`[${new Date().toLocaleTimeString()}] 任务执行完成！`);
      this.storage.saveTask(task.projectId, task);
      this.broadcast({ type: 'task_update', projectId: task.projectId, data: task });

      // Automatically post a notification from Dev back to PM and user
      const reportMsg: ChatMessage = {
        id: 'msg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
        projectId: task.projectId,
        role: task.assignedTo,
        targetRole: task.fromRole === 'user' ? 'pm' : (task.fromRole as AgentRole),
        content: `**[任务完成交付汇报]**
- **任务编号**：\`#${task.id}\`
- **任务名称**：${task.title}
- **执行角色**：${task.assignedTo.toUpperCase()}

**交付详情**：
${task.result}`,
        delegation: {
          taskId: task.id,
          fromRole: task.assignedTo,
          toRole: task.fromRole === 'user' ? 'pm' : (task.fromRole as AgentRole),
          title: task.title,
          instructions: task.description,
          status: 'completed',
        },
        taskId: task.id,
        timestamp: Date.now(),
      };
      this.storage.saveMessage(task.projectId, reportMsg);
      this.broadcast({ type: 'message', projectId: task.projectId, data: reportMsg });
    } catch (err: any) {
      task.status = 'failed';
      task.result = `任务异常失败: ${err.message}`;
      task.updatedAt = Date.now();
      task.logs.push(`[${new Date().toLocaleTimeString()}] 任务执行失败: ${err.message}`);
      this.storage.saveTask(task.projectId, task);
      this.broadcast({ type: 'task_update', projectId: task.projectId, data: task });
    } finally {
      this.runningTasks.delete(task.id);
      this.broadcast({
        type: 'agent_status',
        projectId: task.projectId,
        data: { role: task.assignedTo, status: 'idle' },
      });
    }
  }
}
