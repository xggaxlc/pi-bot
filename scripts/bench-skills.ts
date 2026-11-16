/**
 * K-a 基准：技能索引的冷/热路径（`docs/archive/refactor/04-skills.md` §3.3 / §6）。
 *
 * 造 N 个技能目录（默认 80，对齐方案里的数字），每档跑 M 次（默认 1000）：
 *   baseline —— 旧路径 `discoverSkills(skillRoots(...))`：每次 readdir + stat + readFile + YAML 全走
 *   cold     —— 每次新建 `SkillIndexCache` 再 `indexFor`：旧路径 + 一次校验键（readdir + stat）
 *   hot      —— 同一个 cache 连续 `indexFor`：只有 readdir + stat
 * 输出 p50 / p99、总耗时与 SKILL.md 的实际读取次数（hot 应为 0）。
 *
 * 只读：只在自己造的 /tmp 目录里写技能，不写仓库、不连生产、不碰 ~/.pi-bot 与 ~/.agents。
 * 数字是 开发机本地口径，不是生产规模。
 *
 * Run: npx tsx scripts/bench-skills.ts [--skills 80] [--iterations 1000]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function arg(name: string, fallback: number): number {
  const at = process.argv.indexOf(`--${name}`);
  if (at < 0) return fallback;
  const value = Number(process.argv[at + 1]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const skillCount = arg('skills', 80);
const iterations = arg('iterations', 1000);

// Both roots and the data dir point into a scratch directory: the benchmark must never read real skills.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bench-skills-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bench-skills-home-'));
process.env.PI_BOT_DATA = data;
process.env.HOME = home;
process.env.PI_BOT_BUILTIN_SKILLS_DIR = path.join(home, 'empty-builtin-skills');

// `config.ts` reads `PI_BOT_DATA` at import time, so the imports have to come after the env is set.
const { SkillIndexCache } = await import('../src/domain/skills-cache.js');
const { discoverSkills, skillRoots } = await import('../src/domain/skills.js');
const { botSkillsDir } = await import('../src/config.js');

const botId = 'bench-bot';
const privateRoot = botSkillsDir(botId);

/** A realistic SKILL.md: frontmatter with a ~110 character description (the prompt index clips at 120) and a
 *  few dozen body lines, so `readFile` + the YAML parse cost what they cost in production. */
function writeSkill(index: number) {
  const name = `skill-${String(index).padStart(2, '0')}`;
  const description = `第 ${index} 个技能：把一段多步流程写成可复用的说明，覆盖参数、边界与失败处理。`.repeat(3).slice(0, 110);
  const body = [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    '---',
    '',
    `# ${name}`,
    '',
    ...Array.from({ length: 30 }, (_, line) => `- 第 ${line + 1} 条：这里是一段正文，让 readFile 有真实的体积。`),
    '',
  ].join('\n');
  const dir = path.join(privateRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf-8');
}

/** Count SKILL.md reads: the cold path reads every file, a cache hit must read none. */
function countSkillReads() {
  const original = fs.readFileSync;
  let reads = 0;
  (fs as unknown as Record<string, unknown>).readFileSync = (file: unknown, ...rest: unknown[]) => {
    if (String(file).endsWith(`${path.sep}SKILL.md`)) reads += 1;
    return (original as (...args: unknown[]) => unknown)(file, ...rest);
  };
  return {
    reads: () => reads,
    stop: () => {
      (fs as unknown as Record<string, unknown>).readFileSync = original;
    },
  };
}

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];

function bench(label: string, run: () => void) {
  run(); // warm up (JIT + page cache), not measured
  const counter = countSkillReads();
  const samples: number[] = [];
  const started = performance.now();
  try {
    for (let index = 0; index < iterations; index += 1) {
      const tick = performance.now();
      run();
      samples.push(performance.now() - tick);
    }
  } finally {
    counter.stop();
  }
  const total = performance.now() - started;
  samples.sort((a, b) => a - b);
  return { label, p50: percentile(samples, 50), p99: percentile(samples, 99), total, reads: counter.reads() };
}

try {
  for (let index = 0; index < skillCount; index += 1) writeSkill(index);

  const baseline = bench('baseline', () => {
    discoverSkills(skillRoots({ botId }));
  });
  const cold = bench('cold', () => {
    new SkillIndexCache().indexFor(botId);
  });
  const warm = new SkillIndexCache();
  warm.indexFor(botId);
  const hot = bench('hot', () => {
    warm.indexFor(botId);
  });

  const fmt = (ms: number) => `${ms.toFixed(3)} ms`;
  console.log('# 技能索引基准（K-a，`SkillIndexCache`）');
  console.log('');
  console.log(`- 技能数：${skillCount}（私有根，每个一个 SKILL.md，约 110 字描述 + 30 行正文）`);
  console.log(`- 每档次数：${iterations}（另有 1 次预热，不计入）`);
  console.log('- 口径：开发机本地 /tmp（tmpfs 级 mtime 精度），**不是生产规模**，只用来对比冷/热两条路径');
  console.log('');
  console.log('| 路径 | p50 | p99 | 总耗时 | SKILL.md 读取次数 |');
  console.log('|---|---|---|---|---|');
  for (const row of [baseline, cold, hot]) {
    console.log(`| ${row.label} | ${fmt(row.p50)} | ${fmt(row.p99)} | ${fmt(row.total)} | ${row.reads} |`);
  }
  console.log('');
  console.log('`baseline` = 合入前的 `discoverSkills`（每次全量扫盘），`cold` = 缓存未命中，`hot` = 缓存命中。');
  console.log(
    `hot 相对 baseline：p50 ${(baseline.p50 / hot.p50).toFixed(1)}×，p99 ${(baseline.p99 / hot.p99).toFixed(1)}×；` +
      `cold 相对 baseline：p50 ${(cold.p50 / baseline.p50).toFixed(2)}×，p99 ${(cold.p99 / baseline.p99).toFixed(2)}×`,
  );
  console.log(
    `hot 档 ${iterations} 次 indexFor 只扫盘 ${warm.scanCount()} 次（两个根目录各一次，之后全程命中），SKILL.md 读取 0 次`,
  );
} finally {
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
}
