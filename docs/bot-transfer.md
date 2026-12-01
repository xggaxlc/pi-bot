# Bot 批量导出 / 导入（跨实例迁移）

设置 → **迁移** 里把多只 Bot 打包成一个 zip，在另一台 pi-bot 上上传预览、确认导入。v1 迁移「配置 + 内容 + DM 主对话」，**不带附件文件与权限设置**。

## 能带走什么

- **Bot 设置**：`name` / `title` / `avatar` / `model` / `fallbackModel` / `thinkingLevel` / `group` / `workspace` / `SOUL.md`。
- **记忆**：`memory/` 下的文件（`MEMORY.md`、`topics/`、`journal/`）。
- **私有技能**：`SKILL.md` 与脚本、资源；`.env`、含密钥字段的 JSON、文件名带反斜杠的文件会跳过并在包里写 warning。
- **DM 主对话**：每条 entry 只保留 `kind` / `model` / `data`；`head` / `edits` 引用旧 entry id，丢弃并计数。
- **不带**：附件文件（只统计引用数）、`security` / `approvalMode` / `plugins` / `defaultEnv` / `overrides`、目标实例的 `USER.md`、群聊与任务会话。

## 怎么用

1. **源实例**：设置 → 迁移 → 导出 Bot，勾选 Bot 与三项内容（记忆 / 技能 / 会话，默认全开），点导出下载 zip。
2. **目标实例**：同一页选 zip → 预览（源 id → 目标 id、是否改名、计数、逐只警告）→ 确认导入 → 查看 created / failed / skipped 与备份路径。
3. 导入前自动把 `bot.db` / `runtime.db` 用 `VACUUM INTO` 备份到 `<data>/backups/import-<时间>/`；**单只失败只清这一只新建的目录与会话**，既有 Bot 不动，其它只继续。

## 版本、冲突与限制

- 包只接受 `schemaVersion=1` 且 `piBotVersion` 与目标实例**完全一致**；版本不同直接 400 `version_mismatch`，不做转换（D24）。跨版本迁移先把两边升到同一版本。
- 同名 Bot 自动改成 `-2` / `-3`，**不覆盖**原 Bot；`name` 不改，只改 id。
- `workspace` / `group` 在目标实例不存在 → 置空 + 逐只 warning。
- 目标实例没有包里的模型时不会拒绝导入，但发消息会在运行期失败；导入后先在设置里补厂商或改模型。
- 预览 token **单次使用、10 分钟过期**；上传的包落 `<data>/tmp/import/`，提交或过期即删，服务启动时清空。服务重启后旧 token 失效，需要重新上传。
- 上限：压缩包 ≤ 100 MiB、解压总量 ≤ 512 MiB、文件数 ≤ 5000、单文件 ≤ 64 MiB、单文件压缩比 > 200:1 视为 zip 炸弹。

## 安全

- zip 在内存里校验，不落盘解压：路径穿越、绝对路径、反斜杠、重复路径、符号链接、ZIP64、加密、CRC 不对、压缩比异常全部拒绝。
- 上传先看 `Content-Length`；chunked 上传边读边数，超限立即中止，不把整个 body 读进内存再判。
- 密钥：包内所有 JSON（含技能）与 `.env` / `.env.*` / `*.env` 命中密钥键名即整包拒绝；导出端会把会话记录里的 `authorization` / `cookie` 等键**移除**并写 warning（源数据不动）。
- 会话重建只经 `platform.threads.ensureDmThread` 与单个 pi-durable `tx.appendEntry` 事务，不直接写 `runtime.db`。

## API

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| POST | `/api/bots/export` | JSON `{ids, include?}` | zip（`Content-Disposition` 文件名） |
| POST | `/api/bots/transfer/preview` | multipart 字段 `file` | `{token, expiresAt, source, bots[], warnings[]}` |
| POST | `/api/bots/transfer/commit` | JSON `{token, confirm: true}` | `{created[], failed[], skipped[], backup, warnings[]}` |

错误码与上限的唯一定义在 `src/contracts/bot-transfer.ts`；前端设置页在 `web/src/features/transfer/`。
