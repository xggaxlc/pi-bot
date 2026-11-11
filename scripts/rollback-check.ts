#!/usr/bin/env node
/**
 * `npm run upgrade:rollback-check` 的薄入口：判定与文案都在 `src/cli/rollback-check.ts`（G-30）。
 * 这里只把退出码交给进程——`0` 可以回滚 / `1` 有在途工作 / `2` 无法确认。
 */
import { main } from '../src/cli/rollback-check.js';

process.exitCode = await main();
