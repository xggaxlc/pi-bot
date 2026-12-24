import { t } from './i18n';
/**
 * 设置页「备用模型」字段（R-14 段 3 / G-8）：说什么话、怎么校验、提交体里放不放这个键。
 *
 * 为什么单独一个文件：这个字段有三条**必须被钉住**的规矩 —— 留空不许落盘（段 1 的反控在 UI 侧也要兜）、
 * 形状不对不许发请求、保存后要回读确认服务端没把它丢掉。全写在弹窗里就只能靠人眼看：`renderUi`
 * 不跑 effect 也不点按钮，提交路径根本走不到。所以校验与提交在这里，弹窗只负责把输入框的值传进来、
 * 把返回的错误显示出来。
 *
 * 与后端的分工（不改段 1 / 段 2）：
 * - 存不存得住、读不读得回是 `src/domain/store.ts`（`BOT_FIELDS` + `getBot()`）的事，本文件只在保存后**核对**；
 * - 「这个模型在不在目录里」不在这里判：前端没有模型目录，解析不到时段 2 的 `ensureAgentChange` 直接不启用，
 *   不会把不存在的模型写进 `pi.agent`。所以这里只查**形状**，不发任何请求。
 */

/**
 * 例子。必须是真能被 `ModelManager.resolve()` 吃下去的引用（`<provider>/<modelId>`；模型 id 自己还可以带斜杠）。
 */
export const FALLBACK_MODEL_EXAMPLE = 'home/opencode-go/deepseek-v4.1-flash';

/**
 * 输入框下面那三句话。`test/web-render-fallback-field.test.ts` 逐句断言它们出现在 DOM 里：
 * 文案被删掉或改口（比如悄悄去掉「额度用完不会切」）时测试会红，三件事不会随着重构消失。
 */
export const FALLBACK_MODEL_HINTS: readonly string[] = [
  '只在新会话里生效：主模型服务不可用时（比如一直返回 503），新开的会话改用它；已经在聊的对话不会中途换模型。',
  '额度用完、鉴权失败不会切：换一个模型救不了这两种情况，先把主模型的额度或密钥修好。',
  `填 provider/modelId，例如 ${FALLBACK_MODEL_EXAMPLE}。留空 = 不启用备用模型。`,
];

/**
 * 形状校验：`provider/modelId` —— 至少一段斜杠、每段都不为空、整串没有空白。合法或留空返回 `undefined`。
 *
 * 留空是「不启用」，不是错误。含空格必须在**发请求之前**拦下来：模型引用是要被 split 的，
 * 一个空格就能让 `/api/bots/:id` 存进一个永远解析不到的值，用户以为配好了、其实一次都不会切。
 */
export function fallbackModelError(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/\s/.test(trimmed)) return t('dialogs.fallback.errSpaces');
  const parts = trimmed.split('/');
  if (parts.length < 2 || parts.some((part) => part === '')) {
    return t('dialogs.fallback.errFormat', { example: FALLBACK_MODEL_EXAMPLE });
  }
  return undefined;
}

/**
 * 这次保存往 `bot.yaml` 里写的那个键。
 *
 * - 有值：`{ fallbackModel: 'provider/modelId' }`（前后空白去掉，与 `saveBot()` 的收口一致）。
 * - 留空且打开弹窗时也没有：`{}` —— **一个字都不写**。段 1 的反控（没配就不许凭空写出这个键）在 UI 侧
 *   就靠这一行：写成 `fallbackModel: ''` 会让 `bot.yaml` 多一行空键，读回来还得再洗一次。
 * - 留空但之前配过：`{ fallbackModel: null }`。PATCH 把 `null` 摊进 `saveBot()` 时被归一成 `undefined`，
 *   这个键从 yaml 里消失。不传这个键用户就**没法关掉**备用模型（PATCH 保留旧值），只能手改 yaml。
 */
export function fallbackModelPatch(draft: string, loaded?: string | null): { fallbackModel?: string | null } {
  const trimmed = draft.trim();
  if (trimmed) return { fallbackModel: trimmed };
  return loaded?.trim() ? { fallbackModel: null } : {};
}

export interface BotSaveInput {
  /** 弹窗里其它字段的 PATCH 体（名称 / 头像 / SOUL / 记忆 / 审批）。 */
  bot: Record<string, unknown>;
  /**
   * `PUT /api/bots/:id/settings` 的体（并发上限、展示偏好）。
   * 传 `null` 表示本次不写设置：设置没读到 / 没有要改的项时跳过该请求（空对象会被后端当成清空全部覆盖，#1002）。
   */
  settings: Record<string, unknown> | null;
  /** 「备用模型」输入框里的原文。 */
  fallbackDraft: string;
  /** 打开弹窗时读到的值：区分「从来没配」与「要清掉」。 */
  loadedFallback?: string | null;
}

/** 三个调用由调用方注入（生产里就是 `api()`），测试里换成记账桩 —— 所以「发了几个请求」是可数的。 */
export interface BotSaveDeps {
  patchBot: (body: Record<string, unknown>) => Promise<unknown>;
  saveSettings: (body: Record<string, unknown>) => Promise<unknown>;
  /** 保存后的回读：`GET /api/bots/:id`。 */
  readBot: () => Promise<{ fallbackModel?: unknown }>;
}

export type BotSaveResult =
  | { ok: true; fallbackModel: string | undefined }
  | { ok: false; reason: 'fallback' | 'save' | 'readback'; error: string };

/**
 * 保存弹窗：先校验（不合法**一个请求都不发**），再 PATCH + 存设置（`settings` 为 `null` 时跳过设置 PUT），
 * 最后 GET 回读确认字段还在。
 *
 * 回读这条是给段 1 那个坑（`BOT_FIELDS` 漏加、`getBot()` 漏解析 → 存得进、读不回）在 UI 侧兜底：
 * 服务端把它丢掉时用户当场看到一句人话，而不是关掉弹窗、下次再打开发现「我配的备用模型没了」。
 * 回读值与这次要写的值逐字比较；清空时两边都必须是「没有」，否则也算没存住。
 */
export async function saveBotFromEditor(deps: BotSaveDeps, input: BotSaveInput): Promise<BotSaveResult> {
  const invalid = fallbackModelError(input.fallbackDraft);
  if (invalid) return { ok: false, reason: 'fallback', error: invalid };

  const fallback = fallbackModelPatch(input.fallbackDraft, input.loadedFallback);
  const intended = typeof fallback.fallbackModel === 'string' ? fallback.fallbackModel : undefined;

  const writes: Array<Promise<unknown>> = [deps.patchBot({ ...input.bot, ...fallback })];
  if (input.settings !== null && Object.keys(input.settings).length > 0) {
    writes.push(deps.saveSettings(input.settings));
  }

  try {
    await Promise.all(writes);
  } catch (error) {
    return { ok: false, reason: 'save', error: error instanceof Error ? error.message : t('dialogs.fallback.errSave') };
  }

  let stored: string | undefined;
  try {
    const readBack = await deps.readBot();
    const value = readBack?.fallbackModel;
    stored = typeof value === 'string' && value.trim() ? value.trim() : undefined;
  } catch (error) {
    return {
      ok: false,
      reason: 'readback',
      error: t('lib.fallback.readbackFailed', { error: error instanceof Error ? error.message : String(error) }),
    };
  }

  if (stored !== intended) {
    return {
      ok: false,
      reason: 'readback',
      error: t('dialogs.fallback.errMismatch'),
    };
  }
  return { ok: true, fallbackModel: stored };
}

export function getFallbackModelHints(): readonly string[] {
  return [
    t('dialogs.fallback.hint1'),
    t('dialogs.fallback.hint2'),
    t('dialogs.fallback.hint3', { example: FALLBACK_MODEL_EXAMPLE }),
  ];
}
