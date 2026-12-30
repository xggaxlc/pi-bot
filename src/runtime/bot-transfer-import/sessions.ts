import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { EntryDraft, EntryId } from '@earendil-works/pi-durable';
import { vacuumIntoInChild } from '../../cli/upgrade-backup.js';
import { botDir, botMemoryDir, botSkillsDir, ensureDir, PATHS } from '../../config.js';
import { BOT_TRANSFER_TOKEN_TTL_MS } from '../../contracts/bot-transfer.js';
import type {
  BotTransferCommitResponse,
  BotTransferPreviewBot,
  BotTransferPreviewResponse,
} from '../../contracts/bot-transfer.js';
import { BotIdExistsError } from '../../domain/store.js';
import type { BotConfig } from '../../domain/types.js';
import { writeTextAtomic } from '../../util/files.js';
import { currentPiBotVersion } from '../bot-transfer-export.js';
import { allocateImportBackupDir, pruneImportBackups } from './backup.js';
import { runWithImportBackupActivity } from '../backup-activity.js';
import { BotTransferError } from './errors.js';
import { allocateTargetId, resolveAcp, resolveGroup } from './ids.js';
import { log } from './internal.js';
import { conversationLossWarnings, parseTransferPackage } from './parse.js';
import { transferTmpDir } from './tmp.js';
import type { ParsedBot, ParsedPackage, TransferImportDeps, TransferPreviewInput } from './types.js';

const ctx: Context = BACKGROUND_CONTEXT;

// ------------------------------------------------------------------ 预览 / 提交

interface PendingTransfer {
  token: string;
  createdAt: number;
  expiresAt: number;
  /** `<data>/tmp/import/<token>.zip`。提交时重新读、重新校验。 */
  file: string;
  state: 'pending' | 'committing' | 'used';
}

/**
 * 预览 + 落 token。**不建任何 Bot、不写任何库**；唯一写的文件是 `<data>/tmp/import/<token>.zip`
 * （提交时要用它；进程重启后 token 失效，文件按过期清理）。
 */
export class TransferSessions {
  private readonly pending = new Map<string, PendingTransfer>();

  constructor(private readonly deps: TransferImportDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** 过期 token 连同临时文件一起清掉（`used` 的留到过期：重复提交要能回 409 而不是 400）；
   * 顺手扫掉上次进程留下的孤儿文件。 */
  private sweep(): void {
    const now = this.now();
    for (const [token, record] of this.pending) {
      if (record.expiresAt <= now) {
        this.pending.delete(token);
        this.removeFile(record.file);
      }
    }
    let names: string[];
    try {
      names = fs.readdirSync(transferTmpDir());
    } catch {
      return;
    }
    for (const name of names) {
      const file = path.join(transferTmpDir(), name);
      try {
        if (now - fs.statSync(file).mtimeMs > BOT_TRANSFER_TOKEN_TTL_MS) fs.rmSync(file, { force: true });
      } catch {
        /* 扫不掉就算了：下一轮再扫 */
      }
    }
  }

  private removeFile(file: string): void {
    try {
      fs.rmSync(file, { force: true });
    } catch (error) {
      log.warn(`删除导入临时文件失败：${file}`, error);
    }
  }

  /** 预览。抛 {@link BotTransferError}（路由按 `code` / `status` 回包）。 */
  async preview(input: TransferPreviewInput): Promise<BotTransferPreviewResponse> {
    this.sweep();
    const parsed = parseTransferPackage(input.zip);
    const now = this.now();
    const taken = new Set<string>();
    const bots: BotTransferPreviewBot[] = parsed.bots.map((bot) => this.planBot(bot, taken));

    const token = randomBytes(16).toString('hex');
    const dir = ensureDir(transferTmpDir());
    // 目录 0700 / 包 0600（m4 / MI-2）：临时包就是整份会话历史的压缩包（最长留 10 分钟），
    // 不能跟着数据目录的 umask 变成 0755 + 0644 让同机其它用户读。与导入备份同一口径。
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, `${token}.zip`);
    fs.writeFileSync(file, input.zip, { mode: 0o600 });
    this.pending.set(token, {
      token,
      createdAt: now,
      expiresAt: now + BOT_TRANSFER_TOKEN_TTL_MS,
      file,
      state: 'pending',
    });

    return {
      token,
      expiresAt: now + BOT_TRANSFER_TOKEN_TTL_MS,
      source: { piBotVersion: parsed.bundle.piBotVersion, exportedAt: parsed.bundle.exportedAt },
      bots,
      warnings: [
        `源版本 ${parsed.bundle.piBotVersion} 与目标 ${currentPiBotVersion()} 一致`,
        // 导出端写进包里的「降级了什么」（读不到的会话 / 跳过的技能文件）：不合并的话它们只留在源实例的日志里（M4）。
        ...(parsed.bundle.warnings ?? []),
        '只导入主对话：任务 / 分身 / 定时会话不在包内',
        '目标实例的 USER.md 已保留（不覆盖、不合并）',
        '权限设置未导入：security / plugins / maxDepth / defaultEnv 一律用目标实例默认',
      ],
    };
  }

  /** 一只 Bot 的预览：目标 id、改名、计数、逐只警告。 */
  private planBot(bot: ParsedBot, taken: Set<string>): BotTransferPreviewBot {
    const targetId = allocateTargetId(this.deps.store, bot.meta.id, taken);
    const warnings = ['权限设置未导入（security / plugins 用目标实例默认）'];
    const droppedAttachments = bot.meta.conversations.reduce((sum, item) => sum + item.dropped.attachments, 0);
    if (droppedAttachments > 0) warnings.push(`附件 ${droppedAttachments} 个未导入（文件不在包里，历史里只留引用）`);
    // B1：包里的链接只留本实例 upload 路径，其余在解析时已丢弃 —— 丢了多少必须说出来。
    if (bot.removedUrls > 0) {
      warnings.push(
        `有 ${bot.removedUrls} 处链接指向本实例之外（附件 / 扩展卡片里的 URL），已丢弃：不会渲染成可点链接`,
      );
    }
    // `head` / `edits` 现在按包内 `ref` 重映射到新 entry id；只有「引用不在包里」的才真丢，
    // 老包（导出端就丢了）的计数也要说（M4：丢了多少必须说出来）。
    warnings.push(...conversationLossWarnings(bot.conversations));
    const group = resolveGroup(this.deps.store, bot.meta.group);
    if (group.warning) warnings.push(group.warning);
    const acp = resolveAcp(bot.meta);
    if (acp.warning) warnings.push(acp.warning);
    // D268：工作目录注册表已下线；手工包里的 workspace 一律不导入，只留一句说明。
    if (bot.meta.workspace) {
      warnings.push(`工作目录注册表已下线（D268），workspace ${bot.meta.workspace} 不导入`);
    }
    for (const problem of bot.problems) warnings.push(`${problem}，导入时这一只将失败`);
    if (bot.meta.conversations.length > 1) {
      warnings.push(`包内有 ${bot.meta.conversations.length} 个会话，只重建最早的一个`);
    }
    return {
      sourceId: bot.meta.id,
      targetId,
      renamed: targetId !== bot.meta.id,
      name: bot.meta.name,
      counts: {
        memoryFiles: bot.memory.length,
        skills: bot.skills.length,
        conversations: bot.conversations.length,
        // 只有最早那一条会被重建（`importOne` 只取 `conversations[0]`）：数字不能读成「都会导入」（n2）。
        entries: bot.conversations[0]?.entries.length ?? 0,
      },
      warnings,
    };
  }

  /**
   * 提交：备份 → 逐只建 → 返回报告。token 单次使用：一进来就置 `committing`，第二次提交 409。
   * 已经建成的 Bot **不回滚**（报告里给出 created 列表，用户可自行删）；失败的那一只精确清理。
   * 备份都没做成就把 token 退回 `pending`：那一轮什么都没动，重试不该让用户重新上传。
   */
  async commit(input: { token: string; confirm: boolean }): Promise<BotTransferCommitResponse> {
    // 先查记录再扫：过期 token 要能回 `token_expired`（400），而不是被扫掉后变成「从未见过」。
    const record = this.pending.get(input.token);
    if (!record) {
      this.sweep();
      throw new BotTransferError('token_not_found', '预览已失效，请重新选择压缩包', 400);
    }
    if (record.state !== 'pending') {
      throw new BotTransferError('already_committed', '这一份预览已经提交过，不能重复提交', 409);
    }
    if (record.expiresAt <= this.now()) {
      this.pending.delete(input.token);
      this.removeFile(record.file);
      throw new BotTransferError('token_expired', '预览已过期（10 分钟），请重新选择压缩包', 400);
    }
    if (input.confirm !== true) {
      throw new BotTransferError('confirm_required', '导入需要二次确认：请求体里 confirm 必须是 true', 400);
    }
    this.sweep();
    record.state = 'committing';
    /** 过了备份这一步就算「用掉了」：之后再失败也已经动过库 / 目录，不能重放同一份 token。 */
    let consumed = false;

    try {
      let zip: Buffer;
      try {
        zip = fs.readFileSync(record.file);
      } catch {
        throw new BotTransferError('bad_zip', '上传的压缩包已不在临时目录，请重新选择', 400);
      }
      // 重新解析一次：提交路径不信任预览的结果（文件可能在磁盘上被换掉，计划也可能已经过期）。
      const parsed = parseTransferPackage(zip);
      const backup = await runWithImportBackupActivity(() => this.backup(parsed));
      consumed = true;
      const created: BotTransferCommitResponse['created'] = [];
      const failed: BotTransferCommitResponse['failed'] = [];
      const skipped: BotTransferCommitResponse['skipped'] = [];
      const taken = new Set<string>();
      const seenSourceIds = new Set<string>();

      for (const bot of parsed.bots) {
        if (bot.problems.length > 0) {
          failed.push({ sourceId: bot.meta.id, error: bot.problems.join('；') });
          continue;
        }
        if (seenSourceIds.has(bot.meta.id)) {
          skipped.push({ sourceId: bot.meta.id, reason: '包内出现重复的 Bot id，只导入第一只' });
          continue;
        }
        seenSourceIds.add(bot.meta.id);
        // `actualId` 在 Bot 真的建出来之后才赋值（`importOne` 的回调）：失败清理只能按**真的建了**的 id 走，
        // 建都没建起来时不该去动一个别人的 id。
        let actualId: string | undefined;
        try {
          actualId = await this.importOne(bot, allocateTargetId(this.deps.store, bot.meta.id, taken), taken, (id) => {
            actualId = id;
          });
          created.push({ sourceId: bot.meta.id, targetId: actualId });
        } catch (error) {
          log.error(`导入 Bot ${bot.meta.id} 失败`, error);
          if (actualId) await this.cleanup(actualId);
          // 正文不回内部细节（m1）：绝对路径 / 英文 errno 只进服务日志。可预期的 BotTransferError
          // 自己就是中文且不带路径，原样给用户。
          failed.push({
            sourceId: bot.meta.id,
            error:
              error instanceof BotTransferError
                ? error.message
                : '导入这只 Bot 失败（内部错误，详情见服务端日志）',
          });
        }
      }

      // 与 preview 的逐只说明对齐（M4/D1）：commit 的报告也要说清 head/edits 重映射失败 / 老包丢掉多少。
      const lossWarnings = conversationLossWarnings(parsed.bots.flatMap((bot) => bot.conversations));
      // B1：出口与 preview 对齐 —— 被丢掉的外部链接数必须出现在提交报告里。
      const removedUrls = parsed.bots.reduce((sum, bot) => sum + bot.removedUrls, 0);
      // M2：ACP 配置降级也要在提交报告里出现一次（逐只的说明在 preview 里）。
      const acpWarnings = parsed.bots
        .map((bot) => resolveAcp(bot.meta).warning)
        .filter((line): line is string => typeof line === 'string');
      return {
        created,
        failed,
        skipped,
        backup,
        warnings: [
          ...(parsed.bundle.warnings ?? []),
          ...acpWarnings,
          ...(removedUrls > 0
            ? [`有 ${removedUrls} 处链接指向本实例之外（附件 / 扩展卡片里的 URL），已丢弃：不会渲染成可点链接`]
            : []),
          ...lossWarnings,
          '目标实例的 USER.md 已保留（不覆盖、不合并）',
          '权限设置未导入（用目标实例默认）',
        ],
      };
    } finally {
      if (consumed) {
        // 留一条 `used` 记录到过期：同一个 token 再提交一次要能回 409（`already_committed`），
        // 而不是被当成「从未见过」回 400。临时包立刻删掉——它已经没用了。
        record.state = 'used';
        this.removeFile(record.file);
      } else {
        // 备份都没做成：一只都没建，把 token 退回可用，用户点重试就行（不必重新上传）。
        record.state = 'pending';
      }
    }
  }

  /**
   * 备份先行：`bot.db` 与 `runtime.db` 各一份 `VACUUM INTO`（子进程 + `integrity_check`，与升级 / 每日备份
   * 同一条路径），同目录写 `manifest.json`。任何一份失败就删掉这一轮的目录并抛 `backup_failed`——一只都不建。
   *
   * 目录 0700 / 文件 0600（m4）：里面是整库副本（含全部会话与凭据行），不该跟着数据目录的 umask 走。
   */
  private async backup(parsed: ParsedPackage): Promise<string> {
    const at = this.now();
    const dir = allocateImportBackupDir(at);
    ensureDir(dir);
    fs.chmodSync(dir, 0o700);
    try {
      for (const target of ['bot.db', 'runtime.db']) {
        const source = path.join(PATHS.data, target);
        if (!fs.existsSync(source)) continue;
        const copy = await vacuumIntoInChild(source, path.join(dir, target));
        if (copy.integrity !== undefined && copy.integrity !== 'ok') {
          throw new Error(`${target} 的备份 integrity_check 返回 ${copy.integrity || '空'}`);
        }
        fs.chmodSync(path.join(dir, target), 0o600);
      }
      writeTextAtomic(
        path.join(dir, 'manifest.json'),
        `${JSON.stringify(
          {
            at: new Date(at).toISOString(),
            sourceVersion: parsed.bundle.piBotVersion,
            exportedAt: parsed.bundle.exportedAt,
            bots: parsed.bundle.bots.map((bot) => ({ id: bot.id, name: bot.name })),
          },
          null,
          2,
        )}\n`,
      );
      fs.chmodSync(path.join(dir, 'manifest.json'), 0o600);
      // 只留最新 10 份：整库副本没有别的清理者（`pruneBackups` 只认 `.db` 文件，`MaintenanceService` 只管 daily）。
      pruneImportBackups();
      return dir;
    } catch (error) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (cleanupError) {
        log.warn(`清理失败的备份目录失败：${dir}`, cleanupError);
      }
      throw new BotTransferError(
        'backup_failed',
        `导入前的备份失败，一只都没有建：${error instanceof Error ? error.message : String(error)}`,
        500,
      );
    }
  }

  /**
   * 建一只：白名单字段建 Bot → 写记忆 / 技能 → 建空 DM 会话 → **一个事务**里重建历史。
   *
   * 顺序有讲究：目录与会话都在 `targetId` 名下，任何一步失败都由 {@link cleanup} 按这个 id 精确回收；
   * 不先建会话再写文件，是因为「有会话、没文件」的 Bot 会立刻出现在侧栏里且读不出人格。
   */
  private async importOne(
    bot: ParsedBot,
    targetId: string,
    taken: Set<string>,
    onCreated: (id: string) => void,
  ): Promise<string> {
    const { store } = this.deps;
    const group = resolveGroup(store, bot.meta.group);
    const acp = resolveAcp(bot.meta);
    const meta = bot.meta;

    let created: BotConfig | undefined;
    let candidate = targetId;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        created = store.createBot({
          id: candidate,
          name: meta.name,
          title: meta.title,
          avatar: { color: meta.avatar.color, icon: meta.avatar.icon, shape: meta.avatar.shape as never },
          soul: bot.soul,
          // ACP Bot 走外部智能体，`bot.yaml` 里的 model 不参与路由（与 `POST /api/bots` 同一口径：有 acpAgentId 就不给模型）。
          model: acp.acpAgentId ? undefined : (meta.model ?? undefined),
          fallbackModel: meta.fallbackModel ?? undefined,
          thinkingLevel: (meta.thinkingLevel ?? undefined) as never,
          ...(acp.acpAgentId
            ? {
                acpAgentId: acp.acpAgentId,
                ...(acp.acpModel ? { acpModel: acp.acpModel } : {}),
                ...(acp.acpThinkingLevel ? { acpThinkingLevel: acp.acpThinkingLevel } : {}),
              }
            : {}),
          group: group.group,
          // 白名单之外的一律不传：defaultEnv / maxDepth / plugins / security 用目标实例默认。
        });
        break;
      } catch (error) {
        if (!(error instanceof BotIdExistsError)) {
          // `createBot` 是「先写 bot.yaml、再写 SOUL.md」两步（`domain/store.ts`）：中间失败会留下一只有
          // bot.yaml、没 SOUL 的目录，长得像一只正常 Bot，而且 `onCreated` 还没跑过、外层不会清理它（m3）。
          // `candidate` 刚刚是空闲的（`allocateTargetId` 刚验过），所以按它清理不会碰到别人的 Bot。
          if (store.getBot(candidate) && !store.readSoul(candidate)) await this.cleanup(candidate);
          throw error;
        }
        // 预览之后有人抢先建了同名 Bot：顺延到下一个后缀，不失败。`taken` 要一起传（NI-2）：这一单里
        // 已经分配出去的 id 不能再给第二只，否则两只同时赖到「磁盘上还没有」的同一个候选名上。
        candidate = allocateTargetId(store, meta.id, taken);
      }
    }
    if (!created) throw new BotTransferError('import_failed', `Bot ${meta.id} 的目标 id 连续冲突，放弃`, 500);
    onCreated(candidate);

    for (const file of bot.memory) {
      const dest = path.resolve(botMemoryDir(candidate), file.rel);
      assertInside(path.resolve(botMemoryDir(candidate)), dest, file.rel);
      ensureDir(path.dirname(dest));
      writeTextAtomic(dest, file.text);
    }
    for (const skill of bot.skills) {
      const folder = path.resolve(botSkillsDir(candidate), skill.folder);
      assertInside(path.resolve(botSkillsDir(candidate)), folder, skill.folder);
      for (const file of skill.files) {
        const dest = path.resolve(folder, file.rel);
        assertInside(folder, dest, file.rel);
        ensureDir(path.dirname(dest));
        fs.writeFileSync(dest, file.data);
      }
    }

    // 只重建最早的 DM（包里正常只有一个；多个时前面的预览已经说明只导最早那条）。
    const [conversation] = bot.conversations;
    if (!conversation) return candidate;
    const thread = await this.deps.ensureDmThread(candidate);
    let written = 0;
    /** 源 `ref` → 目标实例的新 entry id（`appendEntry` 的返回值）。顺序重建，`head` 只会指向更早的条目。 */
    const remapped = new Map<string, EntryId>();
    let staleHead = 0;
    let staleEdits = 0;
    await this.deps.harness.commit(async (tx) => {
      for (const entry of conversation.entries) {
        const { kind, model, data, ref, head, edits } = entry;
        const draft: Record<string, unknown> = {
          kind,
          ...(model !== undefined ? { model } : {}),
          ...(data !== undefined ? { data } : {}),
        };
        if (head === 'self') draft.head = 'self';
        else if (head !== undefined) {
          const target = remapped.get(head);
          // 解析阶段已经按「引用不在包里」计过数；这里只保证绝不把源 id 写进新库。
          if (target !== undefined) draft.head = target;
          else staleHead += 1;
        }
        if (edits && edits.length > 0) {
          const kept: { target: EntryId; action: 'omit' | 'replace'; messages?: unknown[] }[] = [];
          for (const edit of edits) {
            const target = remapped.get(edit.target);
            if (target === undefined) {
              staleEdits += 1;
              continue;
            }
            kept.push(
              edit.action === 'replace'
                ? { target, action: 'replace', messages: edit.messages }
                : { target, action: 'omit' },
            );
          }
          if (kept.length > 0) draft.edits = kept;
        }
        const record = await tx.appendEntry(thread.id, draft as EntryDraft);
        // `ref` 只作包内引用键：记下本次分配的新 id，后面的 head / edits 用它替换。
        if (ref !== undefined) remapped.set(ref, record.id);
        written += 1;
      }
    }, ctx);
    if (staleHead > 0 || staleEdits > 0) {
      // 解析阶段把「引用不在包里」的都剔掉了：走到这里说明包被手改过或 ref 顺序不对（前瞻引用）。
      log.warn(
        `导入会话 ${conversation.meta.id} 时又丢了 ${staleHead} 条 head / ${staleEdits} 条 edits：引用的 entry 不在已重建的前文里`,
      );
    }
    if (written !== conversation.meta.entries) {
      throw new BotTransferError(
        'import_failed',
        `会话重建条数对不上：应写 ${conversation.meta.entries}，实际 ${written}`,
        500,
      );
    }
    return candidate;
  }

  /**
   * 失败清理：只动这一只新建的东西。
   *
   * 1. 会话：走 `purgeBotConversations`（既有的级联删除：`thread_index` 打标记 + 摘文档 + `runtime.db` 物理删）。
   *    依赖库没有删会话的 API，这是唯一一条不绕开它语义的路。
   * 2. 目录：`store.deleteBot` 进回收站（可恢复），目录还没成形（`bot.yaml` 没写出来）时直接删这一只。
   *
   * 两步都只按 `botId` 定位，绝不碰既有 Bot。
   */
  private async cleanup(botId: string): Promise<void> {
    try {
      await this.deps.purgeBotConversations(botId);
    } catch (error) {
      log.warn(`清理导入失败 Bot ${botId} 的会话失败`, error);
    }
    try {
      if (this.deps.store.getBot(botId)) this.deps.store.deleteBot(botId);
      else fs.rmSync(botDir(botId), { recursive: true, force: true });
    } catch (error) {
      log.warn(`清理导入失败 Bot ${botId} 的目录失败`, error);
    }
  }
}

/** 目标必须仍在 `root` 下（包内路径已经在读取器里查过一遍，这里是落盘前的最后一道）。 */
function assertInside(root: string, target: string, label: string): void {
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new BotTransferError('import_failed', `包内路径越界：${label}`, 500);
  }
}
