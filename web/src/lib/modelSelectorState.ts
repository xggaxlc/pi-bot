import { t } from './i18n';
/**
 * 聊天窗口底部「模型 / 思考深度」选择器的显示状态 —— 纯函数，组件只负责渲染和发请求。
 *
 * 为什么单独抽出来：修 bug 前这里读的是 `activeBot.model`（Bot **默认**模型），而这一轮真正跑的是会话自己的
 * `pi.agent.model`（`liveState.model`）。两者不同时，底部写着新模型、实际跑的还是旧的 —— 屏幕上没有任何地方
 * 会说谎，但也没地方说真话。加上「Bot 没配模型时取目录第一项」（`availableModels[0]`）这一条，界面还会凭空
 * 显示一个谁都没在用的模型。规则现在是：**会话实际模型 → Bot 默认 → 全局默认 → 目录第一项（没有别的线索时）**，
 * 并且来源写在返回值里，测试与排查都能一眼对上。
 */
import type { ModelInfo, ModelRef, ThinkingLevel } from '../types';
import { modelKey, modelLabel } from './modelIdentity';
import { clampToModel, middleLevel, thinkingLevelsOf } from './modelThinking';

/** 用户刚点了、服务端还没回执的那次选择（乐观显示用）。 */
export interface ModelPickerPending {
  model: ModelRef;
  thinkingLevel?: ThinkingLevel;
}

/**
 * 「哪个窗口」的稳定键：Bot + 会话。一个选择、一句报错都只属于按下它的那个窗口 ——
 * 在 A 会话点了模型马上切到 B，A 的乐观显示不能跟过去（`ModelSelector` 切窗口时不卸载，状态会留着）。
 */
export function modelSelectorScope(
  botId: string | null | undefined,
  conversationId: string | null | undefined,
): string {
  return `${botId ?? ''}\u0000${conversationId ?? ''}`;
}

/** 带窗口归属的乐观选择 / 报错：渲染时按当前窗口过一道，别把上一个窗口的东西显示出来。 */
export interface ScopedPending extends ModelPickerPending {
  scope: string;
}
export interface ScopedError {
  scope: string;
  message: string;
}

/** 只返回属于 `scope` 的那一次乐观选择（别的窗口留下的一律当没有）。 */
export function pendingForScope(pending: ScopedPending | null, scope: string): ModelPickerPending | null {
  return pending && pending.scope === scope ? pending : null;
}

/** 同上，报错也一样按窗口过滤。 */
export function errorForScope(error: ScopedError | null, scope: string): string | null {
  return error && error.scope === scope ? error.message : null;
}

export interface ModelSelectorSource {
  /** 当前会话实际在跑的模型：`liveState.model`，即 `pi.agent.model`。 */
  runtimeModel?: ModelRef | null;
  /** Bot 的默认模型（`bot.yaml` 的 `model`）。 */
  botModel?: ModelRef | null;
  /** 全局默认 `model.default`，字符串形式 `provider/modelId`。 */
  globalDefault?: string | null;
  /** 当前会话实际用的思考档：`liveState.thinkingLevel`。 */
  runtimeThinkingLevel?: ThinkingLevel | null;
  /** Bot 配置的思考档（`bot.yaml` 的 `thinkingLevel`）。 */
  botThinkingLevel?: ThinkingLevel | null;
  /** 用户刚点的选择：显示它，直到观察到的实际模型追上（或被请求失败清掉）。 */
  pending?: ModelPickerPending | null;
  availableModels: readonly ModelInfo[];
}

/** 展示用的模型身份从哪来。`pending` = 刚点、还没回执；`first` = 只有一个空目录线索时的兜底。 */
export type ModelSelectorSourceKind = 'pending' | 'runtime' | 'bot' | 'global' | 'first' | 'none';

export interface ModelSelectorState {
  /** 展示 / 勾选用的身份（`modelKey`）：`(provider, id)` 对，不是裸 id。空串 = 一个都解析不出来。 */
  currentModelKey: string;
  /** 展示用的模型引用（`provider/modelId`）；一个都解析不出来时是 `undefined`。 */
  currentModelRef: ModelRef | undefined;
  /** 目录里的那一条；不在目录里（换过厂商 / 目录还没刷新）时为 `undefined`，菜单不凭空造选项。 */
  currentModelObj: ModelInfo | undefined;
  /** 触发器上的文字（不在目录里时用 modelId 原文）。 */
  currentModelName: string;
  /** 模型支持档位里的那一个——**实际会跑的档**，不是配置里写的那个。 */
  currentThinking: ThinkingLevel;
  /** 这个模型有没有多档思考：没有就完全不显示档位标签。 */
  currentHasThinking: boolean;
  /** 配置 / 请求里要的档位（没写就是 `undefined`），用于「当前模型不支持 X，实际用 Y」提示。 */
  requestedThinking: ThinkingLevel | undefined;
  thinkingUnsupported: boolean;
  /** 身份来源：`runtime` 才是真话；`bot` / `global` 是「会话还没说自己用哪个」时的推断。 */
  source: ModelSelectorSourceKind;
  /** 观察到的实际模型已经追上 pending（键与档位都一致）：组件据此把 pending 清掉。 */
  pendingSettled: boolean;
}

/**
 * `model.default` 是 `provider/modelId` 字符串：按**第一个** `/` 拆 —— provider 段里没有斜杠，modelId 里可以有
 * （`cpa/grok-4.7` → provider `cpa`，modelId `grok-4.7`）。空串 / 缺斜杠 / 缺一半都算没配。
 */
export function parseGlobalDefault(value: string | null | undefined): ModelRef | undefined {
  const trimmed = (value ?? '').trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
}

/** 一个模型引用的身份键；不成形（缺 provider / modelId）时是空串，调用方按「没配」处理。 */
const refKey = (ref: ModelRef | null | undefined): string =>
  ref && ref.provider && ref.modelId ? modelKey({ provider: ref.provider, id: ref.modelId }) : '';

/**
 * 算出选择器要显示什么。优先级：会话实际模型 → Bot 默认 → 全局默认 → 目录第一项。
 *
 * 目录第一项只在**前三个都没有**时才用（全新实例、会话还没建、全局默认也没配）：那是有意为之的兜底，
 * 不是「Bot 没配模型就假装第一项是它的模型」——后者正是这个 bug 的第二个来源。
 */
export function resolveModelSelectorState(source: ModelSelectorSource): ModelSelectorState {
  const models = source.availableModels;

  let observed: { ref: ModelRef | undefined; kind: ModelSelectorSourceKind } = {
    ref: source.runtimeModel ?? undefined,
    kind: 'runtime',
  };
  if (!refKey(observed.ref)) {
    observed = { ref: source.botModel ?? undefined, kind: 'bot' };
  }
  if (!refKey(observed.ref)) {
    observed = { ref: parseGlobalDefault(source.globalDefault), kind: 'global' };
  }
  if (!refKey(observed.ref)) {
    observed = { ref: models[0] ? { provider: models[0].provider, modelId: models[0].id } : undefined, kind: models[0] ? 'first' : 'none' };
  }

  const pendingKey = refKey(source.pending?.model);
  const shown = pendingKey
    ? { ref: source.pending!.model, kind: 'pending' as ModelSelectorSourceKind }
    : observed;

  const currentModelKey = refKey(shown.ref);
  const currentModelObj = models.find((model) => modelKey(model) === currentModelKey);
  const currentModelName = currentModelObj ? modelLabel(currentModelObj) : (shown.ref?.modelId ?? t('dialogs.modelSelector.defaultModel'));

  const levels = thinkingLevelsOf(currentModelObj);
  const currentHasThinking = levels.length > 1;
  // 会话自己的档优先；没有就是 Bot 的；都没有是模型列表中间档（与后端 `effectiveThinkingLevel` 同一条规则）。
  const requestedThinking = (source.pending?.thinkingLevel ?? source.runtimeThinkingLevel ?? source.botThinkingLevel ?? undefined) as
    | ThinkingLevel
    | undefined;
  const currentThinking = clampToModel(requestedThinking ?? middleLevel(levels), levels);
  const thinkingUnsupported =
    currentHasThinking && requestedThinking !== undefined && !levels.includes(requestedThinking);

  // pending 什么时候算「追上」：观察到的模型键等于它，而且档位也对（没带档位时只看模型）。
  // 拿 `runtimeThinkingLevel` 直接比：服务端写进 `pi.agent` 的就是钳过的值，再钳一次反而遮掉不一致。
  const observedLevels = thinkingLevelsOf(models.find((model) => modelKey(model) === refKey(observed.ref)));
  const pendingSettled = pendingKey
    ? refKey(observed.ref) === pendingKey &&
      (source.pending?.thinkingLevel === undefined ||
        source.runtimeThinkingLevel === clampToModel(source.pending.thinkingLevel, observedLevels))
    : false;

  return {
    currentModelKey,
    currentModelRef: shown.ref,
    currentModelObj,
    currentModelName,
    currentThinking,
    currentHasThinking,
    requestedThinking,
    thinkingUnsupported,
    source: shown.kind,
    pendingSettled,
  };
}

/**
 * 模型的一条下单选好后要发出去的东西：换模型时把档位也一起定下来（按**新**模型支持的档钳一次），
 * 否则新模型不支持旧档时会先显示一个用不到的档位。
 */
export function selectionPatch(
  model: ModelInfo,
  level?: ThinkingLevel,
  fallbackLevel?: ThinkingLevel,
): { model: ModelRef; thinkingLevel: ThinkingLevel } {
  const levels = thinkingLevelsOf(model);
  return {
    model: { provider: model.provider, modelId: model.id },
    thinkingLevel: clampToModel(level ?? fallbackLevel ?? middleLevel(levels), levels),
  };
}
