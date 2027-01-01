import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { EXTENSION_ID_RE } from '../../domain/plugin-scope.js';
import { isPathInside, realpathIfExists, samePath } from '../../domain/path-normalize.js';
import { openDb as openSqliteDb } from '../../util/db.js';

const DB_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.(?:db|sqlite|sqlite3)$/;

/**
 * Isolated persistent storage service for Cordis Kernel Plugins.
 *
 * Each plugin owns `${rootDir}/<pluginId>/` and may open WAL-mode SQLite databases strictly inside it.
 * All opened handles are tracked per `pluginId` so plugin unload / reload closes them automatically.
 */
export class KernelStorageService {
  private readonly handles = new Map<string, Set<DatabaseSync>>();

  constructor(private readonly rootDir: string) {}

  dataDir(pluginId: string): string {
    if (!EXTENSION_ID_RE.test(pluginId)) {
      throw new Error(`Invalid kernel plugin id for storage: '${pluginId}'`);
    }
    const base = path.resolve(this.rootDir);
    fs.mkdirSync(base, { recursive: true });
    const realBase = realpathIfExists(base) ?? base;
    const dir = path.resolve(realBase, pluginId);
    if (samePath(realBase, dir) || !isPathInside(realBase, dir)) {
      throw new Error(`Plugin storage path escapes root: '${pluginId}'`);
    }
    if (fs.existsSync(dir)) {
      const stat = fs.lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Plugin data directory is not a regular directory: '${pluginId}'`);
      }
    } else {
      fs.mkdirSync(dir, { recursive: true });
    }
    const realDir = realpathIfExists(dir) ?? dir;
    if (samePath(realBase, realDir) || !isPathInside(realBase, realDir)) {
      throw new Error(`Plugin storage path escapes root: '${pluginId}'`);
    }
    return realDir;
  }

  openDb(pluginId: string, filename = 'plugin.db'): DatabaseSync {
    if (!DB_FILENAME_RE.test(filename) || filename.includes('..')) {
      throw new Error(`Invalid plugin database filename: '${filename}'`);
    }
    const dir = this.dataDir(pluginId);
    const target = path.resolve(dir, filename);
    if (!samePath(path.dirname(target), dir)) {
      throw new Error(`Plugin database path escapes data directory: '${filename}'`);
    }
    if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
      throw new Error(`Plugin database cannot be a symlink: '${filename}'`);
    }
    const db = openSqliteDb(target);
    let set = this.handles.get(pluginId);
    if (!set) {
      set = new Set();
      this.handles.set(pluginId, set);
    }
    set.add(db);
    return db;
  }

  closeHandle(pluginId: string, db: DatabaseSync): void {
    const set = this.handles.get(pluginId);
    if (!set || !set.delete(db)) return;
    if (set.size === 0) this.handles.delete(pluginId);
    try {
      db.close();
    } catch {
      // Ignore already-closed handles during cascading teardown.
    }
  }

  closeForPlugin(pluginId: string): void {
    const set = this.handles.get(pluginId);
    if (!set) return;
    this.handles.delete(pluginId);
    for (const db of set) {
      try {
        db.close();
      } catch {
        // Ignore already-closed handles during cascading teardown.
      }
    }
  }

  closeAll(): void {
    for (const pluginId of Array.from(this.handles.keys())) {
      this.closeForPlugin(pluginId);
    }
  }
}
