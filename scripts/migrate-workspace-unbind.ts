#!/usr/bin/env node
/**
 * 把 `bot.yaml` 里遗留的 `workspace` 解绑成 `null`（Bot 工作区固定为自己的 `bots/<id>/home`）。
 *
 * 只解绑、**不搬文件**：`~/Projects` 下的外部仓库一个字节都不动，旧 `<data>/workspaces/*.yaml` 注册表保留作回滚，
 * 每个被改写的 `bot.yaml` 先复制到 `<data>/backup/workspace-unbind-<时间戳>/`，并在同目录写 `manifest.json`
 * 记下「哪个 Bot 原来挂在哪」。
 *
 *   npm run migrate:workspace-unbind                    # 只打印计划，不写盘（默认）
 *   npm run migrate:workspace-unbind -- --apply         # 备份 → 置空 → 写 manifest
 *   npm run migrate:workspace-unbind -- --dry-run       # 显式声明不写盘（与默认等价）
 *
 * 幂等：`workspace` 已是 `null` / 不存在的不动；跑第二次计划为空、不产生新备份。
 * 平台启动时也会自动跑一次（同样幂等），这个脚本用于人工确认与排查。
 */
import path from 'node:path';
import { DATA_DIR } from '../src/config.js';
import { DomainStore } from '../src/domain/store.js';
import { createMigrations } from '../src/runtime/migrations.js';

const args = new Set(process.argv.slice(2));
if (args.has('--help') || args.has('-h')) {
  console.log('usage: npm run migrate:workspace-unbind -- [--apply|--dry-run]');
  process.exit(0);
}
const apply = args.has('--apply');

const store = new DomainStore();
const result = createMigrations({ store }).migrateLegacyWorkspacesToHome({ dryRun: !apply });

console.log(`[workspace-unbind] 数据目录：${DATA_DIR}`);
console.log(`[workspace-unbind] 模式：${apply ? 'APPLY' : 'DRY-RUN（未写盘）'}`);
console.log(`[workspace-unbind] 待解绑 ${result.changes.length} 个 Bot`);
for (const change of result.changes) {
  const where = change.legacyPath ?? 'missing（注册表里查不到，原值仅记在 manifest）';
  console.log(`  - ${change.botId}: workspace「${change.oldValue}」→ ${where}（${change.resolvedFrom}）`);
}
if (result.changes.length > 0) {
  console.log('[workspace-unbind] 外部目录不会被移动、复制或删除；旧 workspaces/*.yaml 保留作回滚。');
}
if (result.backupDir) console.log(`[workspace-unbind] 备份与 manifest：${path.relative(DATA_DIR, result.backupDir)}/`);
if (!apply && result.changes.length > 0) {
  console.log('[workspace-unbind] 确认无误后加 --apply 执行（会先备份被改写的 bot.yaml）');
}
