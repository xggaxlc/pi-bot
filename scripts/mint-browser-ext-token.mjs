#!/usr/bin/env node
/**
 * 给测试实例直接铸造浏览器扩展资产 token（不走平台登录端点）。
 *
 * token 绑「浏览器资产」而不再绑某个 bot：铸出的资产可被任意 Bot 经中继使用。
 * 用法不变：往 `<PI_BOT_DATA>/browser-ext-tokens.json` 追加只存哈希的资产记录，
 * 明文 token 写到 --out（0600）。运行中服务每次校验重读文件，无需重启。
 * 资产 token 长期有效，直到在平台页撤销（旧 --bot-id/--days 参数仅兼容接收并忽略）。
 * 文件被旧 v1 格式占着时会整体换成 v2 空文件再追加（旧 bot 绑定 token 失效属预期）。
 *
 * 文件格式与 `src/runtime/browser-ext-tokens.ts` 必须保持一致（改一处同步另一处）。
 *
 *   node scripts/mint-browser-ext-token.mjs --out <token-file> [--label <名称>] [--data-dir <dir>]
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--label') out.label = argv[++i];
    else if (arg === '--out') out.outFile = argv[++i];
    else if (arg === '--data-dir') out.dataDir = argv[++i];
    else if (arg === '--bot-id' || arg === '--days') argv[++i]; // 旧参数：兼容接收，语义已废弃
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法：node scripts/mint-browser-ext-token.mjs --out <token-file> [--label <名称>] [--data-dir <dir>]');
    return 0;
  }
  if (!args.outFile) throw new Error('--out 必填（明文 token 的落盘路径，权限 0600）');
  const dataDir = args.dataDir ?? process.env.PI_BOT_DATA ?? path.join(os.homedir(), '.pi-bot');
  const label = (args.label ?? '手动 token').trim().slice(0, 60) || '手动 token';
  const tokensFile = path.join(dataDir, 'browser-ext-tokens.json');

  const token = `pbt_${randomBytes(24).toString('base64url')}`;
  const now = Date.now();
  const record = {
    assetId: `asset_${randomBytes(9).toString('base64url')}`,
    label,
    hash: createHash('sha256').update(token, 'utf8').digest('hex'),
    createdAt: now,
    lastSeenAt: now,
  };

  let data = { version: 2, assets: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(tokensFile, 'utf8'));
    if (parsed && parsed.version === 2 && Array.isArray(parsed.assets)) {
      data = { version: 2, assets: parsed.assets };
    } else if (parsed) {
      console.log('note: existing tokens file is not v2 (old bot-bound records); replacing with a fresh v2 file');
    }
  } catch {
    // 文件不存在就新建
  }
  data.assets.push(record);
  fs.mkdirSync(path.dirname(tokensFile), { recursive: true });
  const tmp = `${tokensFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, tokensFile);

  fs.mkdirSync(path.dirname(path.resolve(args.outFile)), { recursive: true });
  fs.writeFileSync(args.outFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(args.outFile, 0o600);
  console.log(`minted browser-ext asset token ${record.assetId} (${label}); tokens file: ${tokensFile}; token file: ${args.outFile}`);
  return 0;
}

main();
