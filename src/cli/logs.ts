import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface LogOptions {
  lines?: number;
  follow?: boolean;
  filePath?: string;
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

  const dataDir = process.env.PI_BOT_DATA ?? path.join(os.homedir(), '.pi-bot');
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

export async function tailLogs(
  options: LogOptions = {},
  writer: (chunk: string) => void = (str) => process.stdout.write(str),
): Promise<() => void> {
  const lineCount = options.lines ?? 50;
  const logFile = locateLogFile(options.filePath);

  if (!logFile || !fs.existsSync(logFile)) {
    writer(`[pi-bot] 未找到日志文件。尝试检查的候选路径包括:\n`);
    writer(`  - macOS: ~/Library/Logs/pibot-live.log\n`);
    writer(`  - Linux: ~/.local/state/pi-bot/live.log 或 /var/log/pi-bot.log\n`);
    writer(`  - 数据目录: ~/.pi-bot/live.log\n`);
    return () => {};
  }

  const initialLines = readLastLines(logFile, lineCount);
  for (const line of initialLines) {
    writer(`${line}\n`);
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
          writer(String(chunk));
        });
      } else if (currentSize < lastSize) {
        // File truncated/rotated
        lastSize = currentSize;
      }
    } catch {
      // ignore transient fs errors
    }
  }, 300);

  return () => {
    clearInterval(interval);
  };
}
