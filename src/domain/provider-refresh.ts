import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { apiCompatible, healCatalogModels, providerCatalog } from './catalog-coverage.js';
import { resolveProviderModelsRequest } from './provider-probe.js';
import { buildThinkingLevelMap, extractModelsFromResponse, readModelsJson, STANDARD_THINKING_LEVELS, writeModelsJson } from './providers.js';

// Narrow catalog-fetch port: only the inputs/outputs this function uses.
// Callers inject the DNS-pinned SSRF guard; domain must not import plugins.
export type CatalogFetch = (
  url: string,
  options: { headers?: Record<string, string>; maxHops?: number },
) => Promise<{ ok: true; body: string } | { ok: false }>;

// Network requests may overlap; merge against the latest file only AFTER discovery.
// No await between the final read and atomic write: edits/deletes cannot be resurrected.
export async function refreshProviderCatalog(
  id: string,
  fetchCatalog: CatalogFetch,
  customPath?: string,
): Promise<{
  added: number; discovered: number; unknown: number;
}> {
  const before = readModelsJson(customPath).providers?.[id];
  if (!before) throw new Error('厂商不存在');
  const target = resolveProviderModelsRequest({ providerId: id, saved: before });
  if (!target) throw new Error('未配置可用的模型目录端点');
  // Reuse the DNS-pinned SSRF guard. Never forward credentials across redirects.
  const result = await fetchCatalog(target.url, { headers: target.headers, maxHops: 0 });
  // Do not expose remote bodies, URLs or transport errors (may contain credentials).
  if (!result.ok) throw new Error('远端模型目录请求失败，请检查端点、凭据及出站访问限制');
  let raw: unknown;
  try { raw = JSON.parse(result.body); } catch { throw new Error('远端模型目录不是有效 JSON'); }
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
