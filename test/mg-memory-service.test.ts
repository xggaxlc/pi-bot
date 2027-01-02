import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/**
 * M-g 的对账（规格 §3：对账是验收，不是约定）。
 *
 * 这里断言的是**公开面**，不是业务行为：把类体里两格缩进、非 `private` 的方法名（含 `get` / `set`）抽出来，
 * 和搬移前 `232b842` 的清单逐名比对。搬走的方法在 `Platform` 上留一行转发，所以名字一个都不该少；
 * `MemoryService` 只该多出搬过去的那五个。正文有没有改字由 `git diff -w` 看，不由本测试看。
 *
 * 抽取规则（规格 §3 给的那段 grep，去掉语句行）：
 * - 只认**两格缩进**的行——方法内部的语句缩进更深，不会被抽进来；
 * - `private` / `constructor` 不算公开面；
 * - 语句行里 `for (` / `if (` / `return (` 这类也长成「名字 + 括号」，按关键字表剔掉。
 */

const repoRoot = path.resolve(import.meta.dirname, '..');

/** 语句开头会出现、但永远不会是方法名的关键字。 */
const STATEMENT_HEADS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'const',
  'let',
  'var',
  'await',
  'new',
  'throw',
  'do',
  'else',
  'try',
  'typeof',
  'delete',
  'void',
  'yield',
  'case',
  'function',
  'class',
  'super',
  'this',
]);

/** 类体两格缩进的方法 / 访问器声明。 */
const MEMBER_LINE = /^ {2}(?:async )?(?:static )?(?!private\s)(?!constructor\s*\()(?:(?:get|set)\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\(/;

/** 一个源文件里「类体两格缩进、非 private」的方法名（排序 + 去重）。 */
function publicMembers(relativePath: string): string[] {
  const names = new Set<string>();
  for (const line of fs.readFileSync(path.join(repoRoot, relativePath), 'utf8').split('\n')) {
    const head = line.trimStart().split(/[\s(]/)[0];
    if (STATEMENT_HEADS.has(head)) continue;
    const match = MEMBER_LINE.exec(line);
    if (match) names.add(match[1]);
  }
  return [...names].sort();
}

/**
 * `platform.ts` 的公开面，搬移前（`232b842`）抽出来的那一份；搬走的方法在原处留一行转发，所以名字一个不少。
 *
 * #655 删掉了 `saveUserProfile`（连带 `MemoryService` 上的同名方法）：写 `USER.md` 只剩
 * `PUT /api/memory/user` → `MemoryStore.replaceAll` 一条路，那条转发不再需要。删名字同样要改这里。
 *
 * R-18（D207）**加**了 `promptPreview`：开发者视图的一轮提示词读取，M-g 之后新增的公开方法。加名字要改这里，
 * 这是有意的刹车 —— 一次公开面变化必须在改的人眼前显形。
 *
 * R-17 段 2（D204）加了两个：`purgeBotConversations`（删 Bot 的级联）与 `applyTrashRetention`（回收站过期清理接库行）。
 *
 * D239 加了 `closeDecisionsAnsweredByText`：用户自己发消息后关闭该会话里还 open 的决定卡（只由发消息路由调）。
 *
 * D259 加了 `finalizeUserMessageCards`（发消息后关卡并把关卡的那句提到队列最前）与
 * `submitSecretRequest`（HTTP 提交凭据走同一套 hold / 优先投递）。
 *
 * todo UX 升级加了 `updateTodos`：给 `PATCH /api/threads/:conversationId/todos` 转调 `ConversationService.updateTodos`。
 *
 * `messageSubagent`：弹窗 / HTTP 路径向运行中的分身追加指示（`POST /api/subagents/:id/message`）。
 *
 * V-1 加了 `shareWorkspace`：`share_workspace` 写一条只显示的 `app.workspace-share` entry（逻辑在
 * `workspace-share.ts`，`Platform` 上只留一行转发）。
 *
 * 执行弹窗分页（长执行不再被「最新 200 条」截断）加了四个：`taskConversationId`（工单 / 分身的执行会话解析）、
 * `transcriptPage`（往更早一页一页翻）、`specEntry`（这条执行收到的首条指令，与窗口无关）、
 * `cursorBefore`（窗口最老一条之前的游标）。
 *
 * 排队消息回填主输入框编辑加了三个：`beginEditQueueItem`（原子撤出队列并返回完整载荷与原队列前后锚点）、
 * `reinsertQueueItem`（带既有/新暂存附件插回原队列位置，或空闲时直接发送）、`clearQueueEditDraft`（用户明确
 * 「保留在输入框 / 放弃」时清掉撤出时写的服务端留底）。
 */
const PLATFORM_PUBLIC = [
  'abortThread', 'acceptEnvironmentHostKey', 'allowThresholdCompaction', 'answerWorkDecision',
  'appendJournal', 'applyRetention', 'applyTrashRetention', 'applyUploadsRetention', 'applyWorkItemRetention',
  'archiveThread', 'assignExternalTask', 'assignTask', 'beginEditQueueItem', 'botStatuses', 'cancelQueueItem',
  'cancelScheduledTaskRun', 'cancelSubagent', 'cancelTask', 'clearQueueEditDraft', 'clearTaskDriver',
  'closeDecisionsAnsweredByText', 'closeEnvironmentConnection', 'continueTask', 'conversationBusy', 'createScheduledTask',
  'createTaskWorkerConversation', 'cursorBefore', 'decideApproval', 'decisionOf', 'deleteAttachment',
  'deleteScheduledTask', 'deleteScheduledTasksForBot', 'dispatchDepth', 'dmActivities',
  'editQueueItem', 'enqueueDmDistill', 'ensureDmThread', 'ensureHome',
  'evaluateCall', 'finalizeUserMessageCards', 'flushReceiptBatches', 'followScheduledRun', 'forgetEnvironmentHostKey',
  'getScheduledTask', 'getScheduledTaskRun', 'harnessInstance', 'historyPage',
  'initThread', 'interruptQueueItem', 'isBotDm', 'lastUserMessage',
  'listApprovals', 'listScheduledTaskRuns', 'listScheduledTasks', 'listSkillFiles',
  'listSkills', 'listThreads', 'liveState', 'markGlobal',
  'markTaskDriver', 'memoryView', 'messageSubagent', 'messageTask', 'pauseScheduledTask',
  'previewStopAll', 'probeEnvironment', 'promoteSkill', 'promptPreview', 'purgeBotConversations', 'readSkill', 'readSkillFile',
  'reconcileBoardTasks', 'reconcileSubagentRuns', 'refreshMemory', 'reinsertQueueItem', 'reloadModels',
  'reportToUser', 'requestApproval', 'resetThread', 'resumeScheduledTask',
  'runUploadsGcNow', 'saveBotOverrides', 'saveCompactionSettings', 'saveGlobalSettings',
  'saveModelCompaction', 'savePlugins', 'saveSecurity', 'saveSkill',
  'scanEnvironmentHostKey', 'scheduleTaskMemoryDistill', 'searchMemory',
  'sendBotMessage', 'sendExternalBotMessage', 'sendFile', 'sendUserMessage', 'sessionRead',
  'settleTasksOfDeletedBot', 'shareWorkspace', 'skillCatalog', 'specEntry', 'staleRunningWork', 'start',
  'startUploadsGc', 'steerQueueItem', 'stop', 'stopAllWork', 'submitSecretRequest',
  'subscribe', 'sweepReceiptsOnce', 'taskConversationId', 'tasks', 'thread',
  'threadService', 'topicStartSeq', 'topics', 'topicsPage', 'transcript', 'transcriptForTask', 'transcriptPage',
  'transcriptWindow', 'triggerScheduledTaskNow', 'unsubscribe', 'updateScheduledTask',
  'updateTaskProgress', 'updateTodos', 'uploadsUsage', 'whoIs',
];

/**
 * `MemoryStore` 的业务方法一个没动（规格 §3）。唯一新增的是 `setWriteListener`：记忆落盘之后要能让
 * SSE 推一条 `memory` 事件（工作台记忆卡片据此自动刷新），而 store 是唯一写路径、又不该知道 EventBus，
 * 所以由 `Platform` 注入一个回调（`test/memory-events.test.ts` 钉的就是这条链）。
 */
const MEMORY_STORE_PUBLIC = [
  'apply', 'deleteTopic', 'entriesRaw', 'fileFor',
  'history', 'limitsFor', 'listTopicFiles', 'ownerFor',
  'read', 'readTopic', 'reindex', 'replaceAll',
  'setLimitResolver', 'setProvider', 'setWriteListener', 'snapshot', 'undo',
  // 记忆系统升级 Phase 1（consolidate）：同一批写入共享 batchId 的作用域包装（consolidate-apply.ts 用）。
  'withBatch',
  'writeTopic',
];

/**
 * 搬进 `memory/service.ts` 的那几个；`searchMemoryDocs` / `searchChunks` 是 private，不在公开面上。
 *
 * 原本是五个（含 `saveUserProfile`），#655 之后是四个：那条写路径绕开了 `MemoryStore`，删掉了。
 */
const MEMORY_SERVICE_PUBLIC = [
  'memoryView', 'scheduleTaskMemoryDistill', 'searchMemory',
  'sessionRead',
];

test('Platform 的公开方法与搬移前逐名一致（M-g 只搬方法体，原处留转发）', () => {
  assert.deepEqual(publicMembers('src/runtime/platform.ts'), PLATFORM_PUBLIC);
});

test('MemoryStore 的公开方法与搬移前逐名一致（本项不改 store）', () => {
  assert.deepEqual(publicMembers('src/memory/store.ts'), MEMORY_STORE_PUBLIC);
});

test('MemoryService 的公开方法恰好是搬过去的那几个（#655 删掉 saveUserProfile 后剩四个）', () => {
  const members = publicMembers('src/memory/service.ts');
  assert.deepEqual(members, MEMORY_SERVICE_PUBLIC);
  assert.equal(members.length, 4);
});

test('memory/service.ts 不回指 platform.ts，也不 import 任何会话 / 协作 / 上传服务（成环即失败）', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'src/memory/service.ts'), 'utf8');
  const forbidden = ['platform', 'conversation-service', 'collab-service', 'uploads-service', 'work', 'scheduler'];
  const specifiers = [...source.matchAll(/from '([^']+)'/g)].map((match) => match[1]);
  for (const specifier of specifiers) {
    const base = path.basename(specifier, '.js');
    assert.ok(!forbidden.includes(base), `memory/service.ts 不该 import ${specifier}`);
  }
});
