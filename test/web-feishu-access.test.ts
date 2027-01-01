/**
 * Frontend tests for Feishu access toggle (`FeishuAccessController`, `FeishuAccessSection`, i18n keys, `FeishuTab` wiring).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { KernelClientBundler } from '../src/kernel/host/client-bundler.js';
import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';
import { installMinimalDom, renderer } from './helpers/web-render.js';
import type { FeishuState } from '../kernel-plugins/feishu/shared/types.js';

installSsrDialogPortal();

const i18n = await importWeb<{
  setLocalePreference: (pref: 'auto' | 'zh-Hans' | 'zh-Hant' | 'en') => void;
  LOCALE_MESSAGES: Record<string, Record<string, string>>;
}>('lib/i18n');
const { installPlatformModules } = await importWeb<{ installPlatformModules: () => void }>('plugins/platformModules');
installPlatformModules();
(globalThis as Record<string, unknown>).__PI_BOT_REGISTER_PLUGIN_CSS__ ??= () => {};
const bundle = await new KernelClientBundler().bundle('feishu', path.resolve('kernel-plugins/feishu'), 'client.tsx');
const feishuClient = (await import(
  `data:text/javascript;base64,${Buffer.from(bundle.code, 'utf8').toString('base64')}`
)) as {
  FeishuAccessController: any;
  FeishuAccessSection: any;
  FeishuController: any;
  FeishuTab: any;
  FEISHU_LOCALE_MESSAGES: Record<string, Record<string, string>>;
};
const { FeishuAccessController, FeishuAccessSection, FeishuController, FeishuTab, FEISHU_LOCALE_MESSAGES } = feishuClient;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function activeState(mode: 'owner' | 'everyone'): FeishuState {
  return {
    binding: {
      status: 'active',
      ownerKnown: true,
      ownerName: '甲',
      chatName: '研发群',
      connection: 'connected',
      candidates: [],
      accessMode: mode,
    },
  };
}

function nodeText(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (typeof node === 'object' && Array.isArray(node.children)) return node.children.map(nodeText).join('');
  return '';
}

function findButtonsByText(root: any, label: string): any[] {
  return root.findAll((node: any) => node.type === 'button' && nodeText(node).includes(label));
}

async function flushUi(steps = 8): Promise<void> {
  await renderer.act(async () => {
    for (let i = 0; i < steps; i += 1) await Promise.resolve();
  });
}

function withMinimalDom<T>(fn: () => Promise<T>): Promise<T> {
  const restore = installMinimalDom();
  const prevMO = (globalThis as any).MutationObserver;
  (globalThis as any).MutationObserver = class {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };
  const doc = (globalThis as any).document;
  if (doc?.body) {
    doc.body.insertAdjacentElement = () => {};
    doc.body.contains = () => false;
  }
  const origCreateElement = doc?.createElement;
  if (doc && origCreateElement) {
    doc.createElement = (...args: any[]) => {
      const el = origCreateElement(...args);
      el.remove = () => {};
      el.insertAdjacentElement = () => {};
      el.contains = () => false;
      el.focus = el.focus ?? (() => {});
      return el;
    };
  }
  if (doc) {
    doc.querySelectorAll = () => [];
    doc.querySelector = () => null;
    doc.activeElement = doc.body;
  }
  return fn().finally(() => {
    if (prevMO === undefined) delete (globalThis as any).MutationObserver;
    else (globalThis as any).MutationObserver = prevMO;
    restore();
  });
}

const CONFIRM_DESC = '群里任何人都能使唤这个 Bot。它能读到的文件和资料可能被发到群里，保存的账号凭据也可能被人诱导读出来。请只在信任全部成员的群里开启。';
const ENABLED_NOTE = '敏感操作靠 Bot 按提示词把关，不是硬拦截。';

test('i18n: all three locales define the exact access keys with agreed Chinese copy', () => {
  const keys = [
    'feishu.access.label',
    'feishu.access.enabledNote',
    'feishu.access.confirm.title',
    'feishu.access.confirm.desc',
    'feishu.access.confirm.confirm',
    'feishu.access.saveFailed',
  ];
  for (const locale of ['zh-Hans', 'zh-Hant', 'en']) {
    for (const key of keys) {
      assert.ok(FEISHU_LOCALE_MESSAGES[locale]?.[key], `missing ${key} in ${locale}`);
    }
  }
  assert.equal(FEISHU_LOCALE_MESSAGES['zh-Hans']['feishu.access.label'], '群成员都能 @ 机器人');
  assert.equal(FEISHU_LOCALE_MESSAGES['zh-Hans']['feishu.access.confirm.desc'], CONFIRM_DESC);
  assert.equal(FEISHU_LOCALE_MESSAGES['zh-Hans']['feishu.access.enabledNote'], ENABLED_NOTE);
});

test('controller: confirm before enable, direct disable, double-click guard, failure rollback, late response after bot switch', async () => {
  const saved: Array<{ botId: string; state: FeishuState }> = [];
  const calls: Array<{ botId: string; mode: string }> = [];
  let pending = deferred<FeishuState>();

  const ctrl = new FeishuAccessController({
    api: {
      save: (botId: string, access: { mode: 'owner' | 'everyone' }) => {
        calls.push({ botId, mode: access.mode });
        return pending.promise;
      },
    },
    onSaved: (botId: string, state: FeishuState) => saved.push({ botId, state }),
  });

  ctrl.sync({ botId: 'bot-a', active: true, mode: 'owner' });

  // Turning ON opens confirmation without saving yet.
  ctrl.requestToggle(true);
  assert.equal(ctrl.getSnapshot().confirmOpen, true);
  assert.equal(ctrl.getSnapshot().mode, 'owner');
  assert.equal(calls.length, 0);

  // Cancel closes confirmation without saving.
  ctrl.cancelConfirm();
  assert.equal(ctrl.getSnapshot().confirmOpen, false);
  assert.equal(calls.length, 0);

  // Confirm ON: rapid duplicate confirm clicks send only one request.
  ctrl.requestToggle(true);
  const p1 = ctrl.confirmEnable();
  const p2 = ctrl.confirmEnable();
  ctrl.requestToggle(false); // ignored while saving
  ctrl.cancelConfirm(); // ignored while saving
  assert.equal(calls.length, 1);
  assert.equal(ctrl.getSnapshot().saving, true);
  assert.equal(ctrl.getSnapshot().confirmOpen, true);
  pending.resolve(activeState('everyone'));
  await Promise.all([p1, p2]);
  assert.deepEqual(calls[0], { botId: 'bot-a', mode: 'everyone' });
  assert.equal(ctrl.getSnapshot().mode, 'everyone');
  assert.equal(ctrl.getSnapshot().saving, false);
  assert.equal(ctrl.getSnapshot().confirmOpen, false);
  assert.equal(saved.length, 1);

  // Turning OFF does not open confirmation, saves directly, and rolls back on failure with backend reason.
  pending = deferred<FeishuState>();
  ctrl.requestToggle(false);
  assert.equal(ctrl.getSnapshot().confirmOpen, false);
  assert.equal(ctrl.getSnapshot().saving, true);
  assert.equal(calls.length, 2);
  pending.reject(new Error('绑定状态已变化，请刷新页面后再试。'));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(ctrl.getSnapshot().saving, false);
  assert.equal(ctrl.getSnapshot().mode, 'everyone', 'must keep server state on failure');
  assert.equal(ctrl.getSnapshot().error, '绑定状态已变化，请刷新页面后再试。');
  assert.equal(saved.length, 1);

  // Switching Bot discards late response and error.
  pending = deferred<FeishuState>();
  ctrl.requestToggle(false);
  assert.equal(calls.length, 3);
  ctrl.sync({ botId: 'bot-b', active: true, mode: 'owner' });
  assert.equal(ctrl.getSnapshot().error, '');
  assert.equal(ctrl.getSnapshot().saving, false);
  pending.resolve(activeState('everyone'));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(ctrl.getSnapshot().mode, 'owner', 'late response from bot-a must not touch bot-b');
  assert.equal(saved.length, 1);

  // Closing modal also discards late error.
  pending = deferred<FeishuState>();
  ctrl.requestToggle(true);
  const late = ctrl.confirmEnable();
  ctrl.sync({ botId: 'bot-b', active: false, mode: 'owner' });
  pending.reject(new Error('迟到的错误'));
  await late;
  assert.equal(ctrl.getSnapshot().error, '');
  ctrl.dispose();
});

test('FeishuTab hides switch while waiting_group and renders it once bound (default off, note only when on)', async () => {
  i18n.setLocalePreference('zh-Hans');
  const makeTab = async (state: FeishuState) => {
    const ctrl = new FeishuController({
      api: {
        getState: async () => state,
        startRegister: async () => { throw new Error('unused'); },
        getRegisterStatus: async () => { throw new Error('unused'); },
        cancelRegister: async () => ({ ok: true as const }),
        confirmCandidate: async () => state,
        rejectCandidate: async () => state,
        rebind: async () => state,
        enable: async () => state,
        unbind: async () => ({ ok: true as const }),
      },
    });
    ctrl.sync({ botId: 'bot-1', modalOpen: true, tabActive: true });
    await ctrl.loadState();
    const html = await renderUi(h(FeishuTab, { active: true, modalOpen: true, botId: 'bot-1', controller: ctrl }));
    ctrl.dispose();
    return html;
  };

  const waitingHtml = await makeTab({ binding: { status: 'waiting_group', ownerKnown: true, connection: 'connected', candidates: [] } });
  assert.equal(waitingHtml.includes('群成员都能 @ 机器人'), false);

  const offHtml = await makeTab(activeState('owner'));
  assert.ok(offHtml.includes('群成员都能 @ 机器人'));
  assert.ok(offHtml.includes('aria-checked="false"'));
  assert.equal(offHtml.includes(ENABLED_NOTE), false);

  const onHtml = await makeTab(activeState('everyone'));
  assert.ok(onHtml.includes('aria-checked="true"'));
  assert.ok(onHtml.includes(ENABLED_NOTE));
});

test('FeishuAccessSection UI: confirmation dialog copy, cancel, confirm, save error display, and direct disable', async () => {
  i18n.setLocalePreference('zh-Hans');
  await withMinimalDom(async () => {
    const saved: Array<{ botId: string; state: FeishuState }> = [];
    const calls: Array<{ botId: string; mode: string }> = [];
    let pending = deferred<FeishuState>();
    const api = {
      save: (botId: string, access: { mode: 'owner' | 'everyone' }) => {
        calls.push({ botId, mode: access.mode });
        return pending.promise;
      },
    };

    let tree!: ReturnType<typeof renderer.create>;
    await renderer.act(async () => {
      tree = renderer.create(
        h(FeishuAccessSection, {
          botId: 'bot-ui',
          active: true,
          accessMode: 'owner',
          api,
          onSaved: (botId: string, state: FeishuState) => saved.push({ botId, state }),
        }),
      );
    });
    await flushUi();

    const getSwitch = () => tree.root.find((n: any) => n.type === 'button' && n.props.role === 'switch');
    assert.equal(getSwitch().props['aria-checked'], false);

    // Toggle ON opens confirmation dialog with exact copy.
    await renderer.act(async () => {
      getSwitch().props.onClick({ defaultPrevented: false });
    });
    await flushUi();
    assert.ok(nodeText(tree.root).includes(CONFIRM_DESC));
    assert.equal(calls.length, 0);

    // Confirm ON -> fails -> switch stays OFF and backend reason shown.
    await renderer.act(async () => {
      findButtonsByText(tree.root, '确认开启')[0].props.onClick();
    });
    assert.equal(calls.length, 1);
    assert.equal(getSwitch().props.disabled, true);
    await renderer.act(async () => {
      pending.reject(new Error('请先绑定群，再修改谁能 @ 机器人。'));
    });
    await flushUi();
    assert.equal(getSwitch().props['aria-checked'], false);
    assert.ok(nodeText(tree.root).includes('请先绑定群，再修改谁能 @ 机器人。'));

    // Retry and succeed -> switch turns ON and fixed note renders.
    pending = deferred<FeishuState>();
    await renderer.act(async () => {
      getSwitch().props.onClick({ defaultPrevented: false });
    });
    await flushUi();
    await renderer.act(async () => {
      findButtonsByText(tree.root, '确认开启')[0].props.onClick();
    });
    await renderer.act(async () => {
      pending.resolve(activeState('everyone'));
    });
    await flushUi();
    assert.equal(getSwitch().props['aria-checked'], true);
    assert.ok(nodeText(tree.root).includes(ENABLED_NOTE));
    assert.equal(saved.length, 1);

    // Toggle OFF saves immediately without confirmation.
    pending = deferred<FeishuState>();
    await renderer.act(async () => {
      getSwitch().props.onClick({ defaultPrevented: false });
    });
    assert.equal(calls.length, 3);
    assert.equal(calls[2]!.mode, 'owner');
    await renderer.act(async () => {
      pending.resolve(activeState('owner'));
    });
    await flushUi();
    assert.equal(getSwitch().props['aria-checked'], false);
    assert.equal(nodeText(tree.root).includes(ENABLED_NOTE), false);

    await renderer.act(async () => {
      tree.unmount();
    });
  });
});
