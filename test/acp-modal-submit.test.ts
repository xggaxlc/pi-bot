/**
 * ACP 弹窗「保存」到底往服务端提交了什么。
 *
 * 为什么补这一组：`test/web-render-acp-tab.test.ts` 里 EditAcpModal 的断言全是
 * `renderToStaticMarkup` + 字符串 `includes` —— 它点不到表单，也看不见提交报文体。实测两个变异照样全绿：
 *   ① `useState(String(agent?.timeoutSec ?? 600))` 的 600 改成 601；
 *   ② 提交报文体里整行删掉 `defaultThinkingLevel`。
 *
 * 两点关于「默认值 600」的说明（这段是要给下一个改它的人看的）：
 *  - 组件里有**两处** 600：第 69 行 `useState` 的初值，和第 117 行 `useEffect` 里的赋值。真挂载时 effect
 *    紧接着就把初值覆盖掉，所以只改初值 = **等价变异**（挂载后的表单与提交报文完全不变，只有首帧闪一下）。
 *    因此那处默认值由下面的「首帧」用例（不跑 effect 的 SSR）钉住，而「挂载后 / 提交时」的默认值由
 *    第 117 行那份守卫 —— 两条都改才会一起红。
 *  - 这不是为了迁就某个变异：首帧确实是用户看得见的一帧，SSR 也是它。
 *
 * 这里换成 `react-test-renderer` 真挂载（`test/helpers/web-render.ts` 的最小 DOM 桩）+ 截 `fetch`：
 * 抓的是 `lib/api` → `upsertAcpAgent` → `api()` 真实 `JSON.stringify` 出来的那一条 PUT 报文，不是读源码，
 * 也不是对着 HTML 字符串猜。交互全部走组件自己渲染出来的节点（`props.onChange` / `props.onClick` /
 * `form.props.onSubmit`），并有断言保证弹窗里只有一个 `type="submit"`、只有一个 `form` ——
 * 「点保存」与「按回车」在浏览器里走的就是这同一个 `onSubmit`。
 */
import assert from 'node:assert/strict';
import module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { h, importWeb, renderUi } from './helpers/web.js';
import { installMinimalDom, renderer } from './helpers/web-render.js';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * 把 `@radix-ui/react-dialog` 换成直通替身（`test/helpers/renderer-dialog-stub.mjs`）。
 *
 * `react-test-renderer` 会真跑 effect，真 Radix 的 Content 一挂载就摸 `window.getComputedStyle` /
 * `document.body.getAttribute` / `createTextNode`，本仓库没有 jsdom，弹窗一条也画不出来。替身保留结构与
 * `asChild`，只吃掉聚焦/滚动这些挂载副作用 —— 这里要证明的是「提交了什么」，不是键盘可访问性。
 *
 * `module.registerHooks` 是**进程内**的（`node:test` 每个文件一个子进程），且模块缓存也是进程级的，
 * 所以必须在 import 弹窗模块**之前**注册。
 */
const dialogStubUrl = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'renderer-dialog-stub.mjs'),
).href;
assert.ok(dialogStubUrl.includes('renderer-dialog-stub.mjs'), '对话框替身路径拼错了');
assert.equal(typeof module.registerHooks, 'function', '需要 Node 的 module.registerHooks（Node 24 才有）');
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@radix-ui/react-dialog') return { url: dialogStubUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { EditAcpModal } = await importWeb<{ EditAcpModal: any }>('features/settings/EditAcpModal');
const { ACP_PRESETS } = await importWeb<{ ACP_PRESETS: ReadonlyArray<{ id: string }> }>(
  'features/settings/acp/presets',
);

// ------------------------------------------------------------------ 桩

interface RecordedCall {
  url: string;
  method: string;
  body: any;
}

let calls: RecordedCall[] = [];

/** 截 `fetch`：`api()` 把 body 交给 `JSON.stringify`，这里解析回来 —— 与服务端收到的完全一致。 */
function installFetchRecorder(): () => void {
  const original = (globalThis as unknown as Record<string, unknown>).fetch;
  calls = [];
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: unknown, init?: any) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
    });
    const payload = { ok: true, agent: { id: 'stub' } };
    const text = JSON.stringify(payload);
    return { ok: true, status: 200, json: async () => payload, text: async () => text };
  };
  return () => {
    (globalThis as unknown as Record<string, unknown>).fetch = original;
  };
}

// ------------------------------------------------------------------ 交互小工具

/** 把一棵（react-test-renderer 的）子树里的文本拼出来：按钮标签、提示文案都靠它定位。 */
function textOf(node: any): string {
  const walk = (child: any): string => {
    if (child === null || child === undefined || child === false || child === true) return '';
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    if (Array.isArray(child)) return child.map(walk).join('');
    if (typeof child === 'object' && child.props) return walk(child.props.children);
    return '';
  };
  return walk(node?.props?.children).replace(/\s+/g, ' ').trim();
}

/**
 * 真挂载弹窗（跑 effect）+ 卸载。
 *
 * 挂载放在 `act` 里：这样 `usePresence` / 表单预填那条 `useEffect` 在断言之前一定已经落地，
 * 不会出现「读到的还是首帧状态」的偶发绿。
 */
async function mountModal(
  props: Record<string, unknown>,
  run: (ctx: { root: any }) => Promise<void>,
): Promise<void> {
  const restoreDom = installMinimalDom();
  let tree: any;
  try {
    await renderer.act(async () => {
      tree = renderer.create(
        h(EditAcpModal, {
          open: true,
          onOpenChange: () => {},
          onSaved: () => {},
          ...props,
        }),
      );
    });
    await run({ root: tree.root });
  } finally {
    if (tree) {
      try {
        await renderer.act(async () => {
          tree.unmount();
        });
      } catch {
        // 断言失败时树可能已经半卸，卸载报错不该盖住真正的失败信息。
      }
    }
    restoreDom();
  }
}

/** 受控字段（input / select / textarea）按 id 找，走组件自己的 `onChange`。 */
async function setValue(root: any, id: string, value: string): Promise<void> {
  const node = root.findByProps({ id });
  assert.equal(typeof node.props.onChange, 'function', `#${id} 应当是可输入的受控字段`);
  await renderer.act(async () => {
    node.props.onChange({ target: { value } });
  });
}

function valueOf(root: any, id: string): unknown {
  return root.findByProps({ id }).props.value;
}

/** 按可见文字点按钮（`type="button"` 的那些：预设、新增变量、环境变量标签）。 */
async function click(root: any, label: string, index = 0): Promise<void> {
  const buttons = root.findAll((node: any) => node.type === 'button' && textOf(node).includes(label));
  assert.ok(
    buttons.length > index,
    `找不到第 ${index + 1} 个「${label}」按钮（匹配到 ${buttons.length} 个）`,
  );
  await renderer.act(async () => {
    buttons[index].props.onClick({ preventDefault() {}, stopPropagation() {} });
  });
}

/** 按 `aria-label` 点图标按钮（环境变量行的「删除行」）。 */
async function clickAria(root: any, ariaLabel: string, index = 0): Promise<void> {
  const buttons = root.findAll(
    (node: any) => node.type === 'button' && node.props['aria-label'] === ariaLabel,
  );
  assert.ok(
    buttons.length > index,
    `找不到第 ${index + 1} 个 aria-label=${ariaLabel} 的按钮（匹配到 ${buttons.length} 个）`,
  );
  await renderer.act(async () => {
    buttons[index].props.onClick({ preventDefault() {}, stopPropagation() {} });
  });
}

function envKeyInputs(root: any): any[] {
  return root.findAll((node: any) => node.props?.placeholder === '变量名（如 API_KEY）');
}

/** 填某个环境变量行的变量名（行按渲染顺序定位）。 */
async function setEnvRowKey(root: any, rowIndex: number, key: string): Promise<void> {
  const inputs = envKeyInputs(root);
  assert.ok(inputs.length > rowIndex, `第 ${rowIndex + 1} 行环境变量不存在（共 ${inputs.length} 行）`);
  await renderer.act(async () => {
    inputs[rowIndex].props.onChange({ target: { value: key } });
  });
}

/** 填某个环境变量行的值：真实输入框在 `SecretInput` 里，`aria-label` 跟着变量名走。 */
async function setEnvRowValue(root: any, key: string, value: string): Promise<void> {
  const input = root.findByProps({ 'aria-label': `环境变量值 ${key}` });
  await renderer.act(async () => {
    input.props.onChange({ target: { value } });
  });
}

/** 「点保存」：提交按钮是 `type="submit"`，浏览器里它和回车走的是同一个 `onSubmit`。 */
async function submitForm(root: any): Promise<void> {
  const submits = root.findAll((node: any) => node.type === 'button' && node.props.type === 'submit');
  assert.equal(submits.length, 1, '弹窗里应当正好有一个 type="submit" 的保存按钮');
  const forms = root.findAll((node: any) => node.type === 'form');
  assert.equal(forms.length, 1, '弹窗里应当正好有一个 form（保存走 onSubmit）');
  await renderer.act(async () => {
    await forms[0].props.onSubmit({ preventDefault() {} });
  });
}

/** 校验失败时的 `role="alert"` 文案；没有错误时返回空串。 */
function alertText(root: any): string {
  const nodes = root.findAll((node: any) => node.type === 'div' && node.props?.role === 'alert');
  return nodes.length === 0 ? '' : textOf(nodes[0]);
}

const EDIT_AGENT = {
  id: 'antigravity',
  name: 'Google Antigravity',
  description: '端到端代码重构与分析',
  command: 'agy',
  args: ['acp', '--yolo'],
  cwd: '/work/repo',
  permissionMode: 'read_only' as const,
  defaultModel: 'gemini-4-hydrogen',
  defaultThinkingLevel: 'high',
  timeoutSec: 900,
  envKeys: ['GEMINI_API_KEY', 'OLD_KEY'],
  enabled: true,
  connected: true,
  authenticated: true as const,
  needsAuth: false,
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
  authMethods: [],
  supportsLogout: true,
  supportsLoadSession: true,
  models: [
    { id: 'gemini-4-hydrogen', name: 'Hydrogen' },
    { id: 'gemini-4-neon', name: 'Neon' },
  ],
  thinkingLevels: [
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
  ],
};

/** 把所有预设都标成「已添加」→ 新建弹窗落到「自定义」模式（只有默认值，没有预设注入）。 */
const ALL_PRESETS_CONFIGURED = new Set(ACP_PRESETS.map((preset) => preset.id));

// ------------------------------------------------------------------ 1. 预填

test('编辑现有 agent：表单按该 agent 的值预填（timeoutSec 是 900，不是默认 600）', async () => {
  await mountModal({ agent: EDIT_AGENT }, async ({ root }) => {
    assert.equal(valueOf(root, 'acp-name'), 'Google Antigravity');
    assert.equal(valueOf(root, 'acp-desc'), '端到端代码重构与分析');
    assert.equal(valueOf(root, 'acp-cmd'), 'agy');
    assert.equal(valueOf(root, 'acp-args'), 'acp --yolo', 'args 数组要拼回空格分隔的一行');
    assert.equal(valueOf(root, 'acp-cwd'), '/work/repo');
    assert.equal(valueOf(root, 'acp-model'), 'gemini-4-hydrogen');
    assert.equal(valueOf(root, 'acp-thinking'), 'high');
    assert.equal(valueOf(root, 'acp-perm'), 'read_only');
    assert.equal(valueOf(root, 'acp-timeout'), '900', 'timeoutSec 必须预填该 agent 的 900');
  });
});

/**
 * 首帧（不跑 effect 的 SSR）画出来的超时默认值。
 *
 * 存在的唯一理由：`useState` 的初值只在首帧可见，挂载后立刻被 `useEffect` 覆盖。想钉住那处默认值，
 * 只能看首帧 —— 这也是服务端渲染与首屏水合前用户真正看到的那一帧。
 */
function firstFrameTimeout(html: string): string {
  const match = /id="acp-timeout"[^>]*value="([^"]*)"/.exec(html);
  assert.ok(match, '首帧必须画出超时输入框（#acp-timeout）');
  return match[1];
}

test('首帧默认值：新建与「老 agent 没有 timeoutSec」的首帧都画 600', async () => {
  const createHtml = await renderUi(
    h(EditAcpModal, {
      open: true,
      onOpenChange: () => {},
      onSaved: () => {},
      configuredIds: ALL_PRESETS_CONFIGURED,
    }),
  );
  assert.equal(firstFrameTimeout(createHtml), '600', '新建弹窗首帧的超时默认值是 600');

  const legacyHtml = await renderUi(
    h(EditAcpModal, {
      open: true,
      onOpenChange: () => {},
      onSaved: () => {},
      agent: { ...EDIT_AGENT, timeoutSec: undefined },
    }),
  );
  assert.equal(firstFrameTimeout(legacyHtml), '600', '老 agent 没有 timeoutSec 时首帧也画 600');
});

test('老 agent 没有 timeoutSec：预填回默认 600，提交也用 600', async () => {
  const restoreFetch = installFetchRecorder();
  try {
    const legacy = { ...EDIT_AGENT, timeoutSec: undefined };
    await mountModal({ agent: legacy }, async ({ root }) => {
      assert.equal(valueOf(root, 'acp-timeout'), '600', '缺少 timeoutSec 时应回落到默认 600');
      await submitForm(root);
      assert.equal(calls.length, 1, '保存应当发出一条 PUT');
      assert.equal(calls[0].body.timeoutSec, 600, '提交的 timeoutSec 也要是默认的 600');
    });
  } finally {
    restoreFetch();
  }
});

test('新建 agent（自定义模式）用默认值：timeoutSec 600、permissionMode follow_policy、ID 与命令留空', async () => {
  await mountModal({ configuredIds: ALL_PRESETS_CONFIGURED }, async ({ root }) => {
    assert.equal(valueOf(root, 'acp-id'), '', 'ID 不该被任何预设偷偷填上');
    assert.equal(valueOf(root, 'acp-cmd'), '');
    assert.equal(valueOf(root, 'acp-timeout'), '600');
    assert.equal(valueOf(root, 'acp-perm'), 'follow_policy');
    assert.equal(valueOf(root, 'acp-model'), '');
    assert.equal(valueOf(root, 'acp-thinking'), '');
  });
});

test('新建 agent（选预设）用预设值：命令与参数已填好，超时仍是默认 600', async () => {
  await mountModal({ initialPreset: ACP_PRESETS[0], configuredIds: new Set<string>() }, async ({ root }) => {
    assert.equal(valueOf(root, 'acp-id'), 'antigravity');
    assert.equal(valueOf(root, 'acp-cmd'), 'agy');
    assert.equal(valueOf(root, 'acp-args'), 'acp');
    assert.equal(valueOf(root, 'acp-perm'), 'follow_policy');
    assert.equal(valueOf(root, 'acp-timeout'), '600');
  });
});

// ------------------------------------------------------------------ 2. 提交报文体

test('点保存：PUT /api/acp/<id> 的报文体逐个字段都对（少一个字段就必须红）', async () => {
  const restoreFetch = installFetchRecorder();
  try {
    await mountModal({ agent: EDIT_AGENT }, async ({ root }) => {
      // 用户真的把每个字段都改一遍（顺带验证 trim / 空格切分 / 数值转换）
      await setValue(root, 'acp-name', '  Renamed Agent  ');
      await setValue(root, 'acp-cmd', ' agy2 ');
      await setValue(root, 'acp-args', 'acp  --flag extra ');
      await setValue(root, 'acp-cwd', ' /work/ws ');
      await setValue(root, 'acp-model', 'gemini-4-neon');
      await setValue(root, 'acp-thinking', 'medium');
      await setValue(root, 'acp-perm', 'read_only');
      await setValue(root, 'acp-timeout', '1200');
      // 新增一个环境变量
      await click(root, '新增变量');
      await setEnvRowKey(root, 0, 'NEW_TOKEN');
      await setEnvRowValue(root, 'NEW_TOKEN', 'secret-value');
      // 标记一个既有变量删除
      await click(root, 'OLD_KEY');
      await submitForm(root);

      assert.equal(calls.length, 1, `保存应当只发一条请求（实际 ${calls.length} 条）`);
      assert.equal(calls[0].method, 'PUT');
      assert.equal(calls[0].url, '/api/acp/antigravity');

      const expected = {
        name: 'Renamed Agent',
        description: '端到端代码重构与分析',
        command: 'agy2',
        args: ['acp', '--flag', 'extra'],
        cwd: '/work/ws',
        defaultModel: 'gemini-4-neon',
        defaultThinkingLevel: 'medium',
        permissionMode: 'read_only',
        timeoutSec: 1200,
        env: { NEW_TOKEN: 'secret-value' },
        unsetEnvKeys: ['OLD_KEY'],
      };
      assert.deepEqual(
        Object.keys(calls[0].body).sort(),
        Object.keys(expected).sort(),
        '提交报文体的字段集不对（少一个 / 多一个都算）',
      );
      assert.deepEqual(calls[0].body, expected, '提交报文体的字段值不对');
    });
  } finally {
    restoreFetch();
  }
});

test('新建 agent 保存：只有默认值时也不许漏字段（defaultThinkingLevel 用空串提交）', async () => {
  const restoreFetch = installFetchRecorder();
  try {
    await mountModal({ configuredIds: ALL_PRESETS_CONFIGURED }, async ({ root }) => {
      await setValue(root, 'acp-id', 'my-agent');
      await setValue(root, 'acp-cmd', 'mycli');
      await setValue(root, 'acp-args', 'acp -v');
      await submitForm(root);

      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'PUT');
      assert.equal(calls[0].url, '/api/acp/my-agent');
      // name / description 留空 → 后端按「不改」处理，字段整个不出现；其余字段一个都不能少。
      assert.deepEqual(calls[0].body, {
        command: 'mycli',
        args: ['acp', '-v'],
        cwd: '',
        defaultModel: '',
        defaultThinkingLevel: '',
        permissionMode: 'follow_policy',
        timeoutSec: 600,
      });
    });
  } finally {
    restoreFetch();
  }
});

// ------------------------------------------------------------------ 3. 环境变量增删

test('环境变量：新增的进 env（空名跳过、删掉的行不进），标记删除的进 unsetEnvKeys，取消标记就撤掉', async () => {
  const restoreFetch = installFetchRecorder();
  try {
    await mountModal({ agent: EDIT_AGENT }, async ({ root }) => {
      // 两行新增：第二行随后整行删掉 → 不能进 env
      await click(root, '新增变量');
      await setEnvRowKey(root, 0, 'API_KEY');
      await setEnvRowValue(root, 'API_KEY', 'v1');
      await click(root, '新增变量');
      await setEnvRowKey(root, 1, 'TEMP_KEY');
      await setEnvRowValue(root, 'TEMP_KEY', 'v2');
      // 删掉第二行（行尾的「删除行」按钮）
      await clickAria(root, '删除行', 1);
      assert.equal(envKeyInputs(root).length, 1, '删行后应当只剩一行');

      // 两个既有变量都标记删除，再把 OLD_KEY 取消标记
      await click(root, 'GEMINI_API_KEY');
      await click(root, 'OLD_KEY');
      await click(root, 'OLD_KEY');

      await submitForm(root);
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body.env, { API_KEY: 'v1' }, '只提交真正填了名的行');
      assert.deepEqual(calls[0].body.unsetEnvKeys, ['GEMINI_API_KEY'], '取消标记的变量不该还在里面');
    });
  } finally {
    restoreFetch();
  }
});

test('没有新增也没有删除时，报文体里根本不出现 env / unsetEnvKeys 两个键', async () => {
  const restoreFetch = installFetchRecorder();
  try {
    await mountModal({ agent: EDIT_AGENT }, async ({ root }) => {
      await submitForm(root);
      assert.equal(calls.length, 1);
      assert.deepEqual(
        Object.keys(calls[0].body).sort(),
        [
          'args',
          'command',
          'cwd',
          'defaultModel',
          'defaultThinkingLevel',
          'description',
          'name',
          'permissionMode',
          'timeoutSec',
        ],
        '空 env / 空 unsetEnvKeys 不该作为空对象发出去',
      );
    });
  } finally {
    restoreFetch();
  }
});

// ------------------------------------------------------------------ 4. 校验

test('非法 ID 不提交：带空格、超过 64 位、为空都只报错', async () => {
  const restoreFetch = installFetchRecorder();
  try {
    await mountModal({ configuredIds: ALL_PRESETS_CONFIGURED }, async ({ root }) => {
      await setValue(root, 'acp-cmd', 'mycli');

      await setValue(root, 'acp-id', 'bad id');
      await submitForm(root);
      assert.equal(calls.length, 0, '非法 ID 不该发出请求');
      assert.match(alertText(root), /只能包含英文字母、数字、点、下划线与连字符/);

      await setValue(root, 'acp-id', `a${'-'.repeat(64)}`);
      await submitForm(root);
      assert.equal(calls.length, 0, '65 位 ID 超长，不该发出请求');
      assert.match(alertText(root), /最多 64 位/);

      await setValue(root, 'acp-id', '   ');
      await submitForm(root);
      assert.equal(calls.length, 0, '空 ID 不该发出请求');
      assert.match(alertText(root), /ID 不能为空/);

      // 64 位正好合法：这一下必须真的发出去（证明前面没发出去是校验挡的，不是别的原因）
      await setValue(root, 'acp-id', 'a'.repeat(64));
      await submitForm(root);
      assert.equal(calls.length, 1, '64 位 ID 是合法边界，应当放行');
      assert.equal(calls[0].url, `/api/acp/${'a'.repeat(64)}`);
    });
  } finally {
    restoreFetch();
  }
});

test('命令为空、超时越界都不提交，并给出对应提示', async () => {
  const restoreFetch = installFetchRecorder();
  try {
    await mountModal({ configuredIds: ALL_PRESETS_CONFIGURED }, async ({ root }) => {
      await setValue(root, 'acp-id', 'ok-agent');

      await submitForm(root);
      assert.equal(calls.length, 0, '命令为空不该发出请求');
      assert.match(alertText(root), /启动命令 \(command\) 不能为空/);

      await setValue(root, 'acp-cmd', 'mycli');
      await setValue(root, 'acp-timeout', '5');
      await submitForm(root);
      assert.equal(calls.length, 0, '超时低于 10 秒不该发出请求');
      assert.match(alertText(root), /超时时间需在 10 到 3600 秒之间/);

      await setValue(root, 'acp-timeout', '3601');
      await submitForm(root);
      assert.equal(calls.length, 0, '超时高于 3600 秒不该发出请求');

      await setValue(root, 'acp-timeout', '3600');
      await submitForm(root);
      assert.equal(calls.length, 1, '3600 是合法上界，应当放行');
      assert.equal(calls[0].body.timeoutSec, 3600);
      assert.equal(alertText(root), '', '校验通过后不该留着上一条错误');
    });
  } finally {
    restoreFetch();
  }
});

test('保存失败时把服务端的话原样显示，且不调用 onSaved / 不关窗', async () => {
  const original = (globalThis as unknown as Record<string, unknown>).fetch;
  const saved: string[] = [];
  const closed: boolean[] = [];
  calls = [];
  (globalThis as unknown as Record<string, unknown>).fetch = async (input: unknown, init?: any) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body });
    const payload = { error: 'ACP 智能体 antigravity 已存在' };
    const text = JSON.stringify(payload);
    return { ok: false, status: 400, json: async () => payload, text: async () => text };
  };
  try {
    await mountModal(
      {
        agent: EDIT_AGENT,
        onSaved: (agentId?: string) => {
          saved.push(String(agentId));
        },
        onOpenChange: (open: boolean) => {
          closed.push(open);
        },
      },
      async ({ root }) => {
        await submitForm(root);
        assert.equal(calls.length, 1);
        assert.match(alertText(root), /已存在/, '服务端的错误文案要原样显示');
        assert.deepEqual(saved, [], '保存失败不该回调 onSaved');
        assert.deepEqual(closed, [], '保存失败不该关窗');
      },
    );
  } finally {
    (globalThis as unknown as Record<string, unknown>).fetch = original;
  }
});

test('新建与 follow_policy 编辑仅展示 3 档引擎权限上限；旧版模式保留并展示迁移提示', async () => {
  const optionValues = (root: any): string[] => {
    const select = root.findAllByType('select').find((el: any) => el.props.id === 'acp-perm');
    assert.ok(select, '应当找到 acp-perm select');
    return select.findAllByType('option').map((opt: any) => String(opt.props.value));
  };

  await mountModal({ configuredIds: ALL_PRESETS_CONFIGURED }, async ({ root }) => {
    assert.deepEqual(optionValues(root), ['follow_policy', 'read_only', 'deny_all']);
  });

  await mountModal({ agent: { ...EDIT_AGENT, permissionMode: 'follow_policy' } }, async ({ root }) => {
    assert.deepEqual(optionValues(root), ['follow_policy', 'read_only', 'deny_all']);
  });

  const restoreFetch = installFetchRecorder();
  try {
    await mountModal({ agent: { ...EDIT_AGENT, permissionMode: 'workspace_edits' } }, async ({ root }) => {
      assert.deepEqual(optionValues(root), [
        'follow_policy',
        'read_only',
        'deny_all',
        'workspace_edits',
      ]);
      assert.ok(
        root.findAllByType('p').some((p: any) => /旧版全局覆写档位/.test(textOf(p))),
        '旧版模式应展示迁移提示',
      );
      await submitForm(root);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].body.permissionMode, 'workspace_edits');
    });
  } finally {
    restoreFetch();
  }
});
