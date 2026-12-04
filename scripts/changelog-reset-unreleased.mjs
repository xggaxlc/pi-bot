#!/usr/bin/env node
/**
 * 发版前清理 CHANGELOG 的「未发布」段。
 *
 * 背景：`release-prepare.sh` 只会在第一个 `## v` 之前插入新版本段落，
 * **不会清空「未发布」**。于是每次发版都把「未发布」里已经发布过的内容
 * 原样再复制一份 —— v0.40.28 起开始积压，v0.40.30 时「未发布」已有 23 条
 * 与 v0.40.30 段落逐字重复的条目，用户读 CHANGELOG 会看到同一件事写两遍。
 *
 * 这个脚本把「未发布」段重置成只有标题 + 三段的空壳（保留开头的引用说明）。
 *
 * 用法：
 *   node scripts/changelog-reset-unreleased.mjs            # 就地修改
 *   node scripts/changelog-reset-unreleased.mjs --check    # 只检查，有残留则 exit 1
 *   node scripts/changelog-reset-unreleased.mjs --dry-run  # 打印结果不写盘
 *
 * release-prepare.sh 在插入新版本段落之前调用它（`--check` 用来当门禁）。
 */
import fs from 'node:fs';
import path from 'node:path';

const UNRELEASED_HEADING = '## 未发布';
const EMPTY_BODY = `### 更新内容

### 升级须知

### 技术细节`;

/**
 * 把 CHANGELOG 正文拆成「未发布段之前 / 未发布段 / 之后」。
 * 找不到「## 未发布」时返回 null（老仓库或已手工删掉，不报错）。
 */
export function splitUnreleased(text) {
  const start = text.search(/^## 未发布\s*$/m);
  if (start < 0) return null;

  // 「未发布」段结束于下一个 `## v<数字>` 或文件末尾
  const rest = text.slice(start);
  const nextVersionRel = rest.slice(UNRELEASED_HEADING.length).search(/^## v[0-9]/m);
  const end = nextVersionRel < 0 ? text.length : start + UNRELEASED_HEADING.length + nextVersionRel;

  return {
    before: text.slice(0, start),
    section: text.slice(start, end),
    after: text.slice(end),
  };
}

/** 「未发布」段里有没有实际条目（`- ` 开头的列表项）。 */
export function unreleasedItemCount(section) {
  return (section.match(/^- /gm) ?? []).length;
}

/** 把「未发布」段替换成空壳，其它字节原样保留。 */
export function resetUnreleased(text) {
  const parts = splitUnreleased(text);
  if (!parts) return text;
  const rebuilt = `${UNRELEASED_HEADING}\n\n${EMPTY_BODY}\n\n`;
  return `${parts.before}${rebuilt}${parts.after.replace(/^\n+/, '')}`;
}

// ---------------------------------------------------------------- CLI

function main(argv) {
  const check = argv.includes('--check');
  const dryRun = argv.includes('--dry-run');
  const target = process.argv.find((a) => a.endsWith('.md')) ?? 'CHANGELOG.md';
  const file = path.resolve(target);

  if (!fs.existsSync(file)) {
    console.error(`✗ 找不到 ${file}`);
    process.exit(1);
  }

  const text = fs.readFileSync(file, 'utf8');
  const parts = splitUnreleased(text);
  if (!parts) {
    console.log('· CHANGELOG 里没有 `## 未发布` 段，跳过');
    return;
  }

  const count = unreleasedItemCount(parts.section);
  if (check) {
    if (count > 0) {
      console.error(
        `✗ 「未发布」段还有 ${count} 条条目。发版后它们会与新版段落重复，` +
          `先跑 \`node scripts/changelog-reset-unreleased.mjs\` 清空。`,
      );
      process.exit(1);
    }
    console.log('✓ 「未发布」段已清空');
    return;
  }

  if (count === 0) {
    console.log('· 「未发布」段本来就是空的，无需处理');
    return;
  }

  const next = resetUnreleased(text);
  if (dryRun) {
    console.log(`[dry-run] 会清掉 ${count} 条条目。结果预览：`);
    console.log(next.slice(0, 800));
    return;
  }

  fs.writeFileSync(file, next);
  console.log(`✓ 已清空「未发布」段的 ${count} 条条目（${file}）`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) main(process.argv.slice(2));

export { UNRELEASED_HEADING, EMPTY_BODY };
