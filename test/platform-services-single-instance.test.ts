import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-services-once-'));
process.env.PI_BOT_DATA = data;

const { Platform } = await import('../src/runtime/platform.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

/**
 * `startPlatform()` 曾把 `buildServices()` 调两次：`buildExtensions()` 拿第一份、`p.services` 拿第二份。
 * 于是扩展工具闭包绑在一份 `PluginServices` 上，内核 `pluginServices` 绑的却是另一份。这里钉死：
 * 一次启动只构建一份，且它同时喂给 extensions、`p.services` 与内核的 `pluginServices`。
 */
interface PlatformProbe {
  buildServices(): unknown;
  services: unknown;
  extensions: Map<string, unknown>;
  kernel: { root: { get(name: string): unknown } };
}

test('start() builds plugin services exactly once and shares that instance with extensions and the kernel', async () => {
  const platform = new Platform();
  const probe = platform as unknown as PlatformProbe;
  const built: unknown[] = [];
  const originalBuildServices = probe.buildServices.bind(platform);
  probe.buildServices = () => {
    const services = originalBuildServices();
    built.push(services);
    return services;
  };

  await platform.start();
  try {
    assert.equal(built.length, 1, 'buildServices() must run exactly once per start()');
    assert.equal(probe.services, built[0], 'p.services must be the single instance returned by buildServices()');
    assert.equal(
      probe.kernel.root.get('pluginServices'),
      built[0],
      'the kernel pluginServices binding must be the same instance as p.services',
    );
    assert.ok(probe.extensions instanceof Map && probe.extensions.size > 0, 'extensions were built from that instance');
  } finally {
    await platform.stop();
  }
});
