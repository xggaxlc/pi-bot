/**
 * 设置 → 安全 → 「访问密码」卡片的前端单测（D269）。
 *
 * 卡片分两层：`PasswordSettingsView` 吃三态、没有 effect，`renderToStaticMarkup` 就能钉住三种来源的显示口径；
 * `PasswordSettingsCard` 只负责取数/提交，靠源码断言锁住「成功后重载回登录页」「用真密码框而不是 SecretInput」。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

interface PasswordStatus {
  enabled: boolean;
  source: 'none' | 'env' | 'file';
  hashed: boolean;
  canSet: boolean;
  canChange: boolean;
}

interface PasswordDraft {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

const settingsLib = await importWeb<{
  passwordCardMode: (status: PasswordStatus) => 'set' | 'change' | 'managed';
  validatePasswordDraft: (mode: 'set' | 'change' | 'managed', draft: PasswordDraft) => string | null;
}>('features/settings/lib/passwordSettings');

const { PasswordSettingsView } = await importWeb<{ PasswordSettingsView: React.FC<any> }>(
  'features/settings/PasswordSettingsCard',
);

const { SecurityTab } = await importWeb<{ SecurityTab: React.FC<any> }>('features/settings/SecurityTab');

const NOOP = () => {};
const DRAFT: PasswordDraft = { currentPassword: '', newPassword: '', confirmPassword: '' };
const draft = (patch: Partial<PasswordDraft>): PasswordDraft => ({ ...DRAFT, ...patch });

function render(state: unknown, extra: Record<string, unknown> = {}): Promise<string> {
  return renderUi(
    h(PasswordSettingsView, {
      state,
      draft: DRAFT,
      onDraftChange: NOOP,
      onSubmit: NOOP,
      ...extra,
    }),
  );
}

const NONE: PasswordStatus = { enabled: false, source: 'none', hashed: false, canSet: true, canChange: false };
const FILE: PasswordStatus = { enabled: true, source: 'file', hashed: true, canSet: false, canChange: true };
const LEGACY_FILE: PasswordStatus = { enabled: true, source: 'file', hashed: false, canSet: false, canChange: true };
const ENV: PasswordStatus = { enabled: true, source: 'env', hashed: true, canSet: false, canChange: false };

test('未启用（source=none）：风险提示 + 设置密码表单，没有「当前密码」框', async () => {
  const html = await render({ status: 'ready', info: NONE });
  assert.match(html, /data-mode="set"/);
  assert.match(html, /未启用访问密码，能连到这台机器的人都能访问/);
  assert.match(html, /id="new-password"/);
  assert.match(html, /id="confirm-password"/);
  assert.doesNotMatch(html, /id="current-password"/);
  assert.doesNotMatch(html, /data-testid="password-managed"/);
});

test('已启用（source=file）：修改密码表单含原密码框，autoComplete 分别是 current/new', async () => {
  const html = await render({ status: 'ready', info: FILE });
  assert.match(html, /data-mode="change"/);
  assert.match(html, /id="current-password"/);
  assert.match(html, /autocomplete="current-password"/i);
  assert.match(html, /autocomplete="new-password"/i);
  assert.match(html, /type="password"/);
  assert.doesNotMatch(html, /未启用访问密码/);
});

test('旧版明文文件：提示改完自动升级为 scrypt 哈希，但不显示哈希/密码', async () => {
  const legacy = await render({ status: 'ready', info: LEGACY_FILE });
  assert.match(legacy, /旧版明文保存/);
  assert.match(legacy, /scrypt/);
  assert.doesNotMatch(legacy, /scrypt\$1\$/);
  const hashed = await render({ status: 'ready', info: FILE });
  assert.doesNotMatch(hashed, /旧版明文保存/);
});

test('环境变量来源（source=env）：只读，没有任何密码输入框', async () => {
  const html = await render({ status: 'ready', info: ENV });
  assert.match(html, /data-mode="managed"/);
  assert.match(html, /data-testid="password-managed"/);
  assert.match(html, /部署环境变量/);
  assert.doesNotMatch(html, /type="password"/);
  assert.doesNotMatch(html, /data-testid="password-form"/);
  assert.doesNotMatch(html, /id="new-password"/);
});

test('加载中与读取失败都有明确文案，失败时可重试', async () => {
  const loading = await render({ status: 'loading' });
  assert.match(loading, /data-testid="password-status-loading"/);
  assert.match(loading, /读取访问密码状态中/);

  const failed = await render({ status: 'error', message: 'HTTP 401' }, { onRetry: NOOP });
  assert.match(failed, /data-testid="password-status-error"/);
  assert.match(failed, /HTTP 401/);
  assert.match(failed, /重新读取/);
});

test('表单错误就地显示，不整页替换', async () => {
  const html = await render({ status: 'ready', info: NONE }, { formError: '两次输入的新密码不一致' });
  assert.match(html, /data-testid="password-form-error"/);
  assert.match(html, /两次输入的新密码不一致/);
  assert.match(html, /id="new-password"/);
});

test('三态判据与表单校验规则', () => {
  assert.equal(settingsLib.passwordCardMode(NONE), 'set');
  assert.equal(settingsLib.passwordCardMode(FILE), 'change');
  assert.equal(settingsLib.passwordCardMode(ENV), 'managed');

  assert.equal(
    settingsLib.validatePasswordDraft('managed', draft({ newPassword: 'ignored-long-password' })),
    '访问密码由部署环境变量管理，无法在此修改',
  );
  assert.equal(
    settingsLib.validatePasswordDraft('change', draft({ newPassword: 'typed-by-current-owner' })),
    '请输入当前密码',
  );
  assert.equal(settingsLib.validatePasswordDraft('set', draft({})), '请输入新密码');
  assert.equal(
    settingsLib.validatePasswordDraft('set', draft({ newPassword: 'short', confirmPassword: 'short' })),
    '新密码至少 8 个字符',
  );
  assert.equal(
    settingsLib.validatePasswordDraft(
      'set',
      draft({ newPassword: 'first-long-password', confirmPassword: 'second-long-password' }),
    ),
    '两次输入的新密码不一致',
  );
  assert.equal(
    settingsLib.validatePasswordDraft(
      'set',
      draft({ newPassword: ' padded-password-1 ', confirmPassword: ' padded-password-1 ' }),
    ),
    '密码首尾不能包含空格等空白字符',
  );
  assert.equal(
    settingsLib.validatePasswordDraft(
      'change',
      draft({ currentPassword: 'same-long-password', newPassword: 'same-long-password', confirmPassword: 'same-long-password' }),
    ),
    '新密码不能与当前密码相同',
  );
  assert.equal(
    settingsLib.validatePasswordDraft(
      'set',
      draft({ newPassword: '八个字的中文密码', confirmPassword: '八个字的中文密码' }),
    ),
    null,
  );
});

test('卡片接线：成功后重载回登录页、用真密码框、不碰 SecretInput', () => {
  const card = readWebSource('features/settings/PasswordSettingsCard.tsx');
  assert.match(card, /type="password"/);
  assert.match(card, /autoComplete="current-password"/);
  assert.match(card, /autoComplete="new-password"/);
  assert.doesNotMatch(card, /SecretInput/);
  assert.doesNotMatch(card, /\bas any\b/);

  // 成功后唯一的「离开」动作：整页重载（服务端已清 Cookie，不能假装还在登录态）
  const lib = readWebSource('features/settings/lib/passwordSettings.ts');
  assert.match(lib, /window\.location\.reload\(\)/);
  assert.match(card, /reloadForRelogin\(\)/);

  // 取数与提交走独立 api 模块，不和登录状态机混在一起
  const api = readWebSource('lib/api/auth.ts');
  assert.match(api, /\/api\/auth\/password-status/);
  assert.match(api, /\/api\/auth\/password'/);
  assert.doesNotMatch(api, /markAuthAuthenticated|resetAuthState/);
});

test('安全页把访问密码卡片挂上了（与安全级别预设同一个页签）', async () => {
  const html = await renderUi(
    h(SecurityTab, {
      policy: { preset: 'standard' },
      loading: false,
      onSave: NOOP,
    }),
  );
  assert.match(html, /安全级别预设/);
  assert.match(html, /访问密码/);
  assert.match(html, /data-testid="password-status-loading"/);
});

test('安全策略点击即保存：未选完不乐观切换、保存中禁用并提示、失败保留旧策略就地报错', async () => {
  const base = { policy: { preset: 'standard' }, loading: false, onSave: NOOP };

  const idle = await renderUi(h(SecurityTab, base));
  assert.match(idle, /✓ 当前生效/);
  assert.match(idle, /点击切换并立即保存/);
  // 状态区收在「安全级别预设」标题同一行右侧并固定高度（h-5），空闲时为空 —— 不额外占行高也不推动下方卡片
  assert.match(
    idle,
    /<h3[^>]*>安全级别预设<\/h3><div data-testid="security-save-status" class="[^"]*\bh-5\b[^"]*\boverflow-hidden\b[^"]*">/,
  );
  assert.doesNotMatch(idle, /保存中…/);
  assert.doesNotMatch(idle, /role="alert"/);

  const saving = await renderUi(h(SecurityTab, { ...base, saving: true }));
  assert.match(saving, /data-testid="security-save-status"[^>]*class="[^"]*\bh-5\b[^"]*\boverflow-hidden\b/);
  assert.match(saving, /保存中…/);
  assert.match(saving, /disabled=""/);

  // 失败时 policy 仍是旧值（标准），卡片照常渲染，错误只做页内提示且保留 alert/title/truncate
  const failed = await renderUi(
    h(SecurityTab, { ...base, policy: { preset: 'standard' }, saveError: 'HTTP 500' }),
  );
  assert.match(failed, /data-testid="security-save-status"[^>]*class="[^"]*\bh-5\b[^"]*\boverflow-hidden\b/);
  assert.match(failed, /role="alert"[^>]*title="HTTP 500"/);
  assert.match(failed, /class="truncate">HTTP 500</);
  assert.match(failed, /安全级别预设/);
  assert.match(failed, /访问密码/);
});

test('后台会话审批策略卡片与预设卡视觉一致：选中用完整 accent-brand-soft + ring + 绿色对勾', async () => {
  const html = await renderUi(
    h(SecurityTab, {
      policy: { preset: 'standard', backgroundApproval: 'ask' },
      loading: false,
      onSave: NOOP,
    }),
  );
  const radios = [...html.matchAll(/<button[^>]*role="radio"[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
  assert.equal(radios.length, 3);
  assert.doesNotMatch(html, /color-mix\(in_srgb,var\(--accent-brand-soft\)_50%,transparent\)/);

  const selected = radios.filter((btn) => btn.includes('aria-checked="true"'));
  const unselected = radios.filter((btn) => btn.includes('aria-checked="false"'));
  assert.equal(selected.length, 1);
  assert.equal(unselected.length, 2);

  assert.match(selected[0], /按策略弹窗/);
  assert.match(selected[0], /bg-\[var\(--accent-brand-soft\)\]/);
  assert.match(selected[0], /ring-1 ring-\[var\(--accent-brand\)\]/);
  assert.match(selected[0], /lucide-check/);

  for (const btn of unselected) {
    assert.match(btn, /bg-\[var\(--bg-elevated\)\]/);
    assert.doesNotMatch(btn, /lucide-check/);
  }
  assert.match(unselected[0], /推荐/);
});

test('安全页接线：点击直接 onSave，不再有草稿态，也不走底部「保存更改」', () => {
  const tab = readWebSource('features/settings/SecurityTab.tsx');
  assert.match(tab, /onSave\(\{ \.\.\.policy, preset \}\)/);
  assert.match(tab, /onSave\(\{ \.\.\.policy, backgroundApproval \}\)/);
  assert.doesNotMatch(tab, /onChange/);
  assert.doesNotMatch(tab, /securityDraft/);
  // 没有本地选中态：选中态只读 policy（等 PUT 成功后才由外层更新）
  assert.match(tab, /const currentPreset = policy\.preset;/);

  const form = readWebSource('features/settings/modal/useSettingsForm.ts');
  assert.match(form, /\/api\/security', \{ method: 'PUT'/);
  assert.match(form, /securitySaving/);
  assert.doesNotMatch(form, /securityDraft|updateSecurityDraft/);
  // 底部保存不再顺带 PUT 安全策略
  const handleSave = form.slice(form.indexOf('const handleSave'));
  assert.doesNotMatch(handleSave, /\/api\/security/);

  const tabs = readWebSource('features/settings/modal/tabs.ts');
  assert.match(tabs, /TABS_WITHOUT_FOOTER[\s\S]*?'security'/);
});
