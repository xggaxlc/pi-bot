/**
 * 工具调用可见性、输入参数展示、直播去重与放大弹窗全链路验证：
 * 1. `AssistantEntry` `toolCall.arguments` 自动映射为 `ThreadEntry.toolArgs`，无输出/延迟/跨页读取不断链；
 * 2. `client-entry` 小参数内联直出、超大参数走 `toolArgsChars` + `/content` 补全（冷缓存回溯前驱 AssistantEntry）；
 * 3. `liveFrom` 透传 `args`/`entryId` 与生成中 `toolCall` 预告，`mergeLiveProcessGroup` 按 `entryId` 去重；
 * 4. `toolDisplay`、`ProcessStepGroup`、`ToolExecutionCard`、`MessageRenderer` 与 `ProcessStepDetailDialog`（SSR）行为；
 * 5. `TopicHistoryDialog` 工具摘要使用中文标签而非裸工具名。
 */
import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { serve } from '@hono/node-server';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tool-call-ux-'));
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });

process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { createLiveView } = await import('../src/runtime/live-view.js');
const { projectClientThreadEntry } = await import('../src/runtime/client-entry.js');
const { sanitizeLiveToolArgs } = await import('../src/runtime/live-view-entry-helpers.js');

const { mergeLiveProcessGroup, buildProcessGroupLayout } = await importWeb<{
  mergeLiveProcessGroup: (params: any) => any;
  buildProcessGroupLayout: (entries: any[], hidden: Set<number>, opts: { showThinking: boolean; showTools: boolean }) => any;
}>('lib/processGroup');
const { getToolInputSummary, formatToolInputView, hasToolArgsContent, toolArgsNeedFetch, toolArgsIncompleteNotice } =
  await importWeb<{
    getToolInputSummary: (toolName?: string, toolArgs?: Record<string, unknown>) => string;
    formatToolInputView: (toolName?: string, toolArgs?: Record<string, unknown>) => any;
    hasToolArgsContent: (toolArgs?: Record<string, unknown>, toolArgsChars?: number) => boolean;
    toolArgsNeedFetch: (
      toolArgs?: Record<string, unknown>,
      toolArgsChars?: number,
      toolArgsTruncated?: boolean,
    ) => boolean;
    toolArgsIncompleteNotice: (input: {
      toolArgsChars?: number;
      toolArgsTruncated?: boolean;
      unavailable?: boolean;
    }) => string | null;
  }>('lib/toolDisplay');
const { mergeEntries } = await importWeb<{
  mergeEntries: (prev: any[], incoming: any[]) => any[];
}>('lib/entryOrder');
const { entriesEquivalent } = await importWeb<{
  entriesEquivalent: (a: readonly any[], b: readonly any[]) => boolean;
}>('app/appEventHelpers');
const { resetStore, store } = await importWeb<{
  resetStore: () => void;
  store: { get: () => any };
}>('store/state');
const { setConversationId, setEntries, patchEntryText } = await importWeb<{
  setConversationId: (cid: string | null) => void;
  setEntries: (entries: any[]) => void;
  patchEntryText: (entryId: string, text: string, cid?: string, toolArgs?: Record<string, unknown>) => void;
}>('app/appStore');
const { ProcessStepGroup } = await importWeb<{ ProcessStepGroup: any }>('features/chat/ProcessStepGroup');
const { ToolExecutionCard } = await importWeb<{ ToolExecutionCard: any }>('features/chat/ToolExecutionCard');
const { MessageRenderer } = await importWeb<{ MessageRenderer: any }>('features/chat/MessageRenderer');
const { ProcessStepDetailDialog } = await importWeb<{ ProcessStepDetailDialog: any }>(
  'features/chat/ProcessStepDetailDialog',
);

const listener = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
await new Promise<void>((resolve, reject) => {
  listener.once('listening', () => resolve());
  listener.once('error', reject);
});
const port = (listener.address() as AddressInfo).port;

after(async () => {
  listener.closeAllConnections?.();
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  await platform.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

async function getJson(urlPath: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    headers: { Origin: `http://127.0.0.1:${port}` },
  });
  return { status: res.status, body: await res.json() };
}

test('backend & /content: ToolResultEntry 自动关联 AssistantEntry.toolArgs，支持内联小参数与超大参数延迟补全', async () => {
  const bot = platform.store.createBot({ name: 'ToolUxBot' });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  const bigCode = `console.log("${'x'.repeat(2400)}")`;
  let silentBashId = '';
  let hugeWriteId = '';

  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(dm.id, {
      kind: 'app.chat',
      model: [{ role: 'user', content: '执行命令并写文件' }],
      data: { author: 'user', text: '执行命令并写文件', at: Date.now() },
    } as never);
    // 只有 toolCall、没有 text/thinking 的助手记录自身不展示，但必须把 arguments 传递给后续 tool-result。
    await tx.appendEntry(dm.id, {
      kind: 'pi.assistant',
      model: [
        {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'call_bash_silent', name: 'bash', arguments: { command: 'mkdir -p scratch/ux' } },
            { type: 'toolCall', id: 'call_write_big', name: 'write', arguments: { path: 'a.ts', content: bigCode } },
          ],
          stopReason: 'toolUse',
          timestamp: Date.now(),
        },
      ],
      data: { at: Date.now() },
    } as never);
    const bashRec = await tx.appendEntry(dm.id, {
      kind: 'pi.tool-result',
      model: [
        {
          role: 'toolResult',
          toolCallId: 'call_bash_silent',
          toolName: 'bash',
          content: [{ type: 'text', text: '' }],
          isError: false,
          durationMs: 18,
          timestamp: Date.now(),
        },
      ],
      data: { at: Date.now() },
    } as never);
    silentBashId = String(bashRec.id);

    const writeRec = await tx.appendEntry(dm.id, {
      kind: 'pi.tool-result',
      model: [
        {
          role: 'toolResult',
          toolCallId: 'call_write_big',
          toolName: 'write',
          content: [{ type: 'text', text: 'Successfully wrote a.ts' }],
          isError: false,
          durationMs: 9,
          timestamp: Date.now(),
        },
      ],
      data: { at: Date.now() },
    } as never);
    hugeWriteId = String(writeRec.id);
  }, BACKGROUND_CONTEXT);

  const threadRes = await getJson(`/api/threads/${encodeURIComponent(cid)}`);
  assert.equal(threadRes.status, 200);
  const bashEntry = (threadRes.body.entries as any[]).find((e) => e.id === silentBashId);
  const writeEntry = (threadRes.body.entries as any[]).find((e) => e.id === hugeWriteId);
  assert.ok(bashEntry, 'bash entry present');
  assert.ok(writeEntry, 'write entry present');
  assert.deepEqual(bashEntry.toolArgs, { command: 'mkdir -p scratch/ux' }, '小入参随首屏内联下发');
  assert.equal(bashEntry.toolArgsChars, undefined);
  assert.equal(writeEntry.toolArgs, undefined, '超过 2000 字符的入参从列表投影省略');
  assert.ok((writeEntry.toolArgsChars ?? 0) > 2000, '省略时保留 toolArgsChars');
  assert.equal(writeEntry.text, '', 'D264 tool 正文仍省略');

  // 单条 /content 读取：即使冷查（不依赖窗口预先预热），也能返回完整 text 与 toolArgs。
  const contentRes = await getJson(
    `/api/threads/${encodeURIComponent(cid)}/entries/${encodeURIComponent(hugeWriteId)}/content`,
  );
  assert.equal(contentRes.status, 200);
  assert.equal(contentRes.body.text, 'Successfully wrote a.ts');
  assert.deepEqual(contentRes.body.toolArgs, { path: 'a.ts', content: bigCode });

  // projectClientThreadEntry 单元测试边界
  const projectedSmall = projectClientThreadEntry({
    id: '1',
    conversationId: cid,
    kind: 'pi.tool-result',
    role: 'tool',
    toolName: 'remote_bash',
    toolArgs: { machine: 'prod', command: 'uptime' },
    text: 'up 10 days',
    ts: 1,
    seq: 1,
  });
  assert.deepEqual(projectedSmall.toolArgs, { machine: 'prod', command: 'uptime' });
  assert.equal(projectedSmall.toolArgsChars, undefined);
  assert.equal(projectedSmall.text, '');
  assert.equal(projectedSmall.textChars, 'up 10 days'.length);
});

test('liveFrom 与 mergeLiveProcessGroup：透传 args/entryId、预暴露生成中 toolCall 并消除多工具重复项', () => {
  const liveView = createLiveView({
    store: platform.store,
    models: platform.models,
    threads: { botIdOf: () => undefined },
    memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
    decisionOf: () => undefined,
  });

  // 1. 生成中已有 toolCall、live.tools 尚未开始时，预告 pending 工具与 args
  const preparingLive = liveView.liveFrom({
    conversation: { id: 88 },
    entries: [],
    docs: {
      'pi.live': {
        run: { taskId: 'r1', model: { provider: 'fake', id: 'm1' }, startedAt: 1, generation: 1 },
        generation: {
          message: {
            content: [
              { type: 'toolCall', id: 'call_prep', name: 'bash', arguments: { command: 'git status' } },
            ],
          },
        },
        tools: [],
      },
    },
  } as never);
  assert.equal(preparingLive.tools.length, 1);
  assert.equal(preparingLive.tools[0]?.status, 'pending');
  assert.deepEqual(preparingLive.tools[0]?.args, { command: 'git status' });

  // 2. 多工具执行期间：finished slot 携带 entryId，running sibling 携带 args
  const execLive = liveView.liveFrom({
    conversation: { id: 88 },
    entries: [
      {
        id: 100 as never,
        conversationId: 88 as never,
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls -la' } },
              { type: 'toolCall', id: 'c2', name: 'remote_bash', arguments: { machine: 'mac-mini', command: 'df -h' } },
            ],
          },
        ],
        data: {},
      },
    ],
    docs: {
      'pi.live': {
        run: { taskId: 'r1', model: { provider: 'fake', id: 'm1' }, startedAt: 1, generation: 1 },
        tools: [
          { callId: 'c1', name: 'bash', status: 'done', entry: 101 },
          { callId: 'c2', name: 'remote_bash', status: 'running', output: 'Filesystem ...' },
        ],
      },
    },
  } as never);

  assert.equal(execLive.tools[0]?.entryId, '101');
  assert.deepEqual(execLive.tools[0]?.args, { command: 'ls -la' });
  assert.deepEqual(execLive.tools[1]?.args, { machine: 'mac-mini', command: 'df -h' });

  // 3. mergeLiveProcessGroup 使用 entryId 去重：101 已进 trailingGroup，不再追加重复的 live-tool-c1！
  const trailingLayout = buildProcessGroupLayout(
    [
      {
        id: '101',
        conversationId: '88',
        kind: 'pi.tool-result',
        role: 'tool',
        toolName: 'bash',
        toolArgs: { command: 'ls -la' },
        text: 'README.md',
        ts: 1,
        seq: 101,
      },
    ],
    new Set(),
    { showThinking: true, showTools: true },
  );
  const trailingGroup = trailingLayout.anchors.get(0);
  const merged = mergeLiveProcessGroup({
    trailingGroup,
    liveTools: execLive.tools,
    showThinking: true,
    showTools: true,
    hasMainContent: false,
  });

  assert.equal(merged.items.length, 2, '已完成 101 不应被 live.tools 里的 done slot 重复渲染');
  assert.equal(merged.items[0]?.entryId, '101');
  assert.equal(merged.items[1]?.status, 'running');
  assert.deepEqual(merged.items[1]?.toolArgs, { machine: 'mac-mini', command: 'df -h' });
});

test('frontend store/merge/format: toolDisplay、mergeEntries 与 patchEntryText 保持 toolArgs 完整与幂等', () => {
  assert.equal(getToolInputSummary('bash', { command: 'ls src/plugins' }), '$ ls src/plugins');
  assert.equal(getToolInputSummary('remote_bash', { machine: 'prod', command: 'ps aux' }), '@prod $ ps aux');
  assert.equal(getToolInputSummary('bg_job_start', { command: 'npm run build' }), '$ npm run build');
  assert.equal(getToolInputSummary('read', { path: 'src/server.ts', offset: 20 }), 'src/server.ts:L20');
  assert.equal(hasToolArgsContent({ command: 'pwd' }, undefined), true);
  assert.equal(hasToolArgsContent(undefined, 2400), true);
  assert.equal(hasToolArgsContent({}, 0), false);

  const shellView = formatToolInputView('remote_bash', { machine: 'prod', command: 'uname -a', timeout: 30 });
  assert.deepEqual(shellView, {
    kind: 'shell',
    command: 'uname -a',
    machine: 'prod',
    timeoutSec: 30,
    workdir: undefined,
    extras: [],
  });
  assert.deepEqual(formatToolInputView('bg_job_start', { command: 'npm run build', cwd: 'web', waitSec: 30, timeout: 600 }), {
    kind: 'shell',
    command: 'npm run build',
    machine: undefined,
    timeoutSec: 600,
    workdir: undefined,
    extras: [
      { key: 'cwd', value: 'web' },
      { key: 'waitSec', value: '30' },
    ],
  });

  const existing = {
    id: 'e1',
    seq: 1,
    conversationId: 'c1',
    kind: 'pi.tool-result',
    role: 'tool',
    toolName: 'write',
    toolArgs: { path: 'a.ts', content: 'full' },
    text: 'ok',
    ts: 1,
  };
  const projected = {
    id: 'e1',
    seq: 1,
    conversationId: 'c1',
    kind: 'pi.tool-result',
    role: 'tool',
    toolName: 'write',
    toolArgsChars: 2500,
    text: '',
    textChars: 2,
    ts: 1,
  };
  const merged = mergeEntries([existing], [projected]);
  assert.deepEqual(merged[0].toolArgs, { path: 'a.ts', content: 'full' });
  assert.equal(merged[0].toolArgsChars, undefined);
  assert.equal(entriesEquivalent([existing], [{ ...existing, toolArgs: { path: 'b.ts' } }]), false);

  resetStore();
  setConversationId('c1');
  setEntries([projected]);
  patchEntryText('e1', 'ok', 'c1', { path: 'a.ts', content: 'full' });
  assert.deepEqual(store.get().threads.entries[0].toolArgs, { path: 'a.ts', content: 'full' });
  assert.equal(store.get().threads.entries[0].toolArgsChars, undefined);
  assert.equal(store.get().threads.entries[0].text, 'ok');
});

test('frontend UI & 放大弹窗: 展示命令输入、全新主题化面板、支持 ProcessStepDetailDialog 与 TopicHistoryDialog 中文标签', async () => {
  // 1. 无输出但有命令输入的工具，现在必须可展开详情并给出放大按钮；且使用主题 token 而非硬编码黑块
  const silentCmdGroup = {
    id: 'g-cmd',
    thinkingCount: 0,
    toolCount: 1,
    failedCount: 0,
    toolLabels: ['执行本地命令'],
    live: false,
    items: [
      {
        key: 't-silent',
        kind: 'tool',
        toolName: 'bash',
        toolArgs: { command: 'mkdir -p scratch/demo' },
        text: '',
        status: 'done',
      },
    ],
  };
  const singleHtml = await renderUi(h(ProcessStepGroup, { group: silentCmdGroup, defaultOpen: true }));
  assert.ok(singleHtml.includes('$ mkdir -p scratch/demo'), '单条工具应展示命令输入');
  assert.ok(singleHtml.includes('放大'), '应渲染放大查看入口');
  assert.ok(singleHtml.includes('无输出结果'), '静默成功命令给出清晰状态');
  assert.equal(singleHtml.includes('bg-[#191816]'), false, '不再渲染生硬黑块');

  // 2. 多步骤组中的 thinking 与 remote_bash 行均带预览与放大入口
  const multiGroup = {
    id: 'g-multi',
    thinkingCount: 1,
    toolCount: 1,
    failedCount: 0,
    toolLabels: ['执行远程命令'],
    live: false,
    items: [
      { key: 'th-1', kind: 'thinking', text: '先检查磁盘空间', status: 'done', durationMs: 1200 },
      {
        key: 'tl-1',
        kind: 'tool',
        toolName: 'remote_bash',
        toolArgs: { machine: 'prod-01', command: 'df -h /data' },
        text: '/dev/sda1 50% /data',
        status: 'done',
        durationMs: 42,
      },
    ],
  };
  const multiHtml = await renderUi(h(ProcessStepGroup, { group: multiGroup, defaultOpen: true }));
  assert.ok(multiHtml.includes('执行远程命令'));
  assert.ok(multiHtml.includes('@prod-01 $ df -h /data'));
  assert.ok(multiHtml.includes('aria-label="放大查看"'));

  // 3. ToolExecutionCard 展示输入与放大入口
  const cardHtml = await renderUi(
    h(ToolExecutionCard, {
      toolName: 'bash',
      toolArgs: { command: 'git status -s' },
      text: ' M README.md',
      status: 'success',
    }),
  );
  assert.ok(cardHtml.includes('$ git status -s'));
  assert.ok(cardHtml.includes('详情'));
  assert.ok(cardHtml.includes('aria-label="放大查看"'));

  // 4. MessageRenderer 思考块带放大按钮
  const mrHtml = await renderUi(
    h(MessageRenderer, {
      content: '正文结论',
      thinking: '详细推理步骤',
      showThinking: true,
    }),
  );
  assert.ok(mrHtml.includes('已完成深度思考'));
  assert.ok(mrHtml.includes('aria-label="放大查看"'));

  // 5. ProcessStepDetailDialog SSR：展示完整命令、输出、步骤切换与自动换行控制
  const dialogHtml = await renderUi(
    h(ProcessStepDetailDialog, {
      open: true,
      onOpenChange: () => {},
      items: multiGroup.items,
      initialIndex: 1,
    }),
  );
  assert.ok(dialogHtml.includes('执行远程命令'));
  assert.ok(dialogHtml.includes('@prod-01'));
  assert.ok(dialogHtml.includes('df -h /data'));
  assert.ok(dialogHtml.includes('/dev/sda1 50% /data'));
  assert.ok(dialogHtml.includes('第 2 步，共 2 步'));
  assert.ok(dialogHtml.includes('上一步'));
  assert.ok(dialogHtml.includes('下一步'));
  assert.ok(dialogHtml.includes('自动换行：开'));
  assert.ok(dialogHtml.includes('复制全文'));
  assert.ok(dialogHtml.includes('data-step-detail-body=""'), '放大弹窗 body 需带 data-step-detail-body 钩子');
  assert.equal(dialogHtml.includes('bg-[var(--bg-canvas)]'), false, '输出 pre 不再使用 --bg-canvas 灰底');
  assert.equal(dialogHtml.includes('bg-[color-mix(in_srgb,var(--bg-surface-2)_42%,var(--bg-surface))]'), false, '输入区外层底色需与弹窗统一');
  assert.equal(dialogHtml.includes('bg-[color-mix(in_srgb,var(--bg-surface-2)_65%,var(--bg-surface))]'), false, '子工具栏底色需与弹窗统一');
  assert.ok(dialogHtml.includes('bg-[var(--bg-elevated)]'), '弹窗主体与外框统一使用 --bg-elevated');
  const preMatch = dialogHtml.match(/<pre[^>]*class="([^"]*)"[^>]*>\/dev\/sda1/);
  assert.ok(preMatch?.[1]?.includes('bg-[var(--bg-surface)]'), '输出 pre 使用单层 --bg-surface');
  const footerMatch = dialogHtml.match(/<div class="([^"]*border-t border-\[var\(--border-subtle\)\][^"]*rounded-b-\[var\(--radius-xl\)\][^"]*)"/);
  assert.ok(footerMatch?.[1]?.includes('bg-[var(--bg-elevated)]'), 'DialogShell footer 需统一为 --bg-elevated');
  assert.equal(footerMatch?.[1]?.includes('bg-[var(--bg-surface)]'), false, 'DialogShell 不应同时保留默认 --bg-surface');

  // 6. TopicHistoryDialog 不再对工具行暴露裸 toolName，统一走 getToolLabel
  const topicSrc = readWebSource('features/sidebar/TopicHistoryDialog.tsx');
  assert.ok(topicSrc.includes('getToolLabel(entry.toolName,'), 'TopicHistoryDialog 必须调用 getToolLabel');
  assert.equal(topicSrc.includes("${entry.toolName ?? '工具'}"), false, '不再回退裸工具名');
});

test('#567 P2 截断参数显式标记：不进参数值、不被当完整值展示/复制，merge 只认完整参数', async () => {
  // 1. 服务端裁剪：只裁值，不把「共 N 字符」塞进参数里（前端会把它当原文复制走）
  const longCommand = 'y'.repeat(5000);
  const preview = sanitizeLiveToolArgs({ command: longCommand, machine: 'prod' });
  assert.equal(preview.truncated, true, '裁剪过必须显式标记');
  assert.equal(preview.chars, JSON.stringify({ command: longCommand, machine: 'prod' }).length);
  assert.equal((preview.args as any).command.length, 4000, '预览只留前 4000 字符');
  assert.equal((preview.args as any).command.includes('字符'), false, '参数值里不许再夹提示语');
  assert.equal((preview.args as any).machine, 'prod', '短字段原样保留');

  const small = sanitizeLiveToolArgs({ command: 'git status' });
  assert.equal(small.truncated, false);
  assert.deepEqual(small.args, { command: 'git status' });
  assert.ok(small.chars > 0, '未截断也给完整长度，前端可自行判断');
  assert.deepEqual(sanitizeLiveToolArgs(undefined), { truncated: false, chars: 0 });

  // 2. liveFrom 把标记透传出去：前端不靠猜
  const liveView = createLiveView({
    store: platform.store,
    models: platform.models,
    threads: { botIdOf: () => undefined },
    memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
    decisionOf: () => undefined,
  });
  const truncatedLive = liveView.liveFrom({
    conversation: { id: 99 },
    entries: [],
    docs: {
      'pi.live': {
        run: { taskId: 'r9', model: { provider: 'fake', id: 'm1' }, startedAt: 1, generation: 1 },
        generation: {
          message: {
            content: [{ type: 'toolCall', id: 'call_big', name: 'bash', arguments: { command: longCommand } }],
          },
        },
        tools: [{ callId: 'call_big', name: 'bash', status: 'running', entry: 501 }],
      },
    },
  } as never);
  const liveTool = truncatedLive.tools[0]!;
  assert.equal(liveTool.argsTruncated, true, 'live 行必须带 argsTruncated');
  assert.ok((liveTool.argsChars ?? 0) > 4000, '同时给完整长度');
  assert.equal(JSON.stringify(liveTool.args).includes('共 '), false, 'live 参数里没有提示语');

  // 3. mergeLiveProcessGroup 把标记落到 ProcessGroupItem 上
  const merged = mergeLiveProcessGroup({
    liveTools: truncatedLive.tools,
    showThinking: true,
    showTools: true,
    hasMainContent: false,
  });
  const liveItem = merged!.items[0]!;
  assert.equal(liveItem.toolArgsTruncated, true);
  assert.equal(liveItem.toolArgsChars, liveTool.argsChars);
  assert.equal(liveItem.toolArgs?.command.length, 4000, '预览值仍在（可以看个开头）');

  // 4. 纯判据：截断预览算「要补拉」，完整参数不算
  assert.equal(toolArgsNeedFetch(liveItem.toolArgs, liveItem.toolArgsChars, true), true);
  assert.equal(toolArgsNeedFetch({ command: 'ls' }, undefined, undefined), false);
  assert.equal(toolArgsNeedFetch(undefined, 2400, undefined), true);
  assert.equal(toolArgsNeedFetch(undefined, undefined, undefined), false);
  assert.equal(toolArgsIncompleteNotice({ toolArgsChars: 5000, toolArgsTruncated: true })?.includes('截断预览'), true);
  assert.equal(toolArgsIncompleteNotice({ unavailable: true }), '参数暂不可用，可重试');
  assert.equal(toolArgsIncompleteNotice({ toolArgsChars: 0 }), null);

  // 5. mergeEntries：existing 是截断预览时不许冒充完整参数；existing 完整时 incoming 的截断/省略都盖不掉它
  const truncatedEntry = {
    id: 'e9',
    seq: 9,
    conversationId: 'c9',
    kind: 'pi.tool-result',
    role: 'tool' as const,
    toolName: 'bash',
    toolArgs: { command: longCommand.slice(0, 4000) },
    toolArgsTruncated: true,
    toolArgsChars: 5000,
    text: '',
    ts: 1,
  };
  const incomingSameTruncated = { ...truncatedEntry, text: '', textChars: 12 };
  const keptTruncated = mergeEntries([truncatedEntry], [incomingSameTruncated])[0]!;
  assert.equal(keptTruncated.toolArgsTruncated, true, '截断标记必须留下，前端才知道该补拉');
  assert.equal(keptTruncated.toolArgsChars, 5000);

  const fullEntry = {
    ...truncatedEntry,
    toolArgs: { command: longCommand },
    toolArgsTruncated: undefined,
    toolArgsChars: undefined,
  };
  const keptFull = mergeEntries([fullEntry], [incomingSameTruncated])[0]!;
  assert.deepEqual(keptFull.toolArgs, { command: longCommand }, '完整参数不被截断投影盖掉');
  assert.equal(keptFull.toolArgsTruncated, undefined);
  assert.equal(keptFull.toolArgsChars, undefined);

  // 6. entriesEquivalent 认这个标记：只差截断与否也必须判「变了」
  assert.equal(entriesEquivalent([fullEntry as any], [incomingSameTruncated as any]), false);

  // 7. 补到真值后两个标记都要清掉（否则 UI 永远显示「参数不完整」）
  resetStore();
  setConversationId('c9');
  setEntries([truncatedEntry as any]);
  patchEntryText('e9', '', 'c9', { command: longCommand });
  assert.deepEqual(store.get().threads.entries[0].toolArgs, { command: longCommand });
  assert.equal(store.get().threads.entries[0].toolArgsTruncated, undefined);
  assert.equal(store.get().threads.entries[0].toolArgsChars, undefined);

  // 8. SSR：弹窗对截断参数给提示、且**不提供复制**（复制截断值 = 给用户假参数）
  const dialogHtml = await renderUi(
    h(ProcessStepDetailDialog, {
      open: true,
      onOpenChange: () => {},
      items: [{ ...liveItem, entryId: '501', conversationId: 'c9', status: 'done' }],
      initialIndex: 0,
    }),
  );
  assert.ok(dialogHtml.includes('截断预览'), '弹窗必须说明这只是截断预览');
  assert.equal(dialogHtml.includes('复制入参'), false, '截断值不许复制');
  assert.equal(dialogHtml.includes('复制命令'), false, '截断命令同样不许复制');
  assert.equal(dialogHtml.includes('复制全文'), false, '没有完整参数时也不给「复制全文」');

  // 9. SSR：过程组单条工具行同样标注截断
  const groupHtml = await renderUi(
    h(ProcessStepGroup, {
      group: {
        id: 'g-trunc',
        thinkingCount: 0,
        toolCount: 1,
        failedCount: 0,
        toolLabels: ['执行本地命令'],
        live: true,
        items: [{ ...liveItem, entryId: '501', conversationId: 'c9', status: 'done' }],
      },
      defaultOpen: true,
    }),
  );
  assert.ok(groupHtml.includes('截断预览'), '过程组里也要标注');
  assert.equal(groupHtml.includes('复制命令'), false);
});

test('超长参数保留 toolArgsPreview：保持 toolArgs 省略与补拉语义的同时，列表仍展示标签细化与单行摘要', async () => {
  const longScript = `echo start\n${'x'.repeat(2400)}`;
  const projectedRemote = projectClientThreadEntry({
    id: 'p-remote',
    conversationId: 'c-prev',
    kind: 'pi.tool-result',
    role: 'tool',
    toolName: 'remote_bash',
    toolArgs: { machine: 'mac', command: longScript },
    text: 'done',
    ts: 1,
    seq: 1,
  });
  assert.equal(projectedRemote.toolArgs, undefined, '超长 toolArgs 仍必须省略');
  assert.ok((projectedRemote.toolArgsChars ?? 0) > 2000);
  assert.equal(projectedRemote.toolArgsPreview?.machine, 'mac');
  assert.ok(String(projectedRemote.toolArgsPreview?.command ?? '').startsWith('echo start'));
  assert.equal(toolArgsNeedFetch(projectedRemote.toolArgs, projectedRemote.toolArgsChars, projectedRemote.toolArgsTruncated), true);

  const projectedSubagent = projectClientThreadEntry({
    id: 'p-sa',
    conversationId: 'c-prev',
    kind: 'pi.tool-result',
    role: 'tool',
    toolName: 'spawn_subagent',
    toolArgs: { continueId: 'sa99', title: '补充排查日志', spec: 's'.repeat(2400) },
    text: '已通知分身',
    ts: 2,
    seq: 2,
  });
  assert.equal(projectedSubagent.toolArgs, undefined);
  assert.equal(projectedSubagent.toolArgsPreview?.continueId, 'sa99');

  const layout = buildProcessGroupLayout([projectedRemote, projectedSubagent], new Set(), {
    showThinking: true,
    showTools: true,
  });
  const group = layout.anchors.get(0);
  assert.ok(group);
  assert.deepEqual(group.toolLabels, ['执行远程命令', '给分身发消息']);

  const html = await renderUi(h(ProcessStepGroup, { group, defaultOpen: true }));
  assert.ok(html.includes('@mac $ echo start'), '超长远程命令在未展开时也能显示摘要');
  assert.ok(html.includes('给分身发消息'));
  assert.ok(html.includes('#sa99 · 补充排查日志'));

  // 补拉或 mergeEntries 拿到完整 toolArgs 后，清理 toolArgsPreview
  resetStore();
  setConversationId('c-prev');
  setEntries([projectedRemote]);
  patchEntryText('p-remote', 'done', 'c-prev', { machine: 'mac', command: longScript });
  assert.equal(store.get().threads.entries[0].toolArgsPreview, undefined);
  assert.deepEqual(store.get().threads.entries[0].toolArgs, { machine: 'mac', command: longScript });
  assert.equal(
    entriesEquivalent([projectedRemote], [{ ...projectedRemote, toolArgsPreview: { machine: 'prod', command: 'ls' } }]),
    false,
  );
  const fullEntry = { ...projectedRemote, toolArgs: { machine: 'mac', command: longScript } };
  delete (fullEntry as any).toolArgsChars;
  delete (fullEntry as any).toolArgsPreview;
  const merged = mergeEntries([fullEntry], [projectedRemote]);
  assert.equal(merged[0].toolArgsPreview, undefined);
  assert.deepEqual(merged[0].toolArgs, { machine: 'mac', command: longScript });
});

test('getToolInputSummary：覆盖分身续用、记忆、传话、步骤清单与通用包装 title 降权', () => {
  assert.equal(
    getToolInputSummary('spawn_subagent', { continueId: 'sa-12', spec: '继续跑测试' }),
    '#sa-12 · 继续跑测试',
  );
  assert.equal(
    getToolInputSummary('memory', { action: 'add', scope: 'user', content: '偏好直给结论' }),
    '用户共享记忆 · 偏好直给结论',
  );
  assert.equal(
    getToolInputSummary('send_message', { to: 'pi-bot-pm', text: 'PR 已提交' }),
    'pi-bot-pm · PR 已提交',
  );
  assert.equal(
    getToolInputSummary('acp_plan', {
      title: 'Run update_steps',
      steps: [
        { title: '第一步', status: 'done' },
        { title: '第二步', status: 'in_progress' },
      ],
    }),
    '进行中：第二步（1/2）',
  );
  assert.equal(
    getToolInputSummary('mcp_playwright__navigate', {
      title: 'Run mcp_playwright__navigate',
      url: 'https://example.com/docs',
    }),
    'https://example.com/docs',
  );
  assert.equal(
    getToolInputSummary('acp_ask', {
      title: 'Run ask_question',
      questions: [{ question: '是否继续合并？' }],
    }),
    '是否继续合并？',
  );
});

test('getToolInputSummary：report_to_user 不重复正文预览，决定卡展示选项/问题数', () => {
  assert.equal(getToolInputSummary('report_to_user', { kind: 'progress', text: '收到。两件事已办' }), '');
  assert.equal(
    getToolInputSummary('report_to_user', {
      kind: 'decision',
      text: '按哪个改？',
      options: [{ label: 'A' }, { label: 'B' }],
    }),
    '2 个选项',
  );
  assert.equal(
    getToolInputSummary('report_to_user', {
      kind: 'decision',
      text: '请确认',
      questions: [{ prompt: 'q1', options: [{ label: 'A' }, { label: 'B' }] }],
    }),
    '1 个问题',
  );
});
