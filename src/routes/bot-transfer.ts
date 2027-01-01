// Bot 批量导出 / 导入（跨实例迁移 v1）的路由（一域一文件，D129）。
//
// 三个接口，业务都在 `runtime/bot-transfer-*.ts`，这里只做请求形状、状态码与错误映射：
//
//   POST /api/bots/export              JSON  {ids, include}      → application/zip
//   POST /api/bots/transfer/preview    multipart（字段 file）    → token + 逐只预览
//   POST /api/bots/transfer/commit     JSON  {token, confirm}    → created / failed / skipped / backup
//
// 错误正文只给固定 `code` 与一句中文：包是用户从外面拿来的东西，任何解析器的原文都不该回给客户端。
import type { Hono } from 'hono';
import type { Context } from 'hono';
import {
  BOT_TRANSFER_LIMITS,
  BOT_TRANSFER_MAX_BOTS,
  isValidBotId,
} from '../contracts/bot-transfer.js';
import type { Conversation, Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import type { BotPurgeResult } from '../runtime/delete-cascade.js';
import { buildTransferBundle, transferExportFileName } from '../runtime/bot-transfer-export.js';
import { BotTransferError, TransferSessions } from '../runtime/bot-transfer-import.js';

export interface BotTransferRouteDeps {
  readonly db: Pick<BotDb, 'db'>;
  readonly store: DomainStore;
  readonly harnessInstance: Harness;
  ensureDmThread(botId: string): Promise<Conversation>;
  purgeBotConversations(botId: string, options?: { at?: number; createdBefore?: number }): Promise<BotPurgeResult>;
}
import { createLogger } from '../log.js';
import { createZip } from '../util/zip.js';
import {
  BodyTooLargeError,
  parseJsonBody,
  readStreamWithLimit as readStreamBounded,
} from './http.js';

const log = createLogger('bot-transfer');

/**
 * multipart 外框的开销（boundary / part 头 / CRLF）在几百字节级；给 64 KiB 的余量，
 * 免得一个**正好卡在上限**的包因为外框被拒（真超出的部分由 `readBundleZip` 自己的上限再拦一次）。
 */
const UPLOAD_FRAME_SLACK_BYTES = 64 * 1024;

/**
 * 边读边数：超过 `maxBytes` 立刻停止并丢掉剩下的流，返回拼好的字节（B2）。
 *
 * 单独提出来是为了能测：真把 100 MiB 流过来再断言 413 既慢又吃内存，而这里的分支与阈值是同一个。
 */
export async function readStreamWithLimit(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer> {
  try {
    return await readStreamBounded(stream, maxBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      throw new BotTransferError('zip_too_large', uploadTooLargeMessage(maxBytes), 413);
    }
    throw err;
  }
}

/**
 * 体积文案：`< 10 MB` 保留一位小数（向上取），其余取整。
 *
 * `Math.round(maxBytes / 1MiB)` 在阈值小于 1 MiB 时会写出「最大 0 MB」（只在单测的小阈值下出现，
 * 但读起来就像 bug）。正式阈值（100 MiB）两种写法都是「100 MB」，所以改的只是读数体验（NI-5）。
 */
function formatMegabytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return mib >= 10 ? `${Math.round(mib)}` : `${Math.ceil(mib * 10) / 10}`;
}

function uploadTooLargeMessage(maxBytes: number): string {
  return `上传体积超过上限（最大 ${formatMegabytes(maxBytes)} MB）`;
}

/**
 * 读上传的迁移包（B2）。
 *
 * 两条路：
 * 1. 有 `Content-Length`：先判体积，超了直接 413，**不读 body**（与 `routes/extensions.ts` 的 #446 m9 同一条教训：
 *    `formData()` 会把整个请求读进内存，等解析完再判 100 MiB 已经付过代价了）。
 * 2. 没有 `Content-Length`（chunked）：自己读 `c.req.raw.body`，边读边数，超限立刻停并丢掉剩下的流；
 *    没超限时把已读到的字节包成 `Response` 再走 `formData()`（multipart 解析还是交给平台）。
 */
async function readUploadForm(c: Context, maxBytes = BOT_TRANSFER_LIMITS.zipMaxBytes): Promise<FormData> {
  const limit = maxBytes + UPLOAD_FRAME_SLACK_BYTES;
  const declared = Number(c.req.header('content-length') ?? '');
  if (Number.isFinite(declared) && declared > limit) {
    throw new BotTransferError('zip_too_large', uploadTooLargeMessage(maxBytes), 413);
  }
  if (Number.isFinite(declared) && declared > 0) {
    return await c.req.formData();
  }

  const body = c.req.raw.body;
  if (!body) throw new BotTransferError('bad_zip', '请求没有正文', 400);
  const buffer = await readStreamWithLimit(body, limit);
  const headers = new Headers(c.req.raw.headers);
  return await new Response(new Uint8Array(buffer), { headers }).formData();
}

/** `include` 的开关与可选裁剪范围：只认布尔值与正整数范围，缺省时保持经典三件套形状。 */
function parseInclude(raw: unknown): {
  memory: boolean;
  skills: boolean;
  conversations: boolean;
  recentTopics?: number;
  recentDays?: number;
} {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const flag = (key: string): boolean => value[key] !== false;
  const conversations = flag('conversations');
  const positiveInt = (v: unknown, max: number): number | undefined => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
    const n = Math.floor(v);
    return n >= 1 ? Math.min(n, max) : undefined;
  };
  const recentTopics = conversations ? positiveInt(value.recentTopics, 1000) : undefined;
  const recentDays = conversations ? positiveInt(value.recentDays, 3650) : undefined;
  return {
    memory: flag('memory'),
    skills: flag('skills'),
    conversations,
    ...(recentTopics !== undefined ? { recentTopics } : {}),
    ...(recentDays !== undefined ? { recentDays } : {}),
  };
}

export function registerBotTransfer(app: Hono, platform: BotTransferRouteDeps): void {
  const sessions = new TransferSessions({
    store: platform.store,
    db: platform.db.db,
    harness: platform.harnessInstance,
    ensureDmThread: (botId) => platform.ensureDmThread(botId),
    purgeBotConversations: (botId) => platform.purgeBotConversations(botId),
  });

  // 启动清理（m7）不挂在这里（NI-4）：`registerBotTransfer()` 只注册路由，不该顺带删文件。
  // 清理在 `server.ts` 的启动序列里显式调 `sweepTransferTmpOnStartup()`（行为不变）。

  /**
   * 多选导出：`{ ids, include }` → 一个 zip（`bundle.json` + `bots/<id>/…`）。
   *
   * 只读路由。`ids` 的坏法（空 / 非数组 / 超过 50 只 / 不是合法 Bot id）都是 `invalid_ids`；任一 id 不存在整单 404
   * （导一半的包比没有更糟）。
   */
  app.post('/api/bots/export', async (c) => {
    // `null` 是合法 JSON：`parseJsonBody` 会原样返回，不兜一下就变成 `null.ids` 的 500（m2）。
    const body = (await parseJsonBody<Record<string, unknown>>(c, {})) ?? {};
    const rawIds = body.ids;
    if (
      !Array.isArray(rawIds) ||
      rawIds.length === 0 ||
      rawIds.length > BOT_TRANSFER_MAX_BOTS ||
      // 合法 id 才交给 `store.getBot()`：它是 `path.join(bots, id, 'bot.yaml')`，不过这一关就能
      // 用 `../../<x>` 从数据目录外面读文件（B1）。
      rawIds.some((id) => !isValidBotId(id))
    ) {
      return c.json(
        { error: `ids 必须是 1-${BOT_TRANSFER_MAX_BOTS} 个合法 Bot id 的数组`, code: 'invalid_ids' as const },
        400,
      );
    }
    const ids = [...new Set(rawIds as string[])];
    const bots: BotConfig[] = [];
    for (const id of ids) {
      const bot = platform.store.getBot(id);
      if (!bot) return c.json({ error: `Bot 不存在：${id}`, code: 'bot_not_found' as const }, 404);
      bots.push(bot);
    }

    const at = Date.now();
    let zip: Buffer;
    try {
      const bundle = await buildTransferBundle({
        bots,
        db: platform.db.db,
        harness: platform.harnessInstance,
        include: parseInclude(body.include),
        now: () => at,
      });
      zip = createZip(bundle.files, { now: new Date(at) });
      // M1：压缩后仍有上限（导入端只收 100 MB）。压缩率事先无从得知，所以这里宁可明确失败：
      // 让用户少选几只 / 关掉会话历史，也不返回一个目标实例必定拒收的包。
      if (zip.length > BOT_TRANSFER_LIMITS.zipMaxBytes) {
        return c.json(
          {
            error: `导出的压缩包 ${formatMegabytes(zip.length)} MB 超过导入上限 ${formatMegabytes(BOT_TRANSFER_LIMITS.zipMaxBytes)} MB：请少选几只 Bot 或关掉会话历史`,
            code: 'export_too_large' as const,
          },
          413,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error(`导出 ${ids.join(',')} 失败`, error);
      // `util/zip.ts` 的 4 GiB 上限：那是「不该由一个 HTTP 请求在内存里拼」的体量，回 413 而不是 500。
      if (/4 GiB/i.test(message)) {
        return c.json({ error: '导出的内容超过 4 GiB 上限，请少选几只', code: 'export_too_large' as const }, 413);
      }
      return c.json({ error: '导出失败', code: 'export_failed' as const }, 500);
    }

    return c.body(new Uint8Array(zip), 200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${transferExportFileName(at)}"`,
      'Content-Length': String(zip.length),
      'Cache-Control': 'no-store',
    });
  });

  /**
   * 预览：上传 zip → token + 逐只预览。**不建任何 Bot、不写库**；上传的包落 `<data>/tmp/import/<token>.zip`
   * 等提交时再用，token 单次使用、10 分钟过期。
   */
  app.post('/api/bots/transfer/preview', async (c) => {
    let formData: FormData;
    try {
      formData = await readUploadForm(c);
    } catch (error) {
      if (error instanceof BotTransferError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      return c.json({ error: '无效的 multipart 表单数据', code: 'bad_zip' as const }, 400);
    }
    const uploaded = formData.get('file');
    if (!uploaded || typeof uploaded === 'string') {
      return c.json({ error: '缺少上传文件字段 file（需为 .zip 迁移包）', code: 'bad_zip' as const }, 400);
    }
    if (uploaded.size <= 0) {
      return c.json({ error: '上传的压缩包为空', code: 'bad_zip' as const }, 400);
    }
    if (uploaded.size > BOT_TRANSFER_LIMITS.zipMaxBytes) {
      return c.json(
        {
          error: `压缩包体积超过上限（最大 ${formatMegabytes(BOT_TRANSFER_LIMITS.zipMaxBytes)} MB）`,
          code: 'zip_too_large' as const,
        },
        413,
      );
    }
    const zip = Buffer.from(await uploaded.arrayBuffer());
    try {
      return c.json(await sessions.preview({ zip }));
    } catch (error) {
      if (error instanceof BotTransferError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      log.error('预览迁移包失败', error);
      return c.json({ error: '解析迁移包失败', code: 'bad_schema' as const }, 400);
    }
  });

  /** 提交：`{token, confirm: true}`。token 单次使用，第二次 409；已建成的 Bot 不回滚（报告里有 created）。 */
  app.post('/api/bots/transfer/commit', async (c) => {
    // 同 export：字面量 `null` 是合法 JSON，不兜一下就变成 `null.token` 的 500（m2）。
    const body = (await parseJsonBody<Record<string, unknown>>(c, {})) ?? {};
    const token = typeof body.token === 'string' ? body.token : '';
    if (!token) {
      return c.json({ error: '缺少预览 token，请重新选择压缩包', code: 'token_not_found' as const }, 400);
    }
    try {
      return c.json(await sessions.commit({ token, confirm: body.confirm === true }));
    } catch (error) {
      if (error instanceof BotTransferError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      log.error('提交迁移包失败', error);
      return c.json({ error: '导入失败', code: 'import_failed' as const }, 500);
    }
  });
}
