import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { KernelExternalMcpHostTools } from 'pi-bot/kernel';
import {
  DEFAULT_BASH_TIMEOUT_SEC,
  KNOWN_EXTERNAL_MCP_TOOL_NAMES,
  MAX_ALLOWED_ROOTS,
  MAX_BASH_TIMEOUT_SEC,
  MIN_BASH_TIMEOUT_SEC,
  createClosedSettings,
  createDefaultSettings,
} from '../shared/catalog.js';
import type { AllowedRootEntry, ExternalMcpToolsSettings } from '../shared/types.js';
import { validateAllowedRootPath } from './path-guard.js';

const SETTINGS_KEY = 'settings';

export class ExternalMcpToolsStore {
  private readonly db: DatabaseSync;
  private readonly hostTools?: KernelExternalMcpHostTools;

  constructor(db: DatabaseSync, hostTools?: KernelExternalMcpHostTools) {
    this.db = db;
    this.hostTools = hostTools;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  getSettings(): ExternalMcpToolsSettings {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(SETTINGS_KEY) as { value?: unknown } | undefined;
    if (!row) return createDefaultSettings();
    if (typeof row.value !== 'string' || !row.value.trim()) return createClosedSettings();
    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return createClosedSettings();
      }
      return this.normalizeStored(parsed as Record<string, unknown>);
    } catch {
      return createClosedSettings();
    }
  }

  isToolEnabled(name: string): boolean {
    if (!KNOWN_EXTERNAL_MCP_TOOL_NAMES.has(name)) return false;
    const settings = this.getSettings();
    return settings.masterEnabled === true && settings.enabledTools[name] === true;
  }

  saveSettings(patch: unknown): { ok: true; settings: ExternalMcpToolsSettings } | { ok: false; error: string } {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, error: '请求体必须是 JSON 对象' };
    }
    const input = patch as Record<string, unknown>;
    const current = this.getSettings();

    const masterEnabled =
      input.masterEnabled === undefined
        ? current.masterEnabled
        : typeof input.masterEnabled === 'boolean'
          ? input.masterEnabled
          : null;
    if (masterEnabled === null) {
      return { ok: false, error: 'masterEnabled 必须是布尔值' };
    }

    let bashTimeoutSec = current.bashTimeoutSec;
    if (input.bashTimeoutSec !== undefined) {
      const rawTimeout = Number(input.bashTimeoutSec);
      if (!Number.isFinite(rawTimeout)) {
        return { ok: false, error: 'bashTimeoutSec 必须是数字' };
      }
      bashTimeoutSec = Math.min(MAX_BASH_TIMEOUT_SEC, Math.max(MIN_BASH_TIMEOUT_SEC, Math.floor(rawTimeout)));
    }

    let allowedRoots = current.allowedRoots;
    if (input.allowedRoots !== undefined) {
      if (!Array.isArray(input.allowedRoots)) {
        return { ok: false, error: 'allowedRoots 必须是数组' };
      }
      if (input.allowedRoots.length > MAX_ALLOWED_ROOTS) {
        return { ok: false, error: `白名单目录最多 ${MAX_ALLOWED_ROOTS} 条` };
      }
      const nextRoots: AllowedRootEntry[] = [];
      const seenPaths = new Set<string>();
      for (const rawItem of input.allowedRoots) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
          return { ok: false, error: '白名单目录项必须是对象' };
        }
        const item = rawItem as Record<string, unknown>;
        if (typeof item.path !== 'string') {
          return { ok: false, error: '白名单目录 path 必须是字符串' };
        }
        if (!this.hostTools) {
          return { ok: false, error: '宿主路径校验工具不可用，无法添加白名单目录' };
        }
        const checked = validateAllowedRootPath(item.path, this.hostTools);
        if (!checked.ok) {
          return { ok: false, error: checked.message };
        }
        const mode = item.mode === 'rw' ? 'rw' : item.mode === 'ro' ? 'ro' : null;
        if (!mode) {
          return { ok: false, error: `白名单目录 mode 仅支持 ro 或 rw：${item.path}` };
        }
        if (seenPaths.has(checked.normalized)) continue;
        seenPaths.add(checked.normalized);
        const id =
          typeof item.id === 'string' && item.id.trim()
            ? item.id.trim().slice(0, 64)
            : `root-${randomUUID().slice(0, 8)}`;
        const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 80) : undefined;
        nextRoots.push({ id, path: checked.normalized, mode, ...(label ? { label } : {}) });
      }
      allowedRoots = nextRoots;
    }

    let enabledTools = current.enabledTools;
    if (input.enabledTools !== undefined) {
      if (!input.enabledTools || typeof input.enabledTools !== 'object' || Array.isArray(input.enabledTools)) {
        return { ok: false, error: 'enabledTools 必须是对象' };
      }
      const nextTools: Record<string, boolean> = {};
      for (const [key, value] of Object.entries(input.enabledTools as Record<string, unknown>)) {
        if (!KNOWN_EXTERNAL_MCP_TOOL_NAMES.has(key)) continue;
        if (value === true) nextTools[key] = true;
      }
      enabledTools = nextTools;
    }

    const next: ExternalMcpToolsSettings = {
      masterEnabled,
      allowedRoots,
      enabledTools,
      bashTimeoutSec,
    };

    this.db
      .prepare('INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)')
      .run(SETTINGS_KEY, JSON.stringify(next), Date.now());
    return { ok: true, settings: next };
  }

  private normalizeStored(raw: Record<string, unknown>): ExternalMcpToolsSettings {
    const hasMasterEnabled = typeof raw.masterEnabled === 'boolean';
    const hasEnabledTools = Boolean(
      raw.enabledTools && typeof raw.enabledTools === 'object' && !Array.isArray(raw.enabledTools),
    );
    if (!hasMasterEnabled || !hasEnabledTools) {
      return createClosedSettings();
    }
    const allowedRoots: AllowedRootEntry[] = [];
    if (Array.isArray(raw.allowedRoots)) {
      for (const item of raw.allowedRoots) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const entry = item as Record<string, unknown>;
        if (typeof entry.path !== 'string') continue;
        if (!this.hostTools) continue;
        const checked = validateAllowedRootPath(entry.path, this.hostTools);
        if (!checked.ok) continue;
        allowedRoots.push({
          id: typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `root-${allowedRoots.length + 1}`,
          path: checked.normalized,
          mode: entry.mode === 'rw' ? 'rw' : 'ro',
          ...(typeof entry.label === 'string' && entry.label.trim() ? { label: entry.label.trim() } : {}),
        });
      }
    }
    const enabledTools: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(raw.enabledTools as Record<string, unknown>)) {
      if (KNOWN_EXTERNAL_MCP_TOOL_NAMES.has(key) && value === true) enabledTools[key] = true;
    }
    const rawTimeout = Number(raw.bashTimeoutSec);
    const bashTimeoutSec = Number.isFinite(rawTimeout)
      ? Math.min(MAX_BASH_TIMEOUT_SEC, Math.max(MIN_BASH_TIMEOUT_SEC, Math.floor(rawTimeout)))
      : DEFAULT_BASH_TIMEOUT_SEC;
    return {
      masterEnabled: raw.masterEnabled === true,
      allowedRoots,
      enabledTools,
      bashTimeoutSec,
    };
  }
}
