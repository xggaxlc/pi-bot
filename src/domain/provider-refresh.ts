import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { apiCompatible, healCatalogModels, providerCatalog } from './catalog-coverage.js';
import { resolveProviderModelsRequest } from './provider-probe.js';
import { buildThinkingLevelMap, extractModelsFromResponse, readModelsJson, STANDARD_THINKING_LEVELS, writeModelsJson } from './providers.js';

/** 目录发现请求的上限：与 `web_fetch` 同量级，只是不做 SSRF 判定。 */
const DISCOVERY_TIMEOUT_MS = 30_000;
const DISCOVERY_MAX_BYTES = 4 * 1024 * 1024;

/**
 * 取「用户自己配置的」模型目录端点。
 *
 * **不走 `guardedFetch`**：那套 SSRF 防护是为 `web_fetch` 设计的（模型可能被诱导去抓内网），而这里的 URL
 * 来自管理员自己保存的厂商配置 —— 把 Ollama / vLLM / OneAPI / magpie 这类局域网网关判成「拒绝抓取内网地址」，
 * 会让「刷新模型」永远失败；而「测试连接」走另一条探测路径，照样显示 HTTP 200，看起来像网络问题。
 *
 * 仍然保留防护里真正有用的部分：**不跟重定向**（目标由配置决定，不交给对端）、超时、响应体上限、
 * 失败时不把上游正文 / URL / 凭据带出去。
 */
async function fetchCatalogDocument(url: string, headers: Record<string, string>): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json', ...headers },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`远端模型目录请求失败（HTTP ${response.status}）`);
    const reader = response.body?.getReader();
    if (!reader) return await response.text();
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > DISCOVERY_MAX_BYTES) {
        await reader.cancel();
        throw new Error(`模型目录响应超过 ${Math.round(DISCOVERY_MAX_BYTES / 1024 / 1024)} MB`);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timer);
  }
}

// Network requests may overlap; merge against the latest file only AFTER discovery.
// No await between the final read and atomic write: edits/deletes cannot be resurrected.
export async function refreshProviderCatalog(id: string, customPath?: string): Promise<{
  added: number; discovered: number; unknown: number;
}> {
  const before = readModelsJson(customPath).providers?.[id];
  if (!before) throw new Error('厂商不存在');
  const target = resolveProviderModelsRequest({ providerId: id, saved: before });
  if (!target) throw new Error('未配置可用的模型目录端点');
  // 目标是用户保存的端点，不是模型给的 URL（详见 `fetchCatalogDocument`）：不套 `web_fetch` 的 SSRF 判定。
  // 重定向一律不跟，凭据不出第一条请求。
  const body = await fetchCatalogDocument(target.url, target.headers);
  let raw: unknown;
  try { raw = JSON.parse(body); } catch { throw new Error('远端模型目录不是有效 JSON'); }
  const envelope = raw as { data?: unknown; models?: unknown } | null;
  if (!Array.isArray(raw) && !Array.isArray(envelope?.data) && !Array.isArray(envelope?.models)) {
    throw new Error('远端模型目录格式无效');
  }
  const discovered = extractModelsFromResponse(raw);
  if (!discovered.length) throw new Error('远端未返回有效模型，已保留原目录');
  const data = readModelsJson(customPath);
  const current = data.providers?.[id];
  if (!current) throw new Error('厂商已删除，未保存刷新结果');
  const currentTarget = resolveProviderModelsRequest({ providerId: id, saved: current });
  if (JSON.stringify(currentTarget) !== JSON.stringify(target)) {
    throw new Error('刷新期间连接配置已修改，请重新刷新');
  }
  const existing: Record<string, unknown>[] = Array.isArray(current.models)
    ? current.models.filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
    : (builtinProviders().find((p) => p.id === id)?.getModels() ?? [])
        // Snapshot fallback kept on purpose: a provider refresh on a config without `models[]` still pins
        // a concrete list (the picker lists what was saved, not the whole built-in catalog). Its entries
        // declare their own capability, so unlike an ID-only entry they never retract a catalog fact.
        // Preserve capabilities, not built-in routing: saved provider API/baseUrl
        // must continue to win (including a user's compatible proxy endpoint).
        .map(({ baseUrl: _baseUrl, api: _api, provider: _provider, ...m }) => ({ ...m }));
  // What the catalog already declares for this provider (built-in data + a newer pi.dev catalog).
  // Used twice below: to heal entries an earlier refresh degraded (#487), and to refuse writing new
  // ID-only entries for models the catalog can already describe.
  const catalog = providerCatalog(id);
  // The saved connection's API decides whether a catalog entry can route this provider's traffic at all.
  const providerApi = typeof current.api === 'string' ? current.api.trim() : undefined;
  const { models } = healCatalogModels(existing, catalog, { providerApi });
  const ids = new Set(models.map((m) => m.id));
  let added = 0;
  let unknown = 0;
  for (const model of discovered) {
    // Existing user metadata wins in its entirety; missing remote IDs stay available.
    if (ids.has(model.id)) continue;
    // The catalog already answers for this id. models.json overrides a catalog entry wholesale
    // (`modelFromJson` defaults `reasoning: false`), so an ID-only entry here would *retract* the
    // capabilities the catalog declares — the #487 bug. Leave the catalog as the only source of truth.
    const known = catalog.get(model.id);
    if (known && apiCompatible(known, providerApi)) continue;
    // ID-only discovery is not evidence of reasoning/image support. Do not persist
    // extractor fallback values or runtime default context/cost as vendor facts.
    const entry: Record<string, unknown> = { id: model.id, name: model.name };
    if (model.contextWindow !== undefined) entry.contextWindow = model.contextWindow;
    const levels = [...new Set((model.thinkingLevels ?? []).map((l) => l.trim().toLowerCase()))]
      .filter((l) => (STANDARD_THINKING_LEVELS as readonly string[]).includes(l));
    if (levels.length) {
      entry.reasoning = true;
      entry.thinkingLevels = levels;
      entry.thinkingLevelMap = buildThinkingLevelMap(levels);
    }
    entry.catalogMetadata = 'unknown';
    // What this writer itself put into the entry: the only evidence the startup heal accepts before it
    // drops an entry as "not user authored" (issue #494). Values, not field names — a model the user only
    // renamed or only re-scoped keeps the thin field set, so only the recorded values tell them apart.
    entry.catalogBaseline = {
      name: entry.name,
      ...(entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
    };
    models.push(entry);
    ids.add(model.id);
    added++;
    unknown++;
  }
  current.models = models;
  writeModelsJson(data, customPath);
  return { added, discovered: discovered.length, unknown };
}
