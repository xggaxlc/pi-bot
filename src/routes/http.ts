// 路由层共享的 HTTP 工具（D129）：被多个 src/routes/*.ts 复用的请求/错误处理。
// 单独一个模块，路由文件因此不必 import server.ts（避免循环依赖）。
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { TemplateExistsError, TemplateNotFoundError } from '../domain/store.js';

/**
 * Safely parse JSON request body, raising a 400 HTTPException on malformed JSON instead of naked 500.
 */
export async function parseJsonBody<T = any>(c: Context, fallback?: T): Promise<T> {
  try {
    return await c.req.json<T>();
  } catch (err: any) {
    if (fallback !== undefined) {
      try {
        const text = await c.req.text();
        if (!text || !text.trim()) {
          return fallback;
        }
      } catch {
        return fallback;
      }
    }
    throw new HTTPException(400, { message: `Malformed JSON: ${err?.message || 'Invalid JSON'}` });
  }
}

/**
 * Template routes share one error mapping. A bad id is the caller's mistake (400), a missing template is 404, and
 * a collision is 409 — the three cases the UI has to tell apart.
 */
export function templateFailure(c: Context, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof TemplateExistsError) return c.json({ error: message, code: 'template_exists' as const }, 409);
  // By type, not by message: the wording is not an API contract (D51).
  if (error instanceof TemplateNotFoundError) return c.json({ error: message, code: 'template_not_found' as const }, 404);
  return c.json({ error: message, code: 'template_invalid' as const }, 400);
}
