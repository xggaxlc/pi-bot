import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb } from './helpers/web.js';
import { installMinimalDom, renderer } from './helpers/web-render.js';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { ComposerSecurityPicker } = await importWeb<{
  ComposerSecurityPicker: any;
}>('features/chat/ComposerSecurityPicker');
const { resetStore, store } = await importWeb<{
  resetStore: () => void;
  store: { get: () => { session: { bots: Array<{ id: string; security?: unknown }> } } };
}>('store/state');
const { setBots } = await importWeb<{
  setBots: (bots: unknown[]) => void;
}>('app/appStore');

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

function findByTestId(root: any, testId: string): any {
  return root.findAll((el: any) => typeof el.type === 'string' && el.props?.['data-testid'] === testId)[0];
}

async function mountPicker(
  props: Record<string, unknown>,
  run: (root: any) => Promise<void>,
): Promise<void> {
  const restoreDom = installMinimalDom();
  let tree: any;
  try {
    await renderer.act(async () => {
      tree = renderer.create(
        h(ComposerSecurityPicker, {
          globalPreset: 'standard',
          ...props,
        }),
      );
    });
    await run(tree.root);
  } finally {
    if (tree) {
      await renderer.act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
  }
}

const BASE_BOT = {
  id: 'bot-1',
  name: 'Dev Bot',
  workspace: '/tmp/ws',
  createdAt: 0,
  updatedAt: 0,
};

test('ComposerSecurityPicker reflects inherited global preset, YOLO warning tone, and saves preset patches', async () => {
  const saved: Array<{ botId: string; preset: string | null }> = [];
  await mountPicker(
    {
      activeBot: BASE_BOT,
      globalPreset: 'standard',
      onSaveSecurity: async (botId: string, preset: string | null) => {
        saved.push({ botId, preset });
      },
    },
    async (root) => {
      const trigger = findByTestId(root, 'composer-security-trigger');
      assert.equal(trigger.props['data-security-mode'], 'standard');
      assert.match(textOf(trigger), /标准/);

      await renderer.act(async () => {
        trigger.props.onClick();
      });
      const menu = findByTestId(root, 'composer-security-menu');
      assert.ok(menu, 'menu should open on click');
      assert.equal(findByTestId(root, 'composer-security-opt-inherit').props['aria-checked'], true);
      assert.match(textOf(findByTestId(root, 'composer-security-opt-open')), /YOLO/);

      await renderer.act(async () => {
        await findByTestId(root, 'composer-security-opt-open').props.onClick();
      });
      assert.deepEqual(saved, [{ botId: 'bot-1', preset: 'open' }]);
    },
  );

  // Explicit YOLO bot shows amber mode and resetting to inherit passes `null` (preserving rules).
  saved.length = 0;
  await mountPicker(
    {
      activeBot: { ...BASE_BOT, security: { preset: 'open', rules: { 'skill.promote': 'allow' } } },
      globalPreset: 'standard',
      onSaveSecurity: async (botId: string, preset: string | null) => {
        saved.push({ botId, preset });
      },
    },
    async (root) => {
      const trigger = findByTestId(root, 'composer-security-trigger');
      assert.equal(trigger.props['data-security-mode'], 'open');
      assert.match(textOf(trigger), /YOLO/);
      assert.match(trigger.props.className, /amber/);

      await renderer.act(async () => {
        trigger.props.onClick();
      });
      assert.match(textOf(findByTestId(root, 'composer-security-menu')), /1 条细粒度规则/);

      await renderer.act(async () => {
        await findByTestId(root, 'composer-security-opt-inherit').props.onClick();
      });
      assert.deepEqual(saved, [{ botId: 'bot-1', preset: null }]);
    },
  );
});

test('ComposerSecurityPicker surfaces ACP ceiling & legacy override honestly with settings shortcut', async () => {
  let openedSettings = 0;
  await mountPicker(
    {
      activeBot: { ...BASE_BOT, acpAgentId: 'claude', security: { preset: 'open' } },
      globalPreset: 'standard',
      linkedAcpAgent: {
        id: 'claude',
        name: 'Claude (remote)',
        command: 'cc-remote',
        permissionMode: 'read_only',
        models: [],
        thinkingLevels: [],
      },
      onOpenAcpSettings: () => {
        openedSettings += 1;
      },
    },
    async (root) => {
      const trigger = findByTestId(root, 'composer-security-trigger');
      assert.equal(trigger.props['data-security-mode'], 'acp:read_only');
      assert.match(textOf(trigger), /仅只读/);

      await renderer.act(async () => {
        trigger.props.onClick();
      });
      const banner = findByTestId(root, 'composer-security-acp-banner');
      assert.ok(banner, 'ceiling banner must render');
      assert.match(textOf(banner), /Claude \(remote\)/);
      const settingsBtn = banner.findAllByType('button')[0];
      await renderer.act(async () => {
        settingsBtn.props.onClick();
      });
      assert.equal(openedSettings, 1);
    },
  );

  await mountPicker(
    {
      activeBot: { ...BASE_BOT, acpAgentId: 'claude', security: { preset: 'strict' } },
      globalPreset: 'standard',
      linkedAcpAgent: {
        id: 'claude',
        name: 'Claude (remote)',
        command: 'cc-remote',
        permissionMode: 'auto_allow',
        models: [],
        thinkingLevels: [],
      },
    },
    async (root) => {
      const trigger = findByTestId(root, 'composer-security-trigger');
      assert.equal(trigger.props['data-security-mode'], 'acp:auto_allow');
      assert.match(textOf(trigger), /YOLO/);
      await renderer.act(async () => {
        trigger.props.onClick();
      });
      assert.match(textOf(findByTestId(root, 'composer-security-acp-banner')), /旧版覆写/);
    },
  );
});

test('ComposerSecurityPicker displays inline alert on save failure without closing menu', async () => {
  await mountPicker(
    {
      activeBot: BASE_BOT,
      globalPreset: 'standard',
      onSaveSecurity: async () => {
        throw new Error('network down');
      },
    },
    async (root) => {
      await renderer.act(async () => {
        findByTestId(root, 'composer-security-trigger').props.onClick();
      });
      await renderer.act(async () => {
        await findByTestId(root, 'composer-security-opt-readonly').props.onClick();
      });
      assert.ok(findByTestId(root, 'composer-security-menu'), 'menu stays open on failure');
      const alert = root.findAll((el: any) => el.props?.role === 'alert')[0];
      assert.ok(alert, 'alert should render');
      assert.match(textOf(alert), /network down/);
    },
  );
});

test('defaultSaveBotSecurity clears stale security in appStore when PATCH response omits security', async () => {
  const originalFetch = globalThis.fetch;
  const recorded: Array<{ url: string; method?: string; body?: unknown }> = [];
  resetStore();
  const initialBot = { ...BASE_BOT, security: { preset: 'open' as const } };
  setBots([initialBot]);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    recorded.push({
      url: String(input),
      method: init?.method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
    });
    // Server omits `security` when cleared to `undefined`.
    const payload = { ...BASE_BOT };
    const text = JSON.stringify(payload);
    return { ok: true, status: 200, json: async () => payload, text: async () => text } as Response;
  }) as typeof fetch;

  try {
    await mountPicker(
      {
        activeBot: initialBot,
        globalPreset: 'standard',
      },
      async (root) => {
        await renderer.act(async () => {
          findByTestId(root, 'composer-security-trigger').props.onClick();
        });
        await renderer.act(async () => {
          await findByTestId(root, 'composer-security-opt-inherit').props.onClick();
        });
        assert.deepEqual(recorded, [
          {
            url: '/api/bots/bot-1',
            method: 'PATCH',
            body: { security: { preset: null } },
          },
        ]);
        assert.equal(store.get().session.bots[0].security, undefined);
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
    resetStore();
  }
});

test('ComposerSecurityPicker shows deny_all ceiling, closes on Bot switch, and isolates cross-bot errors', async () => {
  await mountPicker(
    {
      activeBot: { ...BASE_BOT, acpAgentId: 'claude', security: { preset: 'open' } },
      globalPreset: 'standard',
      linkedAcpAgent: {
        id: 'claude',
        name: 'Claude (remote)',
        command: 'cc-remote',
        permissionMode: 'deny_all',
        models: [],
        thinkingLevels: [],
      },
    },
    async (root) => {
      const trigger = findByTestId(root, 'composer-security-trigger');
      assert.equal(trigger.props['data-security-mode'], 'acp:deny_all');
      assert.match(textOf(trigger), /禁工具/);
    },
  );

  // Cross-bot race: Bot A fails after switching to Bot B; switching back shows Bot A's error and menu closes on switch.
  const restoreDom = installMinimalDom();
  let tree: any;
  let rejectBotA: ((err: Error) => void) | undefined;
  const botA = { ...BASE_BOT, id: 'bot-a', name: 'Bot A' };
  const botB = { ...BASE_BOT, id: 'bot-b', name: 'Bot B' };
  const save = (botId: string) =>
    botId === 'bot-a'
      ? new Promise<void>((_res, rej) => {
          rejectBotA = rej;
        })
      : Promise.resolve();

  try {
    await renderer.act(async () => {
      tree = renderer.create(
        h(ComposerSecurityPicker, { activeBot: botA, globalPreset: 'standard', onSaveSecurity: save }),
      );
    });
    await renderer.act(async () => {
      findByTestId(tree.root, 'composer-security-trigger').props.onClick();
    });
    await renderer.act(async () => {
      findByTestId(tree.root, 'composer-security-opt-open').props.onClick();
    });
    // Switch to Bot B while Bot A's save is in flight — menu must close and Bot B must NOT show pending/error.
    await renderer.act(async () => {
      tree.update(
        h(ComposerSecurityPicker, { activeBot: botB, globalPreset: 'standard', onSaveSecurity: save }),
      );
    });
    assert.equal(findByTestId(tree.root, 'composer-security-trigger').props['aria-expanded'], false);
    assert.equal(findByTestId(tree.root, 'composer-security-trigger').props['data-security-mode'], 'standard');

    // Reject Bot A's save while viewing Bot B — Bot B stays clean.
    await renderer.act(async () => {
      rejectBotA?.(new Error('bot-a failed'));
      await Promise.resolve();
    });
    await renderer.act(async () => {
      findByTestId(tree.root, 'composer-security-trigger').props.onClick();
    });
    assert.equal(tree.root.findAll((el: any) => el.props?.role === 'alert').length, 0);

    // Switch back to Bot A — error is retained for Bot A.
    await renderer.act(async () => {
      tree.update(
        h(ComposerSecurityPicker, { activeBot: botA, globalPreset: 'standard', onSaveSecurity: save }),
      );
    });
    await renderer.act(async () => {
      findByTestId(tree.root, 'composer-security-trigger').props.onClick();
    });
    const alert = tree.root.findAll((el: any) => el.props?.role === 'alert')[0];
    assert.ok(alert);
    assert.match(textOf(alert), /bot-a failed/);
  } finally {
    if (tree) {
      await renderer.act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
  }
});
