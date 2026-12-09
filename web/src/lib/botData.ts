/**
 * Bot 数据的两条「危险操作」的前端唯一来源（R-17 段 3 / D209）：**删除**（可选连对话一起删）与**导出 zip**。
 *
 * 后端两条路由段 1 / 段 2 就已经就绪（D196 / D204），本单只补入口，所以这里的形状是「一个 URL + 一句文案，
 * 全仓只出现一次」：
 * - 不勾「连对话一起删」时，删除的 URL 必须与 D204 之前**逐字相同**（`/api/bots/<id>`，`?purgeConversations`
 *   一个字都不能有）；勾了才拼 `?purgeConversations=1`（服务端只认真 / 假词表，别的字符串 400）。
 * - 导出 zip 的文件名**只用服务端响应头里的那个**（`Content-Disposition`）：段 1 的命名是
 *   `bot-export-<id>-<YYYY-MM-DD>.zip`，前端再拼一遍必然与服务端不一致（日期取谁的？时区？）。
 *
 * 用 `api()` 而不是裸 `fetch`（删除那条）：D204 的反控是「不传参数 = 今天的行为不变」，
 * 连请求头/请求体也不该顺手变，而 `api()` 就是今天那个调用通道。
 */
import { api } from './api';
import { t } from './i18n';

/** 勾选框上那句话（说人话：用户不认识 `purgeConversations`）。 */
export const PURGE_LABEL = '同时删除这个 Bot 的对话记录（不可恢复）';

/** 勾上之后**才**出现的那句危险说明（不勾就一个字都不出现）。 */
export const PURGE_WARNING =
  '这个 Bot 的所有会话正文会一并从数据库里删掉，找不回来。不勾就只删 Bot 本身，与以前一样。';

/** 确认按钮：不勾是普通删除，勾了必须一眼看出「不可恢复」。 */
export const DELETE_BUTTON_TEXT = '确认删除';
export const DELETE_PURGE_BUTTON_TEXT = '删除并清空对话';

/** 确认按钮那句话：两个状态各一句，组件与测试都从这拿。 */
export function getPurgeLabel(): string {
  return t('dialogs.botData.purgeLabel');
}

export function getPurgeHint(): string {
  return t('dialogs.botData.purgeHint');
}

export function deleteButtonText(purgeConversations: boolean): string {
  return purgeConversations ? t('dialogs.botData.deletePurgeBtn') : t('dialogs.botData.deleteBtn');
}

/**
 * 删除 Bot 的请求地址 —— **唯一**来源（`App.handleDeleteBot` 与测试都走这里，别在别处拼第二份）。
 *
 * `purgeConversations = false` 时返回的就是今天那个地址，逐字不差。
 */
export function deleteBotPath(botId: string, purgeConversations: boolean): string {
  const path = `/api/bots/${encodeURIComponent(botId)}`;
  return purgeConversations ? `${path}?purgeConversations=1` : path;
}

/**
 * 删（可选：连对话一起删）。失败时抛出服务端那句话（`api()` 已经把 `{error}` 提出来挂在 `Error.message`），
 * 由弹窗显示成一行错误 —— 删除失败时 Bot 还在原地，静默关掉弹窗会让人以为删掉了。
 */
export async function deleteBot(botId: string, purgeConversations: boolean): Promise<void> {
  await api(deleteBotPath(botId, purgeConversations), { method: 'DELETE' });
}

/** 导出 zip 的地址（`GET /api/bots/:id/export`，段 1 / D196）。 */
export function exportBotPath(botId: string): string {
  return `/api/bots/${encodeURIComponent(botId)}/export`;
}

/**
 * 从 `Content-Disposition` 里取文件名。**前端不另拼**。
 *
 * 认三种写法（服务端发的是第一种，另外两种是代理/框架可能改写的形状）：`filename="x.zip"`、`filename=x.zip`、
 * `filename*=UTF-8''x.zip`。取不到就返回 `null`，调用方**如实**知道自己用的是兜底名字（{@link exportBotZip} 的
 * `fromHeader`），不是「看起来像服务端给的」。
 */
export function exportFileName(header: string | null | undefined): string | null {
  if (!header) return null;
  const matched =
    /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header) ??
    /filename\s*=\s*"([^"]*)"/.exec(header) ??
    /filename\s*=\s*([^;]+)/.exec(header);
  if (!matched) return null;
  const raw = matched[1].trim();
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    // 服务端只发 `[A-Za-z0-9._-]`，本来没什么可解码的；解不开就是原文，别再抛一次。
    return raw;
  }
}

/** 落盘动作。抽成接口只为让测试不必造浏览器，默认实现是 DOM 那一份。 */
export interface DownloadSink {
  save(blob: Blob, filename: string): void;
}

/** 真浏览器：`<a download>` + object URL，点一下，然后回收。 */
export const domDownloadSink: DownloadSink = {
  save(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    // 下一个宏任务再回收：立刻 revoke 在个别浏览器里会打断刚开始的下载。
    setTimeout(() => URL.revokeObjectURL(url), 0);
  },
};

export interface BotExportFile {
  /** 实际交给浏览器的文件名。 */
  filename: string;
  /** `true` = 来自响应头（正常情况）；`false` = 服务端没发 `Content-Disposition`，用了兜底。 */
  fromHeader: boolean;
}

/**
 * 导出这个 Bot 的 zip 并交给浏览器下载。
 *
 * 文件名规则：**响应头优先**。头里没有时才用 `bot-export-<id>.zip` 兜底（这条路由不会走到，但浏览器不能
 * 凭空拿到一个文件名），并把 `fromHeader: false` 交回去 —— 界面照实显示它是兜底名字。
 */
export async function exportBotZip(botId: string, sink: DownloadSink = domDownloadSink): Promise<BotExportFile> {
  const response = await fetch(exportBotPath(botId));
  if (!response.ok) {
    let message = t('dialogs.botData.exportHttpError', { status: response.status });
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body?.error === 'string' && body.error.trim()) message = body.error;
    } catch {
      // 不是 JSON（网关的错误页）：用上面那句带状态码的人话，不吞掉这次失败。
    }
    throw new Error(message);
  }
  const fromHeader = exportFileName(response.headers?.get?.('content-disposition') ?? null);
  const blob = await response.blob();
  const filename = fromHeader ?? `bot-export-${botId.replace(/[^A-Za-z0-9._-]/g, '_')}.zip`;
  sink.save(blob, filename);
  return { filename, fromHeader: fromHeader !== null };
}
