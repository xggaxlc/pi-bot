import type { ModelIdentity } from './modelIdentity';

function openAiModelVersion(model: ModelIdentity) {
  if (
    model.provider !== 'openai' &&
    model.provider !== 'openai-codex' &&
    model.provider !== 'chatgpt-subscription'
  ) {
    return undefined;
  }

  const version = /^(gpt-|o)(\d+)(?:\.(\d+))?(?=$|[-a-z])/.exec(model.id);
  if (!version) return undefined;

  const snapshot = /-(\d{4}-\d{2}-\d{2})$/.exec(model.id);
  return {
    family: `${model.provider}/${version[1]}`,
    major: Number(version[2]),
    minor: Number(version[3] ?? 0),
    baseId: snapshot ? model.id.slice(0, snapshot.index) : model.id,
    date: snapshot?.[1],
  };
}

/**
 * Order numbered OpenAI models within their family. Keep other catalog entries in place.
 *
 * 适用范围只有**带数字代际**的 id（`gpt-5` / `o4-mini` / `gpt-4o`）；`chat-latest`、`codex-mini-latest`
 * 这类别名没有可比的版本号，原位不动。规则硬编码在 web 层是因为目录目前没给排序约定；
 * 后端目录一旦有了明确契约，这段应该跟着挪过去（本单只记录，不改行为）。
 */
export function sortModelOptions<T extends ModelIdentity>(models: readonly T[]): T[] {
  const ordered = [...models];
  const families = new Map<string, {
    model: T;
    index: number;
    version: NonNullable<ReturnType<typeof openAiModelVersion>>;
  }[]>();

  for (const [index, model] of models.entries()) {
    const version = openAiModelVersion(model);
    if (!version) continue;
    const entry = { model, index, version };
    const family = families.get(version.family);
    if (family) family.push(entry);
    else families.set(version.family, [entry]);
  }

  for (const family of families.values()) {
    const positions = family.map(({ index }) => index);
    family.sort(({ version: left }, { version: right }) => (
      right.major - left.major || right.minor - left.minor || left.baseId.localeCompare(right.baseId) ||
      // Show the rolling model id first, then its dated snapshots from newest to oldest.
      (left.date && right.date ? right.date.localeCompare(left.date) : (left.date ?? '').localeCompare(right.date ?? ''))
    ));
    positions.forEach((position, index) => {
      ordered[position] = family[index]!.model;
    });
  }

  return ordered;
}
