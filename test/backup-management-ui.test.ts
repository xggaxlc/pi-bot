import assert from 'node:assert/strict';
import module, { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { h, importWeb, renderUi, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const dialogStubUrl = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'renderer-dialog-stub.mjs'),
).href;
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@radix-ui/react-dialog') return { url: dialogStubUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { BackupManageSection } = await importWeb<{ BackupManageSection: any }>('features/settings/modal/BackupManageSection');
const { DataTab } = await importWeb<{ DataTab: any }>('features/settings/modal/DataTab');
const { SETTINGS } = await import('../src/domain/settings.js');
const { setLocalePreference, getActiveLocale } = await importWeb<typeof import('../web/src/lib/i18n')>('lib/i18n');
const { DIALOG_EXIT_MS } = await importWeb<{ DIALOG_EXIT_MS: number }>('lib/usePresence');
const { ConfirmDialog } = await importWeb<{ ConfirmDialog: any }>('features/dialogs/ConfirmDialog');
const React = requireFromWeb('react') as typeof import('react');

function nodeText(n: any): string {
  if (n === null || n === undefined || typeof n === 'boolean') return '';
  if (typeof n === 'string') return n;
  if (typeof n === 'number') return String(n);
  if (Array.isArray(n)) return n.map(nodeText).join('');
  if (n?.children) return nodeText(n.children);
  if (n?.props?.children) return nodeText(n.props.children);
  return '';
}

const backupSpecs = SETTINGS.filter((s) => s.key === 'backup.dailyKeep' || s.key === 'backup.upgradeKeep');
const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

const sampleList = {
  backups: [
    {
      type: 'daily' as const,
      timestamp: '2026-12-29T03-00-00-000Z',
      at: Date.parse('2026-12-29T03:00:00.000Z'),
      bytes: 2 * GB,
      isLatest: true,
      files: [{ name: 'bot-2026-12-29T03-00-00-000Z.db', bytes: 2 * GB }],
    },
    {
      type: 'daily' as const,
      timestamp: '2026-12-28T03-00-00-000Z',
      at: Date.parse('2026-12-28T03:00:00.000Z'),
      bytes: 3 * GB,
      isLatest: false,
      files: [{ name: 'bot-2026-12-28T03-00-00-000Z.db', bytes: 3 * GB }],
    },
    {
      type: 'upgrade' as const,
      timestamp: '2026-12-29T01-00-00-000Z',
      at: Date.parse('2026-12-29T01:00:00.000Z'),
      bytes: 1024,
      isLatest: true,
      files: [{ name: 'bot-2026-12-29T01-00-00-000Z.db', bytes: 1024 }],
    },
  ],
  otherBytes: 5 * MB,
  otherCount: 2,
  totalBytes: 5 * GB + 5 * MB,
  diskFreeBytes: 42 * GB,
  busy: false,
  retention: { dailyKeep: 3, upgradeKeep: 1 },
};

async function mountSection(opts?: {
  onDeleteBackup?: (type: string, timestamp: string) => Promise<void>;
  backupList?: any;
}) {
  const prevLocale = getActiveLocale();
  setLocalePreference('zh-Hans');
  const calls: Array<{ type: string; timestamp: string }> = [];
  const onDeleteBackup =
    opts?.onDeleteBackup ??
    (async (type: string, timestamp: string) => {
      calls.push({ type, timestamp });
    });
  let tree: any;
  await act(async () => {
    tree = create(
      h(BackupManageSection, {
        specs: backupSpecs,
        drafts: { 'backup.dailyKeep': '3', 'backup.upgradeKeep': '1' },
        disabled: false,
        onDraftChange: () => {},
        backupList: opts?.backupList ?? sampleList,
        onDeleteBackup,
      }),
    );
  });

  const rows = () => tree.root.findAll((n: any) => n.props?.['data-testid'] === 'backup-item');
  const rowButtons = () => tree.root.findAll((n: any) => n.props?.['data-testid'] === 'backup-delete-btn');
  const dialogText = () => {
    const all = tree.root.findAll((n: any) => typeof n.type === 'string' && n.type === 'h2');
    const titleNode = all.find((n: any) => nodeText(n).includes('备份'));
    if (!titleNode) return '';
    // 找到包含弹窗标题与按钮的 DialogShell 容器（Dialog.Content）。
    const containers = tree.root.findAll(
      (n: any) => typeof n.type === 'string' && n.type === 'div' && nodeText(n).includes(nodeText(titleNode)),
    );
    return containers.length > 0 ? nodeText(containers[containers.length - 1]) : nodeText(titleNode);
  };
  const footerButton = (label: string) => {
    const btns = tree.root.findAll(
      (n: any) =>
        typeof n.type === 'string' &&
        n.type === 'button' &&
        !n.props['data-testid'] &&
        nodeText(n.props.children).trim() === label,
    );
    return btns[btns.length - 1];
  };
  const click = async (node: any) => {
    assert.ok(node, '要点击的节点存在');
    await act(async () => {
      node.props.onClick?.({ stopPropagation() {} });
      await new Promise((r) => setTimeout(r, 30));
    });
  };

  const cleanup = async () => {
    await act(async () => {
      tree?.unmount();
    });
    setLocalePreference(prevLocale);
  };

  return { tree, calls, rows, rowButtons, dialogText, footerButton, click, cleanup };
}

test('备份列表交互：单份删除先弹确认；删非最近一份无额外警告，删最近一份出现「没有可用备份」提醒；取消不发删除', async (t) => {
  const hctl = await mountSection();
  t.after(hctl.cleanup);

  // 占用、磁盘剩余、两个输入框、提示文案都在。
  assert.match(nodeText(hctl.tree.root), /备份总占用/);
  assert.match(nodeText(hctl.tree.root), /磁盘剩余/);
  assert.match(nodeText(hctl.tree.root), /42 GB/);
  assert.match(nodeText(hctl.tree.root), /下次备份成功后按新份数清理/);
  const numberInputs = hctl.tree.root.findAll((n: any) => n.type === 'input' && n.props.type === 'number');
  assert.equal(numberInputs.length, 2, '两个保留份数输入框');
  assert.equal(hctl.rows().length, 3);
  // 手机上可换行、不依赖宽表格。
  assert.equal(hctl.tree.root.findAllByType('table').length, 0);
  assert.ok(String(hctl.rows()[0].props.className).includes('flex-wrap'));

  // 点非最近一份（第 2 行）：弹确认框，但没确认前不发删除，且不显示「没有可用备份」额外警告。
  await hctl.click(hctl.rowButtons()[1]);
  assert.equal(hctl.calls.length, 0, '点删除按钮不能直接发删除请求');
  assert.match(hctl.dialogText(), /删除这份备份？/);
  assert.equal(hctl.tree.root.findAll((n: any) => n.props?.['data-testid'] === 'delete-latest-warning').length, 0);

  // 取消：不发删除、弹窗关闭。
  await hctl.click(hctl.footerButton('取消'));
  await act(async () => {
    await new Promise((r) => setTimeout(r, DIALOG_EXIT_MS + 60));
  });
  assert.equal(hctl.calls.length, 0);
  assert.doesNotMatch(hctl.dialogText(), /删除这份备份？/);

  // 点最近一份（第 1 行，isLatest，同类型还剩 1 份更早备份）：额外提醒失去最新恢复点，而非误报「没有备份」。
  await hctl.click(hctl.rowButtons()[0]);
  let warn = hctl.tree.root.findAll((n: any) => n.props?.['data-testid'] === 'delete-latest-warning');
  assert.equal(warn.length, 1, '删除最近一份必须显示额外提醒');
  assert.match(nodeText(warn[0]), /这是该类型最近的一份备份/);
  assert.match(nodeText(warn[0]), /还剩 1 份更早的备份/);

  // 点 upgrade 最近一份（该类型只有 1 份）：额外提醒删除后该类型没有可用备份。
  await hctl.click(hctl.rowButtons()[2]);
  warn = hctl.tree.root.findAll((n: any) => n.props?.['data-testid'] === 'delete-latest-warning');
  assert.equal(warn.length, 1);
  assert.match(nodeText(warn[0]), /这是该类型唯一的一份备份，删除后该类型没有可用备份/);

  // 切回 daily 最近一份再确认删除：才调用 onDeleteBackup，携带 type 与 timestamp（不传路径）。
  await hctl.click(hctl.rowButtons()[0]);
  await hctl.click(hctl.footerButton('删除'));
  assert.deepEqual(hctl.calls, [{ type: 'daily', timestamp: '2026-12-29T03-00-00-000Z' }]);
});

test('ConfirmDialog 下拉关闭被 busy 拒绝后回弹复位，busy 结束后接受关闭走正常退场且卸载干净', async (t) => {
  const prevLocale = getActiveLocale();
  setLocalePreference('zh-Hans');
  const globals = globalThis as unknown as Record<string, unknown>;
  const prevWindow = globals.window;
  const prevElement = globals.Element;
  const prevHTMLElement = globals.HTMLElement;

  class MockNode {
    parentElement: MockNode | null = null;
    dataset: Record<string, string> = {};
    style: Record<string, string> = {};
    scrollHeight = 100;
    clientHeight = 100;
    scrollTop = 0;
    listeners = new Map<string, Set<(ev: any) => void>>();
    closest() {
      return null;
    }
    getBoundingClientRect() {
      return { height: 480, top: 0, bottom: 480, left: 0, right: 390, width: 390 };
    }
    addEventListener(type: string, fn: (ev: any) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(fn);
    }
    removeEventListener(type: string, fn: (ev: any) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    emit(type: string, ev: any) {
      for (const fn of Array.from(this.listeners.get(type) ?? [])) fn(ev);
    }
  }

  globals.Element = MockNode;
  globals.HTMLElement = MockNode;
  globals.window = {
    innerWidth: 390,
    getComputedStyle: () => ({ overflowY: 'visible' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  };

  const mockPairs: Array<{ el: any; node: MockNode }> = [];
  const createNodeMock = (el: any) => {
    const node = new MockNode();
    mockPairs.push({ el, node });
    return node;
  };
  const findMock = (pred: (el: any) => boolean) => {
    const found = mockPairs.filter((pair) => pred(pair.el)).pop();
    assert.ok(found, 'createNodeMock 已生成目标节点');
    return found.node;
  };

  const onOpenChangeArgs: boolean[] = [];
  function Host({ busy }: { busy: boolean }) {
    const [open, setOpen] = React.useState(true);
    return h(ConfirmDialog, {
      open,
      loading: busy,
      onOpenChange: (next: boolean) => {
        onOpenChangeArgs.push(next);
        if (!next && !busy) setOpen(false);
      },
      title: '删除备份？',
      description: '确认删除该备份',
      onConfirm: async () => {},
    });
  }

  let tree: ReturnType<typeof create> | undefined;
  t.after(async () => {
    if (tree) await act(async () => tree!.unmount());
    setLocalePreference(prevLocale);
    globals.window = prevWindow;
    globals.Element = prevElement;
    globals.HTMLElement = prevHTMLElement;
  });

  await act(async () => {
    tree = create(h(Host, { busy: true }), { createNodeMock });
  });

  const findContentEl = () =>
    tree!.root.findAll(
      (n: any) => n.type === 'div' && n.props?.['data-mobile-sheet'] === 'true',
    );
  assert.equal(findContentEl().length, 1, '初始挂载后移动端 sheet 已打开');

  const contentMock = findMock((el) => el.props?.['data-mobile-sheet'] === 'true');
  const overlayMock = findMock(
    (el) => typeof el.props?.className === 'string' && el.props.className.includes('bg-black/40'),
  );
  const bodyTarget = new MockNode();
  bodyTarget.parentElement = contentMock;

  const swipeDown = async () => {
    const contentEl = findContentEl()[0];
    assert.ok(contentEl, '滑动时弹窗处于挂载状态');
    await act(async () => {
      contentEl.props.onTouchStart({ touches: [{ clientX: 50, clientY: 100 }], target: bodyTarget });
    });
    await act(async () => {
      contentMock.emit('touchmove', {
        touches: [{ clientX: 50, clientY: 320 }],
        cancelable: true,
        preventDefault() {},
      });
    });
    assert.equal(contentMock.dataset.sheetDragging, 'true');
    await act(async () => {
      findContentEl()[0]?.props.onTouchEnd({});
    });
  };

  // 1. busy=true 时父组件拒绝 onOpenChange(false)
  await swipeDown();
  assert.deepEqual(onOpenChangeArgs, [false]);
  assert.equal(findContentEl().length, 1, '父组件拒绝关闭时弹窗仍挂载且 open=true');

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.notEqual(contentMock.style.translate, '0 100%', '不能停在屏外');
  assert.equal(contentMock.dataset.swipeDismissing, undefined);
  assert.equal(contentMock.dataset.sheetDragging, undefined);
  assert.equal(contentMock.style.translate, '0 0', '父组件拒绝后弹窗回弹到原位');

  await act(async () => {
    contentMock.emit('transitionend', { propertyName: 'translate' });
  });
  assert.equal(contentMock.style.translate, '');
  assert.equal(contentMock.style.transition, '');
  assert.equal(overlayMock.style.opacity, '');

  // 2. busy 结束后再次下拉 -> 父组件接受，open 变 false 驱动正常退场并在 DIALOG_EXIT_MS 后卸载
  await act(async () => {
    tree!.update(h(Host, { busy: false }));
  });
  await swipeDown();
  assert.deepEqual(onOpenChangeArgs, [false, false]);
  assert.equal(contentMock.style.translate, '', '接受关闭后立即交还内联样式给 CSS 退场动画');
  assert.equal(contentMock.style.transition, '');
  assert.equal(overlayMock.style.opacity, '');
  assert.equal(contentMock.dataset.sheetDragging, undefined);

  // 退出窗口内保持 present 以播放退场，窗口到期后卸载
  assert.equal(findContentEl().length, 1);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, DIALOG_EXIT_MS + 60));
  });
  assert.equal(findContentEl().length, 0, '退场动画结束后弹窗彻底卸载');
  assert.deepEqual(onOpenChangeArgs, [false, false], '退场与卸载过程不再触发额外 onDismiss');
});

test('备份删除失败（如 409 正在备份）：原因显示在弹窗里且弹窗不关闭', async (t) => {
  const hctl = await mountSection({
    onDeleteBackup: async () => {
      throw new Error('正在执行备份，请等备份完成后再删除');
    },
  });
  t.after(hctl.cleanup);

  await hctl.click(hctl.rowButtons()[1]);
  await hctl.click(hctl.footerButton('删除'));

  assert.match(hctl.dialogText(), /删除这份备份？/, '删除失败后确认弹窗应保持打开');
  const errNodes = hctl.tree.root.findAll((n: any) => n.props?.['data-testid'] === 'delete-backup-error');
  assert.equal(errNodes.length, 1);
  assert.match(nodeText(errNodes[0]), /正在执行备份，请等备份完成后再删除/);
});

test('备份管理三语 i18n（简中 / 繁中 / 英文）文案各自正确渲染', async (t) => {
  const hctl = await mountSection();
  t.after(hctl.cleanup);

  assert.match(nodeText(hctl.tree.root), /备份总占用/);

  await act(async () => {
    setLocalePreference('zh-Hant');
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.match(nodeText(hctl.tree.root), /備份總佔用/);
  assert.match(nodeText(hctl.tree.root), /磁碟剩餘/);

  await act(async () => {
    setLocalePreference('en');
    await new Promise((r) => setTimeout(r, 20));
  });
  const enText = nodeText(hctl.tree.root);
  assert.match(enText, /Total backup usage/);
  assert.match(enText, /Disk free space/);
  assert.match(enText, /after the next successful backup/);

  // 英文下打开最近一份的删除确认框。
  await hctl.click(hctl.rowButtons()[0]);
  const enDialog = nodeText(hctl.tree.root);
  assert.match(enDialog, /Delete this backup\?/);
  assert.match(enDialog, /most recent backup of its type/);

  // 英文下打开该类型唯一一份的删除确认框。
  await hctl.click(hctl.rowButtons()[2]);
  assert.match(nodeText(hctl.tree.root), /this type has no available backups/);
});

test('DataTab：空间跳过与备份失败分别显示原因，保留份数放在备份管理而非附件存储下', async () => {
  const baseProps = {
    specs: SETTINGS.filter((s) => s.group === 'data'),
    drafts: { 'backup.dailyKeep': '3', 'backup.upgradeKeep': '1' },
    disabled: false,
    onDraftChange: () => {},
    uploadsUsage: null,
    uploadsUsageError: '',
    onReloadUploadsUsage: () => {},
    backupError: '',
    trash: null,
    trashError: '',
    restoring: '',
    onReloadMaintenance: () => {},
    onRestoreFromTrash: () => {},
    backupList: sampleList,
  };

  const skipHtml = await renderUi(
    h(DataTab, {
      ...baseProps,
      backupState: {
        at: 1_700_000_000_000,
        ok: false,
        attemptAt: 1_700_000_100_000,
        note: '磁盘空间不足，本次每日备份已跳过',
        errorCode: 'insufficient_space',
        space: { requiredBytes: 3 * GB + 512 * MB, freeBytes: 200 * MB, maxFreeAfterCleanup: 900 * MB },
        includesUploads: true,
        retention: { keep: 3 },
      },
    }),
  );
  assert.match(skipHtml, /data-testid="backup-space-skip-reason"/);
  assert.match(skipHtml, /需要 3\.5 GB/);
  assert.match(skipHtml, /200 MB/);
  assert.match(skipHtml, /最多可清理到 900 MB/);
  assert.match(skipHtml, /还差 2\.6 GB/);
  assert.doesNotMatch(skipHtml, /\d{6,}\s*字节/, '界面空间提示不得出现原始字节数');

  const failHtml = await renderUi(
    h(DataTab, {
      ...baseProps,
      backupState: {
        at: 1_700_000_000_000,
        ok: false,
        attemptAt: 1_700_000_100_000,
        note: '备份失败：SQLITE_IOERR 模拟失败',
        errorCode: 'backup_failed',
        includesUploads: true,
        retention: { keep: 3 },
      },
    }),
  );
  assert.match(failHtml, /data-testid="backup-failure-reason"/);
  assert.match(failHtml, /模拟失败/);

  // 归属位置：uploads.quotaMb 在备份管理区块之前，backup.dailyKeep 输入框在备份管理区块内部。
  const sectionIdx = failHtml.indexOf('data-testid="backup-manage-section"');
  const quotaIdx = failHtml.indexOf('id="setting-uploads-quotaMb"');
  const dailyKeepIdx = failHtml.indexOf('id="setting-backup-dailyKeep"');
  assert.ok(sectionIdx > 0 && quotaIdx > 0 && dailyKeepIdx > sectionIdx, `区块顺序异常: ${quotaIdx}, ${sectionIdx}, ${dailyKeepIdx}`);
});

test('导入前备份含未识别内容时列表标注徽章，删除确认框提示手动清理且失败保留弹窗（#1229）', async (t) => {
  const dirtyStamp = '2026-12-30T01-00-00-000Z';
  const cleanStamp = '2026-12-30T02-00-00-000Z';
  const calls: Array<{ type: string; timestamp: string }> = [];
  const hctl = await mountSection({
    backupList: {
      ...sampleList,
      backups: [
        {
          type: 'import' as const,
          timestamp: dirtyStamp,
          at: Date.parse('2026-12-30T01:00:00.000Z'),
          bytes: 500,
          isLatest: true,
          hasUnrecognized: true,
          files: [
            { name: 'bot.db', bytes: 400 },
            { name: 'manifest.json', bytes: 100 },
          ],
        },
        {
          type: 'import' as const,
          timestamp: cleanStamp,
          at: Date.parse('2026-12-30T02:00:00.000Z'),
          bytes: 400,
          isLatest: false,
          files: [{ name: 'bot.db', bytes: 400 }],
        },
      ],
    },
    onDeleteBackup: async (type, timestamp) => {
      calls.push({ type, timestamp });
      throw new Error('导入前备份含未识别内容，已拒绝删除；请手动清理备份目录');
    },
  });
  t.after(hctl.cleanup);

  const badges = () => hctl.tree.root.findAll((n: any) => n.props?.['data-testid'] === 'backup-unrecognized-badge');
  const warnings = () => hctl.tree.root.findAll((n: any) => n.props?.['data-testid'] === 'delete-unrecognized-warning');

  assert.equal(badges().length, 1, '只有含未识别内容的备份显示徽章');
  assert.match(nodeText(badges()[0]), /含未识别内容/);
  assert.match(nodeText(hctl.rows()[0]), /含未识别内容/);
  assert.doesNotMatch(nodeText(hctl.rows()[1]), /含未识别内容/);

  // 干净目录的确认框不出现未识别内容提示。
  await hctl.click(hctl.rowButtons()[1]);
  assert.match(hctl.dialogText(), /删除这份备份？/);
  assert.equal(warnings().length, 0);

  // 含未识别内容目录的确认框展示手动清理提示，确认删除失败时弹窗与原因都保留。
  await hctl.click(hctl.rowButtons()[0]);
  assert.equal(warnings().length, 1);
  assert.match(nodeText(warnings()[0]), /自动删除将被拒绝，请手动清理备份目录/);

  await hctl.click(hctl.footerButton('删除'));
  assert.deepEqual(calls, [{ type: 'import', timestamp: dirtyStamp }]);
  assert.match(hctl.dialogText(), /删除这份备份？/, '删除被拒后确认弹窗保持打开');
  assert.equal(warnings().length, 1);
  const errNodes = hctl.tree.root.findAll((n: any) => n.props?.['data-testid'] === 'delete-backup-error');
  assert.equal(errNodes.length, 1);
  assert.match(nodeText(errNodes[0]), /请手动清理备份目录/);

  await act(async () => {
    setLocalePreference('en');
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.match(nodeText(badges()[0]), /Contains unrecognized items/);
  assert.match(nodeText(warnings()[0]), /refused.*clean up the directory manually/i);

  await act(async () => {
    setLocalePreference('zh-Hant');
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.match(nodeText(badges()[0]), /含未識別內容/);
  assert.match(nodeText(warnings()[0]), /請手動清理備份目錄/);
});
