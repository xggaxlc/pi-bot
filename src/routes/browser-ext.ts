import type { Hono } from 'hono';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { createLogger } from '../log.js';
import { listEnvironments } from '../domain/environments.js';
import { matchBrowserExtRemoteMachine } from '../domain/browser-ext-origin.js';
import type { BrowserExtRelay } from '../runtime/browser-ext-relay.js';
import { parseJsonBody } from './http.js';
import {
  browserExtBuiltinVersion,
  browserExtPackageInfo,
  browserExtensionPackageRoot,
  buildBrowserExtPackage,
} from '../runtime/browser-ext-package.js';
import { browserExtVersionState } from '../runtime/version-compare.js';

const log = createLogger('browser-ext-route');

/** 浏览器扩展固定 ID（由 manifest `key` 决定，安装包信息与测试使用）。 */
export const BROWSER_EXT_ID = 'mkdjchmmpggknnjmnnijedpmfbnlgpgp';

export interface BrowserExtRouteDeps {
  relay: BrowserExtRelay;
  /** 扩展源目录；默认取部署仓库的 tools/browser-extension（测试可注入）。 */
  extensionDir?: string;
}

function extensionRoot(deps: BrowserExtRouteDeps): string {
  return deps.extensionDir ?? browserExtensionPackageRoot();
}

/** 远程机器展示名：只读现有 environments 注册信息，读不到就不标注（不影响状态接口）。 */
function remoteMachineNames(): { name: string; host: string }[] {
  try {
    return listEnvironments().map((env) => ({ name: env.name, host: env.host }));
  } catch (err) {
    log.warn('browser-ext status: environments unavailable', err);
    return [];
  }
}

/**
 * 浏览器扩展的平台侧 HTTP 面（都走全局登录鉴权 `authGuard`，扩展本身连的是 WS 中继）。
 * token 签发唯一入口是 `POST /api/auth/browser-pair`（见 routes/auth.ts），本文件只管管理面：
 *
 * - `GET /api/ext/status` → 全部未撤销资产与连接状态（含连接来源 remoteAddress/origin、命中的远程机器名、
 *   扩展上报的 `version` 与对照平台内置版本的 `versionState`），以及平台内置版本 `builtinVersion`。
 * - `POST /api/ext/assets/:assetId/rename` → 改名（只改显示名，不轮换 token）。
 * - `POST /api/ext/assets/:assetId/revoke` → 撤销资产（token 与现有连接立即失效）。
 * - `POST /api/ext/assets/cleanup-disconnected` → 用户主动清理：撤销全部未连接资产。
 * - `GET /api/ext/extension/info|download` → 扩展安装包信息与下载。
 *
 * 日志里不打印 token。
 */
const RENAME_BODY_SCHEMA = obj({ label: opt(str()) }, { open: true });

export function registerBrowserExt(app: Hono, deps: BrowserExtRouteDeps): void {
  // 扩展安装包：沿用全局登录鉴权（/api/* 默认受 authGuard 保护），不新增匿名下载面。
  app.get('/api/ext/extension/info', (c) => {
    try {
      return c.json({ ok: true, ...browserExtPackageInfo(extensionRoot(deps)) });
    } catch (err) {
      log.warn('browser-ext package info unavailable', err);
      return c.json({ ok: false, error: '扩展安装包暂不可用' }, 500);
    }
  });

  app.get('/api/ext/extension/download', (c) => {
    try {
      const pkg = buildBrowserExtPackage(extensionRoot(deps));
      c.header('Content-Type', 'application/zip');
      c.header('Content-Disposition', `attachment; filename="${pkg.filename}"`);
      c.header('Content-Length', String(pkg.buffer.length));
      c.header('Cache-Control', 'no-store');
      c.header('X-Content-Type-Options', 'nosniff');
      log.info(`downloaded browser-ext package ${pkg.filename} (${pkg.files.length} files, ${pkg.buffer.length} bytes)`);
      return c.body(pkg.buffer as unknown as ArrayBuffer);
    } catch (err) {
      log.warn('browser-ext package build failed', err);
      return c.json({ ok: false, error: '扩展安装包暂不可用' }, 500);
    }
  });

  app.get('/api/ext/status', (c) => {
    const machines = remoteMachineNames();
    // 内置版本只读一次 manifest：每条资产拿它比，设置页用它显示「最新版本」。
    const builtinVersion = browserExtBuiltinVersion(extensionRoot(deps)) ?? '';
    const assets = deps.relay.status().assets.map((asset) => ({
      ...asset,
      versionState: browserExtVersionState(asset.version, builtinVersion),
      ...(asset.origin === 'remote' && asset.remoteAddress
        ? { remoteMachineName: matchBrowserExtRemoteMachine(asset.remoteAddress, machines) }
        : {}),
    }));
    return c.json({
      ok: true,
      extId: BROWSER_EXT_ID,
      builtinVersion,
      assets,
    });
  });

  /**
   * 用户自助清理：撤销所有**未连接**的未撤销资产。
   * 只由用户在设置页点确认触发，平台不做任何自动/定时清理。
   */
  app.post('/api/ext/assets/cleanup-disconnected', (c) => {
    const connected = new Set(
      deps.relay.status().assets.filter((asset) => asset.connected).map((asset) => asset.assetId),
    );
    const targets = deps.relay.tokens
      .list()
      .filter((asset) => asset.revokedAt == null && !connected.has(asset.assetId));
    let revoked = 0;
    for (const asset of targets) {
      if (deps.relay.revokeAsset(asset.assetId)) revoked += 1;
    }
    log.info(`revoked ${revoked} disconnected browser asset(s) on user request`);
    return c.json({ ok: true, revoked });
  });

  app.post('/api/ext/assets/:assetId/rename', async (c) => {
    const assetId = (c.req.param('assetId') ?? '').trim();
    if (!assetId) return c.json({ ok: false, error: 'assetId 必填' }, 400);
    const body = await parseJsonBody(c, RENAME_BODY_SCHEMA, { fallback: {} });
    const label = typeof body.label === 'string' ? body.label : '';
    const result = deps.relay.renameAsset(assetId, label);
    if (!result.ok) {
      if (result.code === 'invalid_label') {
        return c.json({ ok: false, error: result.message, code: result.code }, 400);
      }
      if (result.code === 'revoked') {
        return c.json({ ok: false, error: result.message, code: result.code }, 409);
      }
      return c.json({ ok: false, error: result.message, code: result.code }, 404);
    }
    log.info(`renamed browser-ext asset ${assetId}`);
    return c.json({ ok: true, assetId, label: result.label });
  });

  app.post('/api/ext/assets/:assetId/revoke', (c) => {
    const assetId = (c.req.param('assetId') ?? '').trim();
    if (!assetId) return c.json({ ok: false, error: 'assetId 必填' }, 400);
    if (!deps.relay.revokeAsset(assetId)) return c.json({ ok: false, error: `未找到资产或已撤销：${assetId}` }, 404);
    log.info(`revoked browser-ext asset ${assetId}`);
    return c.json({ ok: true, assetId });
  });
}
