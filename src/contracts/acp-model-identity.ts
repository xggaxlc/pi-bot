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
  const name = modelId ? models?.find((model) => model.id === modelId)?.name?.trim() : undefined;
  return agentId && modelId && name ? { agentId, id: modelId, name } : undefined;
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
  if (!name) return byId && { id, exact: true };
  if (byId?.name && sameAcpModelName(byId.name, name)) return { id, exact: true };
  const byName = models.find((model) => model.name && sameAcpModelName(model.name, name));
  if (byName) return { id: byName.id, exact: true };
  return byId && { id, exact: false };
}
