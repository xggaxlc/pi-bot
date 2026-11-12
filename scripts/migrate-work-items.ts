#!/usr/bin/env node
/**
 * `work_items` 迁移 CLI（C1-f）。规格 `docs/archive/refactor/01-spec-workitems-migration.md` §3 步骤 1–7；
 * 演练判据 `docs/archive/refactor/c1f-drill-runbook.md`；决策 D155。
 *
 * ```
 * npm run migrate:work-items                          # 默认只报告（--dry-run）：步骤 3–5 在事务里跑完就 ROLLBACK
 * npm run migrate:work-items -- --apply               # 步骤 1 在途 → 步骤 2 备份 → 步骤 3–5 提交
 * npm run migrate:work-items -- --verify-only         # 只读对账（不备份、不读 runtime.db）
 * npm run migrate:work-items -- --cleanup             # 步骤 7：只读前置 → 备份 → DROP 旧三表 + phase='cleaned'
 * npm run migrate:work-items -- --cleanup --allow-pruned-source=32
 *                                                    # 源表比账本多 32 行（裁剪缺口，逐行已核对）才放行
 * npm run migrate:work-items -- --data /path/to/data  # 不用 PI_BOT_DATA 时显式给
 * ```
 *
 * 退出码（**该拒绝时必须非 0**；C 系列判据直接读这个，PR 里有一张同样的表）：
 *
 * | 码 | 含义 | 怎么办 |
 * |---:|---|---|
 * | 0 | 该做的都做了 / 无需变更（含 `phase='cleaned'` 上重跑 apply、cleanup） | 看输出摘要即可 |
 * | 2 | 输入不合法或拒绝的目录（`bot.db` 不存在、参数冲突、碰了生产 / dev / 演练金样本目录） | 换 `--data`；拒绝目录只在演练副本上用 `--i-know-what-im-doing` |
 * | 3 | 在途工作没清：`runtime.db` 缺失、读失败、`status <> 'terminal'` 非空 | 先取消 / 等结束；缺文件时先确认数据目录对不对 |
 * | 4 | 对账不符（步骤 5 的九项里有中止级的） | 按输出里 ✗ 的 id 查源表；不要改源表，不要手 DROP |
 * | 5 | 迁移中止 / 回滚 / 备份失败 / 写层拒绝（撞 id、重复会话、半截迁移…） | 库里没留半截；修掉原因再跑，日志里有 code |
 * | 6 | cleanup 前置不满足（没回填、对账没过、源表有晚于 `migrated_at` 的新行、裁剪缺口没放行 / 数目对不上） | 先 `--apply` 补插并刷新 `migrated_at`；确认不需要才 `--allow-newer-source`；缺口逐行核对后 `--allow-pruned-source=<N>` |
 *
 * **不进启动路径**：`listen` 之前没有任何代码调用迁移；步骤 7 只由人显式跑，且它是唯一不可回滚点。
 */
import { MIGRATE_EXIT, resolveMigrateDataDir, runMigrate, type MigrateMode } from '../src/cli/work-items-migrate.js';

const USAGE = [
  'usage: npm run migrate:work-items -- [--dry-run | --apply | --verify-only | --cleanup] [--data <dir>]',
  '',
  '  --dry-run               默认。步骤 3–5 在事务里跑完就 ROLLBACK，库一个字节不改',
  '  --apply                 写库：步骤 1 → 2 备份 → 3–5 提交。phase=backfilled 之后只补插新行 + 重跑对账',
  '  --verify-only           只读对账（不备份、不读 runtime.db）',
  '  --cleanup               步骤 7：DROP 旧三表 + phase=cleaned（不可回滚）。前置：对账通过、源表没有新行',
  '  --data <dir>            数据目录；默认 PI_BOT_DATA，再默认 ~/.pi-bot',
  '  --allow-newer-source    仅 --cleanup：允许源表有晚于 migrated_at 的行（默认拒绝）',
  '  --allow-pruned-source=<N>  仅 --cleanup：源表比 work_items 多 N 行（裁剪缺口）才放行；不带或数目不对都拒绝',
  '  --i-know-what-im-doing  跳过已知数据目录的拒绝（只给演练副本用）',
  '',
  '迁移只碰 <data>/bot.db（runtime.db 只用只读连接），不改三张源表；步骤 7 只由 --cleanup 做，不进启动路径。',
  '切换日对账：--dry-run / --verify-only 会打步骤 5 摘要，`grep rehearse:` 就是四组数那几行（金样本是对照不是配额）。',
].join('\n');

interface ParsedArgs {
  mode: MigrateMode;
  data?: string;
  allowNewerSource: boolean;
  allowPrunedSource?: number;
  allowRefusedDataDir: boolean;
  help: boolean;
}

type ParseResult = { ok: true; args: ParsedArgs } | { ok: false; error: string };

const MODE_FLAGS: Record<string, MigrateMode> = {
  '--dry-run': 'report',
  '--apply': 'apply',
  '--verify-only': 'verify-only',
  '--cleanup': 'cleanup',
};

function parseArgs(argv: readonly string[]): ParseResult {
  const picked: MigrateMode[] = [];
  let data: string | undefined;
  let allowNewerSource = false;
  let allowPrunedSource: number | undefined;
  let allowRefusedDataDir = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const mode = MODE_FLAGS[arg];
    if (mode != null) {
      if (!picked.includes(mode)) picked.push(mode);
      continue;
    }
    if (arg === '--allow-newer-source') {
      allowNewerSource = true;
      continue;
    }
    if (arg === '--allow-pruned-source' || arg.startsWith('--allow-pruned-source=')) {
      const raw = arg === '--allow-pruned-source' ? argv[index + 1] : arg.slice('--allow-pruned-source='.length);
      if (raw == null || raw === '' || raw.startsWith('--')) {
        return { ok: false, error: '--allow-pruned-source 后面要跟一个非负整数（源表比 work_items 多出来的行数）' };
      }
      if (arg === '--allow-pruned-source') index += 1;
      if (!/^[0-9]+$/.test(raw)) {
        return { ok: false, error: `--allow-pruned-source 只收非负整数（收到 ${JSON.stringify(raw)}）` };
      }
      allowPrunedSource = Number(raw);
      continue;
    }
    if (arg === '--i-know-what-im-doing') {
      allowRefusedDataDir = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--data') {
      const value = argv[index + 1];
      if (value == null || value.startsWith('--')) return { ok: false, error: '--data 后面要跟一个目录' };
      data = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--data=')) {
      data = arg.slice('--data='.length);
      if (data === '') return { ok: false, error: '--data= 后面要跟一个目录' };
      continue;
    }
    return { ok: false, error: `不认识的参数：${arg}` };
  }

  if (picked.length > 1) {
    return { ok: false, error: `模式互斥，只挑一个：${picked.map((mode) => `--${mode === 'report' ? 'dry-run' : mode}`).join(' / ')}` };
  }
  if (allowNewerSource && picked[0] !== 'cleanup') {
    return { ok: false, error: '--allow-newer-source 只对 --cleanup 有意义' };
  }
  if (allowPrunedSource != null && picked[0] !== 'cleanup') {
    return { ok: false, error: '--allow-pruned-source 只对 --cleanup 有意义' };
  }
  return {
    ok: true,
    args: { mode: picked[0] ?? 'report', data, allowNewerSource, allowPrunedSource, allowRefusedDataDir, help },
  };
}

const parsed = parseArgs(process.argv.slice(2));
if (!parsed.ok) {
  console.error(`[work-items] ${parsed.error}`);
  console.error(USAGE);
  process.exit(MIGRATE_EXIT.invalid);
}
if (parsed.args.help) {
  console.log(USAGE);
  process.exit(MIGRATE_EXIT.ok);
}

const outcome = runMigrate({
  dataDir: resolveMigrateDataDir(parsed.args.data),
  mode: parsed.args.mode,
  allowNewerSource: parsed.args.allowNewerSource,
  allowPrunedSource: parsed.args.allowPrunedSource,
  allowRefusedDataDir: parsed.args.allowRefusedDataDir,
  deps: { log: (line) => console.log(line) },
});

console.log(`[work-items] 退出码 ${outcome.exitCode}（停在 ${outcome.stoppedAt}）`);
process.exit(outcome.exitCode);
