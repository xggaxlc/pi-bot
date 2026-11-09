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
 * to show, and an empty parenthesis must not be rendered); `/grok` → `null` (empty prefix).
 *
 * Why the id and not `model.provider`: in the reported data both `cpa/grok-4.7` and `grok/grok-4.7` carry
 * `provider: 'magpie-local'`, so appending the provider field would print the same suffix twice and distinguish
 * nothing. The id prefix is the only part that actually differs.
 */
export function modelPathPrefix(id: string): string | null {
  if (typeof id !== 'string') return null;
  const slash = id.lastIndexOf('/');
  if (slash <= 0) return null;
  const prefix = id.slice(0, slash);
  return prefix.length > 0 ? prefix : null;
}

/**
 * What the picker prints for a model: its name, plus the id's provider prefix when the id has one.
 *
 * `{ id: 'cpa/grok-4.7', name: 'Grok 4.7' }` → `Grok 4.7（cpa）`. Two distinct options never look the same, and the
 * label still matches what the option is called everywhere else.
 */
export function modelLabel(model: Pick<ModelInfo, 'id' | 'name'> | null | undefined): string {
  if (!model) return '';
  const name = model.name?.trim() || model.id;
  const prefix = modelPathPrefix(model.id);
  return prefix ? `${name}（${prefix}）` : name;
}
