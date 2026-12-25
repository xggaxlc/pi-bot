import assert from 'node:assert/strict';
import module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { h, importWeb, webRoot } from './helpers/web.js';
import { installMinimalDom, renderer } from './helpers/web-render.js';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const dropdownStubId = 'pi-bot-test-stub:radix-dropdown-menu';
const webPkgJsonUrl = pathToFileURL(path.join(webRoot, 'package.json')).href;

assert.equal(typeof module.registerHooks, 'function', '需要 Node 24 的 module.registerHooks');
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@radix-ui/react-dropdown-menu') {
      return { url: dropdownStubId, format: 'module', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === dropdownStubId) {
      const source = `
        import { createRequire } from 'node:module';
        const React = createRequire(${JSON.stringify(webPkgJsonUrl)})('react');
        const e = React.createElement;
        const Ctx = React.createContext({ open: false, onOpenChange: () => {} });
        export function Root({ open = false, onOpenChange = () => {}, children }) {
          return e(Ctx.Provider, { value: { open, onOpenChange } }, children);
        }
        export function Trigger({ asChild, children, ...rest }) {
          const ctx = React.useContext(Ctx);
          if (asChild && React.isValidElement(children)) {
            return React.cloneElement(children, {
              onClick: (ev) => {
                children.props.onClick?.(ev);
                ctx.onOpenChange(!ctx.open);
              },
            });
          }
          return e('button', { ...rest, onClick: () => ctx.onOpenChange(!ctx.open) }, children);
        }
        export function Portal({ children }) {
          const ctx = React.useContext(Ctx);
          return ctx.open ? e(React.Fragment, null, children) : null;
        }
        export function Content({ children, className }) {
          return e('div', { 'data-dropdown-content': '1', className }, children);
        }
        export function Group({ children, ...rest }) {
          return e('div', { 'data-dropdown-group': '1', ...rest }, children);
        }
        export function Label({ children, ...rest }) {
          return e('div', { 'data-dropdown-label': '1', ...rest }, children);
        }
        export function Item({ children, onSelect, ...rest }) {
          return e('div', { ...rest, onClick: onSelect }, children);
        }
      `;
      return { format: 'module', source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { AcpDirectControls } = await importWeb<{ AcpDirectControls: any }>('features/chat/AcpDirectControls');

function textOf(node: any): string {
  const walk = (child: any): string => {
    if (child === null || child === undefined || child === false || child === true) return '';
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    if (Array.isArray(child)) return child.map(walk).join(' ');
    if (typeof child === 'object' && child.props) return walk(child.props.children);
    return '';
  };
  return walk(node?.props?.children).replace(/\s+/g, ' ').trim();
}

const CODEX_AGENT = {
  id: 'codex',
  name: 'OpenAI Codex',
  command: 'codex-acp',
  args: [],
  envKeys: [],
  permissionMode: 'auto_allow' as const,
  timeoutSec: 600,
  enabled: true,
  connected: true,
  authenticated: true as const,
  needsAuth: false,
  authMethods: [],
  supportsLogout: true,
  supportsLoadSession: true,
  supportsUsage: false,
  models: [
    {
      id: 'opencode-go/deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash 1017',
      thinkingLevels: [
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High' },
        { id: 'max', name: 'Max' },
        { id: 'ultra', name: 'Ultra' },
      ],
    },
    {
      id: 'grok/grok-4.7',
      name: 'Grok 4.7',
      thinkingLevels: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
        { id: 'xhigh', name: 'Xhigh' },
        { id: 'ultra', name: 'Ultra' },
      ],
    },
    {
      id: 'no-think-model',
      name: 'No Think Model',
      thinkingLevels: [],
    },
  ],
  thinkingLevels: [
    { id: 'low', name: 'Low' },
    { id: 'high', name: 'High' },
    { id: 'max', name: 'Max' },
    { id: 'ultra', name: 'Ultra' },
  ],
};

const DEFAULT_MODEL_AGENT = {
  ...CODEX_AGENT,
  defaultModel: 'gemini-4-hydrogen',
  initialModel: 'gemini-4-neon',
  models: [
    {
      id: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      thinkingLevels: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
        { id: 'xhigh', name: 'Xhigh' },
      ],
    },
    {
      id: 'gemini-4-hydrogen',
      name: 'Gemini 4 Hydrogen',
      thinkingLevels: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
      ],
    },
    {
      id: 'no-think-model',
      name: 'No Think Model',
      thinkingLevels: [],
    },
  ],
};

test('AcpDirectControls: Bot 未指定模型时按 defaultModel、其次 initialModel 选择思考档位', async () => {
  const restoreDom = installMinimalDom();
  const cases = [
    {
      name: '未指定模型时优先使用 defaultModel 的档位',
      activeBot: { id: 'bot-default', name: 'Default Model', acpAgentId: 'codex', acpThinkingLevel: 'xhigh' },
      agent: DEFAULT_MODEL_AGENT,
      triggerExpected: 'High',
      triggerForbidden: ['Xhigh', 'Max', 'Ultra'],
      panelExpected: ['High'],
      panelForbidden: ['Xhigh', 'Max', 'Ultra'],
    },
    {
      name: 'defaultModel 缺少模型级档位时回退智能体级列表',
      activeBot: { id: 'bot-fallback', name: 'Default Fallback', acpAgentId: 'codex', acpThinkingLevel: 'xhigh' },
      agent: {
        ...DEFAULT_MODEL_AGENT,
        models: DEFAULT_MODEL_AGENT.models.map((model) =>
          model.id === 'gemini-4-hydrogen' ? { id: model.id, name: model.name } : model,
        ),
      },
      triggerExpected: 'Max',
      triggerForbidden: ['Xhigh'],
      panelExpected: ['Max', 'Ultra'],
      panelForbidden: ['Xhigh'],
    },
    {
      name: '显式指定模型时仍使用该模型的档位',
      activeBot: {
        id: 'bot-explicit',
        name: 'Explicit Model',
        acpAgentId: 'codex',
        acpModel: 'gemini-4-neon',
        acpThinkingLevel: 'xhigh',
      },
      agent: DEFAULT_MODEL_AGENT,
      triggerExpected: 'Xhigh',
      triggerForbidden: ['High', 'Max', 'Ultra'],
      panelExpected: ['Xhigh'],
      panelForbidden: ['Max', 'Ultra'],
    },
    {
      name: '没有 defaultModel 时使用 CLI initialModel 的档位',
      activeBot: { id: 'bot-initial', name: 'Initial Model', acpAgentId: 'codex', acpThinkingLevel: 'xhigh' },
      agent: { ...DEFAULT_MODEL_AGENT, defaultModel: undefined },
      triggerExpected: 'Xhigh',
      triggerForbidden: ['Max', 'Ultra'],
      panelExpected: ['Xhigh'],
      panelForbidden: ['Max', 'Ultra'],
    },
  ];

  try {
    for (const item of cases) {
      let tree: any;
      try {
        await renderer.act(async () => {
          tree = renderer.create(
            h(AcpDirectControls, {
              activeBot: item.activeBot,
              linkedAcpAgent: item.agent,
              onUpdateBot: async () => {},
            }),
          );
        });

        const trigger = tree.root.findByProps({ 'aria-label': '选择 ACP 模型与思考深度' });
        const triggerText = textOf(trigger);
        assert.ok(triggerText.includes(item.triggerExpected), `${item.name}：触发条应包含 ${item.triggerExpected}，实际: ${triggerText}`);
        for (const forbidden of item.triggerForbidden) {
          assert.equal(triggerText.includes(forbidden), false, `${item.name}：触发条不应包含 ${forbidden}，实际: ${triggerText}`);
        }

        await renderer.act(async () => {
          trigger.props.onClick({ preventDefault() {}, stopPropagation() {} });
        });
        const panelText = textOf(tree.root.findByProps({ 'data-dropdown-content': '1' }));
        for (const expected of item.panelExpected) {
          assert.ok(panelText.includes(expected), `${item.name}：面板应包含 ${expected}，实际: ${panelText}`);
        }
        for (const forbidden of item.panelForbidden) {
          assert.equal(panelText.includes(forbidden), false, `${item.name}：面板不应包含 ${forbidden}，实际: ${panelText}`);
        }
      } finally {
        if (tree) {
          await renderer.act(async () => {
            tree.unmount();
          });
        }
      }
    }
  } finally {
    restoreDom();
  }
});

test('AcpDirectControls: 未切换时展开账号默认模型行按 defaultModel 给档位，选择后按默认模型提交（#1005）', async () => {
  const restoreDom = installMinimalDom();
  const updates: Array<{ botId: string; patch: any }> = [];
  let tree: any;
  try {
    await renderer.act(async () => {
      tree = renderer.create(
        h(AcpDirectControls, {
          activeBot: {
            id: 'bot-explicit-neon',
            name: 'Explicit Neon',
            acpAgentId: 'codex',
            acpModel: 'gemini-4-neon',
            acpThinkingLevel: 'xhigh',
          },
          linkedAcpAgent: DEFAULT_MODEL_AGENT,
          onUpdateBot: async (botId: string, patch: any) => {
            updates.push({ botId, patch });
          },
        }),
      );
    });

    const trigger = tree.root.findByProps({ 'aria-label': '选择 ACP 模型与思考深度' });
    await renderer.act(async () => {
      trigger.props.onClick({ preventDefault() {}, stopPropagation() {} });
    });

    // 打开时默认展开的是当前显式模型 gemini-4-neon（支持 Xhigh）。
    const initialPanelText = textOf(tree.root.findByProps({ 'data-dropdown-content': '1' }));
    assert.ok(initialPanelText.includes('Xhigh'), '当前显式模型 Neon 应展示 Xhigh');

    // 不点模型名，直接点「账号默认模型」行的展开箭头（默认行始终是第一项）。
    const expandButtons = tree.root.findAll(
      (node: any) => node.type === 'button' && node.props?.title === '展开思考深度',
    );
    assert.ok(expandButtons.length >= 1, '账号默认模型行应有展开按钮');
    await renderer.act(async () => {
      expandButtons[0].props.onClick({ preventDefault() {}, stopPropagation() {} });
    });

    const chipButtons = tree.root
      .findByProps({ 'data-dropdown-content': '1' })
      .findAll((node: any) => node.type === 'button' && !node.props?.title?.includes('思考深度') && textOf(node) !== '完成')
      .map((node: any) => textOf(node));
    assert.deepEqual(
      chipButtons,
      ['默认思考', 'Low', 'Medium', 'High'],
      '账号默认模型行应按 defaultModel（Hydrogen）给档位，不能带入当前显式模型 Neon 的 Xhigh',
    );

    const highBtn = tree.root
      .findByProps({ 'data-dropdown-content': '1' })
      .findAll((node: any) => node.type === 'button' && textOf(node) === 'High')[0];
    assert.ok(highBtn);
    await renderer.act(async () => {
      highBtn.props.onClick({ preventDefault() {}, stopPropagation() {} });
    });
    assert.deepEqual(updates.at(-1), {
      botId: 'bot-explicit-neon',
      patch: { acpThinkingLevel: 'high', acpModel: '' },
    });
  } finally {
    if (tree) {
      await renderer.act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
  }
});

test('AcpDirectControls: 账号默认模型行档位与当前显式模型无关（no-think / initialModel）（#1005）', async () => {
  const restoreDom = installMinimalDom();
  const cases = [
    {
      name: '当前显式模型不支持思考时默认行仍可按 defaultModel 展开档位',
      activeBot: {
        id: 'bot-explicit-nothink',
        name: 'Explicit NoThink',
        acpAgentId: 'codex',
        acpModel: 'no-think-model',
      },
      agent: DEFAULT_MODEL_AGENT,
      expected: ['默认思考', 'Low', 'Medium', 'High'],
    },
    {
      name: '没有 defaultModel 时默认行按 initialModel 给档位',
      activeBot: {
        id: 'bot-explicit-hydrogen',
        name: 'Explicit Hydrogen',
        acpAgentId: 'codex',
        acpModel: 'gemini-4-hydrogen',
        acpThinkingLevel: 'high',
      },
      agent: { ...DEFAULT_MODEL_AGENT, defaultModel: undefined },
      expected: ['默认思考', 'Low', 'Medium', 'High', 'Xhigh'],
    },
  ];

  try {
    for (const item of cases) {
      let tree: any;
      try {
        await renderer.act(async () => {
          tree = renderer.create(
            h(AcpDirectControls, {
              activeBot: item.activeBot,
              linkedAcpAgent: item.agent,
              onUpdateBot: async () => {},
            }),
          );
        });

        const trigger = tree.root.findByProps({ 'aria-label': '选择 ACP 模型与思考深度' });
        await renderer.act(async () => {
          trigger.props.onClick({ preventDefault() {}, stopPropagation() {} });
        });

        const expandButtons = tree.root.findAll(
          (node: any) => node.type === 'button' && node.props?.title === '展开思考深度',
        );
        assert.ok(expandButtons.length >= 1, `${item.name}：账号默认模型行应有展开按钮`);
        await renderer.act(async () => {
          expandButtons[0].props.onClick({ preventDefault() {}, stopPropagation() {} });
        });

        const chipButtons = tree.root
          .findByProps({ 'data-dropdown-content': '1' })
          .findAll((node: any) => node.type === 'button' && !node.props?.title?.includes('思考深度') && textOf(node) !== '完成')
          .map((node: any) => textOf(node));
        assert.deepEqual(chipButtons, item.expected, item.name);
      } finally {
        if (tree) {
          await renderer.act(async () => {
            tree.unmount();
          });
        }
      }
    }
  } finally {
    restoreDom();
  }
});

test('AcpDirectControls: 每个 Codex 模型独立展示自己的思考深度，切到不支持 Max 的模型时提示并显示回落档位', async () => {
  const restoreDom = installMinimalDom();
  const updates: Array<{ botId: string; patch: any }> = [];
  let tree: any;
  try {
    await renderer.act(async () => {
      tree = renderer.create(
        h(AcpDirectControls, {
          activeBot: {
            id: 'bot-codex',
            name: 'OpenAI Codex',
            acpAgentId: 'codex',
            acpModel: 'opencode-go/deepseek-v4.1-flash',
            acpThinkingLevel: 'max',
          },
          linkedAcpAgent: CODEX_AGENT,
          onUpdateBot: async (botId: string, patch: any) => {
            updates.push({ botId, patch });
          },
        }),
      );
    });

    // 1. 打开模型面板：当前选中 DeepSeek，默认展开其自身思考深度
    const trigger = tree.root.findByProps({ 'aria-label': '选择 ACP 模型与思考深度' });
    await renderer.act(async () => {
      trigger.props.onClick({ preventDefault() {}, stopPropagation() {} });
    });

    let panelText = textOf(tree.root.findByProps({ 'data-dropdown-content': '1' }));
    assert.ok(panelText.includes('默认思考'));
    assert.ok(panelText.includes('Low'));
    assert.ok(panelText.includes('High'));
    assert.ok(panelText.includes('Max'));
    assert.ok(panelText.includes('Ultra'));
    assert.equal(panelText.includes('Medium'), false, 'DeepSeek 不支持 Medium，不应渲染 Medium');
    assert.equal(panelText.includes('Xhigh'), false, 'DeepSeek 不支持 Xhigh，不应渲染 Xhigh');

    // 2. 展开 Grok 4.7（只点展开按钮）：展示 Grok 自己的 Low/Medium/High/Xhigh/Ultra，不再出现 DeepSeek 的 Max
    const expandButtons = tree.root.findAll(
      (node: any) => node.type === 'button' && node.props?.title === '展开思考深度',
    );
    // index 0 是「账号默认模型」，index 1 是「Grok 4.7」（DeepSeek 已展开，title 为「收起思考深度」）
    assert.equal(expandButtons.length, 2, '只有账号默认模型与 Grok 4.7 应有展开按钮（no-think-model 不应有）');
    await renderer.act(async () => {
      expandButtons[1].props.onClick({ preventDefault() {}, stopPropagation() {} });
    });

    const chipButtons = tree.root
      .findByProps({ 'data-dropdown-content': '1' })
      .findAll((node: any) => node.type === 'button' && !node.props?.title?.includes('思考深度') && textOf(node) !== '完成')
      .map((node: any) => textOf(node));
    assert.deepEqual(
      chipButtons,
      ['默认思考', 'Low', 'Medium', 'High', 'Xhigh', 'Ultra'],
      '展开 Grok 4.7 后应只展示 Grok 自己的思考档位，不应出现 DeepSeek 的 Max',
    );

    // 点 Grok 4.7 的 Xhigh
    const xhighBtn = tree.root.findAll(
      (node: any) => node.type === 'button' && textOf(node) === 'Xhigh',
    )[0];
    assert.ok(xhighBtn);
    await renderer.act(async () => {
      xhighBtn.props.onClick({ preventDefault() {}, stopPropagation() {} });
    });
    assert.deepEqual(updates.at(-1), {
      botId: 'bot-codex',
      patch: { acpModel: 'grok/grok-4.7', acpThinkingLevel: 'xhigh' },
    });

    // 3. 当 activeBot 配着 grok/grok-4.7 + acpThinkingLevel='max' 时，触发条显示实际回落的 Xhigh 并给出告警提示
    await renderer.act(async () => {
      tree.update(
        h(AcpDirectControls, {
          activeBot: {
            id: 'bot-codex',
            name: 'OpenAI Codex',
            acpAgentId: 'codex',
            acpModel: 'grok/grok-4.7',
            acpThinkingLevel: 'max',
          },
          linkedAcpAgent: CODEX_AGENT,
          onUpdateBot: async (botId: string, patch: any) => {
            updates.push({ botId, patch });
          },
        }),
      );
    });
    const updatedTriggerText = textOf(tree.root.findByProps({ 'aria-label': '选择 ACP 模型与思考深度' }));
    assert.ok(updatedTriggerText.includes('Xhigh'), `应显示回落后的 Xhigh，实际: ${updatedTriggerText}`);
    const fullPanelText = textOf(tree.root.findByProps({ 'data-dropdown-content': '1' }));
    assert.ok(fullPanelText.includes('当前模型不支持 max'));
    assert.ok(fullPanelText.includes('实际使用 Xhigh'));
  } finally {
    if (tree) {
      await renderer.act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
  }
});

test('AcpDirectControls 渲染模型积分倍率标签（0x 免费 / 0.29x）', async () => {
  const restoreDom = installMinimalDom();
  let tree: any;
  try {
    const codebuddyAgent = {
      ...CODEX_AGENT,
      id: 'codebuddy',
      name: 'CodeBuddy Code',
      command: 'codebuddy',
      args: ['--acp'],
      models: [
        { id: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
        { id: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits' },
        { id: 'custom-model', name: 'Custom', description: '一般长描述不展示为倍率' },
      ],
    };

    await renderer.act(async () => {
      tree = renderer.create(
        h(AcpDirectControls, {
          activeBot: {
            id: 'bot-cb',
            name: 'CodeBuddy',
            acpAgentId: 'codebuddy',
          },
          linkedAcpAgent: codebuddyAgent,
          onUpdateBot: async () => {},
        }),
      );
    });

    const trigger = tree.root.findByProps({ 'aria-label': '选择 ACP 模型与思考深度' });
    await renderer.act(async () => {
      trigger.props.onClick({ preventDefault() {} });
    });

    const panelText = textOf(tree.root.findByProps({ 'data-dropdown-content': '1' }));
    assert.ok(panelText.includes('0.29x'));
    assert.ok(panelText.includes('0x 免费'));
    assert.equal(panelText.includes('一般长描述不展示为倍率'), false);
  } finally {
    if (tree) {
      await renderer.act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
  }
});

test('AcpDirectControls: antigravity 移动端标签简写为 agy，分组标题与 labelTitle 仍保留完整名', async () => {
  const restoreDom = installMinimalDom();
  let tree: any;
  try {
    const agyAgent = {
      ...CODEX_AGENT,
      id: 'antigravity',
      name: 'Google Antigravity',
      command: 'agy',
      args: ['acp'],
      models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
    };

    await renderer.act(async () => {
      tree = renderer.create(
        h(AcpDirectControls, {
          activeBot: {
            id: 'bot-agy',
            name: '平台维护-Gemini',
            acpAgentId: 'antigravity',
          },
          linkedAcpAgent: agyAgent,
          onUpdateBot: async () => {},
        }),
      );
    });

    const mobileBadge = tree.root.findByProps({ className: 'sm:hidden max-w-[96px] truncate' });
    assert.equal(textOf(mobileBadge), 'agy');
    const desktopBadge = tree.root.findByProps({ className: 'hidden sm:inline truncate' });
    assert.equal(textOf(desktopBadge), 'Google Antigravity');

    const trigger = tree.root.findByProps({ 'aria-label': '选择 ACP 模型与思考深度' });
    await renderer.act(async () => {
      trigger.props.onClick({ preventDefault() {} });
    });

    const groupLabel = tree.root.findByProps({ 'data-dropdown-label': '1' });
    assert.equal(textOf(groupLabel), 'Google Antigravity');
    assert.equal(groupLabel.props.title, 'antigravity');
  } finally {
    if (tree) {
      await renderer.act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
  }
});

test('AcpDirectControls: 按选中时的名字显示与勾选；所选模型不可用时不冒充同 id 的新模型', async () => {
  const restoreDom = installMinimalDom();
  const updates: any[] = [];
  const agentWith = (models: any[]) => ({ ...CODEX_AGENT, models, thinkingLevels: [] });
  const activeBot = {
    id: 'bot-pin',
    name: 'Pin',
    acpAgentId: 'codex',
    acpModel: 'opus',
    acpModelPin: { agentId: 'codex', id: 'opus', name: 'Opus 5.6' },
  };
  const render = async (models: any[]) => {
    let tree: any;
    await renderer.act(async () => {
      tree = renderer.create(
        h(AcpDirectControls, {
          activeBot,
          linkedAcpAgent: agentWith(models),
          onUpdateBot: async (_id: string, patch: any) => {
            updates.push(patch);
          },
        }),
      );
    });
    const trigger = tree.root.findByProps({ 'aria-label': '选择 ACP 模型与思考深度' });
    assert.ok(textOf(trigger).includes('Opus 5.6'), textOf(trigger));
    await renderer.act(async () => {
      trigger.props.onClick({ preventDefault() {}, stopPropagation() {} });
    });
    const click = async (label: string) => {
      const row = tree.root
        .findByProps({ 'data-dropdown-content': '1' })
        .findAll((node: any) => typeof node.type === 'string' && node.props?.onClick && textOf(node).includes(label))
        .at(-1);
      assert.ok(row, `找不到 ${label}`);
      await renderer.act(async () => {
        row.props.onClick({ preventDefault() {}, stopPropagation() {} });
      });
    };
    return { click, unmount: () => renderer.act(async () => tree.unmount()) };
  };
  try {
    const drifted = await render([
      { id: 'opus', name: 'Opus 5.5' },
      { id: 'claude-opus-5-6', name: 'Opus 5.6' },
    ]);
    await drifted.click('Opus 5.6');
    assert.deepEqual(updates, [], '同名项就是当前选择，再点不应改配置');
    await drifted.unmount();

    const thinking = await render([
      { id: 'opus', name: 'Opus 5.5' },
      { id: 'claude-opus-5-6', name: 'Opus 5.6', thinkingLevels: [{ id: 'high', name: 'High' }] },
    ]);
    await thinking.click('High');
    assert.deepEqual(updates.splice(0), [{ acpThinkingLevel: 'high' }], '只改思考深度不应连带改模型');
    await thinking.unmount();

    const missing = await render([{ id: 'opus', name: 'Opus 5.5' }]);
    await missing.click('Opus 5.5');
    assert.deepEqual(updates, [{ acpModel: 'opus' }], '点同 id 的新模型是一次真实改选');
    await missing.unmount();
  } finally {
    restoreDom();
  }
});

test('AcpDirectControls: 没有 pin 时也按推断名匹配并选中，不再多一行原始 id', async () => {
  const restoreDom = installMinimalDom();
  const updates: any[] = [];
  let tree: any;
  try {
    const agent = {
      ...CODEX_AGENT,
      models: [
        { id: 'default', name: 'Default (recommended)' },
        { id: 'opus', name: 'Opus 5.6' },
      ],
      thinkingLevels: [],
    };
    await renderer.act(async () => {
      tree = renderer.create(
        h(AcpDirectControls, {
          activeBot: { id: 'bot-old', name: 'Old', acpAgentId: 'codex', acpModel: 'claude-opus-5-6' },
          linkedAcpAgent: agent,
          onUpdateBot: async (_id: string, patch: any) => {
            updates.push(patch);
          },
        }),
      );
    });
    const trigger = tree.root.findByProps({ 'aria-label': '选择 ACP 模型与思考深度' });
    assert.equal(textOf(trigger).includes('Opus 5.6'), true, `trigger should show matched name: ${textOf(trigger)}`);
    assert.equal(textOf(trigger).includes('claude-opus-5-6'), false);
    await renderer.act(async () => {
      trigger.props.onClick({ preventDefault() {}, stopPropagation() {} });
    });
    const panel = tree.root.findByProps({ 'data-dropdown-content': '1' });
    const panelText = textOf(panel);
    assert.equal(panelText.includes('Opus 5.6'), true);
    assert.equal(panelText.includes('claude-opus-5-6'), false, 'no extra raw id row when inferred name matched');
    const row = panel
      .findAll((node: any) => typeof node.type === 'string' && node.props?.onClick && textOf(node).includes('Opus 5.6'))
      .at(-1);
    assert.ok(row);
    await renderer.act(async () => {
      row.props.onClick({ preventDefault() {}, stopPropagation() {} });
    });
    assert.deepEqual(updates, [], 'matched Opus 5.6 row is already selected');
  } finally {
    if (tree) {
      await renderer.act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
  }
});
