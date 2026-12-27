import type { ModelInfo } from '../types';

/**
 * A model option is identified by **(provider, id)**, never by `id` alone (C2/D122).
 *
 * `GET /api/models` may list the same id under two providers (two `models.json` entries both declaring `grok-4.7`),
 * and the picker used `id` as its React key and its `find` predicate. React warned about the duplicate key, and
 * clicking the second option silently saved the **first** provider's `{provider, modelId}` — wrong baseUrl/apiKey,
 * and the user only ever saw a 401. Identity has to be the pair, because the pair is what `bot.yaml` stores.
 */
export interface ModelIdentity {
  provider: string;
  id: string;
}

/** Stable identity key for a model option: safe as a React key and as a `find` predicate value. */
export function modelKey(model: ModelIdentity | null | undefined): string {
  if (!model) return '';
  return `${model.provider}\u0000${model.id}`;
}

/**
 * The provider segment a configured model id carries: everything before the **last** `/`.
 *
 * `cpa/grok-4.7` → `cpa`; `a/b/model` → `a/b` (multi-level ids keep the full prefix); `grok-4.7` → `null` (nothing
 * to show); `/grok` → `null` (empty prefix).
 *
 * Why the id and not `model.provider`: in the reported data both `cpa/grok-4.7` and `grok/grok-4.7` carry
 * `provider: 'magpie-local'`, so the provider field alone distinguishes nothing. The id prefix is the only part
 * that actually differs, and is used both to strip duplicate prefixes in `modelLabel` and to render the compact
 * right-hand channel badge via `modelTag`.
 */
export function modelPathPrefix(id: string): string | null {
  if (typeof id !== 'string') return null;
  const slash = id.lastIndexOf('/');
  if (slash <= 0) return null;
  const prefix = id.slice(0, slash);
  return prefix.length > 0 ? prefix : null;
}

/**
 * Normalize text for duplicate prefix detection so separator variants match
 * (e.g. `opencode-go` is already represented in `DeepSeek V4.1 Flash · OpenCode Go`).
 */
function normalizeForTagCompare(value: string): string {
  return value.toLowerCase().replace(/[\s_-]+/g, '');
}

/**
 * Clean primary display name for a model, never appending a `（prefix）` suffix.
 *
 * - Missing name or `name === id`: return the segment after the last `/` (or full `id` if there is no prefix or
 *   nothing follows a trailing slash).
 * - Name starting with `${prefix}/`: strip that duplicate leading `${prefix}/`.
 * - Otherwise: return the trimmed name as-is (e.g. `DeepSeek V4.1 Flash · WorkBuddy`, `Kimi K3.2 Flash`, `Model`).
 */
export function modelLabel(model: Pick<ModelInfo, 'id' | 'name'> | null | undefined): string {
  if (!model) return '';
  const id = typeof model.id === 'string' ? model.id : '';
  const rawName = model.name?.trim() ?? '';
  const prefix = modelPathPrefix(id);
  const baseId = prefix ? id.slice(prefix.length + 1) : id;

  if (!rawName || rawName === id) {
    return baseId || id;
  }
  if (prefix && rawName.startsWith(`${prefix}/`)) {
    const stripped = rawName.slice(prefix.length + 1).trim();
    return stripped || rawName;
  }
  return rawName;
}

/**
 * Optional right-hand channel badge for a model option.
 *
 * Returns the id's provider prefix only when it adds distinguishing information — i.e. when `id` has a prefix
 * and `modelLabel(model)` does not already contain it (case- and separator-insensitive).
 */
export function modelTag(model: Pick<ModelInfo, 'id' | 'name'> | null | undefined): string | undefined {
  if (!model) return undefined;
  const prefix = modelPathPrefix(model.id);
  if (!prefix) return undefined;
  const label = modelLabel(model);
  if (normalizeForTagCompare(label).includes(normalizeForTagCompare(prefix))) return undefined;
  return prefix;
}

export interface ModelDisplayItem {
  key: string;
  label: string;
  meta?: string;
}

function modelDisplayKey(item: Pick<ModelDisplayItem, 'label' | 'meta'>): string {
  return `${item.label}\u0000${item.meta ?? ''}`;
}

/**
 * Resolve visible `(label, meta)` collisions among models in the same group while keeping
 * non-colliding items unchanged.
 *
 * 1. If colliding items lack a `meta` badge and have a path prefix (e.g. `grok/grok-4.7` named
 *    `Grok 4.7` where `modelTag` omitted `grok`), show that prefix as `meta`.
 * 2. If any collisions remain (same prefix or multiple bare ids), show each colliding item's
 *    full model `id` as `meta`.
 */
export function disambiguateModelItems<T extends ModelDisplayItem>(
  items: readonly T[],
  getId: (item: T) => string,
): T[] {
  if (items.length <= 1) return [...items];
  const next = items.map((item) => item);

  const findCollisions = (list: readonly T[]): Map<string, number[]> => {
    const buckets = new Map<string, number[]>();
    for (let i = 0; i < list.length; i++) {
      const k = modelDisplayKey(list[i]!);
      const bucket = buckets.get(k);
      if (bucket) bucket.push(i);
      else buckets.set(k, [i]);
    }
    for (const [k, indices] of Array.from(buckets.entries())) {
      if (indices.length <= 1) buckets.delete(k);
    }
    return buckets;
  };

  for (const indices of findCollisions(next).values()) {
    for (const idx of indices) {
      const item = next[idx]!;
      if (item.meta) continue;
      const prefix = modelPathPrefix(getId(item));
      if (prefix) {
        next[idx] = { ...item, meta: prefix };
      }
    }
  }

  for (let round = 0; round <= next.length; round++) {
    const collisions = findCollisions(next);
    if (collisions.size === 0) break;
    let changed = false;
    for (const indices of collisions.values()) {
      for (const idx of indices) {
        const item = next[idx]!;
        const id = getId(item);
        if (id && item.meta !== id) {
          next[idx] = { ...item, meta: id };
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  return next;
}
