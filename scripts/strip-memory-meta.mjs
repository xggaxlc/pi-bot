#!/usr/bin/env node
/**
 * M-c 回滚工具：剥掉 L1 / L3 文件里的条目元数据注释 `<!-- m:… src:… pin -->`。
 *
 * 为什么要它：M-c 之后 `MEMORY.md` / `USER.md` 每条正文后跟一条注释。旧代码不认识它，会把注释当正文发给模型；
 * 所以 revert M-c 之前必须先剥。剥注释不删事实、不删 `memory_events`、不动配额。
 *
 * 用法：
 *   node scripts/strip-memory-meta.mjs                 # dry-run：只报告每个文件会改几处
 *   node scripts/strip-memory-meta.mjs --write         # 真改（先自己备份一次数据目录）
 *   node scripts/strip-memory-meta.mjs --data /path    # 指定数据目录；默认与 `resolveDataDir` 相同（$PI_BOT_DATA 或 ~/.pi-bot，含测试守卫）
 *
 * 兼容旧参数：`--write` 之外一律不写盘。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 与 `src/memory/store.ts` 的 `ENTRY_META_SOURCE` 一致（也剥注释前的空格）；journal 行的 `m:` 是完整 ISO 时间。 */
const ENTRY_META = /[ \t]*<!--\s*m:\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z)?\s+src:[^\s>]+(?:\s+pin)?\s*-->/g;

// 与 `src/config-data-dir.ts` 共用同一解析函数。直接 `node scripts/…mjs` 时再 exec 一次带 tsx 的进程。
const alreadyTsx = process.execArgv.some((arg) => arg.includes('tsx'));
if (!alreadyTsx) {
  const self = fileURLToPath(import.meta.url);
  const result = spawnSync(process.execPath, ['--import', 'tsx', self, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: process.env,
  });
  process.exit(result.status ?? 1);
}

const { resolveDataDir } = await import(new URL('../src/config-data-dir.ts', import.meta.url).href);

const args = process.argv.slice(2);
const write = args.includes('--write');
const dataFlag = args.indexOf('--data');
const explicit = dataFlag >= 0 && args[dataFlag + 1] ? args[dataFlag + 1] : undefined;
const dataDir = resolveDataDir(explicit);

if (!fs.existsSync(dataDir)) {
  console.error(`数据目录不存在：${dataDir}`);
  process.exit(2);
}

/** 要剥的文件：`USER.md` 与每个 Bot 的 `memory/**\/*.md`（含 topics/ 与 journal/）。 */
function targets(root) {
  const files = [];
  const user = path.join(root, 'USER.md');
  if (fs.existsSync(user)) files.push(user);
  const bots = path.join(root, 'bots');
  let entries = [];
  try {
    entries = fs.readdirSync(bots, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const walk = (dir) => {
      let items = [];
      try {
        items = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of items) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) walk(full);
        else if (item.name.endsWith('.md')) files.push(full);
      }
    };
    walk(path.join(bots, entry.name, 'memory'));
  }
  return files;
}

let touched = 0;
let total = 0;
for (const file of targets(dataDir)) {
  const before = fs.readFileSync(file, 'utf-8');
  const count = (before.match(ENTRY_META) ?? []).length;
  if (count === 0) continue;
  const after = before.replace(ENTRY_META, '');
  touched += 1;
  total += count;
  console.log(`${write ? '剥' : '会剥'} ${count} 处：${file}`);
  if (write) fs.writeFileSync(file, after, 'utf-8');
}

if (total === 0) console.log(`没有找到条目元数据注释（${dataDir}）。`);
else if (!write) console.log(`\n共 ${touched} 个文件 / ${total} 处。这是 dry-run，加 --write 才改盘。`);
else console.log(`\n已改 ${touched} 个文件 / ${total} 处。`);
