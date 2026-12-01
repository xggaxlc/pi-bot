/**
 * 测试用的「真实例」引导：把 `PI_BOT_DATA` / `PI_BOT_PORT` 交给它，就是一个完整的 pi-bot 服务进程。
 *
 * 为什么需要它：`test/bot-transfer-e2e.test.ts` 要的是**两个真进程、真 HTTP、真数据目录**——
 * 导出 / 导入的备份（`VACUUM INTO`）、`thread_index`、`ensureDmThread`、写请求闸门都只有真服务能证。
 * `src/server.ts` 在 `PI_BOT_NO_SERVE` 未设时会自己 `serve()`，所以这里只负责 import。
 *
 * 用法（由测试 spawn）：`node --import tsx test/fixtures/transfer-instance.ts`
 * 环境变量：`PI_BOT_DATA`（必填，临时目录）、`PI_BOT_PORT`（必填，3400+）、`PI_MODELS_PATH`。
 */
await import('../../src/server.js');
