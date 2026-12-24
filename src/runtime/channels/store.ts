import type { DatabaseSync } from 'node:sqlite';
import { openDb } from '../../util/db.js';
import type { ChannelDelivery, ChannelRoute } from './protocol.js';

export interface ChannelJob {
  id: string;
  session: string;
  route: ChannelRoute;
  kind: 'reply' | 'collaboration';
  botId: string;
  text: string;
  parentId?: string;
}

type JobRow = { id: string; session: string; route: string; kind: ChannelJob['kind']; bot_id: string; text: string };

const SELECT_JOB = 'SELECT j.id, j.session, j.route, j.kind, j.bot_id, j.text FROM jobs j';

function decode(row: JobRow): ChannelJob {
  return { id: row.id, session: row.session, route: JSON.parse(row.route), kind: row.kind, botId: row.bot_id,
    text: row.text };
}

export class ChannelStore {
  private readonly db: DatabaseSync;
  constructor(file: string) {
    this.db = openDb(file, { synchronous: 'FULL' });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, message_key TEXT UNIQUE,
        session TEXT NOT NULL, route TEXT NOT NULL, kind TEXT NOT NULL, bot_id TEXT NOT NULL,
        text TEXT NOT NULL, parent_id TEXT, done INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS jobs_pending ON jobs(done, seq);
      CREATE INDEX IF NOT EXISTS jobs_session ON jobs(session, done, seq);
      CREATE TABLE IF NOT EXISTS deliveries (
        seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, extension_id TEXT NOT NULL,
        route TEXT NOT NULL, bot_id TEXT NOT NULL, delivery TEXT,
        acked INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries(extension_id, acked, seq);
    `);
  }

  enqueue(job: ChannelJob, messageKey?: string): boolean {
    return this.db.prepare(`
      INSERT OR IGNORE INTO jobs(id, message_key, session, route, kind, bot_id, text, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(job.id, messageKey ?? null, job.session, JSON.stringify(job.route), job.kind, job.botId, job.text, job.parentId ?? null).changes === 1;
  }

  pending(exclude: ReadonlySet<string>, limit: number): ChannelJob[] {
    if (limit <= 0) return [];
    const statement = this.db.prepare(`${SELECT_JOB}
      WHERE j.done = 0 AND (j.parent_id IS NULL OR EXISTS (SELECT 1 FROM jobs p WHERE p.id = j.parent_id AND p.done = 1))
      AND NOT EXISTS (SELECT 1 FROM jobs p WHERE p.session = j.session AND p.done = 0 AND p.seq < j.seq)
      ORDER BY j.seq LIMIT ?`);
    const rows = statement.all(limit + exclude.size) as unknown as JobRow[];
    return rows.filter(row => !exclude.has(row.id)).slice(0, limit).map(decode);
  }

  byId(id: string): ChannelJob | undefined {
    const row = this.db.prepare(`${SELECT_JOB} WHERE j.id = ?`).get(id) as unknown as JobRow | undefined;
    return row && decode(row);
  }

  byMessage(key: string): ChannelJob | undefined {
    const row = this.db.prepare(`${SELECT_JOB} WHERE j.message_key = ?`).get(key) as unknown as JobRow | undefined;
    return row && decode(row);
  }

  finish(job: ChannelJob, delivery?: ChannelDelivery): void {
    this.db.exec('BEGIN');
    try {
      if (delivery) this.queueDelivery(job.route, job.botId, delivery);
      this.db.prepare("UPDATE jobs SET done = 1, text = '' WHERE id = ?").run(job.id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  queueDelivery(route: ChannelRoute, botId: string, delivery: ChannelDelivery): boolean {
    return this.db.prepare(`
      INSERT OR IGNORE INTO deliveries(id, extension_id, route, bot_id, delivery) VALUES (?, ?, ?, ?, ?)
    `).run(delivery.deliveryId, route.extensionId, JSON.stringify(route), botId, JSON.stringify(delivery)).changes === 1;
  }

  *outbox(extensionId: string): Iterable<{ route: ChannelRoute; botId: string; delivery: ChannelDelivery }> {
    const rows = this.db.prepare(`
      SELECT route, bot_id, delivery FROM deliveries WHERE extension_id = ? AND acked = 0 ORDER BY seq
    `).iterate(extensionId) as unknown as Iterable<{ route: string; bot_id: string; delivery: string }>;
    for (const row of rows) yield { route: JSON.parse(row.route), botId: row.bot_id, delivery: JSON.parse(row.delivery) };
  }

  acknowledge(extensionId: string, id: string): boolean {
    return this.db.prepare(`
      UPDATE deliveries SET acked = 1, delivery = NULL WHERE extension_id = ? AND id = ?
    `).run(extensionId, id).changes === 1;
  }

  close(): void { this.db.close(); }
}
