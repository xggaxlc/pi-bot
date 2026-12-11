import type { Context, Hono } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { getEnvironment } from '../domain/environments.js';
import { createLogger } from '../log.js';
import type { BrowserExtAssetStatus, BrowserExtRelay } from '../runtime/browser-ext-relay.js';
import {
  browserExtPackageInfo,
  browserExtensionPackageRoot,
  buildBrowserExtPackage,
} from '../runtime/browser-ext-package.js';
import {
  isLoopbackAddress,
  sanitizeBrowserExtAssetLabel,
  sanitizeBrowserExtAssetTag,
} from '../runtime/browser-ext-tokens.js';
import type { BrowserExtTunnelManager } from '../runtime/browser-ext-tunnels.js';
import { parseJsonBody } from './http.js';

const log = createLogger('browser-ext-route');

/** 浏览器扩展固定 ID（由 manifest `key` 决定，网页配对经此 ID 给扩展发消息）。 */
export const BROWSER_EXT_ID = 'mkdjchmmpggknnjmnnijedpmfbnlgpgp';

export interface BrowserExtRouteDeps {
  relay: BrowserExtRelay;
  /** 远程浏览器隧道管理器；未启用远程功能时可为空。 */
  tunnels?: BrowserExtTunnelManager;
  /** 扩展源目录；默认取部署仓库的 tools/browser-extension（测试可注入）。 */
  extensionDir?: string;
}

function extensionRoot(deps: BrowserExtRouteDeps): string {
  return deps.extensionDir ?? browserExtensionPackageRoot();
}

export interface BrowserExtAssetView extends BrowserExtAssetStatus {
  machineName?: string;
  tunnelStatus?: 'disabled' | 'connecting' | 'established' | 'failed';
  remoteUrl?: string;
  attempts?: number;
}

function hostPort(c: Context): number | undefined {
  const raw = (c.req.header('host') ?? '').trim();
  if (!raw) return undefined;
  try {
    const url = new URL(`http://${raw}`);
    return url.port ? Number(url.port) : 80;
  } catch {
    return undefined;
  }
}

/** 真实连接地址；检查接口拿不到 socket（测试 app.request）时返回 undefined。 */
function remoteAddress(c: Context): string | undefined {
  try {
    const address = getConnInfo(c).remote.address;
    return typeof address === 'string' && address ? address : undefined;
  } catch {
    return undefined;
  }
}

function decorateAsset(asset: BrowserExtAssetStatus, tunnels: BrowserExtTunnelManager | undefined): BrowserExtAssetView {
  if (asset.machineId == null) return asset;
  const tunnel = tunnels?.statusFor(asset.assetId);
  const machine = getEnvironment(asset.machineId);
  const port = tunnel?.port ?? asset.tunnelPort;
  const lastError = asset.lastError ?? tunnel?.lastError;
  return {
    ...asset,
    machineName: machine?.name ?? asset.machineId,
    tunnelStatus: tunnel?.phase ?? (asset.enabled === false ? 'disabled' : 'failed'),
    ...(port != null ? { tunnelPort: port, remoteUrl: `http://127.0.0.1:${port}` } : {}),
    ...(tunnel ? { attempts: tunnel.attempts } : {}),
    ...(lastError ? { lastError } : {}),
  };
}

function assetView(deps: BrowserExtRouteDeps, assetId: string): BrowserExtAssetView | undefined {
  const asset = deps.relay.status().assets.find((a) => a.assetId === assetId);
  return asset ? decorateAsset(asset, deps.tunnels) : undefined;
}

/**
 * 浏览器扩展的平台侧 HTTP 面（都走全局登录鉴权 `authGuard`，扩展本身连的是 WS 中继）：
 *
 * 本机资产（旧行为不变）：
 * - `POST /api/ext/pairing` {label?, previousToken?, previousAssetId?} → 一次性配对 token（5 分钟窗口、首次连接消费），
 *   明文只在这一次返回，落盘只存哈希。网页一键配对拿到后经扩展消息送达浏览器。
 *   带上一轮 token 时按哈希复用原本机资产记录（同一浏览器重配不新增记录）。
 * - `POST /api/ext/pairing-token` {label?} → 长期资产 token（手动粘贴兜底，明文只返回一次）。
 * - `GET /api/ext/status` / `GET /api/ext/assets` → 资产列表与连接状态。
 * - `POST /api/ext/assets/:assetId/revoke` → 撤销资产（token 与现有连接立即失效）。
 * - `POST /api/ext/assets/cleanup-disconnected` → 用户主动清理：撤销全部未连接的本机资产。
 *
 * 远程资产：
 * - `POST /api/ext/assets` {label, tag?, machineId} → 手动预建资产；保存即待配对。
 * - `POST /api/ext/assets/:assetId/enable|disable` → 启停隧道（停用释放端口并作废旧 token）。
 * - `POST /api/ext/assets/:assetId/pairing` → 为预建资产签发一次性配对材料（不新建资产）。
 * - `DELETE /api/ext/assets/:assetId` → 删除资产（停隧道、断开连接、移除记录）。
 *
 * 远程浏览器在目标机打开 `http://127.0.0.1:<remotePort>` 后，平台页的
 * `POST /api/ext/pairing` 会按 Host 端口识别到预建资产并签发绑定该资产的 token，
 * 不会另建无绑定资产。
 *
 * 日志里不打印 token。
 */
export function registerBrowserExt(app: Hono, deps: BrowserExtRouteDeps): void {
  app.post('/api/ext/pairing', async (c) => {
    const body = await parseJsonBody<{ label?: unknown; previousToken?: unknown; previousAssetId?: unknown }>(c, {});
    const host = hostPort(c);
    const bound = deps.tunnels?.assetByHostPort(host);
    if (bound) {
      // 只接受经隧道 loopback 的接入；拿不到 socket（内部测试）时跳过来源校验。
      const source = remoteAddress(c);
      if (source != null && !isLoopbackAddress(source)) {
        deps.relay.tokens.setPairingState(
          bound.assetId,
          'failed',
          '配对来源不允许：远程浏览器只允许经隧道 loopback 地址发起配对。',
        );
        return c.json({ ok: false, error: '远程浏览器配对只允许经隧道 loopback 地址发起' }, 403);
      }
      const minted = deps.relay.mintPairingForAsset(bound.assetId);
      if (!minted) return c.json({ ok: false, error: `未找到可配对的远程资产：${bound.assetId}` }, 404);
      log.info(`minted a one-time browser-ext pairing token for prebuilt remote asset ${minted.assetId}`);
      return c.json({
        ok: true,
        assetId: minted.assetId,
        label: minted.label,
        token: minted.token,
        expiresAt: minted.expiresAt,
        extId: BROWSER_EXT_ID,
        wsPath: '/api/ext/ws',
        remote: true,
      });
    }

    // 隧道端口上不存在可用资产（停用/删除/撤销或隧道残留）时不得回退成新建本机资产。
    const known = deps.tunnels?.knownAssetByHostPort(host);
    if (known || deps.tunnels?.isTunnelPort(host)) {
      if (known) {
        deps.relay.tokens.setPairingState(known.assetId, 'failed', '该远程浏览器资产当前不可用，请先在平台页启用并重新配对。');
      }
      return c.json(
        { ok: false, error: '该端口对应的远程浏览器资产不可用或已停用，请先在平台页启用并重新配对' },
        409,
      );
    }

    const label = sanitizeBrowserExtAssetLabel(typeof body.label === 'string' ? body.label : undefined, '网页一键配对');
    // 同一浏览器重配：扩展带来上一次的长期 token（assetId 仅作查找提示），
    // 平台按哈希确认是原本机资产后复用记录并轮换 token；校验不通过就按原路径新建。
    const previousToken = typeof body.previousToken === 'string' ? body.previousToken : '';
    const previousAssetId = typeof body.previousAssetId === 'string' ? body.previousAssetId.trim() : '';
    const reused = previousToken
      ? deps.relay.reusePairingAsset(previousToken, previousAssetId || undefined)
      : undefined;
    const minted = reused ?? deps.relay.mintPairing(label);
    log.info(
      `minted a one-time browser-ext pairing token for asset ${minted.assetId} (${label})${reused ? ', reused previous local asset' : ''}`,
    );
    return c.json({
      ok: true,
      assetId: minted.assetId,
      label: minted.label,
      token: minted.token,
      expiresAt: minted.expiresAt,
      extId: BROWSER_EXT_ID,
      wsPath: '/api/ext/ws',
      ...(reused ? { reused: true } : {}),
    });
  });

  app.post('/api/ext/pairing-token', async (c) => {
    const body = await parseJsonBody<{ label?: unknown }>(c, {});
    const label = sanitizeBrowserExtAssetLabel(typeof body.label === 'string' ? body.label : undefined, '手动 token');
    const minted = deps.relay.mintAsset(label);
    log.info(`minted a browser-ext asset token for asset ${minted.assetId} (${label})`);
    return c.json({ ok: true, assetId: minted.assetId, label: minted.label, token: minted.token });
  });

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

  app.get('/api/ext/status', (c) =>
    c.json({
      ok: true,
      extId: BROWSER_EXT_ID,
      assets: deps.relay.status().assets.map((asset) => decorateAsset(asset, deps.tunnels)),
    }),
  );

  app.get('/api/ext/assets', (c) =>
    c.json({
      ok: true,
      assets: deps.relay.status().assets.map((asset) => decorateAsset(asset, deps.tunnels)),
    }),
  );

  /**
   * 用户自助清理：撤销所有**未连接的本机**资产记录（远程绑定资产不参与）。
   * 只由用户在设置页点确认触发，平台不做任何自动/定时清理。
   */
  app.post('/api/ext/assets/cleanup-disconnected', (c) => {
    const connected = new Set(
      deps.relay.status().assets.filter((asset) => asset.connected).map((asset) => asset.assetId),
    );
    const targets = deps.relay.tokens
      .list()
      .filter((asset) => asset.machineId == null && asset.revokedAt == null && !connected.has(asset.assetId));
    let revoked = 0;
    for (const asset of targets) {
      if (deps.relay.revokeAsset(asset.assetId)) revoked += 1;
    }
    log.info(`revoked ${revoked} disconnected local browser asset(s) on user request`);
    return c.json({ ok: true, revoked });
  });

  app.post('/api/ext/assets', async (c) => {
    const body = await parseJsonBody<{ label?: unknown; tag?: unknown; machineId?: unknown }>(c, {});
    const machineId = typeof body.machineId === 'string' ? body.machineId.trim() : '';
    if (!machineId) return c.json({ ok: false, error: '请选择要绑定的远程机器' }, 400);
    const machine = getEnvironment(machineId);
    if (!machine) return c.json({ ok: false, error: `远程机器不存在：${machineId}` }, 400);
    if (machine.enabled === false) return c.json({ ok: false, error: `远程机器已停用：${machine.name}` }, 400);
    const duplicate = deps.relay.tokens.list().find((a) => a.machineId === machineId);
    if (duplicate) return c.json({ ok: false, error: `该远程机器已添加浏览器：${machine.name}` }, 409);
    const label = sanitizeBrowserExtAssetLabel(
      typeof body.label === 'string' ? body.label : undefined,
      machine.name,
    );
    const tag = typeof body.tag === 'string' ? sanitizeBrowserExtAssetTag(body.tag) : undefined;
    const record = deps.relay.tokens.createRemoteAsset({ label, tag, machineId });
    await deps.tunnels?.startAsset(record.assetId);
    const view = assetView(deps, record.assetId);
    log.info(`created remote browser asset ${record.assetId} bound to machine ${machineId}`);
    return c.json({ ok: true, asset: view });
  });

  app.post('/api/ext/assets/:assetId/enable', async (c) => {
    const assetId = (c.req.param('assetId') ?? '').trim();
    if (!assetId) return c.json({ ok: false, error: 'assetId 必填' }, 400);
    const record = deps.relay.tokens.get(assetId);
    if (!record || record.machineId == null) {
      return c.json({ ok: false, error: `未找到远程浏览器资产：${assetId}` }, 404);
    }
    if (!deps.relay.tokens.setEnabled(assetId, true)) {
      return c.json({ ok: false, error: `无法启用资产：${assetId}` }, 400);
    }
    await deps.tunnels?.startAsset(assetId);
    return c.json({ ok: true, asset: assetView(deps, assetId) });
  });

  app.post('/api/ext/assets/:assetId/disable', async (c) => {
    const assetId = (c.req.param('assetId') ?? '').trim();
    if (!assetId) return c.json({ ok: false, error: 'assetId 必填' }, 400);
    const record = deps.relay.tokens.get(assetId);
    if (!record || record.machineId == null) {
      return c.json({ ok: false, error: `未找到远程浏览器资产：${assetId}` }, 404);
    }
    if (!deps.relay.tokens.setEnabled(assetId, false)) {
      return c.json({ ok: false, error: `无法停用资产：${assetId}` }, 400);
    }
    await deps.tunnels?.stopAsset(assetId);
    deps.relay.disconnectAsset(assetId, '该远程浏览器资产已停用，连接已断开。');
    log.info(`disabled remote browser asset ${assetId}`);
    return c.json({ ok: true, asset: assetView(deps, assetId) });
  });

  app.post('/api/ext/assets/:assetId/pairing', async (c) => {
    const assetId = (c.req.param('assetId') ?? '').trim();
    if (!assetId) return c.json({ ok: false, error: 'assetId 必填' }, 400);
    const record = deps.relay.tokens.get(assetId);
    if (!record || record.machineId == null) {
      return c.json({ ok: false, error: `未找到远程浏览器资产：${assetId}` }, 404);
    }
    if (record.enabled === false) return c.json({ ok: false, error: '该远程浏览器资产已停用' }, 409);
    if (record.tunnelPort == null) return c.json({ ok: false, error: '隧道尚未分配端口，请稍后重试' }, 409);
    const minted = deps.relay.mintPairingForAsset(assetId);
    if (!minted) return c.json({ ok: false, error: `无法为资产签发配对材料：${assetId}` }, 400);
    log.info(`minted a one-time pairing token for prebuilt remote asset ${assetId}`);
    return c.json({
      ok: true,
      assetId: minted.assetId,
      label: minted.label,
      token: minted.token,
      expiresAt: minted.expiresAt,
      extId: BROWSER_EXT_ID,
      wsPath: '/api/ext/ws',
      wsUrl: `ws://127.0.0.1:${record.tunnelPort}/api/ext/ws`,
      remoteUrl: `http://127.0.0.1:${record.tunnelPort}`,
    });
  });

  app.post('/api/ext/assets/:assetId/revoke', async (c) => {
    const assetId = (c.req.param('assetId') ?? '').trim();
    if (!assetId) return c.json({ ok: false, error: 'assetId 必填' }, 400);
    await deps.tunnels?.stopAsset(assetId);
    if (!deps.relay.revokeAsset(assetId)) return c.json({ ok: false, error: `未找到资产或已撤销：${assetId}` }, 404);
    log.info(`revoked browser-ext asset ${assetId}`);
    return c.json({ ok: true, assetId });
  });

  app.delete('/api/ext/assets/:assetId', async (c) => {
    const assetId = (c.req.param('assetId') ?? '').trim();
    if (!assetId) return c.json({ ok: false, error: 'assetId 必填' }, 400);
    if (!deps.relay.tokens.get(assetId, { includeRevoked: true })) {
      return c.json({ ok: false, error: `未找到资产：${assetId}` }, 404);
    }
    await deps.tunnels?.stopAsset(assetId);
    if (!deps.relay.forgetAsset(assetId)) return c.json({ ok: false, error: `删除资产失败：${assetId}` }, 404);
    log.info(`deleted browser-ext asset ${assetId}`);
    return c.json({ ok: true, assetId });
  });
}
