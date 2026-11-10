#!/usr/bin/env node
/**
 * 把 `bot.yaml` 里写成**路径**的 `workspace` 改写成工作目录 **id**（D142）。
 *
 * 背景：`workspace` 存的是 `<data>/workspaces/<id>.yaml` 的 id。生产上 9 个 Bot 被手写成了目录路径，
 * `getWorkspace()` 查不到，于是它们一直在自己的 home 里跑（没有仓库的 `AGENTS.md`、审批根和 `send_file` 根也不对）。
 * 解析层已经容错按 path 匹配（所以现在能用了），这个脚本负责把文件也改对。
 *
 *   npm run migrate:workspace-refs                    # 只打印计划，不写盘（默认）
 *   npm run migrate:workspace-refs -- --apply         # 备份 → 建缺失的工作目录 → 改写 bot.yaml
 *   npm run migrate:workspace-refs -- --dry-run       # 显式声明不写盘（与默认等价）
 *
 * 幂等：已是正确 id 的不动；跑第二次 `changes` 为空、不产生新备份、不建目录。
 * 只在 `PI_BOT_DATA`（默认 `~/.pi-bot`）指向的数据目录里动作，和服务器用的是同一套路径解析。
 * **不会**在启动时自动执行：什么时候在生产跑由人决定。
 */
import path from 'node:path';
import { DATA_DIR } from '../src/config.js';
import { DomainStore } from '../src/domain/store.js';
import { createMigrations } from '../src/runtime/migrations.js';

const args = new Set(process.argv.slice(2));
if (args.has('--help') || args.has('-h')) {
  console.log('usage: npm run migrate:workspace-refs -- [--apply|--dry-run]');
  process.exit(0);
}
const apply = args.has('--apply');

const store = new DomainStore();
const result = createMigrations({ store }).migrateWorkspaceRefs({ dryRun: !apply });

console.log(`[workspace-refs] 数据目录：${DATA_DIR}`);
console.log(`[workspace-refs] 模式：${apply ? 'APPLY' : 'DRY-RUN（未写盘）'}`);
console.log(`[workspace-refs] 待改写 ${result.changes.length} 个 Bot，跳过 ${result.skipped.length} 个`);
for (const change of result.changes) {
  const how = change.created ? '（新建 workspace）' : '（复用已有 workspace）';
  console.log(`  - ${change.botId}: ${change.oldValue} → ${change.newValue} ${how}`);
}
for (const skip of result.skipped) {
  console.log(`  ! ${skip.botId}: ${skip.value} 跳过（${skip.reason}：目录不存在，建工作目录没有意义）`);
}
for (const workspace of result.createdWorkspaces) {
  console.log(`  + workspace ${workspace.id}: name=${workspace.name} path=${workspace.path}`);
}
if (result.backupDir) console.log(`[workspace-refs] 备份：${path.relative(DATA_DIR, result.backupDir)}/`);
if (!apply && result.changes.length > 0) {
  console.log('[workspace-refs] 确认无误后加 --apply 执行（会先备份被改写的 bot.yaml）');
}
