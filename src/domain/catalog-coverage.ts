/**
 * What the model catalog already declares about a provider's models.
 *
 * Issue #487: `refreshProviderCatalog` persisted every newly discovered id as an ID-only entry
 * (`catalogMetadata: 'unknown'`). When pi-ai composes a provider, models.json wins and replaces the
 * catalog entry wholesale — and `modelFromJson` defaults `reasoning` to `false`. So such an entry
 * silently *retracted* capabilities the catalog did declare: a reasoning model collapsed to `off` and
 * the picker stopped drawing the thinking selector.
 *
 * This module answers one question for the domain layer: does the catalog already know this id, and what
 * does it say about reasoning? Two sources, chosen to mirror what pi-ai itself reads:
 *
 * - the catalog baked into the installed pi-ai (`builtinProviders()`);
 * - the pi.dev catalog pi-ai persisted to its models store, but only when that catalog is *newer* than
 *   the built-in data (`lastModified > generatedAt`) — the freshness rule `remoteCatalogProvider`
 *   applies before it trusts the file, so a stale store never becomes a "fact".
 *
 * No network here: this reads what the last catalog refresh already fetched, which keeps the existing
 * 4h refresh window and offline behaviour untouched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { builtinProviders, getBuiltinModelDataGeneratedAt } from '@earendil-works/pi-ai/providers/all';
import { DATA_DIR } from '../config.js';
import { createLogger } from '../log.js';
import { readModelsJson, writeModelsJson } from './providers.js';

const log = createLogger('catalog-coverage');

/** Capability a catalog entry can declare for the thinking control. */
export interface CatalogModel {
  id: string;
  /** API the catalog routes this model through; a connection declaring another API needs its own entry. */
  api?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
}

export interface CatalogCoverageOptions {
  /** pi-ai's persisted remote catalog store. Defaults to the file the runtime itself uses. */
  storePath?: string;
}

/** The store `ModelManager.createRuntime()` hands to pi-ai (see `modelsStorePath`). */
export function defaultCatalogStorePath(): string {
  return path.join(DATA_DIR, 'model-runtime', 'models-store.json');
}

function isChatEntry(entry: Record<string, unknown>): boolean {
  return entry.type === undefined || entry.type === 'chat';
}

function summarize(entry: Record<string, unknown>): CatalogModel {
  const model: CatalogModel = { id: String(entry.id) };
  if (typeof entry.api === 'string') model.api = entry.api;
  if (typeof entry.reasoning === 'boolean') model.reasoning = entry.reasoning;
  const map = entry.thinkingLevelMap;
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    model.thinkingLevelMap = { ...(map as Record<string, string | null>) };
  }
  return model;
}

/**
 * The persisted pi.dev catalog for one provider, or `undefined` when there is none worth trusting.
 *
 * The store is a plain JSON object keyed by provider id holding `{ models, lastModified, checkedAt, etag }`
 * (pi-ai's `ModelsStoreEntry`). A file we cannot read, an entry without models, or a catalog that is not
 * newer than the built-in data all mean "no evidence" — never "no capability".
 */
function readPersistedCatalog(providerId: string, storePath: string): Record<string, unknown>[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const entry = (parsed as Record<string, unknown>)[providerId];
  if (!entry || typeof entry !== 'object') return undefined;
  const { models, lastModified } = entry as { models?: unknown; lastModified?: unknown };
  if (!Array.isArray(models)) return undefined;
  // Mirror pi-ai's isNewer(): without a generation timestamp anything is acceptable, otherwise the
  // remote catalog has to be strictly newer than the model data shipped with pi.
  const generatedAt = getBuiltinModelDataGeneratedAt();
  if (generatedAt !== undefined && !(typeof lastModified === 'number' && lastModified > generatedAt)) {
    return undefined;
  }
  return models.filter((model): model is Record<string, unknown> => {
    if (!model || typeof model !== 'object') return false;
    const candidate = model as Record<string, unknown>;
    if (typeof candidate.id !== 'string' || !isChatEntry(candidate)) return false;
    // A store entry written for one provider must never declare another provider's model.
    return candidate.provider === undefined || candidate.provider === providerId;
  });
}

/**
 * Catalog entries the platform already knows for `providerId`, keyed by model id.
 *
 * Built-in data is loaded first and the newer persisted pi.dev catalog is layered over it, so the later
 * (fresher) source wins per id — the same order pi-ai's remote overlay applies.
 */
export function providerCatalog(
  providerId: string,
  options: CatalogCoverageOptions = {},
): Map<string, CatalogModel> {
  const catalog = new Map<string, CatalogModel>();
  const builtin = builtinProviders().find((provider) => provider.id === providerId);
  if (builtin) {
    for (const model of builtin.getAllModels?.() ?? builtin.getModels()) {
      const entry = model as unknown as Record<string, unknown>;
      if (typeof entry.id === 'string' && isChatEntry(entry)) catalog.set(entry.id, summarize(entry));
    }
  }
  for (const entry of readPersistedCatalog(providerId, options.storePath ?? defaultCatalogStorePath()) ?? []) {
    catalog.set(String(entry.id), summarize(entry));
  }
  return catalog;
}

/**
 * Keys `refreshProviderCatalog` writes into an ID-only entry; everything else is user intent.
 *
 * `catalogBaseline` is bookkeeping, not user data: it records the values the writer itself put into an
 * entry, which is the only thing that can prove a thin entry is still untouched (issue #494).
 */
const THIN_ENTRY_KEYS = new Set(['id', 'name', 'contextWindow', 'maxTokens', 'catalogMetadata', 'catalogBaseline']);

/** Capability declarations a user can make. These always win over the catalog. */
const CAPABILITY_KEYS = ['reasoning', 'thinkingLevels', 'thinkingLevelMap'] as const;

/** Fields of a thin entry a user can set. Their system-written values are kept in `catalogBaseline`. */
const USER_VALUE_KEYS = ['name', 'contextWindow', 'maxTokens'] as const;

/**
 * Whether every user-settable value still is the one `refreshProviderCatalog` wrote.
 *
 * Field *names* cannot answer that (issue #494): `name` and `contextWindow` belong to the thin entry
 * shape, so a user who only renamed a model — or only raised its context window — leaves a field set
 * that is indistinguishable from the writer's own. Only the recorded baseline can prove the values are
 * still ours; without one (an entry written by a build that recorded no baseline) the origin is
 * unknowable, and this heal never guesses about data it cannot attribute.
 */
function untouchedSinceWrite(entry: Record<string, unknown>, baseline: unknown): boolean {
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) return false;
  const written = baseline as Record<string, unknown>;
  return USER_VALUE_KEYS.every((key) => written[key] === entry[key]);
}

/**
 * Whether a catalog entry can answer for a connection saved with `providerApi`.
 *
 * models.json still has to win when the saved connection speaks a different API than the catalog: the
 * entry is what tells pi-ai how to route the model (`definition.api ?? providerConfig.api`), so dropping
 * it there would trade a wrong thinking level for a wrong endpoint.
 */
export function apiCompatible(known: CatalogModel, providerApi: string | undefined): boolean {
  return !providerApi || !known.api || known.api === providerApi;
}

export interface HealResult {
  models: Record<string, unknown>[];
  /** ID-only entries dropped because the catalog answers for them and no user value would be lost. */
  removed: number;
  /** Entries that kept user fields and received the catalog's capability. */
  filled: number;
}

/**
 * Reconciles one provider's persisted model list with the catalog.
 *
 * Only entries `refreshProviderCatalog` itself wrote are candidates: `catalogMetadata: 'unknown'` and no
 * capability declaration of their own. An explicit `reasoning` / `thinkingLevels` / `thinkingLevelMap`
 * is never second-guessed — that is precisely what models.json is for.
 *
 * - an ID-only entry is dropped only when nothing of the user's would be lost — its user-settable
 *   values are provably still the ones this platform wrote (see `untouchedSinceWrite`) — so the catalog
 *   becomes the single source of truth again;
 * - anything else gets the catalog's capability filled in instead: a renamed model, a tuned context
 *   window, an added cost or input, and also an entry whose origin cannot be attributed (no baseline),
 *   because dropping any of those would throw edits away that the catalog cannot reproduce.
 */
export function healCatalogModels(
  models: Record<string, unknown>[],
  catalog: Map<string, CatalogModel>,
  options: { providerApi?: string } = {},
): HealResult {
  const kept: Record<string, unknown>[] = [];
  let removed = 0;
  let filled = 0;
  for (const entry of models) {
    const id = entry.id;
    const known = typeof id === 'string' ? catalog.get(id) : undefined;
    if (!known || !apiCompatible(known, options.providerApi) || entry.catalogMetadata !== 'unknown') {
      kept.push(entry);
      continue;
    }
    if (CAPABILITY_KEYS.some((key) => entry[key] !== undefined)) {
      kept.push(entry);
      continue;
    }
    // A field set that matches the thin shape is not proof of authorship — the recorded baseline is.
    if (Object.keys(entry).every((key) => THIN_ENTRY_KEYS.has(key)) && untouchedSinceWrite(entry, entry.catalogBaseline)) {
      removed += 1;
      continue;
    }
    const healed: Record<string, unknown> = { ...entry };
    if (known.reasoning !== undefined) healed.reasoning = known.reasoning;
    if (known.thinkingLevelMap) healed.thinkingLevelMap = known.thinkingLevelMap;
    if (healed.reasoning === undefined && healed.thinkingLevelMap === undefined) {
      // The catalog knows the id but declares nothing we can copy: leave the entry as it was.
      kept.push(entry);
      continue;
    }
    // The entry is no longer "not in the catalog": drop the marker the UI shows as 能力待核实, and the
    // baseline that only described the writer's own values.
    delete healed.catalogMetadata;
    delete healed.catalogBaseline;
    kept.push(healed);
    filled += 1;
  }
  return { models: kept, removed, filled };
}

export interface PruneResult {
  removed: number;
  filled: number;
}

/**
 * Heals every provider in models.json. Runs at startup / reload so an instance that already stored
 * ID-only entries (issue #487) recovers by itself after `pi-bot update` — no manual step, no lost edit.
 *
 * Writes only when something actually changed, so starting a healthy instance never touches the file.
 */
export function pruneCatalogBackedModels(
  options: CatalogCoverageOptions & { modelsPath?: string } = {},
): PruneResult {
  const data = readModelsJson(options.modelsPath);
  const providers = data.providers;
  if (!providers || typeof providers !== 'object') return { removed: 0, filled: 0 };
  let removed = 0;
  let filled = 0;
  for (const [providerId, raw] of Object.entries(providers)) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.models)) continue;
    const models = raw.models.filter((m): m is Record<string, unknown> => !!m && typeof m === 'object');
    const catalog = providerCatalog(providerId, options);
    if (catalog.size === 0) continue;
    const providerApi = typeof raw.api === 'string' ? raw.api.trim() : undefined;
    const result = healCatalogModels(models, catalog, { providerApi });
    if (result.removed === 0 && result.filled === 0) continue;
    raw.models = result.models;
    removed += result.removed;
    filled += result.filled;
    log.info(`provider ${providerId}: dropped ${result.removed} ID-only entries, backfilled ${result.filled} from the catalog`);
  }
  if (removed > 0 || filled > 0) writeModelsJson(data, options.modelsPath);
  return { removed, filled };
}
