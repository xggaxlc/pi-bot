import fs from 'node:fs';
import os from 'node:os';
import { resolveDataDir } from '../config-data-dir.js';
import path from 'node:path';

export interface LogOptions {
  lines?: number;
  follow?: boolean;
  filePath?: string;
  /** `--work <id>`：只留 `taskId` / `conversationId` 等于它的行（R-15）。 */
  work?: string;
}

/** The two keys `--work` matches. Whole key-value segments only — never the message body. */
const WORK_FIELDS = ['taskId', 'conversationId'] as const;

/**
 * Does this line carry `"taskId":"<id>"` or `"conversationId":"<id>"` as its own key-value segment?
 *
 * Only the JSON object `src/log.ts` appends is meant (R-15): the id has to sit behind the key, and
 * the closing quote has to follow it, so `"conversationId":"142"` never matches `--work 42` and a
 * message that merely mentions the id (an escaped `\"taskId\":\"42\"` inside some text, or plain
 * prose like `会话 42`) never matches either.
 */
export function lineMatchesWork(line: string, workId: string): boolean {
  if (!workId) return false;
  return WORK_FIELDS.some((field) => {
    const key = `"${field}"`;
    for (let at = line.indexOf(key); at >= 0; at = line.indexOf(key, at + key.length)) {
      let i = at + key.length;
      while (line[i] === ' ' || line[i] === '\t') i++;
      if (line[i] !== ':') continue;
      i++;
      while (line[i] === ' ' || line[i] === '\t') i++;
      if (line[i] !== '"') continue;
      const start = i + 1;
      if (line.slice(start, start + workId.length) === workId && line[start + workId.length] === '"') return true;
    }
    return false;
  });
}

export function locateLogFile(customPath?: string): string | null {
  if (customPath && fs.existsSync(customPath)) {
    return path.resolve(customPath);
  }

  if (process.env.PI_BOT_LOG_FILE && fs.existsSync(process.env.PI_BOT_LOG_FILE)) {
    return path.resolve(process.env.PI_BOT_LOG_FILE);
  }

  const platform = process.platform;
  const candidates: string[] = [];

  if (platform === 'darwin') {
    candidates.push(
      path.join(os.homedir(), 'Library/Logs/pibot-live.log'),
      path.join(os.homedir(), 'Library/Logs/pi-bot.log'),
    );
  } else if (platform === 'linux') {
    candidates.push(
      path.join(os.homedir(), '.local/state/pi-bot/live.log'),
      '/var/log/pi-bot.log',
    );
  }

  const dataDir = resolveDataDir();
  candidates.push(
    path.join(dataDir, 'live.log'),
    path.join(dataDir, 'pibot.log'),
    path.join(dataDir, 'daemon.log'),
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return path.resolve(candidate);
    }
  }

  return candidates[0] || null;
}

export function readLastLines(filePath: string, lineCount = 50): string[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.slice(-lineCount);
}

/**
 * The form `--work <id>` matches, one line at a time.
 *
 * `readLastLines` applies `lines` before filtering on purpose: `-n 50 --work X` means "the last 50
 * lines, of those the ones for X" — filtering first would turn it into "the last 50 lines of X",
 * which reads a different slice of the file depending on how chatty the rest is.
 */
function keep(line: string, work: string | undefined): boolean {
  return work === undefined ? true : lineMatchesWork(line, work);
}

export async function tailLogs(
  options: LogOptions = {},
  writer: (chunk: string) => void = (str) => process.stdout.write(str),
): Promise<() => void> {
  const lineCount = options.lines ?? 50;
  const work = options.work?.trim() || undefined;
  const logFile = locateLogFile(options.filePath);

  if (!logFile || !fs.existsSync(logFile)) {
    writer(`[pi-bot] 未找到日志文件。尝试检查的候选路径包括:\n`);
    writer(`  - macOS: ~/Library/Logs/pibot-live.log\n`);
    writer(`  - Linux: ~/.local/state/pi-bot/live.log 或 /var/log/pi-bot.log\n`);
    writer(`  - 数据目录: ~/.pi-bot/live.log\n`);
    return () => {};
  }

  let matched = 0;
  const initialLines = readLastLines(logFile, lineCount);
  for (const line of initialLines) {
    if (!keep(line, work)) continue;
    matched++;
    writer(`${line}\n`);
  }

  if (work !== undefined && matched === 0 && !options.follow) {
    writer(
      `[pi-bot] 最近 ${initialLines.length} 行里没有 --work ${work} 的日志（只匹配 taskId / conversationId 键值，不匹配正文）\n`,
    );
  }

  if (!options.follow) {
    return () => {};
  }

  let lastSize = 0;
  try {
    lastSize = fs.statSync(logFile).size;
  } catch {
    // ignore
  }

  // `--work` has to filter the tail too, and a poll can cut a line in half: keep the unfinished tail
  // of the chunk and prepend it to the next one instead of emitting (and then re-emitting) a fragment.
  let pending = '';
  const emitChunk = (chunk: string): void => {
    pending += chunk;
    const parts = pending.split('\n');
    pending = parts.pop() ?? '';
    for (const line of parts) {
      if (line === '' || !keep(line, work)) continue;
      writer(`${line}\n`);
    }
  };

  const interval = setInterval(() => {
    try {
      if (!fs.existsSync(logFile)) return;
      const currentSize = fs.statSync(logFile).size;
      if (currentSize > lastSize) {
        const stream = fs.createReadStream(logFile, {
          start: lastSize,
          end: currentSize,
          encoding: 'utf8',
        });
        lastSize = currentSize;
        stream.on('data', (chunk) => {
          if (work === undefined) {
            writer(String(chunk));
            return;
          }
          emitChunk(String(chunk));
        });
      } else if (currentSize < lastSize) {
        // File truncated/rotated
        lastSize = currentSize;
        pending = '';
      }
    } catch {
      // ignore transient fs errors
    }
  }, 300);

  return () => {
    clearInterval(interval);
  };
}
