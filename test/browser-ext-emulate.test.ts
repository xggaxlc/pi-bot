/**
 * 第 17 个浏览器工具（设备模拟）+ 整页截图换算的纯逻辑单测。
 *
 * 被测对象是扩展侧的 `tools/browser-extension/lib/logic.js`（经典 service worker 脚本，挂
 * `globalThis.BrowserExtLogic`）：这里用 vm 原样跑同一份文件，不复制实现。平台侧的预设表
 * （`src/plugins/browser-ext-emulate.ts` 的 `BROWSER_EMULATE_DEVICES`）要跟扩展侧一致，最后一个用例做比对。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const logicSource = ['lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js'].map((f) => fs.readFileSync(path.join(here, '..', 'tools/browser-extension', f), 'utf8')).join('\n');
const sandbox: Record<string, unknown> = { URL, atob };
vm.runInNewContext(logicSource, sandbox);

interface EmulateSpec {
  device: string;
  label: string;
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
  orientation: string;
  userAgent: string;
}

interface CdpCommand {
  method: string;
  params: Record<string, unknown>;
}

interface Plan {
  clip: { x: number; y: number; width: number; height: number; scale: number };
  scaled: boolean;
  width: number;
  height: number;
  pixelRatio: number;
  outputWidth: number;
  outputHeight: number;
}

const L = sandbox.BrowserExtLogic as {
  EMULATE_PRESETS: Record<string, { label: string; width: number; height: number; deviceScaleFactor: number; mobile: boolean }>;
  EMULATE_MIN_SIDE: number;
  EMULATE_MAX_SIDE: number;
  EMULATE_MAX_DPR: number;
  FULL_PAGE_MAX_SIDE: number;
  emulatePresetNames: () => string[];
  emulatePreset: (name: unknown) => (EmulateSpec & { label: string }) | null;
  normalizeEmulateParams: (input: unknown) =>
    | { ok: true; reset: true; spec: null }
    | { ok: true; reset: false; spec: EmulateSpec }
    | { ok: false; code: string; message: string };
  emulateUserAgentProfile: (ua: string, options?: { mobile?: boolean }) => {
    platform: string;
    metadata: { platform: string; mobile: boolean; brands: Array<{ brand: string; version: string }>; model: string };
  };
  emulateNextState: (
    prev: EmulateSpec | null,
    spec: (EmulateSpec & { reset?: boolean }) | null,
  ) => { state: EmulateSpec | null; commands: CdpCommand[] };
  planFullPageCapture: (input: Record<string, unknown>) => Plan;
  pngSizeFromBase64: (base64: unknown) => { width: number; height: number } | null;
};

function normalize(input: unknown): EmulateSpec {
  const result = L.normalizeEmulateParams(input);
  assert.equal(result.ok, true, `参数应当合法：${JSON.stringify(input)} → ${JSON.stringify(result)}`);
  assert.equal(result.reset, false);
  return (result as { spec: EmulateSpec }).spec;
}

function normalizeError(input: unknown): string {
  const result = L.normalizeEmulateParams(input);
  assert.equal(result.ok, false, `参数应当被拒绝：${JSON.stringify(input)}`);
  const failed = result as { code: string; message: string };
  assert.equal(failed.code, 'bad_emulate');
  assert.ok(failed.message.length > 0, '拒绝时要有可读原因');
  return failed.message;
}

function methods(commands: CdpCommand[]): string[] {
  // 跨 realm 的数组原型不同，deepEqual 前先拍平（否则「结构一样但原型不同」也会红）。
  return plain(commands.map((cmd) => cmd.method));
}

function findCommand(commands: CdpCommand[], method: string): CdpCommand | undefined {
  return commands.find((cmd) => cmd.method === method);
}

/** vm 里造出来的对象原型在另一个 realm，deepEqual 前先拍平成普通 JSON 值。 */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ---------------------------------------------------------------- 预设与换算

test('emulate 预设表：设备名给出基准尺寸/DPR/触摸，并忽略 width/height', () => {
  const iphone = normalize({ device: 'iphone-14', width: 111, height: 222 });
  assert.deepEqual(
    { width: iphone.width, height: iphone.height, dpr: iphone.deviceScaleFactor, mobile: iphone.mobile },
    { width: 390, height: 844, dpr: 3, mobile: true },
  );
  assert.equal(iphone.device, 'iphone-14');
  assert.equal(iphone.orientation, 'portrait');

  const ipad = normalize({ device: 'iPad' });
  assert.deepEqual(
    { width: ipad.width, height: ipad.height, dpr: ipad.deviceScaleFactor, mobile: ipad.mobile, device: ipad.device },
    { width: 768, height: 1024, dpr: 2, mobile: true, device: 'ipad' },
    '预设名大小写不敏感',
  );

  const desktop = normalize({ device: 'desktop-1280' });
  assert.deepEqual(
    { width: desktop.width, height: desktop.height, dpr: desktop.deviceScaleFactor, mobile: desktop.mobile },
    { width: 1280, height: 800, dpr: 1, mobile: false },
  );

  const wide = normalize({ device: 'desktop-1920' });
  assert.deepEqual([wide.width, wide.height, wide.deviceScaleFactor, wide.mobile], [1920, 1080, 1, false]);
});

test('emulate 显式尺寸：默认 DPR 1 / 不触摸，dpr 与 mobile 可覆盖', () => {
  const plain = normalize({ width: 375, height: 667 });
  assert.deepEqual([plain.width, plain.height, plain.deviceScaleFactor, plain.mobile, plain.device], [375, 667, 1, false, '']);
  const tuned = normalize({ width: 375, height: 667, deviceScaleFactor: 2.5, mobile: true });
  assert.deepEqual([tuned.deviceScaleFactor, tuned.mobile], [2.5, true]);
  // 预设 + 显式覆盖：DPR/触摸按调用方，尺寸仍按预设。
  const override = normalize({ device: 'iphone-14', deviceScaleFactor: 2, mobile: false });
  assert.deepEqual([override.width, override.height, override.deviceScaleFactor, override.mobile], [390, 844, 2, false]);
  // 边界值本身合法。
  assert.equal(normalize({ width: 200, height: 4000 }).width, 200);
});

test('emulate orientation：横屏只对 device 预设对调宽高，显式尺寸原样不动', () => {
  const phoneLandscape = normalize({ device: 'iphone-14', orientation: 'landscape' });
  assert.deepEqual([phoneLandscape.width, phoneLandscape.height, phoneLandscape.orientation], [844, 390, 'landscape']);
  const tabletLandscape = normalize({ device: 'ipad', orientation: 'landscape' });
  assert.deepEqual([tabletLandscape.width, tabletLandscape.height], [1024, 768]);
  const explicit = normalize({ width: 844, height: 390, orientation: 'landscape' });
  assert.deepEqual([explicit.width, explicit.height, explicit.orientation], [844, 390, 'landscape'], '显式尺寸就是你想要的视口');
  assert.equal(normalize({ width: 800, height: 600 }).orientation, 'portrait', '默认竖屏');
});

// ---------------------------------------------------------------- 非法参数

test('emulate 非法参数一律拒绝：尺寸/DPR/预设/方向/UA', () => {
  assert.match(normalizeError({ width: 199, height: 800 }), /width/);
  assert.match(normalizeError({ width: 4001, height: 800 }), /width/);
  assert.match(normalizeError({ width: 390.5, height: 800 }), /整数/);
  assert.match(normalizeError({ width: 390 }), /height/, '缺 height');
  assert.match(normalizeError({ height: 800 }), /width/, '缺 width');
  assert.match(normalizeError({ device: 'nokia-3310' }), /未知设备预设/);
  assert.match(normalizeError({ width: 390, height: 800, deviceScaleFactor: 0.5 }), /deviceScaleFactor/);
  assert.match(normalizeError({ width: 390, height: 800, deviceScaleFactor: 3.5 }), /deviceScaleFactor/);
  assert.match(normalizeError({ width: 390, height: 800, orientation: 'diagonal' }), /orientation/);
  assert.match(normalizeError({ width: 390, height: 800, userAgent: 'a\r\nb' }), /换行/);
  assert.match(normalizeError({ width: 390, height: 800, userAgent: 'x'.repeat(513) }), /太长/);
  assert.match(normalizeError({ width: 390, height: 800, mobile: 'yes' }), /mobile/);
});

test('emulate reset 幂等：忽略其余参数，没在模拟时也是空操作', () => {
  const reset = L.normalizeEmulateParams({ reset: true, width: 10, device: 'nokia' });
  assert.deepEqual(plain(reset), { ok: true, reset: true, spec: null });
  // 从未模拟过：没有任何命令，状态还是空。
  assert.deepEqual(plain(L.emulateNextState(null, null)), { state: null, commands: [] });
  // 已经模拟过：清干净，再 reset 一次仍是空操作（幂等）。
  const spec = normalize({ device: 'iphone-14' });
  const active = L.emulateNextState(null, spec);
  assert.ok(active.state);
  const cleared = L.emulateNextState(active.state, { ...spec, reset: true });
  assert.equal(cleared.state, null);
  assert.deepEqual(methods(cleared.commands), [
    'Emulation.clearDeviceMetricsOverride',
    'Emulation.setTouchEmulationEnabled',
  ]);
  assert.deepEqual(plain(L.emulateNextState(null, null).commands), []);
});

// ---------------------------------------------------------------- CDP 命令序列

test('emulate 命令序列：先 clear 再 set（同尺寸连续调用才会真的重设）', () => {
  const spec = normalize({ device: 'iphone-14' });
  const first = L.emulateNextState(null, spec);
  assert.deepEqual(methods(first.commands), [
    'Emulation.clearDeviceMetricsOverride',
    'Emulation.setDeviceMetricsOverride',
    'Emulation.setTouchEmulationEnabled',
  ]);
  assert.deepEqual(plain(findCommand(first.commands, 'Emulation.setDeviceMetricsOverride')?.params), {
    width: 390,
    height: 844,
    deviceScaleFactor: 3,
    mobile: true,
    screenOrientation: { type: 'portraitPrimary', angle: 0 },
  });
  assert.deepEqual(plain(findCommand(first.commands, 'Emulation.setTouchEmulationEnabled')?.params), {
    enabled: true,
    maxTouchPoints: 5,
  });
  // 第二次（哪怕参数完全一样）也必须先 clear：Chrome 会忽略与现有完全相同的 override。
  const second = L.emulateNextState(first.state, spec);
  assert.equal(second.commands[0]?.method, 'Emulation.clearDeviceMetricsOverride');
  assert.equal(second.commands.length, 3, '没换 UA 时不发 UA 命令');
});

test('emulate 桌面预设：不发 screenOrientation，触摸显式关掉', () => {
  const spec = normalize({ device: 'desktop-1280' });
  const plan = L.emulateNextState(null, spec);
  const metrics = findCommand(plan.commands, 'Emulation.setDeviceMetricsOverride')?.params;
  assert.equal('screenOrientation' in (metrics ?? {}), false, '桌面不该塞移动端方向参数');
  assert.deepEqual(plain(findCommand(plan.commands, 'Emulation.setTouchEmulationEnabled')?.params), { enabled: false });
});

test('emulate 横屏预设：方向上报 landscapePrimary 且宽高已对调', () => {
  const plan = L.emulateNextState(null, normalize({ device: 'iphone-14', orientation: 'landscape' }));
  const metrics = findCommand(plan.commands, 'Emulation.setDeviceMetricsOverride')?.params ?? {};
  assert.deepEqual([metrics.width, metrics.height], [844, 390]);
  assert.deepEqual(plain(metrics.screenOrientation), { type: 'landscapePrimary', angle: 90 });
});

test('emulate UA 覆盖：platform / userAgentMetadata 跟着 UA 走，下一次没给 UA 就恢复默认', () => {
  const iphoneUa =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
  const plan = L.emulateNextState(null, normalize({ device: 'iphone-14', userAgent: iphoneUa }));
  const ua = findCommand(plan.commands, 'Emulation.setUserAgentOverride');
  assert.ok(ua, '给了 userAgent 就要下发覆盖');
  assert.equal(ua.params.userAgent, iphoneUa);
  assert.equal(ua.params.platform, 'iPhone', 'navigator.platform 跟 UA 一致');
  const metadata = ua.params.userAgentMetadata as Record<string, unknown>;
  assert.equal(metadata.platform, 'iOS', 'Client Hints 的 platform 不能还是 macOS');
  assert.equal(metadata.mobile, true, 'mobile 与触摸模拟一致');

  const android = L.emulateUserAgentProfile(
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
    { mobile: true },
  );
  assert.equal(android.metadata.platform, 'Android');
  assert.equal(android.metadata.model, 'Pixel 8');
  assert.equal(android.platform, 'Linux armv8l');
  assert.deepEqual(plain(android.metadata.brands[0]), { brand: 'Chromium', version: '124' });

  // 上一次覆盖过 UA、这一次没给：补一条恢复默认。
  const withUa = L.emulateNextState(null, normalize({ width: 1280, height: 800, userAgent: iphoneUa }));
  const restored = L.emulateNextState(withUa.state, normalize({ width: 1280, height: 800 }));
  assert.deepEqual(plain(findCommand(restored.commands, 'Emulation.setUserAgentOverride')?.params), { userAgent: '' });
});

// ---------------------------------------------------------------- 整页截图换算

test('整页截图：上限内不缩放，超高/超宽按比例缩小（不裁内容）', () => {
  const fit = L.planFullPageCapture({ width: 1280, height: 2400 });
  assert.equal(fit.scaled, false);
  assert.deepEqual([fit.outputWidth, fit.outputHeight], [1280, 2400]);
  assert.deepEqual(plain(fit.clip), { x: 0, y: 0, width: 1280, height: 2400, scale: 1 });

  const tall = L.planFullPageCapture({ width: 1280, height: 12000 });
  assert.equal(tall.scaled, true);
  assert.equal(tall.clip.scale, 0.3333);
  assert.equal(tall.outputHeight, 4000, '高度封顶 4000');
  assert.equal(tall.outputWidth, 427);
  assert.deepEqual([tall.clip.width, tall.clip.height], [1280, 12000], 'clip 仍是整页尺寸，缩放靠 scale');

  const wide = L.planFullPageCapture({ width: 9000, height: 1000 });
  assert.equal(wide.scaled, true);
  assert.equal(wide.clip.scale, 0.4444);
  assert.ok(wide.outputWidth <= L.FULL_PAGE_MAX_SIDE);

  const both = L.planFullPageCapture({ width: 5000, height: 9000 });
  assert.equal(both.clip.scale, 0.4444, '两边都超限时取更小的那个比例');
  assert.ok(both.outputHeight <= 4000 && both.outputWidth <= 4000);
});

test('整页截图：devicePixelRatio 计入输出像素（模拟成手机 dpr3 时输出是 CSS 的 3 倍）', () => {
  const retina = L.planFullPageCapture({ width: 390, height: 800, pixelRatio: 3 });
  assert.equal(retina.scaled, false);
  assert.deepEqual([retina.outputWidth, retina.outputHeight], [1170, 2400]);
  const longRetina = L.planFullPageCapture({ width: 390, height: 2000, pixelRatio: 3 });
  assert.equal(longRetina.scaled, true);
  assert.equal(longRetina.outputHeight, 4000, '4000 是输出像素的上限');
  // 二次收缩（先拿到真实 PNG 尺寸再补偿）用的也是同一套换算。
  const shrink = L.planFullPageCapture({ width: 1170, height: 12000 });
  assert.equal(shrink.clip.scale, 0.3333);
});

test('整页截图：尺寸缺失/0 当 1px，不产生非法 clip', () => {
  const degenerate = L.planFullPageCapture({ width: 0, height: -5 });
  assert.deepEqual([degenerate.clip.width, degenerate.clip.height], [1, 1]);
  assert.equal(degenerate.clip.scale, 1);
});

test('PNG 尺寸回读：认 IHDR，非 PNG 返回 null', () => {
  // 最小 PNG 头：签名 + IHDR 长度 + 类型 + 宽高 + 位深/颜色/压缩/滤波/隔行 + CRC。
  const head = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'ascii');
  head.writeUInt32BE(1170, 16);
  head.writeUInt32BE(2532, 20);
  head[24] = 8;
  head[25] = 6;
  const size = L.pngSizeFromBase64(head.toString('base64'));
  assert.deepEqual(plain(size), { width: 1170, height: 2532 });
  assert.equal(L.pngSizeFromBase64(Buffer.from('not a png at all, just text').toString('base64')), null);
  assert.equal(L.pngSizeFromBase64(''), null);
  assert.equal(L.pngSizeFromBase64(42), null);
});

test('reset 回执：后台标签页要如实写「等切前台才重排」', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-emulate-home-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-emulate-data-'));
  const previousHome = process.env.HOME;
  const previousData = process.env.PI_BOT_DATA;
  process.env.HOME = home;
  process.env.PI_BOT_DATA = data;
  try {
    const mod = await import('../src/plugins/browser-ext-emulate.js');
    const probe = { innerWidth: 375, innerHeight: 800, devicePixelRatio: 1, hasTouch: false, userAgent: 'x' };
    const pending = mod.formatEmulateResult({ emulated: false, reset: true, tabId: 1, probe, probePending: true });
    const text = pending.output.map((row: { text?: string }) => row.text ?? '').join('');
    assert.match(text, /不在前台/);
    assert.match(text, /切到前台/);

    const settled = mod.formatEmulateResult({ emulated: false, reset: true, tabId: 1, probe, probePending: false });
    const plainText = settled.output.map((row: { text?: string }) => row.text ?? '').join('');
    assert.doesNotMatch(plainText, /不在前台/);
    assert.match(plainText, /已清除设备模拟/);
  } finally {
    process.env.HOME = previousHome;
    process.env.PI_BOT_DATA = previousData;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 与平台侧对齐

test('平台侧预设表与扩展逻辑一致（两边不允许各写一套尺寸）', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-emulate-home-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-emulate-data-'));
  const previousHome = process.env.HOME;
  const previousData = process.env.PI_BOT_DATA;
  process.env.HOME = home;
  process.env.PI_BOT_DATA = data;
  try {
    const mod = await import('../src/plugins/browser-ext-emulate.js');
    assert.deepEqual(
      Object.keys(mod.BROWSER_EMULATE_DEVICES).sort(),
      Array.from(L.emulatePresetNames()).sort(),
      '平台侧设备名与扩展侧不一致',
    );
    for (const [name, preset] of Object.entries(mod.BROWSER_EMULATE_DEVICES)) {
      const mirrored = L.EMULATE_PRESETS[name];
      assert.ok(mirrored, `扩展侧缺少预设 ${name}`);
      assert.deepEqual(
        { width: preset.width, height: preset.height, dpr: preset.deviceScaleFactor, mobile: preset.mobile },
        {
          width: mirrored.width,
          height: mirrored.height,
          dpr: mirrored.deviceScaleFactor,
          mobile: mirrored.mobile,
        },
        `预设 ${name} 在两边不一致`,
      );
    }
  } finally {
    process.env.HOME = previousHome;
    process.env.PI_BOT_DATA = previousData;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});
