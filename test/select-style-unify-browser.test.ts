/**
 * 全站 `<Select>` 样式统一后的真浏览器几何验收（真实 React 挂载 + Tailwind 样式 + 真 Chromium）。
 *
 * 覆盖：
 * 1. `EditAcpModal`（展开「高级设置」的 `#acp-perm`、`#acp-model`、`#acp-thinking`）与
 *    `EditMcpModal`（`#mcp-protocol`）实挂载，在桌面（1280×800）与手机（390×844）下校验：
 *    - `appearance: none`，包裹层内存在可见装饰 `<svg>`（`aria-hidden="true"`、`pointer-events: none`）；
 *    - 箭头距 select 右边框一致：`svgRightGap` ≈ 10px（`right-2.5`）、`svgCenterGap` ≈ 17px（±1px，`w-3.5` 宽 14px）；
 *    - `paddingLeft` 符合尺寸档，`paddingRight` ≥ 箭头左边界到右边框距离 + 4px（文本不与箭头重叠）；
 *    - 无横向溢出；`EditAcpModal` 额外跑 base / imessage × 浅色 / 深色四组主题。
 * 2. 抽查代表页面覆盖三档尺寸（`md` / `sm` / `xs`）：
 *    - `sm`：`McpOAuthFields`、`CustomEndpointSection`
 *    - `md`：`GeneralTab`（`#setting-locale-timezone`）、`LimitsTab`（`#settings-codemode-scope`）、
 *            `SettingControl`、`RuntimeModelTab`（含 `FallbackModelField`）、`KernelPluginCard`
 *    - `xs`：`UsageTabView`（按 Bot 筛选，含超长不可断词 Bot 名在 340px 窄容器下的收缩防溢出）、`ExportPanelView`（对话范围）
 *    校验各档高度/字号/左内边距、同档箭头距右边框差值 ≤ 1px、无溢出。
 * 4. 内核插件 `webhooks`（新建/编辑来源）与 `external-mcp-tools`（已有/新建目录权限）经 `KernelClientBundler`
 *    打包 + `installPlatformModules()` 实挂载，覆盖 base/imessage × 浅/深色 × 中/英文 × 桌面（1280×800）/
 *    手机（390×844），校验箭头几何、选项文案切换、字段宽度与行内按钮不溢出。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { buildOneThemePack } from '../kernel-plugins/app-skins/skins/packs.js';
import {
  EXTERNAL_MCP_TOOL_CATALOG,
  EXTERNAL_MCP_TOOL_GROUPS,
  createDefaultSettings,
} from '../kernel-plugins/external-mcp-tools/shared/catalog.js';
import { KernelClientBundler } from '../src/kernel/host/client-bundler.js';
import { findChromium, launchChromium, tempDir } from './helpers/cdp.js';

const REPO = path.resolve(import.meta.dirname, '..');
const WEB = path.join(REPO, 'web');
const TW_BIN = path.join(WEB, 'node_modules', '.bin', 'tailwindcss');

function probeChromeBinary(): string | null {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const fromHelper = findChromium();
  if (fromHelper) return fromHelper;
  for (const name of ['google-chrome', 'chromium', 'chromium-browser']) {
    try {
      const out = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (out && fs.existsSync(out)) return out;
    } catch {
      // Not on PATH.
    }
  }
  return null;
}

const CHROME_BINARY = probeChromeBinary();
const SKIP_REASON = !CHROME_BINARY
  ? 'No Chromium / Chrome found (set PI_BOT_TEST_CHROME or CHROME_PATH)'
  : !fs.existsSync(TW_BIN)
    ? 'web/node_modules not installed'
    : '';

interface SelectGeometry {
  key: string;
  id: string;
  appearance: string;
  height: number;
  width: number;
  fontSize: number;
  paddingLeft: number;
  paddingRight: number;
  hasSvg: boolean;
  svgVisible: boolean;
  svgAriaHidden: string | null;
  svgPointerEvents: string | null;
  svgWidth: number | null;
  svgRightGap: number | null;
  svgCenterGap: number | null;
  svgLeftFromSelectRight: number | null;
  backgroundColor: string;
  rightOverflow: boolean;
  viewportOverflow: boolean;
}

const IMESSAGE_PACK = buildOneThemePack('imessage');
const PLUGIN_EXT_MCP_PAYLOAD = (() => {
  const settings = createDefaultSettings();
  settings.allowedRoots = [
    { id: 'root-1', path: '/Users/me/projects/notes', mode: 'ro', label: 'Notes' },
  ];
  return {
    settings,
    groups: EXTERNAL_MCP_TOOL_GROUPS,
    tools: EXTERNAL_MCP_TOOL_CATALOG,
    stats: {
      enabledToolCount: Object.keys(settings.enabledTools).length,
      totalToolCount: EXTERNAL_MCP_TOOL_CATALOG.length,
      rootCount: settings.allowedRoots.length,
      rwRootCount: 0,
      active: true,
    },
  };
})();

const HARNESS_SRC = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { setLocalePreference } from './src/lib/i18n';
import {
  BASE_THEME_PACK,
  registerThemePack,
  setStoredThemePreset,
  applyThemeToDocument,
} from './src/lib/theme';
import { EditAcpModal } from './src/features/settings/EditAcpModal';
import { EditMcpModal } from './src/features/settings/EditMcpModal';
import { McpOAuthFields } from './src/features/settings/mcp/McpOAuthFields';
import { CustomEndpointSection } from './src/features/settings/provider/CustomEndpointSection';
import { GeneralTab } from './src/features/settings/modal/GeneralTab';
import { LimitsTab } from './src/features/settings/modal/LimitsTab';
import { SettingControl } from './src/features/settings/SettingControl';
import { RuntimeModelTab } from './src/features/bot-editor/RuntimeModelTab';
import { KernelPluginCard } from './src/features/settings/extensions/KernelPluginCard';
import { UsageTabView } from './src/features/settings/UsageTab';
import { ExportPanelView } from './src/features/transfer/ExportPanel';
import { installPlatformModules } from './src/plugins/platformModules';

setLocalePreference('zh-Hans');
(window as unknown as { __setSelectTestLocale: (loc: 'zh-Hans' | 'en') => void }).__setSelectTestLocale =
  (loc) => setLocalePreference(loc);
registerThemePack(BASE_THEME_PACK);
registerThemePack(${JSON.stringify(IMESSAGE_PACK)});
(window as unknown as { __applySelectTestTheme: (preset: string, mode: 'light' | 'dark') => void }).__applySelectTestTheme =
  (preset, mode) => {
    setStoredThemePreset(preset);
    applyThemeToDocument(mode, mode === 'dark', { persistSnapshot: false });
  };
(window as unknown as { __applySelectTestTheme: (preset: string, mode: 'light' | 'dark') => void }).__applySelectTestTheme('base', 'light');

const ACP_AGENT = {
  id: 'agy',
  name: 'AGY',
  command: 'agy',
  args: ['acp'],
  cwd: '',
  permissionMode: 'follow_policy',
  defaultModel: 'gemini-long',
  defaultThinkingLevel: 'high',
  timeoutSec: 600,
  envKeys: [],
  models: [
    {
      id: 'gemini-long',
      name: 'Gemini Very Long Enterprise Model Name For Overlap Check',
      description: '2x multiplier',
      thinkingLevels: [
        { id: 'high', name: 'High' },
        { id: 'medium', name: 'Medium' },
      ],
    },
  ],
  thinkingLevels: [
    { id: 'high', name: 'High' },
    { id: 'medium', name: 'Medium' },
  ],
};

const MODELS = [
  { provider: 'openai', id: 'gpt-4o-mini', name: 'GPT-4o mini', thinkingLevels: ['off', 'low', 'medium'] },
  { provider: 'anthropic', id: 'claude-sonnet', name: 'Claude Sonnet', thinkingLevels: ['off', 'low', 'medium', 'high'] },
];

const PLUGIN = {
  id: 'desktop',
  name: 'Desktop',
  version: '1.0.0',
  description: 'desc',
  entry: 'index.ts',
  enabled: true,
  scope: { scope: 'global' },
  config: { mode: 'auto' },
  botConfigs: {},
  status: 'active',
  inject: [],
  provides: [],
  missingServices: [],
  registeredTools: [],
  registeredRoutes: [],
  configSchema: [
    {
      key: 'mode',
      label: '默认画质',
      type: 'select',
      default: 'auto',
      options: [
        { value: 'auto', label: '自动' },
        { value: 'hd', label: '高清' },
      ],
    },
  ],
};

const AcpMode = () => (
  <EditAcpModal
    open={true}
    onOpenChange={() => {}}
    agent={ACP_AGENT}
    onSaved={() => {}}
  />
);

const McpMode = () => (
  <EditMcpModal
    open={true}
    onOpenChange={() => {}}
    onSaved={() => {}}
  />
);

const GalleryMode = () => (
  <div className="p-3 space-y-4 max-w-[960px]">
    <section data-select-case="mcp-oauth" data-tier="sm" className="w-72">
      <McpOAuthFields
        oauthEnabled={true}
        onOAuthEnabledChange={() => {}}
        oauthClientId=""
        onOAuthClientIdChange={() => {}}
        oauthClientSecret=""
        onOAuthClientSecretChange={() => {}}
        oauthScope=""
        onOAuthScopeChange={() => {}}
        oauthCallbackUrl=""
        onOAuthCallbackUrlChange={() => {}}
        oauthCallbackPort=""
        onOAuthCallbackPortChange={() => {}}
        oauthClientRegistration="auto"
        onOAuthClientRegistrationChange={() => {}}
        oauthAuthServerMetadataUrl=""
        onOAuthAuthServerMetadataUrlChange={() => {}}
      />
    </section>

    <section data-select-case="custom-endpoint" data-tier="sm" className="w-80">
      <CustomEndpointSection
        isCreate={true}
        id=""
        onIdChange={() => {}}
        name=""
        onNameChange={() => {}}
        apiProtocol="openai-completions"
        onApiProtocolChange={() => {}}
        baseUrl=""
        onBaseUrlChange={() => {}}
        apiKey=""
        onApiKeyChange={() => {}}
        showApiKey={false}
        onToggleShowApiKey={() => {}}
      />
    </section>

    <section data-select-case="general-tz" data-tier="md" className="w-80">
      <GeneralTab
        specs={[{ key: 'locale.timezone', label: '时区', type: 'string', default: '', overridable: false }]}
        drafts={{ 'locale.timezone': 'Asia/Shanghai' }}
        models={MODELS}
        disabled={false}
        onDraftChange={() => {}}
      />
    </section>

    <section data-select-case="limits-codemode" data-tier="md" className="w-full max-w-[600px]">
      <LimitsTab
        specs={[]}
        drafts={{}}
        disabled={false}
        onDraftChange={() => {}}
        codemodeScope="off"
        onCodemodeScopeChange={() => {}}
      />
    </section>

    <section data-select-case="setting-control-enum" data-tier="md" className="w-full max-w-[500px]">
      <SettingControl
        spec={{
          key: 'demo.mode',
          label: '模式',
          type: 'enum',
          default: 'fast',
          overridable: true,
          options: [
            { value: 'fast', label: '快速' },
            { value: 'safe', label: '稳妥' },
          ],
        }}
        draft="fast"
        overridden={false}
        disabled={false}
        onChange={() => {}}
      />
    </section>

    <section data-select-case="runtime-model" data-tier="md" className="w-full max-w-[600px]">
      <RuntimeModelTab
        active={true}
        bot={{ id: 'bot-a', name: 'Alpha', title: '', avatar: { icon: 'bot', color: '#10b981' }, createdAt: 1, updatedAt: 1 }}
        models={MODELS}
        globalModel="openai/gpt-4o-mini"
        fallbackDraft=""
        fallbackError=""
        onFallbackChange={() => {}}
        concurrencyDraft=""
        onConcurrencyChange={() => {}}
        settingsLoadFailed={false}
        globalConcurrency={6}
        globalShowThinking={true}
        showThinkingDraft="inherit"
        onShowThinkingChange={() => {}}
        globalShowTools={false}
        showToolsDraft="inherit"
        onShowToolsChange={() => {}}
        globalCodemodeEnabled={false}
        codemodeDraft="inherit"
        onCodemodeChange={() => {}}
      />
    </section>

    <section data-select-case="kernel-plugin" data-tier="md" className="w-full max-w-[500px]">
      <KernelPluginCard
        plugin={PLUGIN}
        expanded={true}
        busy={false}
        scopeDraft={{ scope: 'global' }}
        configDraft={{ mode: 'auto' }}
        backups={[]}
        bots={[]}
        onToggleExpand={() => {}}
        onReload={() => {}}
        onUpdate={() => {}}
        onInstallDeps={() => {}}
        onRollback={() => {}}
        onRequestUninstall={() => {}}
        onScopeDraftChange={() => {}}
        onConfigDraftChange={() => {}}
      />
    </section>

    <section data-select-case="usage-filter" data-tier="xs" className="w-full max-w-[340px]">
      <UsageTabView
        view={{
          status: 'ready',
          payload: {
            total: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, calls: 1, cacheHitRatio: null },
            rows: [],
            timezone: 'Asia/Shanghai',
            from: '2026-12-30',
            to: '2026-12-30',
          },
        }}
        bots={[{ id: 'b1', name: 'Alpha' }, { id: 'b-long', name: 'SuperLongUnbrokenBotNameWithoutSpaces0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ' }]}
        filters={{ from: '', to: '', botId: 'b-long' }}
        onFiltersChange={() => {}}
      />
    </section>

    <section data-select-case="export-range" data-tier="xs" className="w-full max-w-[360px]">
      <ExportPanelView
        bots={[{ id: 'b1', name: 'Alpha', avatar: { icon: 'bot', color: '#10b981' } }]}
        state={{
          selectedIds: ['b1'],
          include: { conversations: true, memory: true, skills: true, workspace: false, conversationRange: 'all' },
          status: 'idle',
          error: null,
          downloadedAs: null,
        }}
        onToggleBot={() => {}}
        onSelectAll={() => {}}
        onInvert={() => {}}
        onToggleInclude={() => {}}
        onChangeConversationRange={() => {}}
        onExport={() => {}}
      />
    </section>
  </div>
);

const PluginsMode = () => {
  const [loaded, setLoaded] = React.useState<{
    WebhooksTab: React.ComponentType<any>;
    ExternalMcpToolsTab: React.ComponentType;
  } | null>(null);
  const [loadErr, setLoadErr] = React.useState<string | null>(null);

  React.useEffect(() => {
    const win = window as unknown as {
      __PI_BOT_REGISTER_PLUGIN_CSS__?: (pluginId: string, css: string) => void;
      __PLUGIN_BUNDLES__?: { webhooks: string; extMcp: string };
    };
    const origFetch = window.fetch;
    window.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/p/external-mcp-tools/settings')) {
        return new Response(JSON.stringify(${JSON.stringify(PLUGIN_EXT_MCP_PAYLOAD)}), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ clients: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    installPlatformModules();
    win.__PI_BOT_REGISTER_PLUGIN_CSS__ = (pluginId, css) => {
      const existing = document.querySelector(\`style[data-plugin-css="\${pluginId}"]\`);
      if (existing) existing.remove();
      const style = document.createElement('style');
      style.setAttribute('data-plugin-css', pluginId);
      style.textContent = css;
      document.head.appendChild(style);
    };

    const bundles = win.__PLUGIN_BUNDLES__;
    if (!bundles) {
      setLoadErr('Missing window.__PLUGIN_BUNDLES__');
      return () => {
        window.fetch = origFetch;
      };
    }

    const whUrl = URL.createObjectURL(new Blob([bundles.webhooks], { type: 'text/javascript' }));
    const extUrl = URL.createObjectURL(new Blob([bundles.extMcp], { type: 'text/javascript' }));
    let cancelled = false;
    Promise.all([import(whUrl), import(extUrl)])
      .then(([whMod, extMod]) => {
        if (!cancelled) {
          setLoaded({ WebhooksTab: whMod.WebhooksTab, ExternalMcpToolsTab: extMod.ExternalMcpToolsTab });
        }
      })
      .catch((err) => {
        if (!cancelled) setLoadErr(String(err));
      })
      .finally(() => {
        URL.revokeObjectURL(whUrl);
        URL.revokeObjectURL(extUrl);
      });

    return () => {
      cancelled = true;
      window.fetch = origFetch;
    };
  }, []);

  const mockWebhooksApi = React.useMemo(
    () => ({
      listEndpoints: async () => [
        {
          id: 'ep-1',
          botId: 'bot-1',
          name: 'Repo alerts',
          source: 'github',
          events: ['pull_request'],
          enabled: true,
          url: '/api/webhooks/bot-1/ep-1',
          secretPrefix: 'whsec_1234',
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
          lastEventAt: null,
        },
      ],
      createEndpoint: async () => {
        throw new Error('unused');
      },
      updateEndpoint: async () => {
        throw new Error('unused');
      },
      rotateSecret: async () => {
        throw new Error('unused');
      },
      deleteEndpoint: async () => {},
      listEvents: async () => [],
    }),
    [],
  );

  if (loadErr) return <pre id="plugin-load-error">{loadErr}</pre>;
  if (!loaded) return <div id="plugin-loading">loading…</div>;
  const { WebhooksTab, ExternalMcpToolsTab } = loaded;
  return (
    <div className="p-3 space-y-6">
      <section data-select-case="plugin-webhooks" data-tier="sm" className="w-full max-w-[600px]">
        <WebhooksTab botId="bot-1" active={true} modalOpen={true} api={mockWebhooksApi} />
      </section>
      <section data-select-case="plugin-ext-mcp" data-tier="sm" className="w-full max-w-[680px]">
        <ExternalMcpToolsTab />
      </section>
    </div>
  );
};

const mode = location.hash.startsWith('#plugins')
  ? 'plugins'
  : location.hash.startsWith('#gallery')
    ? 'gallery'
    : location.hash.startsWith('#mcp')
      ? 'mcp'
      : 'acp';
const root = createRoot(document.getElementById('app'));
root.render(
  mode === 'plugins'
    ? <PluginsMode />
    : mode === 'gallery'
      ? <GalleryMode />
      : mode === 'mcp'
        ? <McpMode />
        : <AcpMode />,
);
`;

function assertSelectUnified(item: SelectGeometry, tier: 'md' | 'sm' | 'xs', label: string): void {
  assert.equal(item.appearance, 'none', `${label} (${item.id}): appearance 应为 none`);
  assert.equal(item.hasSvg, true, `${label} (${item.id}): 缺少自定义箭头 svg`);
  assert.equal(item.svgVisible, true, `${label} (${item.id}): 箭头 svg 不可见`);
  assert.equal(item.svgAriaHidden, 'true', `${label} (${item.id}): 箭头 svg 应标记 aria-hidden="true"`);
  assert.equal(item.svgPointerEvents, 'none', `${label} (${item.id}): 箭头 svg 应为 pointer-events: none`);
  assert.ok(
    item.svgRightGap !== null && Math.abs(item.svgRightGap - 10) <= 1,
    `${label} (${item.id}): 箭头右边缘距 select 右边框应为 10±1px，实际 ${item.svgRightGap}`,
  );
  assert.ok(
    item.svgCenterGap !== null && Math.abs(item.svgCenterGap - 17) <= 1,
    `${label} (${item.id}): 箭头中心距 select 右边框应为 17±1px（right-2.5 + w-3.5/2），实际 ${item.svgCenterGap}`,
  );
  assert.ok(
    item.svgLeftFromSelectRight !== null && item.paddingRight >= item.svgLeftFromSelectRight + 4,
    `${label} (${item.id}): paddingRight(${item.paddingRight}px) 应大于箭头左界到右边框距离(${item.svgLeftFromSelectRight}px)+4px`,
  );
  assert.notEqual(item.backgroundColor, 'transparent', `${label} (${item.id}): select 背景不应透明`);
  assert.notEqual(item.backgroundColor, 'rgba(0, 0, 0, 0)', `${label} (${item.id}): select 背景不应透明`);
  assert.equal(item.rightOverflow, false, `${label} (${item.id}): select 右侧超出容器/视口`);
  assert.equal(item.viewportOverflow, false, `${label} (${item.id}): 页面出现横向溢出`);

  if (tier === 'md') {
    assert.ok(Math.abs(item.height - 36) <= 1, `${label} (${item.id}): md 高度应为 36px，实际 ${item.height}`);
    assert.ok(Math.abs(item.fontSize - 13) <= 0.5, `${label} (${item.id}): md 字号应为 13px，实际 ${item.fontSize}`);
    assert.ok(Math.abs(item.paddingLeft - 12) <= 1, `${label} (${item.id}): md 左内边距应为 12px，实际 ${item.paddingLeft}`);
  } else if (tier === 'sm') {
    assert.ok(Math.abs(item.height - 32) <= 1, `${label} (${item.id}): sm 高度应为 32px，实际 ${item.height}`);
    assert.ok(Math.abs(item.fontSize - 12) <= 0.5, `${label} (${item.id}): sm 字号应为 12px，实际 ${item.fontSize}`);
    assert.ok(Math.abs(item.paddingLeft - 10) <= 1, `${label} (${item.id}): sm 左内边距应为 10px，实际 ${item.paddingLeft}`);
  } else {
    assert.ok(item.height >= 22 && item.height <= 28, `${label} (${item.id}): xs 高度应在 22..28px，实际 ${item.height}`);
    assert.ok(Math.abs(item.fontSize - 11) <= 0.5, `${label} (${item.id}): xs 字号应为 11px，实际 ${item.fontSize}`);
    assert.ok(Math.abs(item.paddingLeft - 8) <= 1, `${label} (${item.id}): xs 左内边距应为 8px，实际 ${item.paddingLeft}`);
  }
}

test('Real Chrome geometry: EditAcpModal, EditMcpModal and representative selects share unified Select arrow spacing', {
  skip: SKIP_REASON || false,
}, async () => {
  const prevEnvChrome = process.env.PI_BOT_TEST_CHROME;
  if (!process.env.PI_BOT_TEST_CHROME && CHROME_BINARY) process.env.PI_BOT_TEST_CHROME = CHROME_BINARY;

  const workDir = tempDir('pibot-select-unify-');
  const cssOut = path.join(workDir, 'tw.css');
  const pluginsDataOut = path.join(workDir, 'plugins-data.js');
  const jsOut = path.join(workDir, 'bundle.js');
  const htmlFile = path.join(workDir, 'index.html');
  let browser: Awaited<ReturnType<typeof launchChromium>> | null = null;

  try {
    const bundler = new KernelClientBundler();
    const [webhooksBundle, extMcpBundle] = await Promise.all([
      bundler.bundle('webhooks', path.join(REPO, 'kernel-plugins', 'webhooks'), 'client.tsx'),
      bundler.bundle('external-mcp-tools', path.join(REPO, 'kernel-plugins', 'external-mcp-tools'), 'client.tsx'),
    ]);
    fs.writeFileSync(
      pluginsDataOut,
      `window.__PLUGIN_BUNDLES__ = ${JSON.stringify({ webhooks: webhooksBundle.code, extMcp: extMcpBundle.code })};\n`,
      'utf8',
    );

    const harnessFile = path.join(workDir, 'select-harness.tsx');
    fs.writeFileSync(harnessFile, HARNESS_SRC, 'utf8');
    execFileSync(
      TW_BIN,
      [
        '-i', path.join(WEB, 'src', 'index.css'),
        '-o', cssOut,
        '--content', `./index.html,./src/**/*.{js,ts,jsx,tsx},${harnessFile}`,
        '--minify',
      ],
      {
        cwd: WEB,
        stdio: 'pipe',
      },
    );
    await esbuild.build({
      stdin: {
        contents: HARNESS_SRC,
        loader: 'tsx',
        resolveDir: WEB,
        sourcefile: 'select-harness.tsx',
      },
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: ['es2022'],
      nodePaths: [path.join(WEB, 'node_modules')],
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      outfile: jsOut,
    });

    const html = `<!DOCTYPE html>
<html lang="zh-Hans" data-theme-preset="base">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>${fs.readFileSync(cssOut, 'utf8')}</style>
</head>
<body class="bg-[var(--bg-canvas)] text-[var(--text-primary)] font-sans antialiased">
  <div id="app"></div>
  <script src="./plugins-data.js"></script>
  <script src="./bundle.js"></script>
</body>
</html>`;
    fs.writeFileSync(htmlFile, html, 'utf8');

    browser = await launchChromium({ userDataDir: path.join(workDir, 'chrome-profile') });
    const measureExpr = (selector: string) => `(() => {
      const vw = document.documentElement.clientWidth;
      const vpOverflow = document.documentElement.scrollWidth > vw + 1;
      const round = (n) => Math.round(n * 10) / 10;
      return Array.from(document.querySelectorAll(${JSON.stringify(selector)})).map((sel) => {
        const r = sel.getBoundingClientRect();
        const cs = getComputedStyle(sel);
        const parent = sel.parentElement;
        const svg = parent ? parent.querySelector('svg') : null;
        const sr = svg ? svg.getBoundingClientRect() : null;
        const scs = svg ? getComputedStyle(svg) : null;
        const section = sel.closest('[data-select-case]');
        const secRect = section ? section.getBoundingClientRect() : null;
        const rightOverflow = r.right > vw + 1 || (secRect ? r.right > secRect.right + 1 : false);
        const svgVisible = Boolean(
          sr && scs && sr.width > 0 && sr.height > 0 &&
          scs.display !== 'none' && scs.visibility !== 'hidden' && Number(scs.opacity) > 0
        );
        return {
          key: section ? section.getAttribute('data-select-case') : (sel.id || '(no-key)'),
          id: sel.id || sel.getAttribute('data-testid') || sel.getAttribute('aria-label') || sel.name || '(no-id)',
          appearance: cs.appearance,
          height: round(r.height),
          width: round(r.width),
          fontSize: parseFloat(cs.fontSize),
          paddingLeft: parseFloat(cs.paddingLeft),
          paddingRight: parseFloat(cs.paddingRight),
          hasSvg: Boolean(svg),
          svgVisible,
          svgAriaHidden: svg ? svg.getAttribute('aria-hidden') : null,
          svgPointerEvents: scs ? scs.pointerEvents : null,
          svgWidth: sr ? round(sr.width) : null,
          svgRightGap: sr ? round(r.right - sr.right) : null,
          svgCenterGap: sr ? round(r.right - (sr.left + sr.width / 2)) : null,
          svgLeftFromSelectRight: sr ? round(r.right - sr.left) : null,
          backgroundColor: cs.backgroundColor,
          rightOverflow,
          viewportOverflow: vpOverflow,
        };
      });
    })()`;

    const raf = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`;

    // 1. EditAcpModal 高级设置三下拉：桌面 + 手机 × base/imessage × 浅色/深色
    const acpPage = await browser.newPage();
    await acpPage.setViewport(1280, 800, false);
    await acpPage.navigate(`${pathToFileURL(htmlFile).href}#acp`);
    await acpPage.waitFor(`Boolean(document.querySelector('button[aria-expanded="false"]'))`, 10_000);
    await acpPage.evaluate(`document.querySelector('button[aria-expanded="false"]').click()`);
    await acpPage.waitFor(`document.querySelectorAll('#acp-perm, #acp-model, #acp-thinking').length === 3`, 5_000);
    await acpPage.evaluate(raf);

    const acpDesktop = await acpPage.evaluate<SelectGeometry[]>(measureExpr('#acp-perm, #acp-model, #acp-thinking'));
    assert.equal(acpDesktop.length, 3);
    for (const item of acpDesktop) assertSelectUnified(item, 'sm', 'acp-desktop-1280x800');

    await acpPage.setViewport(390, 844, true);
    await acpPage.evaluate(raf);
    const acpMobile = await acpPage.evaluate<SelectGeometry[]>(measureExpr('#acp-perm, #acp-model, #acp-thinking'));
    assert.equal(acpMobile.length, 3);
    for (const item of acpMobile) assertSelectUnified(item, 'sm', 'acp-mobile-390x844');

    for (const preset of ['base', 'imessage'] as const) {
      for (const colorMode of ['light', 'dark'] as const) {
        if (preset === 'base' && colorMode === 'light') continue;
        await acpPage.evaluate(`window.__applySelectTestTheme(${JSON.stringify(preset)}, ${JSON.stringify(colorMode)})`);
        await acpPage.evaluate(raf);
        for (const [label, w, h, mobile] of [
          ['acp-desktop-1280x800', 1280, 800, false],
          ['acp-mobile-390x844', 390, 844, true],
        ] as const) {
          await acpPage.setViewport(w, h, mobile);
          await acpPage.evaluate(raf);
          const items = await acpPage.evaluate<SelectGeometry[]>(measureExpr('#acp-perm, #acp-model, #acp-thinking'));
          assert.equal(items.length, 3);
          for (const item of items) assertSelectUnified(item, 'sm', `${label}-${preset}-${colorMode}`);
        }
      }
    }

    // 2. EditMcpModal #mcp-protocol 实挂载：桌面 + 手机
    const mcpPage = await browser.newPage();
    await mcpPage.setViewport(1280, 800, false);
    await mcpPage.navigate(`${pathToFileURL(htmlFile).href}#mcp`);
    await mcpPage.waitFor(`document.querySelectorAll('#mcp-protocol').length === 1`, 10_000);
    await mcpPage.evaluate(raf);
    const mcpDesktop = await mcpPage.evaluate<SelectGeometry[]>(measureExpr('#mcp-protocol'));
    assert.equal(mcpDesktop.length, 1);
    for (const item of mcpDesktop) assertSelectUnified(item, 'sm', 'mcp-desktop-1280x800');

    await mcpPage.setViewport(390, 844, true);
    await mcpPage.evaluate(raf);
    const mcpMobile = await mcpPage.evaluate<SelectGeometry[]>(measureExpr('#mcp-protocol'));
    assert.equal(mcpMobile.length, 1);
    for (const item of mcpMobile) assertSelectUnified(item, 'sm', 'mcp-mobile-390x844');

    // 3. 全站代表页面三档抽查
    const galleryPage = await browser.newPage();
    await galleryPage.setViewport(1280, 1400, false);
    await galleryPage.navigate(`${pathToFileURL(htmlFile).href}#gallery`);
    await galleryPage.waitFor(`document.querySelectorAll('[data-select-case] select').length >= 12`, 10_000);
    await galleryPage.evaluate(raf);

    const tierOf: Record<string, 'md' | 'sm' | 'xs'> = {
      'mcp-oauth': 'sm',
      'custom-endpoint': 'sm',
      'general-tz': 'md',
      'limits-codemode': 'md',
      'setting-control-enum': 'md',
      'runtime-model': 'md',
      'kernel-plugin': 'md',
      'usage-filter': 'xs',
      'export-range': 'xs',
    };
    const galleryDesktop = await galleryPage.evaluate<SelectGeometry[]>(measureExpr('[data-select-case] select'));
    assert.ok(galleryDesktop.length >= 12, `期望至少 12 个抽查 select，实际 ${galleryDesktop.length}`);

    const gapsByTier: Record<string, number[]> = { md: [], sm: [], xs: [] };
    for (const item of galleryDesktop) {
      const tier = tierOf[item.key];
      assert.ok(tier, `未知抽查项 ${item.key}`);
      assertSelectUnified(item, tier, 'gallery-desktop');
      if (item.svgRightGap !== null) gapsByTier[tier]!.push(item.svgRightGap);
    }
    for (const [tier, gaps] of Object.entries(gapsByTier)) {
      assert.ok(gaps.length > 0, `tier ${tier} 无样本`);
      const spread = Math.max(...gaps) - Math.min(...gaps);
      assert.ok(spread <= 1, `tier ${tier} 箭头右距不一致：${JSON.stringify(gaps)}`);
    }

    await galleryPage.setViewport(390, 1400, true);
    await galleryPage.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const galleryMobile = await galleryPage.evaluate<SelectGeometry[]>(measureExpr('[data-select-case] select'));
    for (const item of galleryMobile) {
      const tier = tierOf[item.key]!;
      assertSelectUnified(item, tier, 'gallery-mobile');
    }

    // 4. 内核插件真实产物实挂载：webhooks（2 处）+ external-mcp-tools（2 处）
    const pluginsPage = await browser.newPage();
    await pluginsPage.setViewport(1280, 800, false);
    await pluginsPage.navigate(`${pathToFileURL(htmlFile).href}#plugins`);
    await pluginsPage.waitFor(
      `document.querySelectorAll('[data-select-case="plugin-webhooks"] select').length >= 1 && document.querySelectorAll('[data-select-case="plugin-ext-mcp"] select').length === 2`,
      10_000,
    );
    // 打开 webhooks 已有端点的编辑态，使新建与编辑两处下拉同时挂载
    await pluginsPage.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('[data-select-case="plugin-webhooks"] button'))
        .find((el) => el.textContent && (el.textContent.trim() === '编辑' || el.textContent.trim() === 'Edit'));
      if (!btn) throw new Error('webhooks edit button not found');
      btn.click();
    })()`);
    await pluginsPage.waitFor(
      `document.querySelectorAll('[data-select-case="plugin-webhooks"] select').length === 2`,
      5_000,
    );
    await pluginsPage.evaluate(raf);

    interface PluginsLayout {
      webhooksFieldWidthDiffs: number[];
      optionLabels: string[][];
      extMcpRoot: {
        selectWidth: number;
        rowWidth: number;
        sameLine: boolean;
        btnRightOfSelect: boolean;
        btnInsideRow: boolean;
      };
      extMcpAdd: {
        selectWidth: number;
        rowWidth: number;
        btnInsideRow: boolean;
        sameLineWithBtn: boolean;
      };
    }
    const measurePluginsLayout = () => pluginsPage.evaluate<PluginsLayout>(`(() => {
      const whSelects = Array.from(document.querySelectorAll('[data-select-case="plugin-webhooks"] select'));
      const webhooksFieldWidthDiffs = whSelects.map((sel) => {
        const r = sel.getBoundingClientRect();
        const field = sel.closest('.pibot-webhooks-field');
        if (field) return Math.round(Math.abs(r.width - field.getBoundingClientRect().width) * 10) / 10;
        const grid = sel.closest('.pibot-webhooks-grid');
        if (grid) {
          const cols = getComputedStyle(grid).gridTemplateColumns.trim().split(/\\s+/);
          const targetW = parseFloat(cols[cols.length - 1]);
          return Math.round(Math.abs(r.width - targetW) * 10) / 10;
        }
        return -1;
      });
      const rootItem = document.querySelector('[data-select-case="plugin-ext-mcp"] .pibot-ext-mcp-tools-root-item');
      const rootSelect = rootItem.querySelector('select');
      const rootBtn = rootItem.querySelector('button');
      const rr = rootItem.getBoundingClientRect();
      const rs = rootSelect.getBoundingClientRect();
      const rb = rootBtn.getBoundingClientRect();
      const rootSelectCenterY = rs.top + rs.height / 2;
      const rootBtnCenterY = rb.top + rb.height / 2;

      const allExtSelects = Array.from(document.querySelectorAll('[data-select-case="plugin-ext-mcp"] select'));
      const addSelect = allExtSelects[1];
      const addRow = addSelect.closest('.pibot-ext-mcp-tools-row-wrap');
      const addBtn = addRow.querySelector('button');
      const ar = addRow.getBoundingClientRect();
      const as = addSelect.getBoundingClientRect();
      const ab = addBtn.getBoundingClientRect();
      const optionLabels = whSelects.concat(allExtSelects).map((sel) =>
        Array.from(sel.options).map((opt) => opt.textContent)
      );

      return {
        webhooksFieldWidthDiffs,
        optionLabels,
        extMcpRoot: {
          selectWidth: Math.round(rs.width * 10) / 10,
          rowWidth: Math.round(rr.width * 10) / 10,
          sameLine: Math.abs(rootSelectCenterY - rootBtnCenterY) <= 2,
          btnRightOfSelect: rb.left >= rs.right - 1,
          btnInsideRow: rb.right <= rr.right + 1,
        },
        extMcpAdd: {
          selectWidth: Math.round(as.width * 10) / 10,
          rowWidth: Math.round(ar.width * 10) / 10,
          btnInsideRow: ab.right <= ar.right + 1,
          sameLineWithBtn: Math.abs((as.top + as.height / 2) - (ab.top + ab.height / 2)) <= 2,
        },
      };
    })()`);

    const assertPluginsState = async (
      label: string,
      locale: 'zh-Hans' | 'en',
      isDark: boolean,
      isDesktop: boolean,
    ): Promise<{ items: SelectGeometry[]; layout: PluginsLayout }> => {
      await pluginsPage.evaluate(
        `document.getAnimations().forEach((a) => { try { a.finish(); } catch {} }); ${raf}`,
      );
      const themeState = await pluginsPage.evaluate<{ dark: boolean; colorScheme: string }>(
        `({ dark: document.documentElement.classList.contains('dark'), colorScheme: document.documentElement.style.colorScheme })`,
      );
      assert.equal(themeState.dark, isDark, `${label}: dark class 与目标主题不一致`);
      assert.equal(themeState.colorScheme, isDark ? 'dark' : 'light', `${label}: colorScheme 与目标主题不一致`);

      const items = await pluginsPage.evaluate<SelectGeometry[]>(
        measureExpr('[data-select-case^="plugin-"] select'),
      );
      assert.equal(items.length, 4, `${label}: 期望 4 个插件 select，实际 ${items.length}`);
      for (const item of items) assertSelectUnified(item, 'sm', label);

      const layout = await measurePluginsLayout();
      const expectedSource = locale === 'en' ? ['GitHub', 'Generic JSON'] : ['GitHub', '通用 JSON'];
      const expectedMode = locale === 'en' ? ['Read-only (ro)', 'Read-write (rw)'] : ['只读 (ro)', '可读写 (rw)'];
      assert.deepEqual(layout.optionLabels, [
        expectedSource,
        expectedSource,
        expectedMode,
        expectedMode,
      ], `${label}: 4 处 option 文案未切到目标语言`);

      for (const diff of layout.webhooksFieldWidthDiffs) {
        assert.ok(diff >= 0 && diff <= 1, `${label}: webhooks select 应铺满列/字段，宽度差=${diff}`);
      }
      assert.equal(layout.extMcpRoot.sameLine, true, `${label}: ext-mcp 已有目录下拉与移除按钮应同行`);
      assert.equal(layout.extMcpRoot.btnRightOfSelect, true, `${label}: ext-mcp 移除按钮应在下拉右侧`);
      assert.equal(layout.extMcpRoot.btnInsideRow, true, `${label}: ext-mcp 移除按钮不得溢出`);
      assert.ok(
        layout.extMcpRoot.selectWidth < layout.extMcpRoot.rowWidth * 0.5,
        `${label}: ext-mcp 行内下拉不应撑宽占满整行 (${layout.extMcpRoot.selectWidth}/${layout.extMcpRoot.rowWidth})`,
      );
      assert.ok(
        layout.extMcpAdd.selectWidth < layout.extMcpAdd.rowWidth * 0.4,
        `${label}: ext-mcp 新建表单下拉不应撑宽 (${layout.extMcpAdd.selectWidth}/${layout.extMcpAdd.rowWidth})`,
      );
      assert.equal(layout.extMcpAdd.btnInsideRow, true, `${label}: ext-mcp 添加按钮不得溢出`);
      if (isDesktop) {
        assert.equal(layout.extMcpAdd.sameLineWithBtn, true, `${label}: ext-mcp 新建下拉与添加按钮应同行`);
      }
      return { items, layout };
    };

    let pluginsDesktop: SelectGeometry[] = [];
    let pluginsDarkDesktop: SelectGeometry[] = [];
    let pluginsEnDesktop: SelectGeometry[] = [];
    let pluginsMobile: SelectGeometry[] = [];
    let pluginsLayoutDesktop: PluginsLayout | null = null;
    let pluginsLayoutMobile: PluginsLayout | null = null;
    const lightBgByPreset = new Map<string, string>();
    let pluginMatrixCount = 0;
    for (const preset of ['base', 'imessage'] as const) {
      for (const colorMode of ['light', 'dark'] as const) {
        await pluginsPage.evaluate(
          `window.__applySelectTestTheme(${JSON.stringify(preset)}, ${JSON.stringify(colorMode)})`,
        );
        for (const locale of ['zh-Hans', 'en'] as const) {
          await pluginsPage.evaluate(`window.__setSelectTestLocale(${JSON.stringify(locale)})`);
          for (const [w, h, mobile] of [
            [1280, 800, false],
            [390, 844, true],
          ] as const) {
            await pluginsPage.setViewport(w, h, mobile);
            const label = `plugins-${preset}-${colorMode}-${locale}-${mobile ? 'mobile-390x844' : 'desktop-1280x800'}`;
            const state = await assertPluginsState(label, locale, colorMode === 'dark', !mobile);
            pluginMatrixCount += 1;
            if (preset === 'base' && locale === 'zh-Hans' && !mobile) {
              const bg = state.items[0]!.backgroundColor;
              if (colorMode === 'light') {
                pluginsDesktop = state.items;
                pluginsLayoutDesktop = state.layout;
                lightBgByPreset.set(preset, bg);
              } else {
                pluginsDarkDesktop = state.items;
                assert.notEqual(bg, lightBgByPreset.get(preset), `${label}: 深色背景应与浅色不同`);
              }
            }
            if (preset === 'base' && locale === 'en' && !mobile) pluginsEnDesktop = state.items;
            if (preset === 'base' && locale === 'zh-Hans' && mobile) {
              pluginsMobile = state.items;
              pluginsLayoutMobile = state.layout;
            }
          }
        }
      }
    }

    console.log(
      JSON.stringify(
        {
          pluginMatrixCount,
          acpDesktop,
          acpMobile,
          pluginsDesktop,
          pluginsDarkDesktop,
          pluginsEnDesktop,
          pluginsMobile,
          pluginsLayoutDesktop,
          pluginsLayoutMobile,
        },
        null,
        2,
      ),
    );
  } finally {
    if (browser) await browser.close();
    fs.rmSync(workDir, { recursive: true, force: true });
    if (prevEnvChrome === undefined) delete process.env.PI_BOT_TEST_CHROME;
    else process.env.PI_BOT_TEST_CHROME = prevEnvChrome;
  }
});
