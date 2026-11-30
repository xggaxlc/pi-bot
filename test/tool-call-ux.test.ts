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

const { mergeLiveProcessGroup, buildProcessGroupLayout } = await importWeb<{
  mergeLiveProcessGroup: (params: any) => any;
  buildProcessGroupLayout: (entries: any[], hidden: Set<number>, opts: { showThinking: boolean; showTools: boolean }) => any;
}>('lib/processGroup');
const { getToolInputSummary, formatToolInputView, hasToolArgsContent } = await importWeb<{
  getToolInputSummary: (toolName?: string, toolArgs?: Record<string, unknown>) => string;
  formatToolInputView: (toolName?: string, toolArgs?: Record<string, unknown>) => any;
  hasToolArgsContent: (toolArgs?: Record<string, unknown>, toolArgsChars?: number) => boolean;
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
    memoryDb: { indexChunk: () => {} },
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
    toolLabels: ['终端命令调用'],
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
    toolLabels: ['远程终端命令'],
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
  assert.ok(multiHtml.includes('远程终端命令'));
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
  assert.ok(dialogHtml.includes('远程终端命令'));
  assert.ok(dialogHtml.includes('@prod-01'));
  assert.ok(dialogHtml.includes('df -h /data'));
  assert.ok(dialogHtml.includes('/dev/sda1 50% /data'));
  assert.ok(dialogHtml.includes('第 2 步，共 2 步'));
  assert.ok(dialogHtml.includes('上一步'));
  assert.ok(dialogHtml.includes('下一步'));
  assert.ok(dialogHtml.includes('自动换行：开'));
  assert.ok(dialogHtml.includes('复制全文'));

  // 6. TopicHistoryDialog 不再对工具行暴露裸 toolName，统一走 getToolLabel
  const topicSrc = readWebSource('features/sidebar/TopicHistoryDialog.tsx');
  assert.ok(topicSrc.includes('getToolLabel(entry.toolName)'), 'TopicHistoryDialog 必须调用 getToolLabel');
  assert.equal(topicSrc.includes("${entry.toolName ?? '工具'}"), false, '不再回退裸工具名');
});
