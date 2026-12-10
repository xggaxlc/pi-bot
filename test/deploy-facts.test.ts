import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadDenyTerms, scanText } from '../scripts/check-deploy-facts.mjs';

type Finding = { file: string; line: number; rule: string; match: string };
const scan = scanText as (text: string, file?: string, deny?: string[]) => Finding[];

// 泄漏夹具在运行时拼出来，免得这个测试文件本身被仓库扫描拦下
const H = '/' + 'home';
const leaks: Record<string, string> = {
  'personal-home': `生产代码在 ${H}/alicew/pi-bot`,
  'deploy-dir': `dev 数据目录 ${H}/ubuntu/pi-bot-dev-data`,
  'mdns-host': `curl http://${'office-mini'}.local:3210/health`,
  'tailnet-host': `https://${'mybox.tail1234'}.ts.net`,
  'private-ip': `局域网地址 192.168.${'77'}.5:3210`,
};

test('deploy-facts：每类泄漏夹具都会被拦下', () => {
  for (const [rule, text] of Object.entries(leaks)) {
    const found = scan(text, 'docs/ops/example.md');
    assert.ok(found.some((f) => f.rule === rule), `${rule} 没拦住：${text}`);
  }
  const cgnat = scan(`Tailscale IP 100.${'101'}.7.9`, 'README.md');
  assert.equal(cgnat[0]?.rule, 'private-ip');
});

test('deploy-facts：合法示例与占位不报', () => {
  const ok = [
    'PI_BOT_ALLOWED_HOSTS=bot.example.ts.net,my-mac.local',
    '复制 AGENTS.local.example.md 为 AGENTS.local.md',
    '默认数据目录 ~/.pi-bot，示例 /home/user/.pi-bot 与 /home/dev/app',
    '远程机 cwd 如 /home/ubuntu 或 /opt/app',
    '文档地址 192.0.2.10、198.51.100.7、203.0.113.9，公网 8.8.8.8',
    '示例内网 192.168.1.100、10.0.0.1、100.64.0.1、172.16.0.1；段边界 10.255.255.255',
    'k8s 服务 api.svc.cluster.local',
    '模型 id team-gateway/home/opencode-go/deepseek',
    `特意保留 192.168.${'77'}.5 <!-- deploy-facts: allow -->`,
    '{prod-data-dir}/bot.db 与 {dev-host}',
  ];
  for (const line of ok) assert.deepEqual(scan(line, 'docs/ops/example.md'), [], line);
});

test('deploy-facts：test/ 也受 IP 规则扫描，只有网段判定代码本身豁免', () => {
  // 测试里要私网地址就写 RFC 5737 文档示例段或 192.168.0/1.x，这两类永远放行；
  // 真实内网地址（哪怕在 test/ 里）一律拦下——夹具要用就运行时拼出来。
  assert.deepEqual(scan('示例 192.0.2.10、198.51.100.7、203.0.113.9、192.168.1.10', 'test/x.test.ts'), []);
  assert.equal(scan(`局域网 192.168.${String(77)}.5`, 'test/x.test.ts')[0]?.rule, 'private-ip');
  assert.deepEqual(scan(`blocks 192.168.${String(77)}.5`, 'src/security/net-guard.ts'), []);
  assert.equal(scan(`${H}/alicew/x`, 'test/x.test.ts')[0]?.rule, 'personal-home');
});

test('deploy-facts：本机登记词来自环境变量与 .deploy-facts.local，大小写不敏感', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-facts-'));
  fs.writeFileSync(path.join(root, '.deploy-facts.local'), '# 注释\nSecret-Box\n');
  const terms = loadDenyTerms({ PI_BOT_DEPLOY_DENY: 'other-host, ' }, root) as string[];
  assert.deepEqual(terms, ['other-host', 'secret-box']);
  const found = scan('ssh SECRET-BOX 然后 other-host', 'docs/a.md', terms);
  assert.equal(found.filter((f) => f.rule === 'deny-term').length, 2);
  assert.ok(found.every((f) => !f.match.toLowerCase().includes('secret')), '报告里不应回显登记词');
});

test('deploy-facts：CLI 对泄漏文件退出 1，对干净文件退出 0', () => {
  const script = fileURLToPath(new URL('../scripts/check-deploy-facts.mjs', import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-facts-cli-'));
  const bad = path.join(dir, 'bad.md');
  const good = path.join(dir, 'good.md');
  fs.writeFileSync(bad, `${leaks['deploy-dir']}\n`);
  fs.writeFileSync(good, '示例 https://bot-host.example.ts.net 与 192.0.2.1\n');
  const env = { ...process.env, PI_BOT_DEPLOY_DENY: '' };
  assert.throws(() => execFileSync('node', [script, bad], { env, stdio: 'pipe' }), (err: { status?: number }) => err.status === 1);
  execFileSync('node', [script, good], { env, stdio: 'pipe' });
});

test('deploy-facts：当前仓库是干净的', () => {
  const script = fileURLToPath(new URL('../scripts/check-deploy-facts.mjs', import.meta.url));
  execFileSync('node', [script], { env: { ...process.env, PI_BOT_DEPLOY_DENY: '' }, stdio: 'pipe' });
});
