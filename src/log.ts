/**
 * Minimal logging. `console.log` in library code makes output hard to route, so everything goes
 * through here: `info` on stdout, `warn`/`error` on stderr.
 */
type Level = 'info' | 'warn' | 'error';

function emit(level: Level, scope: string, message: string, extra?: unknown): void {
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${scope}: ${message}`;
  const write = level === 'info' ? process.stdout : process.stderr;
  write.write(extra === undefined ? `${line}\n` : `${line} ${format(extra)}\n`);
}

function format(value: unknown): string {
  if (value instanceof Error) return value.stack ?? value.message;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function createLogger(scope: string) {
  return {
    info: (message: string, extra?: unknown) => emit('info', scope, message, extra),
    warn: (message: string, extra?: unknown) => emit('warn', scope, message, extra),
    error: (message: string, extra?: unknown) => emit('error', scope, message, extra),
  };
}

export type Logger = ReturnType<typeof createLogger>;
