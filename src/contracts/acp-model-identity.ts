/**
 * ACP 模型身份：外部智能体给出的模型 id 不稳定——同一个别名（如 `opus`）今天指 5.6、明天指 5.5，完整 id 也可能
 * 时有时无。用户选的是「名字」，所以把选中时的显示名和 id 一起存下来，执行与展示都先按名字核对。
 */
export interface AcpModelPin {
  agentId: string;
  /** 选中时的模型 id；与 `BotConfig.acpModel` 不一致即视为失效。 */
  id: string;
  /** 选中时的显示名。 */
  name: string;
}

type ModelChoice = { id: string; name?: string };

const INFERRED_CLAUDE_MODEL_RE = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-(\d{8}))?$/;

/**
 * Derive a display name like `Opus 5.6` from an old canonical id (`claude-<series>-<major>[-<minor>][-<date>]`).
 * Other shapes are never guessed.
 */
export function inferAcpModelName(id: string): string | undefined {
  const match = INFERRED_CLAUDE_MODEL_RE.exec(id.trim());
  if (!match) return undefined;
  const [, series, major, minor] = match;
  const family = series!.charAt(0).toUpperCase() + series!.slice(1);
  return minor ? `${family} ${major}.${minor}` : `${family} ${major}`;
}

/** Id is absent from the list: infer a name and accept only a single same-named list entry. */
function findInferredModel(
  models: readonly ModelChoice[],
  id: string,
): { id: string; name: string } | undefined {
  const inferred = inferAcpModelName(id);
  if (!inferred) return undefined;
  const matches = models.filter((model) => model.name && sameAcpModelName(model.name, inferred));
  return matches.length === 1 ? { id: matches[0]!.id, name: inferred } : undefined;
}

const normalizeName = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase();

export const sameAcpModelName = (a: string, b: string): boolean => normalizeName(a) === normalizeName(b);

/** 绑定仍属于当前 `acpAgentId` + `acpModel` 时返回选中时的名字，否则视为没有。 */
export function pinnedAcpModelName(bot: {
  acpAgentId?: string;
  acpModel?: string;
  acpModelPin?: AcpModelPin;
}): string | undefined {
  const pin = bot.acpModelPin;
  return pin && pin.agentId === bot.acpAgentId && pin.id === bot.acpModel ? pin.name : undefined;
}

/** 按智能体当前的模型列表生成绑定；列表里没有这个 id 时无从得知名字，返回 `undefined`。 */
export function buildAcpModelPin(
  agentId: string | undefined,
  modelId: string | undefined,
  models: readonly ModelChoice[] | undefined,
): AcpModelPin | undefined {
  if (!agentId || !modelId || !models) return undefined;
  const byId = models.find((model) => model.id === modelId);
  const name = byId ? byId.name?.trim() : findInferredModel(models, modelId)?.name;
  return name ? { agentId, id: modelId, name } : undefined;
}

/**
 * 在当前列表里找用户选的那个模型：id 与名字都对 → 同名的另一项 → 只有 id 对（名字已变，`exact: false`）→ 找不到。
 * 不知道名字时只按 id 匹配。
 */
export function matchAcpModel(
  models: readonly ModelChoice[],
  id: string,
  name: string | undefined,
): { id: string; exact: boolean } | undefined {
  const byId = models.find((model) => model.id === id);
  if (!name) {
    if (byId) return { id, exact: true };
    const inferred = findInferredModel(models, id);
    return inferred ? { id: inferred.id, exact: true } : undefined;
  }
  if (byId?.name && sameAcpModelName(byId.name, name)) return { id, exact: true };
  const byName = models.find((model) => model.name && sameAcpModelName(model.name, name));
  if (byName) return { id: byName.id, exact: true };
  return byId && { id, exact: false };
}
