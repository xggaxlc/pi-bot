#!/usr/bin/env node
/**
 * 给测试实例直接铸造浏览器扩展配对 token（不走平台登录端点）。
 *
 * 用途：隔离测试实例没有配登录密码 / 不方便走 UI 时，用这个脚本往
 * `<PI_BOT_DATA>/browser-ext-tokens.json` 里追加一条只存哈希的记录，
 * 并把明文 token 写到 --out 指定的文件（0600）。运行中的服务每次校验都会
 * 重读该文件，所以不需要重启实例。
 *
 * 文件格式与 `src/runtime/browser-ext-tokens.ts` 必须保持一致（改一处同步另一处）。
 *
 *   node scripts/mint-browser-ext-token.mjs --bot-id <id> --out <token-file> [--data-dir <dir>] [--days 30]
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--bot-id') out.botId = argv[++i];
    else if (arg === '--out') out.outFile = argv[++i];
    else if (arg === '--data-dir') out.dataDir = argv[++i];
    else if (arg === '--days') out.days = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法：node scripts/mint-browser-ext-token.mjs --bot-id <id> --out <token-file> [--data-dir <dir>] [--days 30]');
    return 0;
  }
  if (!args.botId) throw new Error('--bot-id 必填');
  if (!args.outFile) throw new Error('--out 必填（明文 token 的落盘路径，权限 0600）');
  const dataDir = args.dataDir ?? process.env.PI_BOT_DATA ?? path.join(os.homedir(), '.pi-bot');
  const days = Number.isFinite(args.days) && args.days > 0 ? Math.min(365, Math.floor(args.days)) : 30;
  const tokensFile = path.join(dataDir, 'browser-ext-tokens.json');

  const token = `pbt_${randomBytes(24).toString('base64url')}`;
  const now = Date.now();
  const record = {
    hash: createHash('sha256').update(token, 'utf8').digest('hex'),
    botId: args.botId,
    createdAt: now,
    expiresAt: now + days * 86_400_000,
  };

  let data = { version: 1, tokens: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(tokensFile, 'utf8'));
    if (parsed && Array.isArray(parsed.tokens)) data = { version: 1, tokens: parsed.tokens };
  } catch {
    // 文件不存在就新建
  }
  data.tokens = data.tokens.filter((t) => typeof t?.expiresAt !== 'number' || t.expiresAt > now);
  data.tokens.push(record);
  fs.mkdirSync(path.dirname(tokensFile), { recursive: true });
  const tmp = `${tokensFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, tokensFile);

  fs.mkdirSync(path.dirname(path.resolve(args.outFile)), { recursive: true });
  fs.writeFileSync(args.outFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(args.outFile, 0o600);
  console.log(`minted pairing token for bot ${args.botId}; tokens file: ${tokensFile}; token file: ${args.outFile} (expires ${new Date(record.expiresAt).toISOString()})`);
  return 0;
}

main();
