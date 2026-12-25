#!/usr/bin/env node
// Relative-link check for every markdown file in the repo.
// No dependencies. Exit 0 only when every relative link resolves to a file or directory.
// Skips fenced code, absolute paths, site-root paths, and URLs. Does not check heading anchors.

import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function collectMarkdown(dir, out) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await collectMarkdown(full, out);
    else if (entry.name.endsWith(".md")) out.push(full);
  }
}

function destinationOf(raw) {
  let dest = raw.trim();
  if (dest.startsWith("<")) {
    const end = dest.indexOf(">");
    dest = end === -1 ? dest.slice(1) : dest.slice(1, end);
  } else {
    const match = dest.match(/^(\S+)/);
    dest = match ? match[1] : dest;
  }
  try {
    dest = decodeURIComponent(dest);
  } catch {
    // keep the raw destination; the existence check will fail if it is not a real path
  }
  return dest;
}

function isRelativeFileLink(dest) {
  if (!dest || dest.startsWith("#")) return false;
  if (dest.startsWith("//")) return false;
  if (dest.startsWith("/")) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(dest)) return false;
  return true;
}

const files = [];
if (existsSync(path.join(repoRoot, "docs"))) {
  await collectMarkdown(path.join(repoRoot, "docs"), files);
}
for (const name of ["AGENTS.md", "README.md", "README.zh-CN.md", "AGENTS.local.example.md"]) {
  const full = path.join(repoRoot, name);
  if (existsSync(full)) files.push(full);
}

const inlineLink = /!?\[[^\]]*\]\(([^)]+)\)/g;
const referenceDef = /^\s{0,3}\[[^\]]+\]:\s+(\S+)/;
const broken = [];
let checked = 0;

for (const file of files) {
  const text = await readFile(file, "utf8");
  const lines = text.split(/\r?\n/);
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const mark = fenceMatch[1][0];
      fence = fence === mark ? null : fence ?? mark;
      continue;
    }
    if (fence) continue;

    const candidates = [];
    inlineLink.lastIndex = 0;
    let match;
    while ((match = inlineLink.exec(line))) candidates.push(match[1]);
    const defined = line.match(referenceDef);
    if (defined) candidates.push(defined[1]);

    for (const raw of candidates) {
      const dest = destinationOf(raw);
      if (!isRelativeFileLink(dest)) continue;
      const filePart = dest.split("#")[0].split("?")[0];
      if (!filePart) continue;
      checked++;
      const target = path.resolve(path.dirname(file), filePart);
      const rel = path.relative(repoRoot, target);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        broken.push({ file, line: i + 1, dest, reason: "escapes repo" });
        continue;
      }
      try {
        await stat(target);
      } catch {
        broken.push({ file, line: i + 1, dest, reason: "missing" });
      }
    }
  }
}

if (broken.length > 0) {
  for (const item of broken) {
    const rel = path.relative(repoRoot, item.file);
    console.error(`${rel}:${item.line}: ${item.dest} (${item.reason})`);
  }
  console.error(`${broken.length} broken relative link(s)`);
  process.exit(1);
}

console.log(`checked ${checked} relative links in ${files.length} files, 0 broken`);
