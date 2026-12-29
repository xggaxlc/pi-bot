import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach } from 'node:test';
import { Hono } from 'hono';
import { KernelClientBundler, KernelPluginCreatorService, PluginKernel } from '../src/kernel/index.js';
import { registerKernelPlugins } from '../src/routes/kernel-plugins.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(baseDir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test('external plugin loads CJS and ESM packages from its own node_modules while keeping host singletons', async (t) => {
  const root = makeTempDir('pi-bot-plugin-deps-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const dataDir = path.join(root, 'plugin-data');
  const dbFile = path.join(root, 'kernel-plugins.db');
  fs.mkdirSync(pluginsDir, { recursive: true });

  const pluginDir = path.join(pluginsDir, 'deps-demo');
  writeFiles(pluginDir, {
    'plugin.json': JSON.stringify({
      id: 'deps-demo',
      name: 'Deps Demo',
      version: '1.0.0',
      description: 'Loads local CJS and ESM npm packages',
      entry: 'index.ts',
      inject: ['http'],
    }),
    'package.json': JSON.stringify({
      name: 'deps-demo',
      private: true,
      type: 'module',
      dependencies: {
        'cjs-helper': '1.0.0',
        'esm-helper': '1.0.0',
      },
    }),
    'node_modules/cjs-helper/package.json': JSON.stringify({
      name: 'cjs-helper',
      version: '1.0.0',
      main: 'index.js',
    }),
    'node_modules/cjs-helper/index.js': `module.exports = { wrap: (v) => 'cjs:' + v };`,
    'node_modules/esm-helper/package.json': JSON.stringify({
      name: 'esm-helper',
      version: '1.0.0',
      type: 'module',
      exports: './index.js',
    }),
    'node_modules/esm-helper/index.js': `import { suffix } from './sub.js'; export const greet = (v) => 'esm:' + v + suffix();`,
    'node_modules/esm-helper/sub.js': `export const suffix = () => '!';`,
    'index.ts': `
      import { Hono, defineKernelPlugin } from 'pi-bot/kernel';
      import cjs from 'cjs-helper';
      import { greet } from 'esm-helper';

      export default defineKernelPlugin({
        inject: ['http'],
        apply(ctx) {
          const api = new Hono();
          api.get('/ping', (c) => c.json({ cjs: cjs.wrap('ok'), esm: greet('ok'), isHostHono: api instanceof Hono }));
          ctx.effect(() => ctx.http.mountApi('deps-demo', api));
        },
      });
    `,
  });

  const kernel = new PluginKernel({ pluginsDir, dataDir, dbFile, safeMode: false });
  await kernel.presetPluginState('deps-demo', { enabled: true });
  await kernel.start();
  t.after(() => kernel.stop());

  const view = kernel.getPlugin('deps-demo');
  assert.ok(view);
  assert.equal(view.status, 'active', view.error);
  assert.equal(view.hasPackageJson, true);
  assert.equal(view.hasNodeModules, true);

  const app = new Hono();
  registerKernelPlugins(app, { kernel });
  const res = await app.request('/api/p/deps-demo/ping');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { cjs: 'cjs:ok', esm: 'esm:ok!', isHostHono: true });
});

test('KernelClientBundler bundles local node_modules packages and CSS while blocking escapes and keeping react shared', async () => {
  const root = makeTempDir('pi-bot-client-deps-css-');
  const pluginDir = path.join(root, 'ui-pkg-demo');
  const outsideFile = path.join(root, 'secret.js');
  fs.writeFileSync(outsideFile, 'export const leaked = "SECRET";', 'utf8');

  writeFiles(pluginDir, {
    'package.json': JSON.stringify({
      name: 'ui-pkg-demo',
      private: true,
      dependencies: { 'mini-ui': '1.0.0' },
    }),
    'node_modules/mini-ui/package.json': JSON.stringify({
      name: 'mini-ui',
      version: '1.0.0',
      type: 'module',
      exports: './index.js',
    }),
    'node_modules/mini-ui/index.js': `import { pad } from './pad.js'; export const label = (s) => pad(s);`,
    'node_modules/mini-ui/pad.js': `export const pad = (s) => '[' + s + ']';`,
    'styles.css': `.demo-card { color: #ffffff; padding: 8px; }`,
    'client.tsx': `
      import React from 'react';
      import { defineClientPlugin } from 'pi-bot/client';
      import { label } from 'mini-ui';
      import './styles.css';

      export default defineClientPlugin({
        apply() {
          return { text: label('hi'), hasReact: Boolean(React) };
        },
      });
    `,
  });

  const bundler = new KernelClientBundler();
  const bundled = await bundler.bundle('ui-pkg-demo', pluginDir, 'client.tsx');
  assert.match(bundled.code, /__PI_BOT_REGISTER_PLUGIN_CSS__/);
  assert.match(bundled.code, /[\w$]+\(["']ui-pkg-demo["'],\s*[\w$]+,\s*import\.meta\.url\)/);
  assert.match(bundled.code, /demo-card/);
  assert.match(bundled.code, /__PI_BOT_MODULES__.*['"]react['"]/);
  assert.doesNotMatch(bundled.code, /from\s+["']mini-ui["']/);
  assert.match(bundled.code, /\[/);

  // Missing package inside plugin node_modules fails cleanly
  const missingPkgDir = path.join(root, 'missing-pkg');
  writeFiles(missingPkgDir, {
    'node_modules/.keep': '',
    'client.ts': `import nope from 'does-not-exist-pkg'; export const x = nope;`,
  });
  await assert.rejects(
    () => bundler.bundle('missing-pkg', missingPkgDir, 'client.ts'),
    /Cannot resolve package 'does-not-exist-pkg'/,
  );

  // Symlink escaping plugin node_modules fails cleanly
  const escapeDir = path.join(root, 'escape-nm');
  writeFiles(escapeDir, {
    'client.ts': `import { leaked } from 'evil-pkg'; export const x = leaked;`,
  });
  fs.mkdirSync(path.join(escapeDir, 'node_modules', 'evil-pkg'), { recursive: true });
  fs.writeFileSync(
    path.join(escapeDir, 'node_modules', 'evil-pkg', 'package.json'),
    JSON.stringify({ name: 'evil-pkg', main: 'index.js' }),
  );
  fs.symlinkSync(outsideFile, path.join(escapeDir, 'node_modules', 'evil-pkg', 'index.js'));
  await assert.rejects(
    () => bundler.bundle('escape-nm', escapeDir, 'client.ts'),
    /escapes plugin node_modules/i,
  );
});

test('creator applyDraft and rollback preserve matching node_modules, and installDeps respects allowScripts and builtin protection', async (t) => {
  const root = makeTempDir('pi-bot-creator-deps-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const draftsDir = path.join(root, 'drafts');
  const backupsDir = path.join(root, 'backups');
  const trashDir = path.join(root, 'trash');
  const builtinDir = path.join(root, 'builtin');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(builtinDir, { recursive: true });

  writeFiles(path.join(builtinDir, 'builtin-demo'), {
    'plugin.json': JSON.stringify({
      id: 'builtin-demo',
      name: 'Builtin Demo',
      version: '1.0.0',
      description: 'Protected builtin',
      entry: 'index.ts',
    }),
    'package.json': JSON.stringify({ name: 'builtin-demo', dependencies: {} }),
    'index.ts': `export default { apply() {} };`,
  });

  const npmCalls: Array<{ cwd: string; args: string[] }> = [];
  const kernel = new PluginKernel({
    pluginsDir,
    builtinPluginsDir: builtinDir,
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel.db'),
  });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir,
    backupsDir,
    trashDir,
    runNpm: async ({ cwd, args }) => {
      npmCalls.push({ cwd, args });
      // Simulate npm installing pkg-a
      writeFiles(cwd, {
        'node_modules/pkg-a/package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0', main: 'index.js' }),
        'node_modules/pkg-a/index.js': `module.exports = { v: 'installed-1' };`,
      });
      return { code: 0, output: 'added 1 package' };
    },
  });
  await kernel.start();
  t.after(() => kernel.stop());

  const app = new Hono();
  registerKernelPlugins(app, { kernel, kernelCreator: creator });

  // Built-in plugin installDeps refused
  const builtinRes = await app.request('/api/kernel-plugins/builtin-demo/install-deps', { method: 'POST' });
  assert.equal(builtinRes.status, 400);

  // V1 draft declares dependency pkg-a
  const pkgV1 = JSON.stringify({ name: 'nm-keep', private: true, dependencies: { 'pkg-a': '1.0.0' } });
  const savedV1 = await creator.saveDraft({
    id: 'nm-keep',
    files: {
      'plugin.json': JSON.stringify({
        id: 'nm-keep',
        name: 'NM Keep',
        version: '1.0.0',
        description: 'Preserves node_modules across apply/rollback',
        entry: 'index.ts',
        inject: ['http'],
      }),
      'package.json': pkgV1,
      'index.ts': `
        import { Hono, defineKernelPlugin } from 'pi-bot/kernel';
        import pkg from 'pkg-a';
        export default defineKernelPlugin({
          inject: ['http'],
          apply(ctx) {
            const api = new Hono();
            api.get('/info', (c) => c.json({ ver: 'v1', pkg: pkg.v }));
            ctx.effect(() => ctx.http.mountApi('nm-keep', api));
          },
        });
      `,
    },
  });
  assert.equal(savedV1.ok, true, savedV1.errors.join('; '));
  assert.ok(savedV1.warnings.some((w) => w.includes('dependencies')));

  const appliedV1 = await creator.applyDraft({ id: 'nm-keep', enable: true });
  // Not installed yet -> reload fails to import pkg-a
  assert.equal(appliedV1.ok, false);

  // Install deps via HTTP route (default: --ignore-scripts)
  const installRes = await app.request('/api/kernel-plugins/nm-keep/install-deps', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(installRes.status, 200);
  const installBody = (await installRes.json()) as { ok: boolean; plugin: { status: string; hasNodeModules?: boolean } };
  assert.equal(installBody.ok, true);
  assert.equal(installBody.plugin.status, 'active');
  assert.equal(installBody.plugin.hasNodeModules, true);
  assert.deepEqual(npmCalls[0]?.args, ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts']);
  assert.deepEqual(await (await app.request('/api/p/nm-keep/info')).json(), { ver: 'v1', pkg: 'installed-1' });

  // Explicit allowScripts omits --ignore-scripts
  const allowRes = await creator.manage({ id: 'nm-keep', installDeps: true, allowScripts: true });
  assert.equal(allowRes.ok, true);
  assert.deepEqual(npmCalls[1]?.args, ['install', '--omit=dev', '--no-audit', '--no-fund']);

  // Apply V2 with identical dependencies -> node_modules MUST be preserved!
  const savedV2 = await creator.saveDraft({
    id: 'nm-keep',
    files: {
      'plugin.json': JSON.stringify({
        id: 'nm-keep',
        name: 'NM Keep',
        version: '2.0.0',
        description: 'Preserves node_modules across apply/rollback',
        entry: 'index.ts',
        inject: ['http'],
      }),
      'package.json': pkgV1,
      'index.ts': `
        import { Hono, defineKernelPlugin } from 'pi-bot/kernel';
        import pkg from 'pkg-a';
        export default defineKernelPlugin({
          inject: ['http'],
          apply(ctx) {
            const api = new Hono();
            api.get('/info', (c) => c.json({ ver: 'v2', pkg: pkg.v }));
            ctx.effect(() => ctx.http.mountApi('nm-keep', api));
          },
        });
      `,
    },
  });
  assert.equal(savedV2.ok, true, savedV2.errors.join('; '));
  assert.equal(savedV2.warnings.some((w) => w.includes('not installed')), false);

  const appliedV2 = await creator.applyDraft({ id: 'nm-keep' });
  assert.equal(appliedV2.ok, true, appliedV2.errors?.join('; '));
  assert.equal(fs.existsSync(path.join(pluginsDir, 'nm-keep', 'node_modules', 'pkg-a', 'index.js')), true);
  assert.deepEqual(await (await app.request('/api/p/nm-keep/info')).json(), { ver: 'v2', pkg: 'installed-1' });

  // Rollback to V1 -> node_modules STILL preserved!
  const rolled = await creator.rollback('nm-keep');
  assert.equal(rolled.ok, true, rolled.error);
  assert.equal(fs.existsSync(path.join(pluginsDir, 'nm-keep', 'node_modules', 'pkg-a', 'index.js')), true);
  assert.deepEqual(await (await app.request('/api/p/nm-keep/info')).json(), { ver: 'v1', pkg: 'installed-1' });
});


test('#1064: upgrading standalone ESM dep at same path reports restartRequired instead of claiming hot reload applied', async (t) => {
  const { createExtensionsMgmtPlugin } = await import('../src/plugins/extensions-mgmt.js');
  const root = makeTempDir('pi-bot-plugin-esm-upgrade-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const draftsDir = path.join(root, 'drafts');
  const backupsDir = path.join(root, 'backups');
  const trashDir = path.join(root, 'trash');
  fs.mkdirSync(pluginsDir, { recursive: true });

  const pluginId = 'esm-upgrade-demo';
  const pluginDir = path.join(pluginsDir, pluginId);
  const counterKey = '__piBotEsmUpgradeTest1064Loads';
  (globalThis as Record<string, unknown>)[counterKey] = 0;

  let depVersion = 1;
  const depSource = (v: number) =>
    `globalThis.${counterKey} = (globalThis.${counterKey} || 0) + 1; export const depVal = () => ${v}; export const loadCount = () => globalThis.${counterKey};`;
  const entrySource = (v: number) => `
    import { Hono, defineKernelPlugin } from 'pi-bot/kernel';
    import { depVal, loadCount } from 'esm-reload-dep';
    export default defineKernelPlugin({
      inject: ['http'],
      apply(ctx) {
        const api = new Hono();
        api.get('/ver', (c) => c.json({ entry: ${v}, dep: depVal(), loadCount: loadCount() }));
        ctx.effect(() => ctx.http.mountApi('${pluginId}', api));
      },
    });
  `;

  writeFiles(pluginDir, {
    'plugin.json': JSON.stringify({
      id: pluginId,
      name: 'ESM Upgrade Demo',
      version: '1.0.0',
      description: 'Tests ESM dependency cache behavior on installDeps',
      entry: 'index.ts',
      inject: ['http'],
    }),
    'package.json': JSON.stringify({
      name: pluginId,
      private: true,
      type: 'module',
      dependencies: { 'esm-reload-dep': '1.0.0' },
    }),
    'index.ts': entrySource(1),
  });

  const kernel = new PluginKernel({
    pluginsDir,
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel.db'),
    safeMode: false,
  });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir,
    backupsDir,
    trashDir,
    runNpm: async ({ cwd }) => {
      writeFiles(cwd, {
        'node_modules/esm-reload-dep/package.json': JSON.stringify({
          name: 'esm-reload-dep',
          version: `${depVersion}.0.0`,
          type: 'module',
          exports: './index.js',
        }),
        'node_modules/esm-reload-dep/index.js': depSource(depVersion),
      });
      return { code: 0, output: `installed v${depVersion}` };
    },
  });
  await kernel.presetPluginState(pluginId, { enabled: true });
  await kernel.start();
  t.after(() => {
    delete (globalThis as Record<string, unknown>)[counterKey];
    return kernel.stop();
  });

  const app = new Hono();
  registerKernelPlugins(app, { kernel, kernelCreator: creator });

  // First-time installDeps (no prior node_modules) must NOT falsely flag restartRequired.
  const firstInstall = await creator.installDeps(pluginId);
  assert.equal(firstInstall.ok, true, firstInstall.error);
  assert.equal(firstInstall.restartRequired, undefined);
  assert.equal(firstInstall.warning, undefined);
  assert.deepEqual(await (await app.request(`/api/p/${pluginId}/ver`)).json(), {
    entry: 1,
    dep: 1,
    loadCount: 1,
  });

  // Upgrade standalone ESM dep to v2 at the exact same entry path and bump plugin entry to 2.
  depVersion = 2;
  writeFiles(pluginDir, {
    'package.json': JSON.stringify({
      name: pluginId,
      private: true,
      type: 'module',
      dependencies: { 'esm-reload-dep': '2.0.0' },
    }),
    'index.ts': entrySource(2),
  });

  const upgraded = await creator.installDeps(pluginId);
  assert.equal(upgraded.ok, true, upgraded.error);
  assert.equal(upgraded.restartRequired, true);
  assert.match(upgraded.warning ?? '', /restart/i);
  // Same-process reload updates entry (1 -> 2), while same-URL ESM dependency remains cached at v1 (loadCount=1).
  assert.deepEqual(await (await app.request(`/api/p/${pluginId}/ver`)).json(), {
    entry: 2,
    dep: 1,
    loadCount: 1,
  });

  // ext_manage tool wrapper must preserve restartRequired and honestly instruct the user to restart.
  const ext = createExtensionsMgmtPlugin({ kernelCreator: creator } as any);
  const manageTool = ext.tools!.find((tool) => tool.name === 'ext_manage')!;
  const toolRes = await manageTool.execute(
    { kind: 'kernel', id: pluginId, installDeps: true },
    { conversationId: 'dm-test' } as any,
    {} as any,
  );
  assert.equal(toolRes.isError, undefined);
  const receiptText = toolRes.output.map((c: any) => c.text ?? '').join('\n');
  assert.match(receiptText, /重启/);
  assert.equal(receiptText.includes('完成热重载'), false);
});


test('#1067: upgrading standalone ESM dep via draft (dropping node_modules) still reports restartRequired on first reinstall', async (t) => {
  const { createExtensionsMgmtPlugin } = await import('../src/plugins/extensions-mgmt.js');
  const root = makeTempDir('pi-bot-plugin-esm-draft-upgrade-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const draftsDir = path.join(root, 'drafts');
  const backupsDir = path.join(root, 'backups');
  const trashDir = path.join(root, 'trash');
  fs.mkdirSync(pluginsDir, { recursive: true });

  const pluginId = 'esm-draft-upgrade-demo';
  const pluginDir = path.join(pluginsDir, pluginId);
  const depName = 'esm-draft-reload-dep';
  const counterKey = '__piBotEsmDraftUpgradeTest1067Loads';
  (globalThis as Record<string, unknown>)[counterKey] = 0;

  let depVersion = 1;
  const depSource = (v: number) =>
    `globalThis.${counterKey} = (globalThis.${counterKey} || 0) + 1; export const depVal = () => ${v}; export const loadCount = () => globalThis.${counterKey};`;
  const manifestJson = (v: number) => JSON.stringify({
    id: pluginId,
    name: 'ESM Draft Upgrade Demo',
    version: `${v}.0.0`,
    description: 'Tests ESM dependency cache warning across draft swaps that drop node_modules',
    entry: 'index.ts',
    inject: ['http'],
  });
  const packageJson = (v: number) => JSON.stringify({
    name: pluginId,
    private: true,
    type: 'module',
    dependencies: { [depName]: `${v}.0.0` },
  });
  const entrySource = (v: number) => `
    import { Hono, defineKernelPlugin } from 'pi-bot/kernel';
    import { depVal, loadCount } from '${depName}';
    export default defineKernelPlugin({
      inject: ['http'],
      apply(ctx) {
        const api = new Hono();
        api.get('/ver', (c) => c.json({ entry: ${v}, dep: depVal(), loadCount: loadCount() }));
        ctx.effect(() => ctx.http.mountApi('${pluginId}', api));
      },
    });
  `;

  const kernel = new PluginKernel({
    pluginsDir,
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel.db'),
    safeMode: false,
  });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir,
    backupsDir,
    trashDir,
    runNpm: async ({ cwd }) => {
      writeFiles(cwd, {
        [`node_modules/${depName}/package.json`]: JSON.stringify({
          name: depName,
          version: `${depVersion}.0.0`,
          type: 'module',
          exports: './index.js',
        }),
        [`node_modules/${depName}/index.js`]: depSource(depVersion),
      });
      return { code: 0, output: `installed v${depVersion}` };
    },
  });
  await kernel.start();
  t.after(() => {
    delete (globalThis as Record<string, unknown>)[counterKey];
    return kernel.stop();
  });

  const app = new Hono();
  registerKernelPlugins(app, { kernel, kernelCreator: creator });

  // Truly first-time install via draft (never imported with node_modules) must NOT falsely flag restartRequired.
  const savedV1 = await creator.saveDraft({
    id: pluginId,
    files: {
      'plugin.json': manifestJson(1),
      'package.json': packageJson(1),
      'index.ts': entrySource(1),
    },
  });
  assert.equal(savedV1.ok, true, savedV1.errors.join('; '));
  const appliedV1 = await creator.applyDraft({ id: pluginId, enable: false });
  assert.equal(appliedV1.ok, true, appliedV1.errors?.join('; '));
  assert.equal(appliedV1.plugin?.status, 'disabled');

  const firstInstall = await creator.manage({ id: pluginId, installDeps: true, enabled: true });
  assert.equal(firstInstall.ok, true, firstInstall.error);
  assert.equal(firstInstall.plugin?.status, 'active');
  assert.equal(firstInstall.restartRequired, undefined);
  assert.equal(firstInstall.warning, undefined);
  assert.deepEqual(await (await app.request(`/api/p/${pluginId}/ver`)).json(), {
    entry: 1,
    dep: 1,
    loadCount: 1,
  });

  // Upgrade dependency via draft with enable: false -> swapPluginDirectorySafely drops live node_modules.
  depVersion = 2;
  const savedV2 = await creator.saveDraft({
    id: pluginId,
    files: {
      'plugin.json': manifestJson(2),
      'package.json': packageJson(2),
      'index.ts': entrySource(2),
    },
  });
  assert.equal(savedV2.ok, true, savedV2.errors.join('; '));
  const appliedV2 = await creator.applyDraft({ id: pluginId, enable: false });
  assert.equal(appliedV2.ok, true, appliedV2.errors?.join('; '));
  assert.equal(appliedV2.plugin?.status, 'disabled');
  assert.equal(fs.existsSync(path.join(pluginDir, 'node_modules')), false);

  // Separate installDeps while disabled must still warn that previously loaded node_modules may be cached.
  const reinstallV2 = await creator.installDeps(pluginId);
  assert.equal(reinstallV2.ok, true, reinstallV2.error);
  assert.equal(reinstallV2.plugin?.status, 'disabled');
  assert.equal(reinstallV2.restartRequired, true);
  assert.match(reinstallV2.warning ?? '', /restart/i);
  assert.equal((reinstallV2.warning ?? '').includes('entry was reloaded'), false);
  const enabledV2 = await creator.manage({ id: pluginId, enabled: true });
  assert.equal(enabledV2.ok, true, enabledV2.error);
  assert.deepEqual(await (await app.request(`/api/p/${pluginId}/ver`)).json(), {
    entry: 2,
    dep: 1,
    loadCount: 1,
  });

  // Combined manage({ installDeps: true, enabled: true }) after another draft swap must preserve restartRequired and warning.
  depVersion = 3;
  const savedV3 = await creator.saveDraft({
    id: pluginId,
    files: {
      'plugin.json': manifestJson(3),
      'package.json': packageJson(3),
      'index.ts': entrySource(3),
    },
  });
  assert.equal(savedV3.ok, true, savedV3.errors.join('; '));
  const appliedV3 = await creator.applyDraft({ id: pluginId, enable: false });
  assert.equal(appliedV3.ok, true, appliedV3.errors?.join('; '));
  assert.equal(fs.existsSync(path.join(pluginDir, 'node_modules')), false);

  const reinstallV3 = await creator.manage({ id: pluginId, installDeps: true, enabled: true });
  assert.equal(reinstallV3.ok, true, reinstallV3.error);
  assert.equal(reinstallV3.plugin?.status, 'active');
  assert.equal(reinstallV3.restartRequired, true);
  assert.match(reinstallV3.warning ?? '', /restart/i);
  assert.deepEqual(await (await app.request(`/api/p/${pluginId}/ver`)).json(), {
    entry: 3,
    dep: 1,
    loadCount: 1,
  });

  // ext_manage tool wrapper must also surface the restart warning on draft-based reinstall + enable.
  depVersion = 4;
  const savedV4 = await creator.saveDraft({
    id: pluginId,
    files: {
      'plugin.json': manifestJson(4),
      'package.json': packageJson(4),
      'index.ts': entrySource(4),
    },
  });
  assert.equal(savedV4.ok, true, savedV4.errors.join('; '));
  const appliedV4 = await creator.applyDraft({ id: pluginId, enable: false });
  assert.equal(appliedV4.ok, true, appliedV4.errors?.join('; '));
  assert.equal(fs.existsSync(path.join(pluginDir, 'node_modules')), false);

  const ext = createExtensionsMgmtPlugin({ kernelCreator: creator } as any);
  const manageTool = ext.tools!.find((tool) => tool.name === 'ext_manage')!;
  const toolRes = await manageTool.execute(
    { kind: 'kernel', id: pluginId, installDeps: true, enabled: true },
    { conversationId: 'dm-test' } as any,
    {} as any,
  );
  assert.equal(toolRes.isError, undefined);
  const receiptText = toolRes.output.map((c: any) => c.text ?? '').join('\n');
  assert.match(receiptText, /重启/);
  assert.equal(receiptText.includes('完成热重载'), false);
  assert.deepEqual(await (await app.request(`/api/p/${pluginId}/ver`)).json(), {
    entry: 4,
    dep: 1,
    loadCount: 1,
  });
});


test('#1067: first dependency install on previously active plugin with no prior node_modules does not flag restartRequired', async (t) => {
  const root = makeTempDir('pi-bot-plugin-plain-then-deps-');
  const pluginsDir = path.join(root, 'kernel-plugins');
  const draftsDir = path.join(root, 'drafts');
  const backupsDir = path.join(root, 'backups');
  const trashDir = path.join(root, 'trash');
  fs.mkdirSync(pluginsDir, { recursive: true });

  const pluginId = 'esm-plain-then-deps';
  const depName = 'esm-plain-first-dep';

  const kernel = new PluginKernel({
    pluginsDir,
    dataDir: path.join(root, 'data'),
    dbFile: path.join(root, 'kernel.db'),
    safeMode: false,
  });
  const creator = new KernelPluginCreatorService({
    kernel,
    pluginsDir,
    draftsDir,
    backupsDir,
    trashDir,
    runNpm: async ({ cwd }) => {
      writeFiles(cwd, {
        [`node_modules/${depName}/package.json`]: JSON.stringify({
          name: depName,
          version: '1.0.0',
          type: 'module',
          exports: './index.js',
        }),
        [`node_modules/${depName}/index.js`]: 'export const value = () => 1;',
      });
      return { code: 0, output: 'installed v1' };
    },
  });
  await kernel.start();
  t.after(() => kernel.stop());

  // V1 loads cleanly without any dependencies or node_modules.
  const savedV1 = await creator.saveDraft({
    id: pluginId,
    files: {
      'plugin.json': JSON.stringify({
        id: pluginId,
        name: 'Plain Then Deps',
        version: '1.0.0',
        description: 'No deps in v1',
        entry: 'index.ts',
        inject: ['http'],
      }),
      'index.ts': `
        import { Hono, defineKernelPlugin } from 'pi-bot/kernel';
        export default defineKernelPlugin({
          inject: ['http'],
          apply(ctx) {
            const api = new Hono();
            api.get('/ver', (c) => c.json({ entry: 1 }));
            ctx.effect(() => ctx.http.mountApi('${pluginId}', api));
          },
        });
      `,
    },
  });
  assert.equal(savedV1.ok, true, savedV1.errors.join('; '));
  const appliedV1 = await creator.applyDraft({ id: pluginId, enable: true });
  assert.equal(appliedV1.ok, true, appliedV1.errors?.join('; '));
  assert.equal(appliedV1.plugin?.status, 'active');

  // V2 adds its first-ever dependency via draft; first installDeps must NOT falsely warn to restart.
  const savedV2 = await creator.saveDraft({
    id: pluginId,
    files: {
      'plugin.json': JSON.stringify({
        id: pluginId,
        name: 'Plain Then Deps',
        version: '2.0.0',
        description: 'Adds first dep in v2',
        entry: 'index.ts',
        inject: ['http'],
      }),
      'package.json': JSON.stringify({
        name: pluginId,
        private: true,
        type: 'module',
        dependencies: { [depName]: '1.0.0' },
      }),
      'index.ts': `
        import { Hono, defineKernelPlugin } from 'pi-bot/kernel';
        import { value } from '${depName}';
        export default defineKernelPlugin({
          inject: ['http'],
          apply(ctx) {
            const api = new Hono();
            api.get('/ver', (c) => c.json({ entry: 2, dep: value() }));
            ctx.effect(() => ctx.http.mountApi('${pluginId}', api));
          },
        });
      `,
    },
  });
  assert.equal(savedV2.ok, true, savedV2.errors.join('; '));
  const appliedV2 = await creator.applyDraft({ id: pluginId, enable: false });
  assert.equal(appliedV2.ok, true, appliedV2.errors?.join('; '));

  const firstInstall = await creator.manage({ id: pluginId, installDeps: true, enabled: true });
  assert.equal(firstInstall.ok, true, firstInstall.error);
  assert.equal(firstInstall.plugin?.status, 'active');
  assert.equal(firstInstall.restartRequired, undefined);
  assert.equal(firstInstall.warning, undefined);
});
