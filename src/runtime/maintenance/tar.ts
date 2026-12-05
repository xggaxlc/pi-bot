import { spawn } from 'node:child_process';

/**
 * The argv for `bots-<stamp>.tar`, with the archive name **relative to the backup directory** (the child's `cwd`).
 *
 * Windows has two `tar`s and they disagree about an absolute archive path: GNU tar (Git for Windows) reads the drive
 * letter of "-f C:/data/backups/bots-x.tar.tmp" as a *remote host* and dies with "tar: Cannot connect to C: resolve
 * failed" — the production backup log — while bsdtar (System32) takes it but rejects GNU's escape hatch
 * ("Option --force-local is not supported"). A relative name under `cwd` is the one spelling both accept, and it keeps
 * their argv byte-identical, so nothing has to sniff which implementation sits on PATH: a wrong guess there breaks
 * *every* backup, which is the failure being fixed here.
 *
 * `-C` and `-T` are a directory and a plain file, not archive names, so `host:` parsing never applies to them and
 * both tars take them absolute (measured on GNU tar 1.35 and bsdtar 3.8.9). Members stay `bots/...` either way,
 * because `-C` only changes where they are collected from.
 */
export function botsTarArgs(file: string, dataDir: string, listFile?: string): string[] {
  const args = ['-cf', file, '-C', dataDir];
  if (listFile === undefined) args.push('bots');
  else args.push('--null', '-T', listFile);
  return args;
}

/** A `tar` invocation that failed, with the tool's own stderr (the reason a user needs). */
export class TarError extends Error {
  constructor(message: string, readonly stderr: string) {
    super(message);
    this.name = 'TarError';
  }
}

/**
 * Run `tar` asynchronously: a multi-gigabyte `bots/` must not block the event loop for every chat request.
 *
 * `cwd` is the backup directory and the `-f` name inside `args` is relative to it (`botsTarArgs`): the one
 * spelling of an archive path that GNU tar and bsdtar both accept on Windows. `windowsHide` keeps a console window
 * from flashing when the caller has no console.
 */
export function runTar(args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      // Bounded: tar can be chatty on a broken pipe, and the log line only needs the first hint.
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      reject(
        new TarError(
          error.code === 'ENOENT' ? '系统里没有 tar，Bot 目录没有打进备份' : `tar 启动失败：${error.message}`,
          stderr,
        ),
      );
    });
    child.on('close', (code) => {
      if (code === 0) return resolve();
      reject(new TarError(`tar 退出码 ${code ?? 'unknown'}`, stderr.trim()));
    });
  });
}

/** `tar -tf`: the member names of an archive, for the "did uploads slip in" check. */
export function listTar(file: string, cwd: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-tf', file], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out: Buffer[] = [];
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => reject(new TarError(`tar -tf 启动失败：${error.message}`, stderr)));
    child.on('close', (code) => {
      if (code !== 0) return reject(new TarError(`tar -tf 退出码 ${code ?? 'unknown'}`, stderr.trim()));
      // bsdtar (System32) terminates every member name with CRLF on Windows, GNU tar with LF. A trailing CR makes
      // each name look absent to the self-check below, which then reports a perfectly good archive as incomplete.
      resolve(
        Buffer.concat(out)
          .toString('utf8')
          .split('\n')
          .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
          .filter((line) => line.length > 0),
      );
    });
  });
}
