/**
 * 浏览器扩展「抓请求」三个只读工具：列表 / 详情 / 导出 HAR。
 *
 * 数据由扩展侧常驻的调试会话采集（`sw/net.js`），平台这边只做参数校验、格式化与落盘。
 * 头在扩展侧**按原样缓冲、输出时才按开关打码**（`lib/net-logic.js` 的 `outputHeaders`），这里不再二次处理；
 * 页面回来的内容一律经 `wrapExternal` 包裹。
 */
import { defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import { renderPrompt } from '../prompts/render.js';
import type { PluginServices } from '../runtime/services.js';
import { BROWSER_HAR_PLAINTEXT_WARNING, browserSensitiveNotice } from '../contracts/browser-capability.js';
import { isBrowserRevealSensitive } from '../domain/browser-capability.js';
import { wrapExternal } from '../security/external-content.js';
import { asRecord, asString, errorResult, oneLine } from './browser-ext-format.js';
import { assetIdParam, callBrowser, tabIdParam, type EnvApi, type ToolCtx } from './browser-ext-kit.js';

/** HAR 落盘目录（相对工作区）：跟仓库的 `scratch/` 临时产物约定一致，不入库。 */
const HAR_DIR_SEGMENTS = ['scratch', 'browser-har'];
/** 临时 HAR 多久过期（下次导出时顺手清）。 */
const HAR_TTL_MS = 60 * 60 * 1000;

/** 路径是否落在给定目录内（分隔符按目录自身推断；拒绝 `..` 段）。 */
function isInsideDir(dir: string, target: string): boolean {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  const base = dir.endsWith(sep) ? dir.slice(0, -1) : dir;
  if (!base) return false;
  if (target === base) return true;
  const prefix = `${base}${sep}`;
  if (!target.startsWith(prefix)) return false;
  return !target.slice(prefix.length).split(/[\\/]/).includes('..');
}

function isoStamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

function durationText(ms: unknown): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '进行中';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
}

function headerLines(rows: Record<string, unknown>[]): string[] {
  if (rows.length === 0) return ['  （无）'];
  return rows.map((row) => `  ${asString(row.name)}: ${oneLine(asString(row.value), 400)}`);
}

// 注意：body 不在这里单独 wrapExternal——调用方会把「请求头/响应头/body」整块包一次，
// 免得出现「包裹里再套包裹」的嵌套边界（正文里的标签会被降级，但读起来很吵）。
function bodyBlock(label: string, body: Record<string, unknown>): string {
  const text = asString(body.text);
  const truncated = body.truncated === true;
  const totalLength = typeof body.totalLength === 'number' ? body.totalLength : text.length;
  const encoding = asString(body.encoding) === 'base64' ? '，base64 解码' : '';
  const head = `${label}（${totalLength} 字符${encoding}${truncated ? `，已截断为前 ${text.length} 字符` : ''}）：`;
  if (!text) return `${head}\n（空）`;
  return `${head}\n${text}`;
}

function formatNetworkList(result: Record<string, unknown>, reveal: boolean): ToolExecutionResult {
  const tabId = typeof result.tabId === 'number' ? String(result.tabId) : '?';
  const url = asString(result.url);
  const items = Array.isArray(result.items) ? result.items.map(asRecord) : [];
  const total = typeof result.total === 'number' ? result.total : items.length;
  const matched = typeof result.matched === 'number' ? result.matched : items.length;
  const newestSeq = typeof result.newestSeq === 'number' ? result.newestSeq : 0;
  const capacity = typeof result.capacity === 'number' ? result.capacity : 500;
  const head =
    `浏览器网络请求（tabId=${tabId}${url ? `，${oneLine(url, 200)}` : ''}）：` +
    `缓冲 ${total} 条（上限 ${capacity}），本次列出 ${items.length} 条（匹配 ${matched} 条）。`;
  if (items.length === 0) {
    const since = typeof result.since === 'number' && result.since > 0 ? result.since : 0;
    const filter = asRecord(result.filter);
    const hasFilter = Object.values(filter).some((value) => typeof value === 'string' && value.trim() !== '');
    let hint: string;
    if (total === 0) {
      hint =
        result.started === true
          ? '已开始记录这个标签页的网络请求。现在还没有请求：在页面上触发操作（点击/提交/刷新），或先 browser_navigate 打开要观察的页面，再调用本工具。'
          : '当前标签页还没有网络记录：先调用一次本工具开始记录，再触发页面请求。';
    } else if (since > 0) {
      hint = `since=${since} 之后还没有新请求（缓冲里共有 ${total} 条）。触发页面操作后再调用，或去掉 since 看全量。`;
    } else if (hasFilter) {
      hint = `按当前过滤条件没有匹配（缓冲里共有 ${total} 条）。放宽 filter 再试，或去掉 filter 看全部。`;
    } else {
      hint = `缓冲里共有 ${total} 条记录，但本次没有可列出的（可能刚好被清空）。再调用一次。`;
    }
    return {
      output: [{ type: 'text' as const, text: `${head}\n${hint}` }],
      details: { tabId, total, matched, newestSeq, since },
    };
  }
  const lines = items.map((row) => {
    const seq = typeof row.seq === 'number' ? `#${row.seq}` : '#?';
    const failed = asString(row.failed);
    const status =
      typeof row.status === 'number' && row.status > 0 ? String(row.status) : failed ? '失败' : '（未完成）';
    const type = asString(row.type) || 'other';
    const extra =
      (row.ws === true ? '（WebSocket）' : '') +
      (row.fromCache === true ? '（缓存）' : '') +
      (failed ? ` 失败原因：${oneLine(failed, 120)}` : '');
    return `- ${seq} ${asString(row.method) || 'GET'} ${oneLine(asString(row.url), 300)} → ${status} ${type} ${durationText(row.durationMs)}${extra}`;
  });
  const notes: string[] = [];
  if (result.limited === true) notes.push(`匹配 ${matched} 条，只列出最新 ${items.length} 条。`);
  if (newestSeq > 0) notes.push(`只看之后的新请求：since=${newestSeq}。`);
  notes.push('看单个请求的请求头/响应头/时序/body 用 browser_network_detail（seq 填 # 后面的序号）；整份导出用 browser_har。');
  notes.push(browserSensitiveNotice(reveal));
  return {
    output: [
      {
        type: 'text' as const,
        text: `${head}\n${wrapExternal(lines.join('\n'), { source: 'browser_ext', attrs: { url } })}\n${notes.join('\n')}`,
      },
    ],
    details: { tabId, total, matched, newestSeq },
  };
}

function formatNetworkDetail(result: Record<string, unknown>, reveal: boolean): ToolExecutionResult {
  const url = asString(result.url);
  const attrs = { url };
  const seq = typeof result.seq === 'number' ? `#${result.seq}` : '#?';
  const status = typeof result.status === 'number' && result.status > 0 ? String(result.status) : '（未完成）';
  const statusText = asString(result.statusText);
  const mimeType = asString(result.mimeType);
  const lines: string[] = [
    `${seq} ${asString(result.method) || 'GET'} ${oneLine(url, 300)}`,
    `状态：${status}${statusText ? ` ${statusText}` : ''} · 类型：${asString(result.type) || 'other'}` +
      `${mimeType ? ` · ${mimeType}` : ''} · 耗时：${durationText(result.durationMs)}`,
  ];
  if (asString(result.failed)) lines.push(`失败原因：${oneLine(asString(result.failed), 200)}`);
  if (result.fromCache === true) lines.push('来自缓存。');
  if (result.ws === true) {
    lines.push(
      `WebSocket：发送 ${String(result.framesSent ?? 0)} 帧 / 接收 ${String(result.framesReceived ?? 0)} 帧（帧内容不记录，只看握手与帧数）。`,
    );
  }
  const timing = asRecord(result.timing);
  const timingParts = ([
    ['排队', timing.queued],
    ['DNS', timing.dns],
    ['连接', timing.connect],
    ['TLS', timing.ssl],
    ['发送', timing.send],
    ['首字节', timing.ttfb],
  ] as Array<[string, unknown]>)
    .filter(([, value]) => typeof value === 'number')
    .map(([label, value]) => `${label} ${Math.round(value as number)}ms`);
  if (timingParts.length > 0) lines.push(`时序：${timingParts.join(' · ')}`);

  const pageData: string[] = [
    '请求头：',
    ...headerLines(Array.isArray(result.requestHeaders) ? result.requestHeaders.map(asRecord) : []),
    '响应头：',
    ...headerLines(Array.isArray(result.responseHeaders) ? result.responseHeaders.map(asRecord) : []),
  ];
  const requestBody = result.requestBody ? asRecord(result.requestBody) : null;
  if (requestBody) pageData.push(bodyBlock('请求体', requestBody));
  else if (asString(result.requestBodyError)) pageData.push(`请求体：拿不到（${oneLine(asString(result.requestBodyError), 200)}）`);
  else if (result.requestBodyOmitted === true) pageData.push('请求体：（无，非 POST 或没有提交内容）');
  const responseBody = result.responseBody ? asRecord(result.responseBody) : null;
  if (responseBody) pageData.push(bodyBlock('响应体', responseBody));
  else if (asString(result.responseBodyError)) {
    pageData.push(`响应体：拿不到（${oneLine(asString(result.responseBodyError), 200)}）`);
  }
  return {
    output: [
      {
        type: 'text' as const,
        text: `${lines.join('\n')}\n\n${wrapExternal(pageData.join('\n'), { source: 'browser_ext', attrs })}\n${browserSensitiveNotice(reveal)}`,
      },
    ],
    details: {
      seq: typeof result.seq === 'number' ? result.seq : null,
      url,
      status: typeof result.status === 'number' ? result.status : null,
    },
  };
}

/** 清掉过期 HAR（同目录、只认 `.har`）：临时产物不无限堆在工作区里。 */
async function cleanupExpiredHar(env: EnvApi, ctx: ToolCtx, dir: string, now: number): Promise<void> {
  const listed = await env.listDir(dir, ctx);
  if (listed.ok === false) return;
  for (const entry of listed.value) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.har')) continue;
    if (now - entry.mtimeMs < HAR_TTL_MS) continue;
    await env.remove(entry.path, { force: true }, ctx).catch(() => undefined);
  }
}

async function ensureNotEscapingSymlink(
  env: EnvApi,
  ctx: ToolCtx,
  realBase: string,
  targetPath: string,
  label: string,
): Promise<{ ok: true; realPath?: string } | { ok: false; message: string }> {
  if (typeof env.canonicalPath !== 'function') return { ok: true };
  const realRes = await env.canonicalPath(targetPath, ctx);
  if (realRes.ok) {
    if (!isInsideDir(realBase, realRes.value)) {
      return { ok: false, message: `${label}的真实路径不在工作区内（符号链接逃逸），已取消。` };
    }
    return { ok: true, realPath: realRes.value };
  }
  if (realRes.error.code !== 'not_found') {
    return { ok: false, message: `无法校验${label}真实路径（${realRes.error.code}），HAR 未落盘。` };
  }
  if (typeof env.fileInfo === 'function') {
    const infoRes = await env.fileInfo(targetPath, ctx);
    if (infoRes.ok && infoRes.value.kind === 'symlink') {
      return { ok: false, message: `${label}是悬空符号链接，拒绝写入，已取消。` };
    }
  }
  return { ok: true };
}

/** 把 HAR 写进工作区的临时目录（含 realpath 包含校验与悬空软链拦截），返回给模型看的相对路径。 */
async function writeHarToWorkspace(
  env: EnvApi,
  ctx: ToolCtx,
  harText: string,
  tabId: number,
): Promise<{ ok: true; display: string; absolute: string } | { ok: false; message: string }> {
  const rootRes = await env.absolutePath('.', ctx);
  if (rootRes.ok === false) return { ok: false, message: '无法确定当前工作区路径，HAR 未落盘。' };
  const root = rootRes.value;
  const dirRes = await env.joinPath([root, ...HAR_DIR_SEGMENTS], ctx);
  if (dirRes.ok === false) return { ok: false, message: '无法定位工作区临时目录，HAR 未落盘。' };
  const dir = dirRes.value;
  if (!isInsideDir(root, dir)) return { ok: false, message: 'HAR 目录不在工作区内，已取消。' };

  let realRoot: string | undefined;
  if (typeof env.canonicalPath === 'function') {
    const realRootRes = await env.canonicalPath(root, ctx);
    if (realRootRes.ok === false) {
      return { ok: false, message: `无法解析工作区真实路径（${realRootRes.error.code}），HAR 未落盘。` };
    }
    realRoot = realRootRes.value;
    for (let i = 1; i <= HAR_DIR_SEGMENTS.length; i += 1) {
      const segRes = await env.joinPath([root, ...HAR_DIR_SEGMENTS.slice(0, i)], ctx);
      if (segRes.ok === false) return { ok: false, message: '无法定位工作区临时目录，HAR 未落盘。' };
      const segCheck = await ensureNotEscapingSymlink(env, ctx, realRoot, segRes.value, 'HAR 目录');
      if (!segCheck.ok) return segCheck;
    }
  }

  const created = await env.createDir(dir, { recursive: true }, ctx);
  if (created.ok === false && created.error.code !== 'not_supported') {
    return { ok: false, message: `无法创建 HAR 目录（${created.error.code}），HAR 未落盘。` };
  }

  let realDir: string | undefined;
  if (realRoot) {
    const realDirRes = await env.canonicalPath(dir, ctx);
    if (realDirRes.ok === false) {
      return { ok: false, message: `无法校验 HAR 目录真实路径（${realDirRes.error.code}），HAR 未落盘。` };
    }
    if (!isInsideDir(realRoot, realDirRes.value)) {
      return { ok: false, message: 'HAR 目录的真实路径不在工作区内（符号链接逃逸），已取消。' };
    }
    realDir = realDirRes.value;
  }

  const name = `browser-har-${isoStamp(Date.now())}-tab${tabId}.har`;
  const fileRes = await env.joinPath([dir, name], ctx);
  if (fileRes.ok === false) return { ok: false, message: '无法定位 HAR 文件路径，HAR 未落盘。' };
  const file = fileRes.value;
  if (!isInsideDir(dir, file)) return { ok: false, message: 'HAR 路径越界，已取消。' };
  if (realDir) {
    const fileCheck = await ensureNotEscapingSymlink(env, ctx, realDir, file, 'HAR 文件');
    if (!fileCheck.ok) return fileCheck;
  }
  const written = await env.writeFile(file, harText, ctx);
  if (written.ok === false) return { ok: false, message: `HAR 写入失败（${written.error.code}）。` };
  await cleanupExpiredHar(env, ctx, dir, Date.now());
  return { ok: true, display: `${HAR_DIR_SEGMENTS.join('/')}/${name}`, absolute: file };
}

/**
 * 三个只读工具（不进 `BROWSER_WRITE_TOOLS`、不弹审批）。`services` 只用来下发命令。
 */
export function createBrowserExtNetworkTools(services: PluginServices) {
    const networkTool = defineTool({
      name: 'browser_network',
      deferred: true,
      description: renderPrompt('tools/browser_network'),
      parameters: obj({
        filter: opt(
          obj(
            {
              url: opt(str({ description: '可选。URL 包含的子串（不区分大小写）。' })),
              method: opt(str({ description: '可选。请求方法，如 GET / POST。' })),
              status: opt(str({ description: '可选。状态码或范围：200、2xx、>=400、400-499。' })),
              type: opt(
                str({
                  description:
                    '可选。请求类型：xhr / fetch / document / script / stylesheet / image / font / media / websocket / other。',
                }),
              ),
            },
            { description: '可选。过滤条件：url/method/status/type 取交集；不传就是全部。' },
          ),
        ),
        since: opt(num({ description: '可选。只列序号大于它的请求（增量轮询用返回里的 newestSeq）。' })),
        limit: opt(num({ description: '可选。最多返回几条（默认 20，上限 100）；超出时给最新的那些。' })),
        tabId: tabIdParam,
        assetId: assetIdParam,
      }),
      execute: async (rawArgs, api) => {
        const args = (rawArgs ?? {}) as Record<string, unknown>;
        // 开关现读：设置一改，下一次调用就换口径（不需要重启进程）。
        const reveal = isBrowserRevealSensitive();
        const res = await callBrowser(services, api, 'network', {
          filter: args.filter,
          since: args.since,
          limit: args.limit,
          revealSensitive: reveal,
          tabId: args.tabId,
          assetId: args.assetId,
        });
        return res.ok ? formatNetworkList(res.result, reveal) : errorResult(res.message);
      },
    });

    const networkDetailTool = defineTool({
      name: 'browser_network_detail',
      deferred: true,
      description: renderPrompt('tools/browser_network_detail'),
      parameters: obj({
        seq: num({ description: '列表里 # 后面的序号（正整数，仅本次记录内有效）。' }),
        bodyLimit: opt(num({ description: '可选。响应体最多返回多少字符，默认 65536，上限 524288。' })),
        tabId: tabIdParam,
        assetId: assetIdParam,
      }),
      execute: async (rawArgs, api) => {
        const args = (rawArgs ?? {}) as Record<string, unknown>;
        const seq = typeof args.seq === 'number' ? args.seq : Number(args.seq);
        if (!Number.isFinite(seq) || seq <= 0) {
          return errorResult('browser_network_detail 需要 seq：填 browser_network 列表里 # 后面的序号。');
        }
        const reveal = isBrowserRevealSensitive();
        const res = await callBrowser(services, api, 'networkDetail', {
          seq: Math.floor(seq),
          bodyLimit: args.bodyLimit,
          revealSensitive: reveal,
          tabId: args.tabId,
          assetId: args.assetId,
        });
        return res.ok ? formatNetworkDetail(res.result, reveal) : errorResult(res.message);
      },
    });

    const harTool = defineTool({
      name: 'browser_har',
      deferred: true,
      description: renderPrompt('tools/browser_har'),
      parameters: obj({ tabId: tabIdParam, assetId: assetIdParam }),
      execute: async (rawArgs, api, ctx) => {
        const args = (rawArgs ?? {}) as { tabId?: number; assetId?: string };
        const env = api.env;
        if (!env) return errorResult('当前会话没有文件执行环境，无法把 HAR 写到工作区。');
        const reveal = isBrowserRevealSensitive();
        const res = await callBrowser(services, api, 'har', {
          revealSensitive: reveal,
          tabId: args.tabId,
          assetId: args.assetId,
        });
        if (!res.ok) return errorResult(res.message);
        const har = res.result.har;
        if (!har || typeof har !== 'object') return errorResult('浏览器扩展没有返回 HAR 内容。');
        const entries = typeof res.result.entries === 'number' ? res.result.entries : 0;
        const tabId = typeof res.result.tabId === 'number' ? res.result.tabId : 0;
        const written = await writeHarToWorkspace(env, ctx, `${JSON.stringify(har)}\n`, tabId);
        if (!written.ok) return errorResult(written.message);
        return {
          output: [
            {
              type: 'text' as const,
              text:
                `已导出 HAR 1.2：${written.display}（${entries} 条记录，tabId=${tabId}）。` +
                '可直接拖进 Chrome DevTools 的 Network 面板或其它 HAR 分析工具；文件含请求/响应头与 URL，' +
                (reveal
                  ? `${BROWSER_HAR_PLAINTEXT_WARNING}（开关已打开，Cookie / Authorization 等是明文；`
                  : '敏感头值已脱敏（要明文请先在 设置 → 浏览器 打开「显示完整敏感信息」；') +
                '响应体未内嵌（要看 body 用 browser_network_detail）。临时文件 1 小时后由下一次导出顺手清理。\n' +
                browserSensitiveNotice(reveal),
            },
          ],
          details: { path: written.absolute, displayPath: written.display, entries, tabId, sensitiveRevealed: reveal },
        };
      },
    });

  return [networkTool, networkDetailTool, harTool];
}
