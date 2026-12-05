import type { ExtCardStatus } from '../../contracts/extensions.js';
import { createLogger } from '../../log.js';

export const log = createLogger('extensions');

export const USER_EXTENSIONS_REMINDER_EXTENSION = 'user-extensions-reminders';

export const DEFAULT_STARTUP_TIMEOUT_MS = 5_000;
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_IDLE_CHECK_MS = 60_000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 4_000;
export const DEFAULT_SECRET_REF_TTL_MS = 30_000;
export const DEFAULT_DAEMON_BACKOFF_MS = [1_000, 5_000, 30_000] as const;
export const MAX_CONSECUTIVE_CRASHES = 3;
export const MAX_LOG_LINES = 200;
export const MAX_LOG_LINE_LEN = 1_000;
export const MAX_HOST_BODY_BYTES = 1024 * 1024;
export const MAX_CONFIG_JSON_BYTES = 32 * 1024;
export const MAX_REPLY_TEXT_LEN = 16_384;
export const MAX_TOOL_ERROR_LEN = 2_000;
/** Model-visible cap: text handed to the LLM is truncated to this many bytes (marker appended). */
export const MAX_TOOL_OUTPUT_BYTES = 256 * 1024;
/** Transport cap: a plugin response body larger than this is rejected outright, without being buffered. */
export const MAX_TOOL_RESPONSE_BYTES = 1024 * 1024;
export const EXTENSION_REMINDER_TAG_RE = /<(\/?)\s*(extension-reminder|system-reminder)\b/gi;
export const VALID_CARD_STATUSES = new Set<ExtCardStatus>(['active', 'resolved', 'closed', 'expired']);
export const FORBIDDEN_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** `GET /host/secrets/list` 一次最多返回多少条（#453）：一个 Bot 的凭据不该整份进扩展的上下文。 */
export const MAX_HOST_SECRET_LIST = 200;

/**
 * 子进程启动时注入的随机数（#446 m6）。端口是 bind-close-reopen 拿到的，同机进程有机会抢先监听；子进程必须把
 * 这个值原样放进 `/health` 响应（`{ ok: true, nonce: process.env.PI_BOT_EXT_NONCE }`），父进程才认它。
 */
export const EXT_NONCE_ENV = 'PI_BOT_EXT_NONCE';
/** `/health` 回显的 nonce 对不上（端口被抢占）时，换端口 + 换 token 重试的次数（#446 m6）。 */
export const MAX_SQUAT_RETRIES = 2;
