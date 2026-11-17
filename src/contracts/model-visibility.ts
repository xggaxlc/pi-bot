export const VISIBLE_MODELS_SETTING = 'ui.visibleModels';

export function modelVisibilityKey(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

/** An unset value shows the full catalog. An explicit list can hide every model. */
export function parseVisibleModels(value: unknown): Set<string> | null {
  if (typeof value !== 'string' || value === '') return null;
  try {
    const refs: unknown = JSON.parse(value);
    if (Array.isArray(refs) && refs.every((ref) => typeof ref === 'string' && /^[^/]+\/.+$/.test(ref))) {
      return new Set<string>(refs);
    }
  } catch {
    return null;
  }
  return null;
}
