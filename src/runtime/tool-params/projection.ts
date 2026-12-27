import type { Schema } from '@earendil-works/pi-schema';

/**
 * 把 pi-schema 的 `obj()` 输出投影成 ACP 桥使用的 MCP JSON Schema。
 *
 * pi-schema 的 `obj()` 会给 schema 对象补 `additionalProperties: false`（原生运行时用它拒绝多余参数）；
 * ACP 桥的 `inputSchema` 历来不带这一项（对客户端保持开放）。投影只剥掉 schema 对象上的
 * `additionalProperties` 关键字（名为 additionalProperties 的参数名不受影响），其余键、顺序与嵌套值原样保留。
 */
export function toMcpInputSchema(schema: Schema): Record<string, unknown> {
  return projectSchema(schema) as Record<string, unknown>;
}

function projectSchema(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === 'additionalProperties') continue;
    if (key === 'properties' && child && typeof child === 'object' && !Array.isArray(child)) {
      const properties: Record<string, unknown> = {};
      for (const [name, propertySchema] of Object.entries(child)) {
        properties[name] = projectSchema(propertySchema);
      }
      out[key] = properties;
      continue;
    }
    if ((key === 'items' || key === 'anyOf' || key === 'oneOf' || key === 'allOf') && child && typeof child === 'object') {
      out[key] = Array.isArray(child) ? child.map(projectSchema) : projectSchema(child);
      continue;
    }
    out[key] = child;
  }
  return out;
}
