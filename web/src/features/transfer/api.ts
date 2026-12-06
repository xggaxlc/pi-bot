/**
 * Bot 批量导出 / 导入（跨实例迁移 v1）的三个 HTTP 入口（合同：`src/contracts/bot-transfer.ts`，路由：`src/routes/bot-transfer.ts`）。
 *
 * 为什么不全走 `api()`：
 * - 导出返回 **zip**，`api()` 会把响应体当 JSON / 文本解析；
 * - 预览是 **multipart**（字段 `file`），照抄 `lib/api/extensions.ts` 的 `importExtensionZip` 写法；
 * - 只有提交是 JSON，走 `api()`。
 *
 * 三处的错误形状一致（`{ error, code }` + `withErrorCode`），所以错误码能一路带到 `logic.transferErrorView`。
 */
import { api, withErrorCode } from '../../lib/api';
import type { TransferCommitResult, TransferInclude, TransferPreview } from './types';
import { defaultBundleFilename, downloadFilename, exportRequestBody, normalizeCommitResult, normalizePreview } from './logic';

/** 非 2xx：读 `{ error, code }`，把 code 挂到 `Error` 上（与 `api()` 同一条语义）。 */
async function responseError(res: Response): Promise<Error> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // 非 JSON 的错误页：只留状态码，别把整页 HTML 丢给用户。
    body = null;
  }
  const serverText = (body as { error?: unknown } | null)?.error;
  const message = typeof serverText === 'string' && serverText.trim() ? serverText.trim() : `HTTP ${res.status}`;
  return withErrorCode(new Error(message), body, res.status);
}

export interface ExportBotsResult {
  /** 整个 zip 的响应体。**不解析**，原样交给浏览器下载。 */
  blob: Blob;
  /** 由 `Content-Disposition` 解析（缺省用与服务端同形状的兜底名）。 */
  filename: string;
}

/**
 * `POST /api/bots/export`（JSON）→ zip。
 *
 * 只读接口：不写库、不写文件（规格 §3.1）。400 `invalid_ids` / 404 `bot_not_found` / 413
 * `export_too_large` 都通过 {@link responseError} 抛出（带 `code`）。
 */
export async function exportBotsZip(input: {
  ids: readonly string[];
  include: TransferInclude;
}): Promise<ExportBotsResult> {
  const res = await fetch('/api/bots/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(exportRequestBody(input.ids, input.include)),
  });
  if (!res.ok) throw await responseError(res);
  const blob = await res.blob();
  return {
    blob,
    filename: downloadFilename(res.headers.get('Content-Disposition'), defaultBundleFilename()),
  };
}

/**
 * `POST /api/bots/transfer/preview`（multipart，字段 `file`）→ 预览 + 单次 token。
 *
 * 包本身不落盘解压（后端在内存里读，规格 §6）；这里只把选中文件原样上传。400 的
 * `bad_zip` / `bad_schema` / `version_mismatch` / `zip_too_large` / `too_many_files` 都带 `code`。
 */
export async function previewTransferZip(file: File): Promise<TransferPreview> {
  const form = new FormData();
  form.append('file', file, file.name);
  const res = await fetch('/api/bots/transfer/preview', { method: 'POST', body: form });
  if (!res.ok) throw await responseError(res);
  let raw: unknown = null;
  try {
    raw = await res.json();
  } catch {
    raw = null;
  }
  return normalizePreview(raw);
}

/**
 * `POST /api/bots/transfer/commit`（JSON `{ token, confirm: true }`）→ 逐只结果 + 备份路径。
 *
 * 走 `api()`：JSON 进、JSON 出，错误正文（`confirm_required` / `token_expired` / `token_not_found`）由它抛。
 * 同一个 token 不允许重复提交（409），所以调用方在 pending 期间必须禁用按钮（`ImportPanel` 已做）。
 */
export async function commitTransfer(token: string): Promise<TransferCommitResult> {
  const raw = await api<unknown>('/api/bots/transfer/commit', {
    method: 'POST',
    body: { token, confirm: true },
  });
  return normalizeCommitResult(raw);
}
