/**
 * 模型目录的测试夹具入口：把 `PI_MODELS_PATH` 钉到仓库里的 `test/fixtures/models.json`（的进程私有副本）。
 *
 * 为什么需要它：`PI_MODELS_PATH` 缺省时 `resolveModelsJsonPath()`（`src/domain/providers.ts`）读的是**跑测试那台
 * 机器**的 `~/.pi/agent/models.json`。于是「目录里有模型」这件事在开发机上恒成立、在 CI（干净 HOME，没有这个文件）
 * 上恒不成立 —— 测试绿不绿取决于机器状态。D152（G-14）之后「没有可用模型」是**产品正确行为**（`list()` 返回空、
 * 发送前抛 `NoModelConfiguredError`），所以不能靠改产品来救测试，只能让测试自带目录。
 *
 * 用法：**静态 import 一行**，放在 `await import('../src/server.js')` 之前（静态 import 先于模块体执行，环境变量一定
 * 赶在 `ModelManager.init()` 之前就位）。任何断言模型目录 / `platform.models` / `models.list` 的测试文件都要加：
 *
 *     import './helpers/hermetic-models.js';
 *
 * 两条纪律：
 * 1. **只在 `PI_MODELS_PATH` 没被显式设置时才写入。** 故意要「一个厂商都没配」（`test/no-model-guidance.test.ts`）
 *    或自带 provider 目录（`test/providers-api.test.ts` / `test/trash.test.ts`）的用例必须继续覆盖自己的目录，
 *    静态 import 只提供**默认值**。
 * 2. 路径从本文件位置算（`import.meta.url`），不用 `process.cwd()`：测试可能在任意目录下被拉起（同
 *    `test/helpers/web.ts` 的理由）。
 *
 * 为什么是「复制到临时目录」而不是直接指仓库文件：`ModelRuntime.create({ modelsPath })` 会在 `modelsPath`
 * **旁边**建一个 credentials / 动态目录缓存 `models-store.json`（pi-coding-agent 的 `FileModelsStore`）。直接指
 * 仓库里的夹具，等于每跑一次测试就往 `test/fixtures/` 里写一个文件、并让所有测试进程抢同一把文件锁。副本放在
 * 进程私有的 `mkdtemp` 目录里，退出时删掉。
 *
 * 夹具内容（三个模型，覆盖 `resolveThinkingLevels()` 的三条分支）：显式 `thinkingLevels` 且**故意缺 `medium`**
 * 的 reasoning 模型、`reasoning: false`（只支持 `off`）的模型、不写 `thinkingLevels`（走 pi-ai 内置列表）的模型。
 * `baseUrl` 指向 `127.0.0.1:9`，测试里不会有任何请求真的打到外部厂商。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库里的夹具：`<repo>/test/fixtures/models.json`（本文件是 `<repo>/test/helpers/hermetic-models.ts`）。 */
export const modelsFixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'models.json',
);

/**
 * 本次进程用的目录文件：仓库夹具的副本，落在 `mkdtemp` 出来的私有目录里（`models-store.json` 也会落在那儿）。
 */
export const modelsPath = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-models-fixture-'));
  const copy = path.join(dir, 'models.json');
  fs.copyFileSync(modelsFixturePath, copy);
  process.once('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 退出时清理失败不算错：目录在 os.tmpdir() 里，系统迟早会收。
    }
  });
  return copy;
})();

if (!process.env.PI_MODELS_PATH) {
  process.env.PI_MODELS_PATH = modelsPath;
}
