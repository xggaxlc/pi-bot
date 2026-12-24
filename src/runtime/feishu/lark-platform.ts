/**
 * Feishu platform implementation over the official `@larksuiteoapi/node-sdk` (1.78.0).
 *
 * The SDK is loaded with `await import()` only when a Feishu operation actually runs, so importing this module keeps
 * the SDK out of memory. Uses `WSClient` + `EventDispatcher` (not `LarkChannel`, which acknowledges in memory before
 * work finishes), injects a silent logger, and never includes secrets, tokens, ids, message bodies or auth URLs in
 * thrown error messages or logs.
 * This file only puts the parts together; see the other `lark-*.ts` files.
 */
import { createLarkConnect } from './lark-connect.js';
import { createLarkCore, type LarkPlatformOptions } from './lark-core.js';
import { createLarkDownload } from './lark-download.js';
import { createLarkMembers } from './lark-members.js';
import { createLarkRegister } from './lark-register.js';
import { createLarkSend } from './lark-send.js';
import { createLarkUpload } from './lark-upload.js';
import type { FeishuPlatform, FeishuPlatformDeps } from './platform.js';

export type { LarkPlatformOptions } from './lark-core.js';

/**
 * Creates a `FeishuPlatform` backed by `@larksuiteoapi/node-sdk`.
 * Use {@link createLarkPlatform} at call sites; this variant exposes test seams without changing `FeishuPlatformDeps`.
 */
export function createLarkPlatformWith(deps: FeishuPlatformDeps, options: LarkPlatformOptions = {}): FeishuPlatform {
  const core = createLarkCore(deps, options);
  return {
    ...createLarkRegister(core),
    ...createLarkConnect(core),
    ...createLarkMembers(core),
    ...createLarkSend(core),
    ...createLarkDownload(core),
    ...createLarkUpload(core),
  };
}

export function createLarkPlatform(deps: FeishuPlatformDeps): FeishuPlatform {
  return createLarkPlatformWith(deps);
}
