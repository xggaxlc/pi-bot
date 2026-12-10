#!/usr/bin/env node
// 部署事实扫描：仓库里不许出现真实主机名、个人家目录下的部署路径、真实内网 / Tailscale 地址。
// 部署事实只写 gitignore 的 AGENTS.local.md（模板 AGENTS.local.example.md）。
//
// 规则都是通用正则，不在仓库里列真实主机名。本机或 CI 想再拦具体名字，用：
//   - 环境变量 PI_BOT_DEPLOY_DENY（逗号分隔，大小写不敏感的子串）；CI 从仓库 secret 注入
//   - gitignore 的 .deploy-facts.local（每行一个词，# 开头是注释）
// 合法示例：用 example.com / *.example.ts.net / 192.0.2.0/24 / /home/user 这类占位；
// test/ 和其他目录一样受全部规则（含 IP）约束：测试要私网地址就写 RFC 5737 文档示例段
// （192.0.2.x / 198.51.100.x / 203.0.113.x）或 192.168.0/1.x，别再写真实内网地址。
// 实在要留的行，行内写 `deploy-facts: allow`。
//
// 用法：node scripts/check-deploy-facts.mjs        扫 git ls-files 的全部文本文件
//       node scripts/check-deploy-facts.mjs a b    只扫给定文件

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 一看就是占位的用户名：任何家目录规则都放行。 */
const PLACEHOLDER_USERS = new Set(['user', 'me', 'you', 'username', 'test', 'dev', 'example', 'xxx', 'foo', 'alice', 'bob']);
/** 云主机 / 容器的通用默认用户：裸家目录放行，但其下的 pi-bot 部署目录照样拦。 */
const GENERIC_USERS = new Set([...PLACEHOLDER_USERS, 'ubuntu', 'root', 'runner', 'node', 'deploy', 'admin', 'app']);
/** `<名>.local` 里的合法名字：文件名约定与示例主机。 */
const LOCAL_NAME_ALLOW = new Set(['agents', 'claude', 'my-mac', 'bot-host', 'xxx', 'printer', 'example', 'host', 'myhost', 'deps', 'cluster', 'svc', 'foo']);

/** 私网 / CGNAT 段（含 Tailscale 100.64/10）。 */
function privateRange(a, b) {
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/** 文档里常见的示例地址：网段边界、x.0.0.x、192.168.0/1.x。真实部署地址很少落在这里。 */
function exampleIp(parts) {
  const [a, b, c, d] = parts;
  if (a === 10 && b === 0 && c === 0) return true;
  if (a === 100 && b === 64 && c === 0) return true;
  if (a === 172 && b === 16 && c === 0) return true;
  if (a === 192 && b === 168 && (c === 0 || c === 1)) return true;
  // RFC 5737 文档示例网段（192.0.2.0/24、198.51.100.0/24、203.0.113.0/24）不是私网，本来就扫不到；
  // 显式写出来是为了把「测试与文档只能用这三个段」这条口径落在代码里，而不是只写在注释里。
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (b === 255 || (c === 255 && d >= 254)) return true; // 段边界，如 10.255.255.255 / 100.127.255.254
  return false;
}

/**
 * IP 规则不扫的路径：只剩「判定网段」的那两个模块本身——它们要先写出各种私网地址才能实现判据。
 * `test/` 不再豁免：测试里要私网地址就写 RFC 5737 文档示例段（见 `exampleIp`）。
 */
const IP_EXEMPT = [/^src\/security\/net-guard\.ts$/, /^src\/routes\/host-guard\.ts$/];

/** 整个跳过的文件。 */
const SKIP_FILES = [/(^|\/)package-lock\.json$/, /^AGENTS\.local\.example\.md$/, /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|br|gz|zip|db|sqlite)$/i];

export function loadDenyTerms(env = process.env, root = repoRoot) {
  const terms = [];
  for (const raw of (env.PI_BOT_DEPLOY_DENY ?? '').split(',')) {
    const term = raw.trim();
    if (term) terms.push(term.toLowerCase());
  }
  const localFile = path.join(root, '.deploy-facts.local');
  if (existsSync(localFile)) {
    for (const raw of readFileSync(localFile, 'utf8').split('\n')) {
      const term = raw.trim();
      if (term && !term.startsWith('#')) terms.push(term.toLowerCase());
    }
  }
  return terms;
}

/**
 * 扫一段文本，返回违规列表。`file` 是仓库相对路径（决定 IP 规则是否生效）。
 * @returns {{ file: string, line: number, rule: string, match: string }[]}
 */
export function scanText(text, file = 'unknown.txt', denyTerms = []) {
  const findings = [];
  const ipExempt = IP_EXEMPT.some((re) => re.test(file));
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.includes('deploy-facts: allow')) continue;
    const hit = (rule, match) => findings.push({ file, line: i + 1, rule, match });

    for (const m of line.matchAll(/(?<![\w.~-])\/(?:home|Users)\/([A-Za-z0-9._-]+)(\/[^\s'"`)\]|,;]*)?/g)) {
      const user = m[1].toLowerCase();
      const rest = m[2] ?? '';
      if (!GENERIC_USERS.has(user)) hit('personal-home', m[0]);
      else if (!PLACEHOLDER_USERS.has(user) && /^\/(\.pi-bot|pi-bot[\w.-]*)(\/|$)/.test(rest)) hit('deploy-dir', m[0]);
    }

    for (const m of line.matchAll(/(?<![\w.-])([A-Za-z0-9-]+)\.local(?![\w.-])/g)) {
      if (!LOCAL_NAME_ALLOW.has(m[1].toLowerCase())) hit('mdns-host', m[0]);
    }

    for (const m of line.matchAll(/(?<![\w.-])((?:[A-Za-z0-9-]+\.)+)ts\.net(?![\w-])/g)) {
      if (!/(^|\.)example\./i.test(m[1])) hit('tailnet-host', m[0]);
    }

    if (!ipExempt) {
      for (const m of line.matchAll(/(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\w.]*\d)/g)) {
        const parts = m.slice(1, 5).map(Number);
        if (parts.some((n) => n > 255)) continue;
        if (privateRange(parts[0], parts[1]) && !exampleIp(parts)) hit('private-ip', m[0]);
      }
    }

    if (denyTerms.length > 0) {
      const lower = line.toLowerCase();
      for (const term of denyTerms) if (lower.includes(term)) hit('deny-term', '(本机登记词)');
    }
  }
  return findings;
}

function trackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' });
  return out.split('\0').filter(Boolean);
}

function main(argv) {
  const files = argv.length > 0 ? argv.map((f) => path.relative(repoRoot, path.resolve(f))) : trackedFiles();
  const denyTerms = loadDenyTerms();
  const findings = [];
  for (const file of files) {
    if (SKIP_FILES.some((re) => re.test(file))) continue;
    const full = path.join(repoRoot, file);
    if (!existsSync(full)) continue;
    const buf = readFileSync(full);
    if (buf.includes(0)) continue; // 二进制
    findings.push(...scanText(buf.toString('utf8'), file.split(path.sep).join('/'), denyTerms));
  }
  for (const f of findings) console.error(`${f.file}:${f.line}  [${f.rule}]  ${f.match}`);
  if (findings.length > 0) {
    console.error(`\ncheck-deploy-facts: ${findings.length} 处疑似部署事实。改成占位（example.com、/home/user、{prod-data-dir} 等），` +
      '真实值写 AGENTS.local.md；确是示例就在行内加 `deploy-facts: allow`。');
    process.exit(1);
  }
  console.log(`check-deploy-facts: ${files.length} 个文件，0 处命中${denyTerms.length ? `（含 ${denyTerms.length} 个本机登记词）` : ''}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
