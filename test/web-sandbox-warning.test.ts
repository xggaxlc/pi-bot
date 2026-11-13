import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

/**
 * D233 补充：网页上的沙箱告警。
 * - 安全页的 SandboxSection：模式三选一；不可用时给告警块 + 服务端算好的修复命令；`required` 且不可用用红色并说清
 *   「本机命令会全部被拒绝」；可用 / 关闭时不出告警块。
 * - 侧栏提示的判定（纯函数）：只在不可用且没关时出现，`required` 是 blocking。
 */
const { SandboxSection } = await importWeb<{ SandboxSection: any }>('features/settings/SandboxSection');
const { sandboxWarningOf } = await importWeb<{ sandboxWarningOf: (status: any) => string | null }>('components/SandboxWarning');

const down = {
  mode: 'auto',
  enabled: true,
  available: false,
  blocking: false,
  kind: 'bwrap',
  source: 'system',
  bin: '/usr/bin/bwrap',
  problem: 'apparmor',
  reason: 'bwrap: setting up uid map: Permission denied',
  fix: {
    summary: 'Ubuntu 23.10 起默认用 AppArmor 限制非特权 user namespace',
    steps: [{ title: '推荐：启用 Ubuntu 自带的 bwrap profile', commands: 'sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict' }],
    links: ['https://ubuntu.com/blog/ubuntu-23-10-restricted-unprivileged-user-namespaces'],
  },
};

test('SandboxSection：auto + 不可用 → 琥珀告警、原因分类、修复命令、重新检测；三个模式都在', async () => {
  const html = await renderUi(h(SandboxSection, { mode: 'auto', status: down, onModeChange: () => {}, onRecheck: () => {} }));
  assert.match(html, /AppArmor 禁止创建 user namespace/);
  assert.match(html, /role="alert"/);
  assert.match(html, /amber/);
  assert.match(html, /apparmor_parser -r \/etc\/apparmor.d\/bwrap-userns-restrict/);
  assert.match(html, /重新检测/);
  for (const label of ['自动（推荐）', '必须有沙箱', '关闭']) assert.ok(html.includes(label), label);
});

test('SandboxSection：required + 不可用 → 红色，明确说本机命令全部被拒绝', async () => {
  const html = await renderUi(h(SandboxSection, { mode: 'required', status: { ...down, mode: 'required', blocking: true }, onModeChange: () => {} }));
  assert.match(html, /rose/);
  assert.match(html, /全部被拒绝/);
});

test('SandboxSection：可用或已关闭 → 没有告警块', async () => {
  const ok = await renderUi(h(SandboxSection, { mode: 'auto', status: { mode: 'auto', enabled: true, available: true, blocking: false, kind: 'bwrap', source: 'bundled' }, onModeChange: () => {} }));
  assert.ok(!ok.includes('role="alert"'));
  assert.match(ok, /pi-bot 自带/);
  const off = await renderUi(h(SandboxSection, { mode: 'off', status: { ...down, mode: 'off', enabled: false }, onModeChange: () => {} }));
  assert.ok(!off.includes('role="alert"'));
});

test('侧栏提示：不可用且没关才出现；required 是 blocking', () => {
  assert.equal(sandboxWarningOf(down), 'degraded');
  assert.equal(sandboxWarningOf({ ...down, mode: 'required' }), 'blocking');
  assert.equal(sandboxWarningOf({ ...down, mode: 'off' }), null);
  assert.equal(sandboxWarningOf({ ...down, available: true }), null);
  assert.equal(sandboxWarningOf(undefined), null);
});
