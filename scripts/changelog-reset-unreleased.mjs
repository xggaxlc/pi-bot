#!/usr/bin/env node
/**
 * 发版前删掉 CHANGELOG 的「未发布」段。
 *
 * 背景：`release-prepare.sh` 只往第一个 `## v` 之前插入新版本段落，**从不处理「未发布」**。
 * 于是每次发版都把「未发布」里已经发布过的内容原样再复制一份 —— v0.40.28 起开始积压，
 * v0.40.30 时「未发布」已有 23 条与当版逐字重复的条目，用户读 CHANGELOG 会看到同一件事写两遍。
 *
 * 修法是**整段删除**，不是清空成空壳：没有任何代码读这个段，而留一个只有
 * `### 更新内容 / 升级须知 / 技术细节` 三个空标题的壳子，会被 `extractAllChangelogText()`
 * 当成一个 `## ` 段落渲染出来 —— 用户在「关于 → 更新说明」顶部就看到五个光秃秃的标题
 * （v0.40.31 实测）。
 *
 * 用法：
 *   node scripts/changelog-reset-unreleased.mjs            # 就地删除该段
 *   node scripts/changelog-reset-unreleased.mjs --check    # 只检查，该段还在则 exit 1
 *   node scripts/changelog-reset-unreleased.mjs --dry-run  # 打印结果不写盘
 *
 * `release-prepare.sh` 在插入新版本段落之前调用它（默认模式），之后用 `--check` 当门禁。
 */
import fs from 'node:fs';
import path from 'node:path';

const UNRELEASED_HEADING = '## 未发布';

/**
 * 把 CHANGELOG 正文拆成「未发布段之前 / 未发布段 / 之后」。
 * 找不到「## 未发布」时返回 null（老仓库或已删掉，不报错）。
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

/** 「未发布」段里有没有实际条目（`- ` 开头的列表项）。只用于报告，不决定是否处理。 */
export function unreleasedItemCount(section) {
  return (section.match(/^- /gm) ?? []).length;
}

/** 整段删掉「未发布」，其它字节原样保留（前后空行归一）。 */
export function resetUnreleased(text) {
  const parts = splitUnreleased(text);
  if (!parts) return text;
  const before = parts.before.replace(/\s+$/, '');
  const after = parts.after.replace(/^\n+/, '');
  return after ? `${before}\n\n${after}` : `${before}\n`;
}

// ---------------------------------------------------------------- CLI

function main(argv) {
  const check = argv.includes('--check');
  const dryRun = argv.includes('--dry-run');
  const target = argv.find((a) => a.endsWith('.md')) ?? 'CHANGELOG.md';
  const file = path.resolve(target);

  if (!fs.existsSync(file)) {
    console.error(`✗ 找不到 ${file}`);
    process.exit(1);
  }

  const text = fs.readFileSync(file, 'utf8');
  const parts = splitUnreleased(text);
  if (!parts) {
    if (check) {
      console.log('✓ CHANGELOG 里没有 `## 未发布` 段');
    } else {
      console.log('· CHANGELOG 里没有 `## 未发布` 段，跳过');
    }
    return;
  }

  const count = unreleasedItemCount(parts.section);

  if (check) {
    console.error(
      `✗ CHANGELOG 里还有 \`## 未发布\` 段（${count} 条条目）。` +
        '发版后会与新版段落重复，而且这个段没有任何代码读取，' +
        '留着还会被渲染成一串空标题。先跑 `node scripts/changelog-reset-unreleased.mjs` 删掉它。',
    );
    process.exit(1);
  }

  const next = resetUnreleased(text);
  if (dryRun) {
    console.log(`[dry-run] 会删掉「未发布」段（${count} 条条目）。结果预览：`);
    console.log(next.slice(0, 800));
    return;
  }

  fs.writeFileSync(file, next);
  console.log(`✓ 已删掉「未发布」段（含 ${count} 条条目）（${file}）`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) main(process.argv.slice(2));

export { UNRELEASED_HEADING };
