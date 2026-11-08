import { DomainStore } from '../domain/store.js';

export function printBotHelp(): void {
  console.log(`
pi-bot bot - 智能体管理子命令

用法:
  pi-bot bot <subcommand> [options]

子命令:
  list                      列出所有已配置的智能体 (Bot)
  create <name> [options]   创建新智能体

选项:
  --soul, -s <text>         设定智能体人设与行为准则 (SOUL.md)
  --group, -g <groupId>     指定所属分组 ID
  --template, -t <tplId>    基于指定模板创建
  -h, --help                显示帮助信息
`);
}

export async function runBotCli(args: string[], storeInstance?: DomainStore): Promise<void> {
  const subcommand = args[0];
  const store = storeInstance ?? new DomainStore();

  if (!subcommand || subcommand === '-h' || subcommand === '--help' || subcommand === 'help') {
    printBotHelp();
    return;
  }

  if (subcommand === 'list') {
    const bots = store.listBots();
    if (bots.length === 0) {
      console.log('当前未找到任何智能体 (Bot)。');
      return;
    }
    console.log(`共有 ${bots.length} 个智能体 (Bot)：\n`);
    for (const b of bots) {
      const groupStr = b.group ? `[组: ${b.group}]` : '[未分组]';
      const modelStr = b.model ? `${b.model.provider}/${b.model.modelId}` : '系统默认模型';
      console.log(`- ${b.name} (${b.id}) ${groupStr} 模型: ${modelStr}`);
    }
    return;
  }

  if (subcommand === 'create') {
    const name = args[1];
    if (!name || name.startsWith('-')) {
      console.error('错误: 请提供智能体名称。用法: pi-bot bot create <name> [options]');
      process.exitCode = 1;
      return;
    }

    let soul: string | undefined;
    let group: string | undefined;
    let template: string | undefined;

    for (let i = 2; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--soul' || arg === '-s') {
        soul = args[++i];
      } else if (arg === '--group' || arg === '-g') {
        group = args[++i];
      } else if (arg === '--template' || arg === '-t') {
        template = args[++i];
      }
    }

    if (group && !store.getGroup(group)) {
      console.error(`错误: 分组「${group}」不存在。`);
      process.exitCode = 1;
      return;
    }

    if (template && !store.getTemplate(template)) {
      console.error(`错误: 模板「${template}」不存在。`);
      process.exitCode = 1;
      return;
    }

    try {
      let bot;
      if (template) {
        bot = store.createBotFromTemplate(template, { name, group, soul });
      } else {
        bot = store.createBot({ name, group, soul });
      }
      console.log(`✅ 成功创建智能体「${bot.name}」 (ID: ${bot.id})`);
      if (bot.group) console.log(`   所属分组: ${bot.group}`);
      if (soul) console.log(`   已写入自定义 SOUL.md`);
    } catch (error) {
      console.error(`错误: 创建智能体失败: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    return;
  }

  console.error(`未知子命令: ${subcommand}。使用 pi-bot bot --help 查看帮助。`);
  process.exitCode = 1;
}
