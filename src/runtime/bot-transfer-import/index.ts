/**
 * Bot 批量导入（跨实例迁移 v1）：预览（preview）与提交（commit）。
 *
 * 三段，一条比一条狠：
 *
 * 1. **预览**只读：把上传的 zip 在内存里解开（`util/zip-read.ts`，不落盘解压）、校验包格式与版本门、
 *    扫一遍包内 JSON 的密钥字段名，算出「源 id → 目标 id、是否改名、计数、逐只警告」，把原始 zip 存进
 *    `<data>/tmp/import/<token>.zip` 并回一个**单次使用、10 分钟过期**的 token。
 * 2. **提交**先备份：`bot.db` 与 `runtime.db` 各做一份 `VACUUM INTO` 到 `<data>/backups/import-<ts>/`
 *    （禁止 `copyFileSync`：WAL 库那样拷出来的是一份看着像、其实缺提交的文件），同目录写 `manifest.json`。
 *    备份失败一只都不建。
 * 3. **逐只创建**：白名单字段建 Bot → 写 SOUL / 记忆 / 技能 → 建空 DM 会话并在**一个** pi-durable 事务里
 *    按顺序 `appendEntry` 重建历史。某一只失败只清这一只新建的目录与会话（按新 id），其它只继续。
 *
 * 三条不可越的线：
 *
 * - **不直接开 `runtime.db`** 写正文：那是 pi-durable 的私有 schema，写路径只有 `tx.appendEntry`。
 *   （唯一例外是失败清理时删会话——依赖库没有删除 API，只能走 `delete-cascade.ts` 的既有路径。）
 * - **不写任何权限字段**：`security` / `approvalMode` / `plugins` / `maxDepth` / `defaultEnv` 一律用目标实例默认。
 * - **不覆盖目标实例的 `USER.md`**：全局用户画像是目标实例的资产，包里也没有它。
 */

export type { TransferImportDeps, TransferPreviewInput } from './types.js';
export { BotTransferError } from './errors.js';
export { transferTmpDir, sweepTransferTmpOnStartup } from './tmp.js';
export { sanitizeEntryUrls } from './sanitize.js';
export { parseTransferPackage } from './parse.js';
export { baseTargetId, allocateTargetId } from './ids.js';
export { IMPORT_BACKUP_KEEP, pruneImportBackups } from './backup.js';
export { TransferSessions } from './sessions.js';
