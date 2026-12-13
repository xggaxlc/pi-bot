/**
 * #871 回归：通用设置「点击即保存」的排队与回滚时序。
 *
 * 两条时序 bug：
 * 1. 连续改同一字段（`false → true → false`）：第二次点击若拿**已确认保存值**判重，会与尚未返回的
 *    第一次请求比较而误判「没变」，最后一次选择丢失。修复后判重基于**最新意向值**。
 * 2. 排队请求失败（`A → B(成功) → C(失败)`）：若回滚用**入队时捕获的旧值**，会退回 A；修复后读
 *    **失败时刻的最新已确认值**，回滚到 B。
 *
 * 测试边界：现有前端测试基座（`renderToStaticMarkup`）不跑 effect、不处理点击，无法直接驱动 React hook。
 * 因此把判定逻辑抽到 `settingsSaveQueue.ts` 纯函数里，这里用**真实纯函数**驱动一个与 hook 同构的
 * 串行队列模拟（含乐观 payload/drafts 与判脏），并按源码接线断言 hook 确实接的是这套函数。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';

type Stored = number | boolean | string;

const queue = await importWeb<{
  decideSettingSave: (
    confirmed: Stored | undefined,
    intent: Stored | undefined,
    next: Stored,
  ) => { enqueue: boolean; intent: Stored | undefined };
  planSettingFailure: (
    confirmed: Stored | undefined,
    intent: Stored | undefined,
    stored: Stored,
    fallback: Stored,
  ) => { rollback: boolean; target: Stored; intent: Stored | undefined };
  settingValuesEqual: (a: Stored | undefined, b: Stored | undefined) => boolean;
}>('features/settings/modal/settingsSaveQueue');

const { computeSettingsDirty } = await importWeb<{
  computeSettingsDirty: (input: any) => { dirty: boolean; dirtyCount: number; dirtyTabs: Set<string> };
}>('features/settings/modal/settingsDirty');

interface HarnessSpec {
  key: string;
  type: 'boolean' | 'string' | 'int';
  default: Stored;
}

/**
 * 与 `useSettingsForm.saveSetting` 同构的最小模拟：串行队列 + 乐观 payload/drafts + 判脏复用真实
 * `computeSettingsDirty`。所有判定都调用生产纯函数，只有 React state / api 被替换成可控的同步容器。
 */
function createHarness(spec: HarnessSpec, initial: Stored) {
  const saved: Record<string, Stored> = { [spec.key]: initial };
  const intent: Record<string, Stored | undefined> = {};
  const payloadValues: Record<string, Stored> = { [spec.key]: initial };
  const drafts: Record<string, string | boolean> = { [spec.key]: displayValue(initial) };
  const server: Record<string, Stored> = { [spec.key]: initial };
  const enqueued: Array<{ key: string; stored: Stored }> = [];
  const pending: Array<{ key: string; stored: Stored; next: string | boolean }> = [];
  const errors: string[] = [];

  function toStored(next: string | boolean): Stored {
    return spec.type === 'boolean' ? next === true : String(next);
  }

  function displayValue(value: Stored): string | boolean {
    return spec.type === 'boolean' ? value === true : String(value);
  }

  return {
    saved,
    intent,
    payloadValues,
    drafts,
    server,
    enqueued,
    pending,
    errors,
    /** 模拟一次控件点击（入队 / 判重 / 乐观更新）。 */
    click(next: string | boolean) {
      const stored = toStored(next);
      const decision = queue.decideSettingSave(saved[spec.key], intent[spec.key], stored);
      errors.length = 0; // setSettingSaveError('') 先清空
      if (!decision.enqueue) {
        drafts[spec.key] = next;
        return;
      }
      intent[spec.key] = decision.intent;
      drafts[spec.key] = next;
      payloadValues[spec.key] = stored;
      enqueued.push({ key: spec.key, stored });
      pending.push({ key: spec.key, stored, next });
    },
    /** 让串行链上的下一个请求完成（成功或失败）。 */
    flush(ok: boolean, message = 'HTTP 500') {
      const req = pending.shift();
      if (!req) throw new Error('没有待执行的请求');
      if (ok) {
        server[req.key] = req.stored;
        saved[req.key] = req.stored;
        return;
      }
      const plan = queue.planSettingFailure(saved[req.key], intent[req.key], req.stored, spec.default);
      if (plan.rollback) {
        intent[req.key] = plan.intent;
        if (drafts[req.key] === req.next) drafts[req.key] = displayValue(plan.target);
        if (queue.settingValuesEqual(payloadValues[req.key], req.stored)) payloadValues[req.key] = plan.target;
      }
      errors.push(message);
    },
    /** 用真实判脏函数计算「未保存条」是否出现。 */
    dirty(): boolean {
      return computeSettingsDirty({
        payload: {
          schema: [{ key: spec.key, group: 'general', label: 'x', type: spec.type, default: spec.default, overridable: false }],
          values: { ...payloadValues },
          sources: {},
          modelCompaction: {},
        },
        drafts: { ...drafts },
        overrideModels: [],
        overrideDrafts: {},
        pluginsPayload: null,
        codemodeScope: 'off',
      }).dirty;
    },
  };
}

test('时序 1：false → true → false，两次点击都入队、串行落盘，最终服务端/界面 false 且不脏', () => {
  const h = createHarness({ key: 'notifications.enabled', type: 'boolean', default: false }, false);

  // 第一次点 true：请求发出但未返回。
  h.click(true);
  assert.equal(h.server['notifications.enabled'], false, '第一次请求尚未落盘');
  assert.equal(h.drafts['notifications.enabled'], true, '界面乐观显示 true');

  // 第一次仍未返回就点回 false：必须入队（旧的「已确认值判重」会漏发）。
  h.click(false);
  assert.equal(h.enqueued.length, 2, '两次点击都必须入队，不能因 saved 仍是 false 而漏发最后一次选择');
  assert.deepEqual(
    h.enqueued.map((item) => item.stored),
    [true, false],
    '串行发出 true、false 两个请求',
  );

  // 串行执行：true 成功，随后 false 成功。
  h.flush(true);
  h.flush(true);
  assert.equal(h.server['notifications.enabled'], false, '服务端最终停在 false');
  assert.equal(h.saved['notifications.enabled'], false, '最新已确认值是 false');
  assert.equal(h.drafts['notifications.enabled'], false, '界面是 false');
  assert.equal(h.payloadValues['notifications.enabled'], false, 'payload.values 是 false');
  assert.equal(h.dirty(), false, '没有未保存条');
  assert.equal(h.errors.length, 0, '没有错误');
});

test('时序 2：A → B(成功) → C(失败)，回滚到失败时刻的最新确认值 B，而非入队时捕获的 A', () => {
  const h = createHarness({ key: 'model.default', type: 'string', default: 'A' }, 'A');

  // 选 B，再在 B 未返回前选 C：两次都在 A 的基础上入队（旧的闭包回滚基准会停在 A）。
  h.click('B');
  h.click('C');
  assert.deepEqual(
    h.enqueued.map((item) => item.stored),
    ['B', 'C'],
    'B、C 都入队',
  );

  // B 成功：服务端变 B。
  h.flush(true);
  assert.equal(h.server['model.default'], 'B', 'B 已落盘');

  // C 失败：必须回滚到 B，而不是 A。
  h.flush(false, '保存失败：模型不可用');
  assert.equal(h.server['model.default'], 'B', '服务端保持最近一次成功的 B');
  assert.equal(h.drafts['model.default'], 'B', '界面回滚到 B（不是 A）');
  assert.equal(h.payloadValues['model.default'], 'B', 'payload.values 回滚到 B');
  assert.equal(h.saved['model.default'], 'B', '最新已确认值是 B');
  assert.equal(h.dirty(), false, '回滚到 B 后不脏，不出现未保存条');
  assert.deepEqual(h.errors, ['保存失败：模型不可用'], '错误提示保留在通用页内');
});

test('失败时若用户已继续改成更新的值，不回滚更新的界面值', () => {
  const h = createHarness({ key: 'model.default', type: 'string', default: 'A' }, 'A');
  h.click('B');
  h.click('C');
  h.click('D');

  // B 失败，但 C、D 已排在其后：B 不是最新意向，不能把界面拉回 A/B。
  h.flush(false);
  assert.equal(h.drafts['model.default'], 'D', '不覆盖用户更新的 D');
  assert.equal(h.payloadValues['model.default'], 'D', 'payload 仍是用户最新选择 D');

  // 后续 C、D 依次成功。
  h.flush(true);
  h.flush(true);
  assert.equal(h.server['model.default'], 'D', '服务端最终 D');
  assert.equal(h.dirty(), false, '最终不脏');
});

test('判重纯函数：基准是最新意向而非已确认值', () => {
  // 加载后还没点过：意向为空，退到 confirmed=false，点 true 入队。
  assert.deepEqual(queue.decideSettingSave(false, undefined, true), { enqueue: true, intent: true });
  // 已确认仍是 false（第一次请求未返回），但意向已是 true：点回 false 必须入队。
  assert.deepEqual(queue.decideSettingSave(false, true, false), { enqueue: true, intent: false });
  // 与最新意向相同：不再发请求，只对齐显示值。
  assert.deepEqual(queue.decideSettingSave(false, false, false), { enqueue: false, intent: false });
});

test('回滚纯函数：目标读失败时刻的已确认值，且只回滚最新意向', () => {
  // A→B 成功后 C 失败：confirmed=B、intent=C、stored=C → 回滚到 B。
  assert.deepEqual(queue.planSettingFailure('B', 'C', 'C', 'A'), { rollback: true, target: 'B', intent: 'B' });
  // 失败时用户已改成 D：intent=D、stored=C → 不回滚，保持 D。
  assert.deepEqual(queue.planSettingFailure('B', 'D', 'C', 'A'), { rollback: false, target: 'B', intent: 'D' });
  // 没有确认值：退到默认值。
  assert.deepEqual(queue.planSettingFailure(undefined, false, false, false), {
    rollback: true,
    target: false,
    intent: false,
  });
  // 相等性口径：布尔/字符串规范化。
  assert.equal(queue.settingValuesEqual(false, false), true);
  assert.equal(queue.settingValuesEqual('A', 'A'), true);
  assert.equal(queue.settingValuesEqual(undefined, ''), true);
});

test('接线：saveSetting 用 intent ref 判重、catch 读最新 confirmed 回滚，仍保留串行链与单键 PUT', () => {
  const src = readWebSource('features/settings/modal/useSettingsForm.ts');
  assert.match(src, /const intentValuesRef = useRef/, '要有独立的意向 ref');
  assert.match(
    src,
    /decideSettingSave\(confirmed, intentValuesRef\.current\[key\], stored\)/,
    '入队判重要基于最新意向值',
  );
  assert.match(
    src,
    /planSettingFailure\(savedValuesRef\.current\[key\], intentValuesRef\.current\[key\], stored, fallback\)/,
    '失败回滚要读失败时刻的最新确认值',
  );
  assert.doesNotMatch(src, /prevSaved/, '不再使用入队时捕获的旧快照做回滚基准');
  // 保持：单键 PUT、串行链、乐观更新。
  assert.match(src, /body: \{ values: \{ \[key\]: stored \} \}/, '只 PUT 这一个 key');
  assert.match(src, /saveChainRef\.current = saveChainRef\.current\.then\(run, run\)/, '请求仍串行');
  assert.match(src, /values: \{ \.\.\.prev\.values, \[key\]: stored \}/, '控件仍乐观更新');
});
