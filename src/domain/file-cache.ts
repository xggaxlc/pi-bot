import fs from 'node:fs';

/**
 * Parsed-file cache keyed by the file's own stamp, for the config files that used to be re-read on every call
 * (`bot.yaml`, `settings.yaml`, `security.yaml`, `acp.json`).
 *
 * The stamp is `inode:mtimeNs:ctimeNs:size`, or `absent`. `skills-cache.ts` uses `mtimeMs:size`, which is enough to
 * notice a hand edit, but not two writes inside the same millisecond: a same-size rewrite keeps both numbers and the
 * cache would keep serving the older value. Every writer here goes through `writeTextAtomic` (temp file + rename), so
 * the inode and the ctime move even then. The write paths *still* invalidate explicitly — "the key happens to change"
 * is not a guarantee, and `saveBot` twice inside one millisecond must be visible to the very next read.
 *
 * The contract these caches must not weaken: a hand edit of the file is picked up by the next read, without a
 * restart. Only a write that preserves inode, ctime, mtime (to the nanosecond) and size can be missed — that is not
 * something an editor or a `cp`/`mv` does.
 *
 * Deliberately not a module-level singleton: `DomainStore` holds one per instance, so a second store never serves a
 * value it did not read itself. The global files (`settings.yaml` / `security.yaml` / `acp.json`) are read through
 * module-level instances because the functions reading them are module-level too.
 */
export class FileStampCache<T> {
  private readonly entries = new Map<string, { stamp: string; value: T | undefined }>();
  private parses = 0;

  constructor(private readonly parse: (file: string) => T) {}

  /** The parsed value, or `undefined` when the file is missing (the parser is not called at all). */
  get(file: string): T | undefined {
    const stamp = fileStamp(file);
    const cached = this.entries.get(file);
    if (cached && cached.stamp === stamp) return cached.value;
    if (stamp === 'absent') {
      this.entries.set(file, { stamp, value: undefined });
      return undefined;
    }
    this.parses += 1;
    const value = this.parse(file);
    this.entries.set(file, { stamp, value });
    return value;
  }

  /** Drop one entry. Every write method calls this for the file it just wrote (see the class comment). */
  invalidate(file: string): void {
    this.entries.delete(file);
  }

  /** Drop every entry. Tests use it; production has no need (the stamp self-heals). */
  clear(): void {
    this.entries.clear();
  }

  /** How many times a file was actually read and parsed. Tests and the benchmark print it as proof of a cache hit. */
  parseCount(): number {
    return this.parses;
  }
}

/** `inode:mtimeNs:ctimeNs:size`, or `absent` when the path does not exist (or cannot be stat'ed). */
export function fileStamp(target: string): string {
  try {
    const stat = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}` : 'absent';
  } catch {
    return 'absent';
  }
}
