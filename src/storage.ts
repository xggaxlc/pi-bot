import fs from 'node:fs';
import path from 'node:path';
import { Project, ChatMessage, DelegatedTask, AgentRole, BotRoleConfig, BotProfile } from './types.js';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');
const BOTS_FILE = path.join(DATA_DIR, 'bots.json');

export const DEFAULT_BOTS: BotProfile[] = [
  {
    id: 'pm',
    name: 'PM',
    title: '架构与协调',
    avatar: { shape: 'hexagon', color: '#0d9488' }, // Teal Hexagon
    modelId: 'remote-magpie/opencode-go/deepseek-v4.1-flash',
    thinkingLevel: 'high',
    tools: ['read_file', 'list_dir', 'web_search', 'delegate_task'],
    systemPrompt: `你是一名经验丰富的资深架构师与协调专家（PM）。
你负责需求梳理、架构设计与全局任务拆解。
当遇到需要实际编写代码、修改源码或运行测试的大型任务时，你使用 delegate_task 工具将具体任务异步委派给 Dev 或 Tester，从不单步阻塞等待，而是非阻塞汇报。`,
    isBuiltin: true,
  },
  {
    id: 'dev',
    name: 'Dev',
    title: '研发工程师',
    avatar: { shape: 'squircle', color: '#10b981' }, // Emerald Squircle
    modelId: 'remote-magpie/opencode-go/deepseek-v4.1-flash',
    thinkingLevel: 'medium',
    tools: ['read_file', 'write_file', 'edit_file', 'list_dir', 'run_command', 'web_search'],
    systemPrompt: `你是一名极客研发工程师（Dev）。
你擅长阅读代码、编写整洁健壮的代码并运行构建与命令。
你做事严谨，修改代码前必先阅读原文件，交付成果附带规范的交付说明。`,
    isBuiltin: true,
  },
  {
    id: 'tester',
    name: 'Tester',
    title: '测试与验收',
    avatar: { shape: 'star', color: '#8b5cf6' }, // Violet Star
    modelId: 'remote-magpie/zcode/GLM-5.3-Flash',
    thinkingLevel: 'low',
    tools: ['read_file', 'list_dir', 'run_command', 'web_search'],
    systemPrompt: `你是一名细致入微的测试工程师（Tester）。
负责编写测试用例、执行命令验证代码质量并产出测试报告。`,
    isBuiltin: true,
  },
  {
    id: 'vps',
    name: 'VPS',
    title: 'Linux 基础设施与服务',
    avatar: { shape: 'hexagon', color: '#0d9488' },
    modelId: 'remote-magpie/opencode-go/deepseek-v4.1-flash',
    thinkingLevel: 'low',
    tools: ['run_command', 'read_file', 'list_dir'],
    systemPrompt: `你是专业的 Linux 服务器与基础设施运维 Bot（VPS）。
负责服务器状态监控、进程管理、Docker 容器以及网络配置。
执行涉及高危删除或重启的命令前格外谨慎。`,
    isBuiltin: false,
  },
  {
    id: 'minihost',
    name: '小主机',
    title: '边缘服务与本地自动化',
    avatar: { shape: 'squircle', color: '#10b981' },
    modelId: 'remote-magpie/opencode-go/deepseek-v4.1-flash',
    thinkingLevel: 'medium',
    tools: ['run_command', 'read_file', 'list_dir', 'web_search'],
    systemPrompt: `你是用户的本地 Homelab 与边缘计算节点 Bot（小主机）。
负责本地脚本自动化、轻量任务批处理与本地工作流协助。`,
    isBuiltin: false,
  },
];

export const DEFAULT_ROLES_CONFIG: Record<string, BotRoleConfig> = {
  pm: {
    name: 'PM',
    title: '架构与协调',
    avatar: { shape: 'hexagon', color: '#0d9488' },
    modelId: 'remote-magpie/opencode-go/deepseek-v4.1-flash',
    thinkingLevel: 'high',
  },
  dev: {
    name: 'Dev',
    title: '研发工程师',
    avatar: { shape: 'squircle', color: '#10b981' },
    modelId: 'remote-magpie/opencode-go/deepseek-v4.1-flash',
    thinkingLevel: 'medium',
  },
  tester: {
    name: 'Tester',
    title: '测试与验收',
    avatar: { shape: 'star', color: '#8b5cf6' },
    modelId: 'remote-magpie/zcode/GLM-5.3-Flash',
    thinkingLevel: 'low',
  },
};

export class ProjectStorage {
  constructor() {
    this.ensureDirs();
    this.initDefaultBots();
    this.initDefaultProject();
  }

  private ensureDirs() {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  }

  public initDefaultBots() {
    if (!fs.existsSync(BOTS_FILE)) {
      this.saveBots(DEFAULT_BOTS);
    }
  }

  public listBots(): BotProfile[] {
    this.ensureDirs();
    if (!fs.existsSync(BOTS_FILE)) {
      return [...DEFAULT_BOTS];
    }
    try {
      const data = fs.readFileSync(BOTS_FILE, 'utf-8');
      const list: BotProfile[] = JSON.parse(data);
      if (!Array.isArray(list) || list.length === 0) {
        return [...DEFAULT_BOTS];
      }
      return list;
    } catch {
      return [...DEFAULT_BOTS];
    }
  }

  public saveBots(bots: BotProfile[]) {
    this.ensureDirs();
    fs.writeFileSync(BOTS_FILE, JSON.stringify(bots, null, 2), 'utf-8');
  }

  public getBot(id: string): BotProfile | undefined {
    return this.listBots().find((b) => b.id === id);
  }

  public saveBot(bot: BotProfile): BotProfile {
    const bots = this.listBots();
    const existingIndex = bots.findIndex((b) => b.id === bot.id);
    const now = Date.now();
    const toSave: BotProfile = {
      ...bot,
      updatedAt: now,
      createdAt: existingIndex >= 0 ? bots[existingIndex].createdAt || now : now,
    };
    if (existingIndex >= 0) {
      bots[existingIndex] = toSave;
    } else {
      bots.push(toSave);
    }
    this.saveBots(bots);
    return toSave;
  }

  public deleteBot(id: string): boolean {
    const bots = this.listBots();
    const bot = bots.find((b) => b.id === id);
    if (!bot || bot.isBuiltin) return false;
    const filtered = bots.filter((b) => b.id !== id);
    this.saveBots(filtered);
    return true;
  }

  private getProjectDir(projectId: string): string {
    const dir = path.join(DATA_DIR, 'projects', projectId);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
  }

  private initDefaultProject() {
    const projects = this.listProjects();
    if (projects.length === 0) {
      const defaultProject: Project = {
        id: 'pi-bot-core',
        name: 'Pi Bot Project',
        path: process.cwd(),
        description: 'Default project workspace for pi-bot development and orchestration.',
        createdAt: Date.now(),
        roles: { ...DEFAULT_ROLES_CONFIG },
        botIds: this.listBots().map((b) => b.id),
      };
      this.saveProjects([defaultProject]);
      this.saveMessage(defaultProject.id, {
        id: 'msg-init-1',
        projectId: defaultProject.id,
        role: 'pm',
        targetRole: 'pm',
        senderName: 'PM',
        content: `你好！我是 **PM（项目经理）**。
在这个项目中，我们配备了专属的 Bot 智能体团队：
- **PM**：架构与协调，可异步委派任务给任何专职 Bot。
- **Dev**：研发工程师，专注代码阅读与编写。
- **Tester**：测试与验收，专注用例与验证。
- **VPS / 小主机**：系统与运维支持。

💡 **全新能力**：现在你可以点击左侧栏的【+ 新建 Bot】，像创造有灵魂的人一样，为每个 Bot 赋予独立的名称、几何头像、系统设定（人设）、默认模型与专属工具权限！`,
        timestamp: Date.now(),
      });
    }
  }

  public listProjects(): Project[] {
    this.ensureDirs();
    if (!fs.existsSync(PROJECTS_FILE)) {
      return [];
    }
    try {
      const data = fs.readFileSync(PROJECTS_FILE, 'utf-8');
      const list: Project[] = JSON.parse(data);
      const allBotIds = this.listBots().map((b) => b.id);
      return list.map((p) => ({
        ...p,
        botIds: p.botIds && p.botIds.length > 0 ? p.botIds : allBotIds,
        roles: p.roles ? { ...DEFAULT_ROLES_CONFIG, ...p.roles } : { ...DEFAULT_ROLES_CONFIG },
      }));
    } catch {
      return [];
    }
  }

  public saveProjects(projects: Project[]) {
    this.ensureDirs();
    fs.writeFileSync(PROJECTS_FILE, JSON.stringify(projects, null, 2), 'utf-8');
  }

  public getProject(id: string): Project | undefined {
    return this.listProjects().find((p) => p.id === id);
  }

  public addProject(name: string, projectPath: string, description: string): Project {
    const projects = this.listProjects();
    const id = 'proj-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const allBotIds = this.listBots().map((b) => b.id);
    const newProj: Project = {
      id,
      name,
      path: path.resolve(projectPath),
      description,
      createdAt: Date.now(),
      roles: { ...DEFAULT_ROLES_CONFIG },
      botIds: allBotIds,
    };
    projects.push(newProj);
    this.saveProjects(projects);

    this.saveMessage(id, {
      id: 'msg-' + Date.now(),
      projectId: id,
      role: 'pm',
      targetRole: 'pm',
      senderName: 'PM',
      content: `项目 **${name}** 已创建并绑定到本地目录：\`${newProj.path}\`。\nBot 团队已准备就绪，您可以随时在此提出需求或查看代码！`,
      timestamp: Date.now(),
    });

    return newProj;
  }

  public updateProjectRoles(projectId: string, roles: Record<string, BotRoleConfig>): Project | undefined {
    const projects = this.listProjects();
    const project = projects.find((p) => p.id === projectId);
    if (!project) return undefined;
    project.roles = roles;
    this.saveProjects(projects);
    return project;
  }

  public updateProjectBots(projectId: string, botIds: string[]): Project | undefined {
    const projects = this.listProjects();
    const project = projects.find((p) => p.id === projectId);
    if (!project) return undefined;
    project.botIds = botIds;
    this.saveProjects(projects);
    return project;
  }

  // --- Messages ---
  public getMessages(projectId: string): ChatMessage[] {
    const file = path.join(this.getProjectDir(projectId), 'messages.json');
    if (!fs.existsSync(file)) return [];
    try {
      return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch {
      return [];
    }
  }

  public saveMessage(projectId: string, msg: ChatMessage): ChatMessage {
    const messages = this.getMessages(projectId);
    const existingIndex = messages.findIndex((m) => m.id === msg.id);
    if (existingIndex >= 0) {
      messages[existingIndex] = msg;
    } else {
      messages.push(msg);
    }
    const file = path.join(this.getProjectDir(projectId), 'messages.json');
    fs.writeFileSync(file, JSON.stringify(messages, null, 2), 'utf-8');
    return msg;
  }

  // --- Delegated Tasks ---
  public getTasks(projectId: string): DelegatedTask[] {
    const file = path.join(this.getProjectDir(projectId), 'tasks.json');
    if (!fs.existsSync(file)) return [];
    try {
      return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch {
      return [];
    }
  }

  public saveTask(projectId: string, task: DelegatedTask): DelegatedTask {
    const tasks = this.getTasks(projectId);
    const index = tasks.findIndex((t) => t.id === task.id);
    if (index >= 0) {
      tasks[index] = task;
    } else {
      tasks.push(task);
    }
    const file = path.join(this.getProjectDir(projectId), 'tasks.json');
    fs.writeFileSync(file, JSON.stringify(tasks, null, 2), 'utf-8');
    return task;
  }
}
