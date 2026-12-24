/**
 * Placeholder for the type checker only: the SDK adapter (`lark-platform.ts`) lands with its own branch.
 * Delete this file when merging it. Until then the import in `link.ts` fails at run time and the connection is
 * reported as not available; there is no stand-in platform.
 */
import type { FeishuPlatform, FeishuPlatformDeps } from './platform.js';

export declare function createLarkPlatform(deps: FeishuPlatformDeps): FeishuPlatform;
