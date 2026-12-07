import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { guardedFetch } from '../security/net-guard.js';
import { apiCompatible, healCatalogModels, providerCatalog } from './catalog-coverage.js';
import { resolveProviderModelsRequest } from './provider-probe.js';
import { buildThinkingLevelMap, extractModelsFromResponse, readModelsJson, STANDARD_THINKING_LEVELS, writeModelsJson } from './providers.js';

// Network requests may overlap; merge against the latest file only AFTER discovery.
// No await between the final read and atomic write: edits/deletes cannot be resurrected.
export async function refreshProviderCatalog(id: string, customPath?: string): Promise<{
  added: number; discovered: number; unknown: number;
}> {
  const before = readModelsJson(customPath).providers?.[id];
  if (!before) throw new Error('厂商不存在');
  const target = resolveProviderModelsRequest({ providerId: id, saved: before });
  if (!target) throw new Error('未配置可用的模型目录端点');
  // 端点是管理员自己保存的（不是模型给的地址），逐次放开私网判定即可：不设环境变量也能刷新内网网关。
  // `allowPrivate` 只影响这一次调用，`web_fetch` / 订阅目录仍受原守卫约束（D273）。
  // 其余防护照旧：DNS pinning、禁止重定向（凭据不出第一条请求）、30 秒超时、4 MB 上限。
  const result = await guardedFetch(target.url, { headers: target.headers, maxHops: 0, allowPrivate: true });
  // 不向用户回显远端正文、URL 或传输层错误（可能含凭据）。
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
  const existingById = new Map(models.map((m) => [String(m.id), m]));
  const ids = new Set(models.map((m) => m.id));
  let added = 0;
  let unknown = 0;
  for (const model of discovered) {
    // Existing user metadata wins; only backfill missing `cost` when the entry had none.
    if (ids.has(model.id)) {
      const existingEntry = existingById.get(model.id);
      if (existingEntry && existingEntry.cost === undefined && model.cost !== undefined) {
        existingEntry.cost = model.cost;
      }
      continue;
    }
    // The catalog already answers for this id. models.json overrides a catalog entry wholesale
    // (`modelFromJson` defaults `reasoning: false`), so an ID-only entry here would *retract* the
    // capabilities the catalog declares — the #487 bug. Leave the catalog as the only source of truth.
    const known = catalog.get(model.id);
    if (known && apiCompatible(known, providerApi)) continue;
    // ID-only discovery is not evidence of reasoning/image support. Do not persist
    // extractor fallback values or runtime default context/cost as vendor facts.
    const entry: Record<string, unknown> = { id: model.id, name: model.name };
    if (model.contextWindow !== undefined) entry.contextWindow = model.contextWindow;
    if (model.maxTokens !== undefined) entry.maxTokens = model.maxTokens;
    if (model.cost !== undefined) entry.cost = model.cost;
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
      ...(entry.maxTokens === undefined ? {} : { maxTokens: entry.maxTokens }),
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

/**
 * 为已配置但尚无 `cost` 字段的自定义/代理模型补齐 `/v1/models` 上游单价（只补空缺，绝不覆盖用户手填）。
 */
export async function backfillMissingProviderCosts(customPath?: string): Promise<number> {
  const initial = readModelsJson(customPath);
  const providers = initial.providers;
  if (!providers || typeof providers !== 'object') return 0;

  let totalFilled = 0;
  for (const [providerId, saved] of Object.entries(providers)) {
    if (!saved || typeof saved !== 'object' || !Array.isArray(saved.models)) continue;
    const missingCost = saved.models.some(
      (m) => !!m && typeof m === 'object' && (m as Record<string, unknown>).cost === undefined,
    );
    if (!missingCost) continue;
    const target = resolveProviderModelsRequest({ providerId, saved });
    if (!target) continue;

    let raw: unknown;
    try {
      const result = await guardedFetch(target.url, { headers: target.headers, maxHops: 0, allowPrivate: true });
      if (!result.ok) continue;
      raw = JSON.parse(result.body);
    } catch {
      continue;
    }

    const discovered = extractModelsFromResponse(raw);
    const costsById = new Map(
      discovered.filter((m) => m.cost !== undefined).map((m) => [m.id, m.cost!]),
    );
    if (costsById.size === 0) continue;

    const latestData = readModelsJson(customPath);
    const current = latestData.providers?.[providerId];
    if (!current || !Array.isArray(current.models)) continue;
    const currentTarget = resolveProviderModelsRequest({ providerId, saved: current });
    if (JSON.stringify(currentTarget) !== JSON.stringify(target)) continue;

    let providerFilled = 0;
    for (const item of current.models) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (entry.cost !== undefined || typeof entry.id !== 'string') continue;
      const cost = costsById.get(entry.id);
      if (!cost) continue;
      entry.cost = cost;
      providerFilled += 1;
    }
    if (providerFilled > 0) {
      writeModelsJson(latestData, customPath);
      totalFilled += providerFilled;
    }
  }
  return totalFilled;
}
