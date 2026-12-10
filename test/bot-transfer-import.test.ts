/**
 * Bot 批量导入（跨实例迁移 v1）：预览 / 提交 / 会话重建 / 安全 / 部分失败。
 *
 * 判据（规格 §7）：
 * 1. 往返：导出 → 导入 → 设置 / 记忆 / 技能 / DM 会话齐全，entry 数一致，能拿到导入后的 DM。
 * 2. 冲突自动改名（`-2`），原 Bot 一行不动；`defaultEnv` 清空、权限字段不落 `bot.yaml`；
 *    workspace / group 不存在降级为 null + warning；目标实例的 USER.md 不动。
 * 3. 安全：路径穿越 / 绝对路径 / 反斜杠 / 重复路径 / zip 炸弹 / 文件数 / 版本不匹配 / 包内密钥 / token 单次使用与过期。
 * 4. 部分失败：一只坏不影响其它只；失败的那一只只清理自己新建的目录与会话。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { parse as parseYaml } from 'yaml';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-transfer-import-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = path.join(data, 'models.json');
fs.writeFileSync(process.env.PI_MODELS_PATH, JSON.stringify({ providers: {} }));

const { app, platform } = await import('../src/server.js');
const {
  BotTransferError,
  IMPORT_BACKUP_KEEP,
  pruneImportBackups,
  sweepTransferTmpOnStartup,
  transferTmpDir,
  TransferSessions,
} = await import('../src/runtime/bot-transfer-import.js');
const { currentPiBotVersion } = await import('../src/runtime/bot-transfer-export.js');
const { createZip, crc32 } = await import('../src/util/zip.js');
const { readBundleZip } = await import('../src/util/zip-read.js');
const { botDir } = await import('../src/config.js');
const { threadIndexRows } = await import('../src/db/thread-index.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { BOT_TRANSFER_TOKEN_TTL_MS, isSecretKeyName } = await import('../src/contracts/bot-transfer.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const HOST_HEADERS = { origin: 'http://localhost:3400', host: 'localhost:3400' };

// 目标实例本来就有一份 USER.md：导入**不能**动它。
const USER_PROFILE = '# 用户画像\n\n- 目标实例原样保留\n';
fs.writeFileSync(path.join(data, 'USER.md'), USER_PROFILE, 'utf-8');

/** 往会话里追加一条 entry，不经过模型。 */
async function appendEntry(
  conversationId: unknown,
  draft: { kind: string; model?: unknown; data?: unknown; head?: unknown; edits?: unknown },
): Promise<unknown> {
  return await platform.harnessInstance.commit(async (tx) => {
    const record = await tx.appendEntry(conversationId as never, draft as never);
    return record.id;
  }, BACKGROUND_CONTEXT);
}

/** 一个会话的全部 entry（按 id 升序）。 */
async function readEntries(conversationId: string): Promise<Record<string, unknown>[]> {
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(conversationId), BACKGROUND_CONTEXT);
  assert.ok(conversation, `会话 ${conversationId} 不存在`);
  const page = await conversation.entries({ order: 'ascending' }, 500, undefined, BACKGROUND_CONTEXT);
  return page.items as unknown as Record<string, unknown>[];
}

async function exportZip(ids: string[]): Promise<Buffer> {
  const response = await app.request('http://localhost:3400/api/bots/export', {
    method: 'POST',
    headers: { ...HOST_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
  assert.equal(response.status, 200, `导出失败：${await response.clone().text()}`);
  return Buffer.from(await response.arrayBuffer());
}

async function previewZip(zip: Buffer): Promise<{ status: number; body: Record<string, any> }> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(zip)], { type: 'application/zip' }), 'bundle.zip');
  const response = await app.request('http://localhost:3400/api/bots/transfer/preview', {
    method: 'POST',
    headers: HOST_HEADERS,
    body: form,
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

async function commitToken(token: string, confirm = true): Promise<{ status: number; body: Record<string, any> }> {
  const response = await app.request('http://localhost:3400/api/bots/transfer/commit', {
    method: 'POST',
    headers: { ...HOST_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ token, confirm }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

/** 一只「结构完整」的包内 Bot（SOUL 一份、无记忆 / 技能 / 会话）。 */
function simpleBot(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: `包内 ${id}`,
    title: '',
    avatar: { icon: 'bot', color: '#10b981', shape: 'squircle' },
    model: null,
    fallbackModel: null,
    thinkingLevel: null,
    group: null,
    workspace: null,
    soul: `bots/${id}/SOUL.md`,
    memory: null,
    skills: null,
    conversations: [],
    ...overrides,
  };
}

function zipPackage(
  bots: Record<string, unknown>[],
  extraFiles: { path: string; data: string | Buffer }[] = [],
  bundleOverrides: Record<string, unknown> = {},
): Buffer {
  return createZip([
    {
      path: 'bundle.json',
      data: JSON.stringify({
        schemaVersion: 1,
        piBotVersion: currentPiBotVersion(),
        exportedAt: new Date().toISOString(),
        options: { memory: true, skills: true, conversations: true },
        bots,
        ...bundleOverrides,
      }),
    },
    ...extraFiles,
  ]);
}

/**
 * 一个最小的 raw zip 写入器（store 方法）：`createZip` 不写目录项，而「标准工具重打包」正是 M1 的对照。
 * 目录项 = 名字以 `/` 结尾 + 外部属性 `S_IFDIR`（`zip -r` / Python zipfile 都是这个形状）。
 */
function rawZip(
  entries: { name: string; data: Buffer | string; externalAttrs?: number; versionMadeBy?: number }[],
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
    const sum = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(raw.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, raw);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(entry.versionMadeBy ?? 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(raw.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((entry.externalAttrs ?? 0) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + raw.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

// ------------------------------------------------------------------ 往返

const source = platform.store.createBot({
  name: '往返源',
  title: '迁移用的源 Bot',
  soul: '# 往返源\n\n只回答一句话。\n',
  model: { provider: 'team-gateway', modelId: 'glm-5.3' },
  fallbackModel: 'team-gateway/glm-5.3',
  thinkingLevel: 'medium',
});
const sourceDir = botDir(source.id);
fs.writeFileSync(path.join(sourceDir, 'memory', 'MEMORY.md'), '- 用户喜欢短回答\n\n<!-- topics -->\n', 'utf-8');
fs.mkdirSync(path.join(sourceDir, 'memory', 'topics'), { recursive: true });
fs.writeFileSync(path.join(sourceDir, 'memory', 'topics', 'demo.md'), '主题：迁移\n', 'utf-8');
fs.mkdirSync(path.join(sourceDir, 'skills', 'demo-skill', 'scripts'), { recursive: true });
fs.writeFileSync(
  path.join(sourceDir, 'skills', 'demo-skill', 'SKILL.md'),
  '---\nname: demo-skill\ndescription: 演示技能\n---\n\n按步骤做。\n',
  'utf-8',
);
fs.writeFileSync(path.join(sourceDir, 'skills', 'demo-skill', 'scripts', 'run.sh'), 'echo demo\n', 'utf-8');

const sourceDm = await platform.ensureDmThread(source.id);
const firstEntry = await appendEntry(sourceDm.id, {
  kind: 'app.chat',
  model: [{ role: 'user', content: [{ type: 'text', text: '第一条：你好' }] }],
  data: { text: '第一条：你好', author: 'user' },
});
await appendEntry(sourceDm.id, {
  kind: 'app.chat',
  model: [
    {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', image: 'AAAA', mimeType: 'image/png' },
      ],
    },
  ],
  data: {
    text: '看图',
    author: 'user',
    attachments: [{ name: 'a.png', kind: 'image', url: '/uploads/a.png' }],
  },
});
await appendEntry(sourceDm.id, {
  kind: 'app.chat',
  head: 'self',
  edits: [{ target: firstEntry, action: 'omit' }],
  model: [{ role: 'assistant', content: [{ type: 'text', text: '收到' }] }],
  data: { text: '收到', author: 'assistant' },
});

test('往返：预览 → 提交 → 新 id、记忆 / 技能 / DM 会话齐全，原 Bot 不动', async () => {
  const zip = await exportZip([source.id]);
  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.source.piBotVersion, currentPiBotVersion());
  assert.equal(preview.body.bots.length, 1);
  const planned = preview.body.bots[0];
  assert.equal(planned.sourceId, source.id);
  assert.equal(planned.targetId, `${source.id}-2`, '目标已有同 id，应改名为 -2');
  assert.equal(planned.renamed, true);
  assert.deepEqual(planned.counts, { memoryFiles: 2, skills: 1, conversations: 1, entries: 3 });
  assert.ok(planned.warnings.some((line: string) => line.includes('权限设置未导入')));
  assert.ok(planned.warnings.some((line: string) => line.includes('附件 2 个未导入')));
  assert.ok(
    !planned.warnings.some((line: string) => line.includes('上下文覆盖')),
    `head / edits 都能重映射，不该报丢弃：${planned.warnings.join(' / ')}`,
  );
  assert.ok(typeof preview.body.token === 'string' && preview.body.token.length >= 32);
  assert.ok(preview.body.expiresAt > Date.now());
  assert.ok(preview.body.warnings.some((line: string) => line.includes('USER.md')));

  // 二次确认：没 confirm 就不动。
  const noConfirm = await commitToken(preview.body.token, false);
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.body.code, 'confirm_required');

  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.deepEqual(committed.body.created, [{ sourceId: source.id, targetId: `${source.id}-2` }]);
  assert.deepEqual(committed.body.failed, []);
  assert.deepEqual(committed.body.skipped, []);
  const backup = committed.body.backup as string;
  assert.ok(backup.startsWith(path.join(data, 'backups', 'import-')), backup);
  for (const file of ['bot.db', 'runtime.db', 'manifest.json']) {
    assert.ok(fs.existsSync(path.join(backup, file)), `备份目录缺 ${file}`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(backup, 'manifest.json'), 'utf-8')) as Record<string, any>;
  assert.equal(manifest.sourceVersion, currentPiBotVersion());
  assert.deepEqual(manifest.bots, [{ id: source.id, name: source.name }]);

  // 新 Bot：人格与显示字段过来了，权限 / 环境 / 并发一个都没带。
  const imported = platform.store.getBot(`${source.id}-2`);
  assert.ok(imported, '导入后的 Bot 不存在');
  assert.equal(imported!.name, source.name);
  assert.equal(imported!.title, '迁移用的源 Bot');
  assert.deepEqual(imported!.model, { provider: 'team-gateway', modelId: 'glm-5.3' });
  assert.equal(imported!.fallbackModel, 'team-gateway/glm-5.3');
  assert.equal(imported!.thinkingLevel, 'medium');
  assert.equal(imported!.group, null);
  assert.equal((imported as unknown as Record<string, unknown>).workspace, undefined);
  assert.equal(imported!.defaultEnv, undefined);
  const yaml = parseYaml(fs.readFileSync(path.join(botDir(imported!.id), 'bot.yaml'), 'utf-8')) as Record<string, unknown>;
  for (const forbidden of ['security', 'approvalMode', 'plugins', 'maxDepth', 'defaultEnv', 'locked', 'pinned', 'sortOrder']) {
    assert.equal(forbidden in yaml, false, `bot.yaml 里不该有 ${forbidden}`);
  }
  assert.equal(platform.store.readSoul(imported!.id), '# 往返源\n\n只回答一句话。\n');

  // 记忆 / 技能按原样落在新目录里。
  assert.equal(
    fs.readFileSync(path.join(botDir(imported!.id), 'memory', 'MEMORY.md'), 'utf-8'),
    '- 用户喜欢短回答\n\n<!-- topics -->\n',
  );
  assert.equal(fs.readFileSync(path.join(botDir(imported!.id), 'memory', 'topics', 'demo.md'), 'utf-8'), '主题：迁移\n');
  assert.equal(
    fs.readFileSync(path.join(botDir(imported!.id), 'skills', 'demo-skill', 'scripts', 'run.sh'), 'utf-8'),
    'echo demo\n',
  );

  // USER.md 原样：不覆盖、不合并。
  assert.equal(fs.readFileSync(path.join(data, 'USER.md'), 'utf-8'), USER_PROFILE);

  // DM 会话：条数一致、kind 保留；head / edits 按包内 ref 重映射到目标实例的新 entry id。
  const importedDm = await platform.ensureDmThread(imported!.id);
  const entries = await readEntries(String(importedDm.id));
  assert.equal(entries.length, 3);
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ['app.chat', 'app.chat', 'app.chat'],
  );
  assert.equal((entries[0]!.data as { text: string }).text, '第一条：你好');
  // 第 3 条是 `head: 'self'`（ResetEntry 的形状）：pi-durable 会把它落成它自己的新 id。
  assert.equal(entries[2]!.head, entries[2]!.id, "head: 'self' 必须保留（指向自己），不能换成源 id 或丢掉");
  const edits = entries[2]!.edits as { target: unknown; action: string }[];
  assert.equal(edits.length, 1);
  assert.equal(edits[0]!.action, 'omit');
  assert.equal(edits[0]!.target, entries[0]!.id, 'edits.target 没重映射到目标实例对应 entry 的新 id');
  assert.notEqual(edits[0]!.target, firstEntry, 'edits.target 还是源实例的 id');
  const rows = threadIndexRows(platform.db.db, { botId: imported!.id, kind: 'dm' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.conversationId, String(importedDm.id));

  // 原 Bot 一行不动。
  assert.equal(platform.store.readSoul(source.id), '# 往返源\n\n只回答一句话。\n');
  assert.equal((await readEntries(String(sourceDm.id))).length, 3);
});

test('会话重建：compaction 的 head 与 edits.target 重映射到目标实例的新 entry id（不是源 id）', async () => {
  const entries = [
    { kind: 'app.chat', ref: 'e1', data: { text: '第一句', author: 'user' } },
    // ResetEntry 固定 `head: 'self'`：必须原样保留。
    { kind: 'pi.reset', ref: 'e2', head: 'self' },
    { kind: 'app.chat', ref: 'e3', data: { text: '第三句', author: 'assistant' } },
    { kind: 'app.chat', ref: 'e4', data: { text: '第四句', author: 'user' } },
    // 压缩保留的第一条是 e3（第 3 条 entry）：head 丢了或被写成源 id，被压掉的历史就会重新进入模型上下文。
    {
      kind: 'pi.compaction',
      ref: 'e5',
      head: 'e3',
      edits: [
        { target: 'e1', action: 'omit' },
        { target: 'e4', action: 'replace', messages: [{ role: 'user', content: [{ type: 'text', text: '摘要替代' }] }] },
      ],
      model: [{ role: 'user', content: [{ type: 'text', text: '压缩摘要' }] }],
      data: { reason: 'manual' },
    },
  ];
  const zip = zipPackage(
    [
      simpleBot('rehead', {
        conversations: [
          {
            id: '7',
            title: '主对话',
            entries: entries.length,
            path: 'bots/rehead/conversations/7.json',
            dropped: { attachments: 0, head: 2, edits: 2 },
          },
        ],
      }),
    ],
    [
      { path: 'bots/rehead/SOUL.md', data: '# 重映射\n' },
      { path: 'bots/rehead/conversations/7.json', data: JSON.stringify({ id: '7', entries }) },
    ],
  );

  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.ok(
    !preview.body.bots[0].warnings.some((line: string) => line.includes('上下文覆盖')),
    `全部能重映射时不该报丢弃：${preview.body.bots[0].warnings.join(' / ')}`,
  );
  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.deepEqual(committed.body.failed, []);

  const imported = platform.store.getBot('rehead');
  assert.ok(imported, '导入后的 Bot 不存在');
  const importedDm = await platform.ensureDmThread(imported!.id);
  const rows = await readEntries(String(importedDm.id));
  assert.equal(rows.length, 5);
  const [first, reset, third, fourth, compaction] = rows;
  assert.equal(reset!.head, reset!.id, "ResetEntry 的 head: 'self' 必须原样保留（指向自己）");
  assert.equal(compaction!.kind, 'pi.compaction');
  assert.equal(compaction!.head, third!.id, 'compaction.head 没指向目标实例里对应 entry 的新 id');
  assert.equal(typeof compaction!.head, 'number', 'head 落库应该是 pi-durable 的数字 id');
  const edits = compaction!.edits as { target: unknown; action: string; messages?: unknown[] }[];
  assert.equal(edits.length, 2);
  assert.equal(edits[0]!.target, first!.id, 'edits.target 没重映射到新 id');
  assert.equal(edits[0]!.action, 'omit');
  assert.equal(edits[1]!.target, fourth!.id);
  assert.equal(edits[1]!.action, 'replace');
  assert.deepEqual(
    edits[1]!.messages,
    [{ role: 'user', content: [{ type: 'text', text: '摘要替代' }] }],
    'edits.replace 的 messages 不该在重映射时丢掉',
  );

  // 真正的判据：压缩边界在目标实例里生效 —— 活动上下文从 head 指向的 entry 开始，
  // 被压掉的前两条（e1 / e2）不再回到模型上下文（旧缺陷就是这里退化成全量历史）。
  const handle = await platform.harnessInstance.conversation(
    conversationIdOf(String(importedDm.id)),
    BACKGROUND_CONTEXT,
  );
  const view = await handle!.context(BACKGROUND_CONTEXT);
  assert.equal(view.head?.id, compaction!.id, '活动上下文里没有压缩 head 标记');
  assert.deepEqual(
    view.entries.map((entry) => entry.id),
    [compaction!.id, third!.id, fourth!.id],
    '活动上下文不是「压缩摘要 + 保留的 entry」：被压掉的历史又回到上下文里了',
  );
});

test('head / edits 引用的 entry 不在包里：逐条丢弃并计入 warnings（预览与结果都要说）', async () => {
  const zip = zipPackage(
    [
      simpleBot('lostref', {
        conversations: [
          {
            id: '5',
            title: '主对话',
            entries: 4,
            path: 'bots/lostref/conversations/5.json',
            // 新格式包里这两个计数只是「待重映射条数」：真正的丢弃数要按包内容算（2 条 head / 1 条 edits）。
            dropped: { attachments: 0, head: 1, edits: 2 },
          },
        ],
      }),
    ],
    [
      { path: 'bots/lostref/SOUL.md', data: '# 引用丢了\n' },
      {
        path: 'bots/lostref/conversations/5.json',
        data: JSON.stringify({
          id: '5',
          entries: [
            { kind: 'app.chat', ref: 'a', data: { text: '一' } },
            {
              kind: 'pi.compaction',
              ref: 'b',
              // head 指向包里没有的 entry（比如被截断的旧历史）：丢这条 head 并计数。
              head: 'missing',
              edits: [
                { target: 'missing', action: 'omit' },
                { target: 'a', action: 'omit' },
              ],
              data: { reason: 'manual' },
            },
            // 指向后面 entry 的 head 同样映射不到：顺序重建不回头看。
            { kind: 'app.chat', ref: 'c', head: 'd', data: { text: '三' } },
            { kind: 'app.chat', ref: 'd', data: { text: '四' } },
          ],
        }),
      },
    ],
  );

  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const perBot = preview.body.bots[0].warnings.join('\n');
  assert.match(perBot, /丢弃 2 条上下文覆盖（head）与 1 条编辑记录（edits）/, `逐只警告不对：${perBot}`);
  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.ok(
    committed.body.warnings.some((line: string) => line.includes('丢弃 2 条上下文覆盖（head）与 1 条编辑记录（edits）')),
    `结果里没说丢了多少：${committed.body.warnings.join(' / ')}`,
  );

  const imported = platform.store.getBot('lostref');
  assert.ok(imported, '导入后的 Bot 不存在');
  const rows = await readEntries(String((await platform.ensureDmThread(imported!.id)).id));
  assert.equal(rows[1]!.head, undefined, '映射不到的 head 必须省略（不能把源 ref 写进新库）');
  const kept = rows[1]!.edits as { target: unknown }[];
  assert.equal(kept.length, 1, '映射不到的 edits 应逐条丢，能映射的要保留');
  assert.equal(kept[0]!.target, rows[0]!.id, '能映射的 edits.target 没重映射');
  assert.equal(rows[2]!.head, undefined, '指向后面 entry 的 head 同样映射不到');
});

test('老包（没有 ref / head / edits）仍然照常导入，条目内容一字不差', async () => {
  const entries = [
    { kind: 'app.chat', data: { text: '老包一' } },
    { kind: 'pi.compaction', data: { reason: 'threshold' } },
    { kind: 'pi.reset' },
  ];
  const zip = zipPackage(
    [
      simpleBot('oldpkg', {
        conversations: [
          {
            id: '3',
            title: '旧',
            entries: 3,
            path: 'bots/oldpkg/conversations/3.json',
            dropped: { attachments: 0, head: 0, edits: 0 },
          },
        ],
      }),
    ],
    [
      { path: 'bots/oldpkg/SOUL.md', data: '# 老包\n' },
      { path: 'bots/oldpkg/conversations/3.json', data: JSON.stringify({ id: '3', entries }) },
    ],
  );
  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.deepEqual(committed.body.failed, []);

  const imported = platform.store.getBot('oldpkg');
  assert.ok(imported, '导入后的 Bot 不存在');
  const rows = await readEntries(String((await platform.ensureDmThread(imported!.id)).id));
  assert.deepEqual(
    rows.map((row) => ({ kind: row.kind, data: row.data })),
    entries.map((entry) => ({ kind: entry.kind, data: entry.data })),
  );
  for (const row of rows) {
    assert.equal(row.head, undefined, '老包不该凭空多出 head');
    assert.equal(row.edits, undefined, '老包不该凭空多出 edits');
  }
});

test('workspace 已下线（D268）不导入；group 不存在降级为 null 并逐只 warning', async () => {
  const zip = zipPackage(
    [simpleBot('orphan-refs', { workspace: 'no-such-workspace', group: 'no-such-group' })],
    [{ path: 'bots/orphan-refs/SOUL.md', data: '# 引用不存在的目录\n' }],
  );
  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const warnings: string[] = preview.body.bots[0].warnings;
  assert.ok(warnings.some((line) => line.includes('工作目录注册表已下线（D268），workspace no-such-workspace 不导入')), warnings.join(' / '));
  assert.ok(warnings.some((line) => line.includes('分组 no-such-group 不存在')), warnings.join(' / '));

  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  const imported = platform.store.getBot('orphan-refs');
  assert.ok(imported);
  assert.equal((imported as unknown as Record<string, unknown>).workspace, undefined);
  assert.equal(imported!.group, null);
});

// ------------------------------------------------------------------ 安全

test('安全：路径穿越 / 绝对路径 / 反斜杠 / 重复路径 / zip 炸弹 / 文件数 / 版本 / 密钥', async () => {
  const validSoul = { path: 'bots/evil/SOUL.md', data: '# x\n' };

  const cases: { name: string; zip: Buffer; code: string }[] = [
    {
      name: '路径穿越',
      zip: zipPackage([simpleBot('evil')], [validSoul, { path: '../evil.txt', data: 'x' }]),
      code: 'bad_zip',
    },
    {
      name: '绝对路径（盘符）',
      zip: zipPackage([simpleBot('evil')], [validSoul, { path: 'C:/evil.txt', data: 'x' }]),
      code: 'bad_zip',
    },
    {
      name: '反斜杠路径',
      zip: zipPackage([simpleBot('evil')], [validSoul, { path: 'bots\\evil\\SOUL.md', data: 'x' }]),
      code: 'bad_zip',
    },
    {
      name: '重复路径',
      zip: zipPackage([simpleBot('evil')], [validSoul, { path: 'bots/evil/./SOUL.md', data: '# y\n' }]),
      code: 'bad_zip',
    },
    {
      name: 'zip 炸弹（压缩比）',
      zip: zipPackage([simpleBot('evil')], [validSoul, { path: 'bots/evil/memory/MEMORY.md', data: Buffer.alloc(1024 * 1024, 97) }], {}),
      code: 'bad_zip',
    },
    {
      name: '文件数超限',
      zip: zipPackage(
        [simpleBot('evil')],
        [validSoul, ...Array.from({ length: 5000 }, (_, index) => ({ path: `bots/evil/junk/${index}.txt`, data: 'x' }))],
      ),
      code: 'too_many_files',
    },
    {
      name: '缺 bundle.json',
      zip: createZip([validSoul]),
      code: 'bad_schema',
    },
    {
      name: '格式版本不是 1',
      zip: zipPackage([simpleBot('evil')], [validSoul], { schemaVersion: 2 }),
      code: 'version_mismatch',
    },
    {
      name: '源实例版本不同',
      zip: zipPackage([simpleBot('evil')], [validSoul], { piBotVersion: '0.0.1' }),
      code: 'version_mismatch',
    },
    {
      name: '包内出现密钥字段',
      zip: zipPackage([simpleBot('evil', { apiKey: 'leak' })], [validSoul]),
      code: 'bundle_contains_secret',
    },
  ];

  for (const item of cases) {
    const preview = await previewZip(item.zip);
    assert.equal(preview.status, 400, `${item.name} 应被拒绝，实际 ${preview.status}`);
    assert.equal(preview.body.code, item.code, `${item.name}：${JSON.stringify(preview.body)}`);
    assert.equal(typeof preview.body.error, 'string');
    assert.doesNotMatch(preview.body.error, /SQLITE|no such column/i);
    assert.equal(preview.body.token, undefined, `${item.name} 不该发 token`);
  }

  // 上传本身的问题：缺字段 → 400；不是 multipart → 415（写闸门）。
  const missing = await app.request('http://localhost:3400/api/bots/transfer/preview', {
    method: 'POST',
    headers: HOST_HEADERS,
    body: new FormData(),
  });
  assert.equal(missing.status, 400);
  assert.equal(((await missing.json()) as { code: string }).code, 'bad_zip');

  const wrongType = await app.request('http://localhost:3400/api/bots/transfer/preview', {
    method: 'POST',
    headers: { ...HOST_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  // 写闸门放行 JSON，路由自己发现「不是 multipart 表单」→ 400。
  assert.equal(wrongType.status, 400);
  assert.equal(((await wrongType.json()) as { code: string }).code, 'bad_zip');

  // 反过来证明闸门是真的：同一个 multipart 打到**没登记**的写接口 → 415。
  const wrongRoute = new FormData();
  wrongRoute.append('file', new Blob([new Uint8Array(zipPackage([simpleBot('evil')], [validSoul]))]), 'x.zip');
  const guarded = await app.request('http://localhost:3400/api/bots/export', {
    method: 'POST',
    headers: HOST_HEADERS,
    body: wrongRoute,
  });
  assert.equal(guarded.status, 415);
  assert.equal(((await guarded.json()) as { code: string }).code, 'unsupported_media_type');
});

test('token：单次使用（第二次 409）、过期 400、不存在 400', async () => {
  const zip = zipPackage([simpleBot('token-bot')], [{ path: 'bots/token-bot/SOUL.md', data: '# token\n' }]);

  const first = await previewZip(zip);
  assert.equal(first.status, 200);
  const committed = await commitToken(first.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  const again = await commitToken(first.body.token);
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'already_committed');

  const unknown = await commitToken('deadbeef'.repeat(4));
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.code, 'token_not_found');

  // 过期：注入假时钟，不真的等 10 分钟。
  let clock = Date.now();
  const sessions = new TransferSessions({
    store: platform.store,
    db: platform.db.db,
    harness: platform.harnessInstance,
    ensureDmThread: (botId) => platform.ensureDmThread(botId),
    purgeBotConversations: (botId) => platform.purgeBotConversations(botId),
    now: () => clock,
  });
  const preview = await sessions.preview({ zip });
  assert.equal(preview.expiresAt, clock + BOT_TRANSFER_TOKEN_TTL_MS);
  clock += BOT_TRANSFER_TOKEN_TTL_MS + 1;
  await assert.rejects(
    () => sessions.commit({ token: preview.token, confirm: true }),
    (error: unknown) => error instanceof BotTransferError && error.code === 'token_expired',
  );
});

// ------------------------------------------------------------------ 部分失败

test('部分失败：一只的会话文件缺失 → 只它 failed，其它只照建，失败的不留目录', async () => {
  const zip = zipPackage(
    [
      simpleBot('partial-good'),
      simpleBot('partial-bad', {
        conversations: [
          {
            id: '1',
            title: '坏会话',
            entries: 1,
            path: 'bots/partial-bad/conversations/1.json',
            dropped: { attachments: 0, head: 0, edits: 0 },
          },
        ],
      }),
    ],
    [
      { path: 'bots/partial-good/SOUL.md', data: '# 好的那只\n' },
      { path: 'bots/partial-bad/SOUL.md', data: '# 坏的那只\n' },
    ],
  );

  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.bots.length, 2);
  const bad = preview.body.bots.find((item: any) => item.sourceId === 'partial-bad');
  assert.ok(bad.warnings.some((line: string) => line.includes('会话文件缺失')), bad.warnings.join(' / '));
  assert.equal(bad.counts.conversations, 0);

  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.deepEqual(committed.body.created.map((item: any) => item.sourceId), ['partial-good']);
  assert.deepEqual(committed.body.failed.map((item: any) => item.sourceId), ['partial-bad']);
  assert.match(committed.body.failed[0].error, /会话文件缺失/);

  assert.ok(platform.store.getBot('partial-good'), '好的那只应该建出来');
  assert.equal(platform.store.getBot('partial-bad'), undefined);
  assert.equal(fs.existsSync(botDir('partial-bad')), false, '失败的那一只不该留下目录');
});

test('导入中途失败：清掉这一只新建的目录与 DM 会话，其它只不受影响', async () => {
  // 用一个「写入即失败」的 harness 替身：Bot 目录、记忆都写完了，卡在会话重建那一步。
  const sessions = new TransferSessions({
    store: platform.store,
    db: platform.db.db,
    harness: {
      commit: async () => {
        throw new Error('模拟会话写入失败');
      },
    } as never,
    ensureDmThread: (botId) => platform.ensureDmThread(botId),
    purgeBotConversations: (botId) => platform.purgeBotConversations(botId),
  });
  const zip = zipPackage(
    [
      simpleBot('cleanup-bot', {
        conversations: [
          {
            id: '7',
            title: '主对话',
            entries: 1,
            path: 'bots/cleanup-bot/conversations/7.json',
            dropped: { attachments: 0, head: 0, edits: 0 },
          },
        ],
      }),
    ],
    [
      { path: 'bots/cleanup-bot/SOUL.md', data: '# 会被清理\n' },
      {
        path: 'bots/cleanup-bot/conversations/7.json',
        data: JSON.stringify({ id: '7', entries: [{ kind: 'app.chat', data: { text: '一条' } }] }),
      },
    ],
  );

  const preview = await sessions.preview({ zip });
  const result = await sessions.commit({ token: preview.token, confirm: true });
  assert.deepEqual(result.created, []);
  assert.equal(result.failed.length, 1);
  // 内部错误的原文（含绝对路径 / 英文 errno）只进服务日志（m1）：正文给固定中文。
  assert.match(result.failed[0]!.error, /内部错误/);
  assert.doesNotMatch(result.failed[0]!.error, /模拟会话写入失败|\/tmp\//);

  assert.equal(platform.store.getBot('cleanup-bot'), undefined, '失败的 Bot 不该留在列表里');
  assert.equal(fs.existsSync(botDir('cleanup-bot')), false, '失败的 Bot 目录应被清掉');
  assert.deepEqual(
    threadIndexRows(platform.db.db, { botId: 'cleanup-bot' }),
    [],
    '失败的 DM 会话不该留在 thread_index 里',
  );
});

// ------------------------------------------------------------------ 密钥判定（M2，单一来源）

test('isSecretKeyName：对抗键表命中，正常字段不误伤', async () => {
  // 「password」拼接写出来：字面量会被平台的密钥掩码改写。
  const secretWord = ['pass', 'word'].join('');
  const hits = [
    'apiKey',
    'api_key',
    'APIKEY',
    'x-api-key',
    'botToken',
    'openaiApiKey',
    'OPENAI_API_KEY',
    'privateKey',
    'sshPrivateKey',
    'access_token',
    'refreshToken',
    'authToken',
    'clientSecret',
    'secrets',
    'credential',
    'credentials',
    'authorization',
    'cookie',
    'sessionCookie',
    'passwd',
    secretWord,
    `bot_${secretWord}`,
  ];
  for (const key of hits) assert.equal(isSecretKeyName(key), true, `${key} 应判为密钥类字段`);

  const misses = [
    'maxTokens',
    'promptTokens',
    'completionTokens',
    'totalTokens',
    'tokenizer',
    'tokenUsage',
    'secretary',
    'keyName',
    'name',
    'title',
    'text',
    'workerConversationId',
    'defaultEnv',
    'env',
    'headers',
    'modelId',
  ];
  for (const key of misses) assert.equal(isSecretKeyName(key), false, `${key} 不该判为密钥类字段`);
});

test('密钥扫描：技能 config.json / .env / 嵌套 OPENAI_API_KEY 整包拒绝；maxTokens 等不误伤', async () => {
  // 运行时拼出来：字面量会被平台的密钥掩码改写。
  const leak = ['sk', 'live', 'REAL'].join('-');
  const soul = { path: 'bots/sec/SOUL.md', data: '# sec\n' };
  const cases: { name: string; files: { path: string; data: string | Buffer }[]; hit: RegExp }[] = [
    {
      name: '技能 config.json 里的 apiKey',
      files: [{ path: 'bots/sec/skills/demo/config.json', data: JSON.stringify({ apiKey: leak }) }],
      hit: /config\.json.*apiKey/,
    },
    {
      name: '技能里的 .env',
      files: [{ path: 'bots/sec/skills/demo/.env', data: `OPENAI_API_KEY=${leak}\n` }],
      hit: /\.env/,
    },
    {
      name: '嵌套的 OPENAI_API_KEY',
      files: [{ path: 'bots/sec/skills/demo/config.json', data: JSON.stringify({ env: { OPENAI_API_KEY: leak } }) }],
      hit: /OPENAI_API_KEY/,
    },
    {
      name: '会话文件里的 botToken',
      files: [{ path: 'bots/sec/conversations/1.json', data: JSON.stringify({ id: '1', entries: [{ kind: 'app.note', data: { botToken: leak } }] }) }],
      hit: /botToken/,
    },
  ];

  for (const item of cases) {
    const preview = await previewZip(zipPackage([simpleBot('sec')], [soul, ...item.files]));
    assert.equal(preview.status, 400, `${item.name} 居然被接受`);
    assert.equal(preview.body.code, 'bundle_contains_secret', `${item.name}：${JSON.stringify(preview.body)}`);
    assert.match(preview.body.error, item.hit, `${item.name}：正文没点名文件与键`);
    assert.ok(!JSON.stringify(preview.body).includes(leak), `${item.name}：正文回显了密钥值`);
  }

  // 反例：正常字段（复数 token 计数、tokenizer、secretary、env 容器里的非密钥键）不报。
  const ok = await previewZip(
    zipPackage(
      [simpleBot('sec-ok')],
      [
        { path: 'bots/sec-ok/SOUL.md', data: '# ok\n' },
        {
          path: 'bots/sec-ok/skills/demo/config.json',
          data: JSON.stringify({
            maxTokens: 4096,
            promptTokens: 12,
            totalTokens: 30,
            tokenizer: 'cl100k_base',
            secretary: '小王',
            headers: { accept: 'application/json' },
            env: { NODE_ENV: 'production' },
          }),
        },
      ],
    ),
  );
  assert.equal(ok.status, 200, `正常字段被当成密钥拒了：${JSON.stringify(ok.body)}`);
});

// ------------------------------------------------------------------ 目录项（M1）

test('目录项：标准工具写出的 `foo/` 条目被跳过，preview + commit 正常（M1）', async () => {
  const dirMode = 0o040755 << 16;
  const zip = rawZip([
    {
      name: 'bundle.json',
      data: JSON.stringify({
        schemaVersion: 1,
        piBotVersion: currentPiBotVersion(),
        exportedAt: new Date().toISOString(),
        options: { memory: true, skills: true, conversations: true },
        bots: [simpleBot('dirbot', { memory: { files: ['MEMORY.md', 'topics/demo.md'] } })],
      }),
    },
    { name: 'bots/dirbot/SOUL.md', data: '# 带目录项的包\n' },
    // `zip -r` / Python zipfile 的形状：目录项一条不落。
    { name: 'bots/', data: '', externalAttrs: dirMode, versionMadeBy: (3 << 8) | 20 },
    { name: 'bots/dirbot/', data: '', externalAttrs: dirMode, versionMadeBy: (3 << 8) | 20 },
    { name: 'bots/dirbot/memory/', data: '', externalAttrs: dirMode, versionMadeBy: (3 << 8) | 20 },
    { name: 'bots/dirbot/memory/topics/', data: '', externalAttrs: dirMode, versionMadeBy: (3 << 8) | 20 },
    { name: 'bots/dirbot/memory/MEMORY.md', data: '- 一条记忆\n' },
    { name: 'bots/dirbot/memory/topics/demo.md', data: '主题：目录项\n' },
  ]);

  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, `带目录项的包被拒了：${JSON.stringify(preview.body)}`);
  assert.equal(preview.body.bots[0].counts.memoryFiles, 2, '目录项被当成了记忆文件');

  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, `带目录项的包提交失败：${JSON.stringify(committed.body)}`);
  assert.deepEqual(committed.body.failed, []);
  assert.equal(fs.readFileSync(path.join(botDir('dirbot'), 'memory', 'topics', 'demo.md'), 'utf-8'), '主题：目录项\n');
});

// ------------------------------------------------------------------ 损失信息（M4 / n2）

test('损失信息可见：head/edits 计数进预览，包里的 warnings 合并进 preview / commit（M4）', async () => {
  const zip = zipPackage(
    [
      simpleBot('lossy', {
        conversations: [
          {
            id: '9',
            title: '主对话',
            entries: 2,
            path: 'bots/lossy/conversations/9.json',
            dropped: { attachments: 0, head: 2, edits: 3 },
          },
        ],
      }),
    ],
    [
      { path: 'bots/lossy/SOUL.md', data: '# lossy\n' },
      {
        path: 'bots/lossy/conversations/9.json',
        data: JSON.stringify({
          id: '9',
          entries: [
            { kind: 'app.chat', data: { text: 'a' } },
            { kind: 'app.chat', data: { text: 'b' } },
          ],
        }),
      },
    ],
    // 导出端写进包里的说明（读不到的会话）。
    { warnings: ['Bot lossy 的会话 8 读不到，未导出'] },
  );

  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const perBot = preview.body.bots[0].warnings.join('\n');
  assert.match(perBot, /head/, `逐只警告没提 head：${perBot}`);
  assert.match(perBot, /edits/, `逐只警告没提 edits：${perBot}`);
  assert.ok(
    preview.body.warnings.some((line: string) => line.includes('读不到')),
    `导出端的警告没到预览：${preview.body.warnings.join(' / ')}`,
  );

  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.ok(
    committed.body.warnings.some((line: string) => line.includes('读不到')),
    `导出端的警告没到结果：${committed.body.warnings.join(' / ')}`,
  );
});

test('counts.entries 只算实际会重建的最早 DM（n2）', async () => {
  const conversationFile = (id: string, count: number) =>
    JSON.stringify({
      id,
      entries: Array.from({ length: count }, (_, index) => ({ kind: 'app.chat', data: { text: `${id}-${index}` } })),
    });
  const zip = zipPackage(
    [
      simpleBot('two-dms', {
        conversations: [
          { id: '1', title: '最早', entries: 2, path: 'bots/two-dms/conversations/1.json', dropped: { attachments: 0, head: 0, edits: 0 } },
          { id: '2', title: '后来的', entries: 5, path: 'bots/two-dms/conversations/2.json', dropped: { attachments: 0, head: 0, edits: 0 } },
        ],
      }),
    ],
    [
      { path: 'bots/two-dms/SOUL.md', data: '# 两个 DM\n' },
      { path: 'bots/two-dms/conversations/1.json', data: conversationFile('1', 2) },
      { path: 'bots/two-dms/conversations/2.json', data: conversationFile('2', 5) },
    ],
  );
  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.bots[0].counts.conversations, 2);
  assert.equal(preview.body.bots[0].counts.entries, 2, 'entries 数把不会导入的那条会话也加进去了');
  assert.ok(
    preview.body.bots[0].warnings.some((line: string) => line.includes('只重建最早的一个')),
    preview.body.bots[0].warnings.join(' / '),
  );
});

// ------------------------------------------------------------------ 请求形状（m2）

test('JSON body 是字面量 null：400 对应 code，不是 500（m2）', async () => {
  const exported = await app.request('http://localhost:3400/api/bots/export', {
    method: 'POST',
    headers: { ...HOST_HEADERS, 'content-type': 'application/json' },
    body: 'null',
  });
  assert.equal(exported.status, 400, `export 的 null body 回了 ${exported.status}`);
  assert.equal(((await exported.json()) as { code: string }).code, 'invalid_ids');

  const committed = await app.request('http://localhost:3400/api/bots/transfer/commit', {
    method: 'POST',
    headers: { ...HOST_HEADERS, 'content-type': 'application/json' },
    body: 'null',
  });
  assert.equal(committed.status, 400, `commit 的 null body 回了 ${committed.status}`);
  assert.equal(((await committed.json()) as { code: string }).code, 'token_not_found');
});

// ------------------------------------------------------------------ 半只 Bot（m3）

test('createBot 写 SOUL 失败：半只 Bot 被清掉，不留在列表里（m3）', async () => {
  // `createBot` 是「先写 bot.yaml、再写 SOUL.md」两步：让第二步炸，看导入端会不会收拾。
  const fakeStore = {
    getBot: (id: string) => platform.store.getBot(id),
    readSoul: (id: string) => platform.store.readSoul(id),
    deleteBot: (id: string) => platform.store.deleteBot(id),
    getGroup: () => undefined,
    createBot: (input: { id?: string }) => {
      const bot = platform.store.createBot(input as never);
      // 模拟「bot.yaml 写成了、SOUL.md 没写成」：真实场景里是 ENOSPC / EIO 落在第二步。
      fs.rmSync(path.join(botDir(bot.id), 'SOUL.md'), { force: true });
      throw new Error('模拟写 SOUL 失败');
    },
  };
  const sessions = new TransferSessions({
    store: fakeStore as never,
    db: platform.db.db,
    harness: platform.harnessInstance,
    ensureDmThread: (botId) => platform.ensureDmThread(botId),
    purgeBotConversations: (botId) => platform.purgeBotConversations(botId),
  });
  const zip = zipPackage([simpleBot('halfbot')], [{ path: 'bots/halfbot/SOUL.md', data: '# 半只\n' }]);
  const preview = await sessions.preview({ zip });
  const result = await sessions.commit({ token: preview.token, confirm: true });

  assert.deepEqual(result.created, []);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0]!.error, /内部错误/);
  assert.equal(platform.store.getBot('halfbot'), undefined, '半只 Bot 还留在列表里');
  assert.equal(fs.existsSync(botDir('halfbot')), false, '半只 Bot 的目录还在');
});

// ------------------------------------------------------------------ 备份权限与保留（m4）

test('导入备份：目录 0700 / 文件 0600；只留最新 10 份 import-*，用户手放的不动（m4）', async () => {
  const zip = zipPackage([simpleBot('perm-bot')], [{ path: 'bots/perm-bot/SOUL.md', data: '# 权限\n' }]);
  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  const backup = committed.body.backup as string;

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(backup).mode & 0o777, 0o700, `备份目录权限不对：${(fs.statSync(backup).mode & 0o777).toString(8)}`);
    assert.equal(fs.statSync(path.join(backup, 'manifest.json')).mode & 0o777, 0o600);
    for (const name of ['bot.db', 'runtime.db']) {
      const file = path.join(backup, name);
      if (fs.existsSync(file)) assert.equal(fs.statSync(file).mode & 0o777, 0o600, `${name} 权限不对`);
    }
  }

  // 保留策略：造 12 份旧备份 + 一个用户手放的目录，剪完只留 10 份 import-*。
  const root = path.join(data, 'backups');
  fs.mkdirSync(root, { recursive: true });
  for (let index = 0; index < 12; index += 1) {
    fs.mkdirSync(path.join(root, `import-2020-01-01T00-00-${String(index).padStart(2, '0')}-000Z`), { recursive: true });
  }
  const userDir = path.join(root, 'manual-notes');
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, 'keep.txt'), '用户自己放的', 'utf-8');

  const before = fs.readdirSync(root).filter((name) => name.startsWith('import-'));
  assert.ok(before.length > IMPORT_BACKUP_KEEP, `前置条件不成立：只有 ${before.length} 份备份`);

  const removed = pruneImportBackups();
  const left = fs.readdirSync(root).filter((name) => name.startsWith('import-'));
  assert.equal(left.length, IMPORT_BACKUP_KEEP, `保留份数不对：${left.join(', ')}`);
  assert.equal(removed.length, before.length - IMPORT_BACKUP_KEEP, `删掉的数量不对：${removed.join(', ')}`);
  assert.ok(!left.includes('import-2020-01-01T00-00-00-000Z'), '最旧的一份没被剪掉');
  assert.ok(fs.existsSync(path.join(userDir, 'keep.txt')), '用户手放在 backups/ 里的东西被删了');
  assert.ok(left.includes(path.basename(backup)), '刚做的那一份被剪掉了');
});

// ------------------------------------------------------------------ entry kind（m6）

test('未知 entry kind：整包 bad_schema（m6）', async () => {
  const zip = zipPackage(
    [
      simpleBot('weird-kind', {
        conversations: [
          { id: '3', title: '主对话', entries: 1, path: 'bots/weird-kind/conversations/3.json', dropped: { attachments: 0, head: 0, edits: 0 } },
        ],
      }),
    ],
    [
      { path: 'bots/weird-kind/SOUL.md', data: '# weird\n' },
      {
        path: 'bots/weird-kind/conversations/3.json',
        data: JSON.stringify({ id: '3', entries: [{ kind: 'app.system-alert', data: { text: '手改的包' } }] }),
      },
    ],
  );
  const preview = await previewZip(zip);
  assert.equal(preview.status, 400, `未知 kind 被放过了：${JSON.stringify(preview.body)}`);
  assert.equal(preview.body.code, 'bad_schema');
  assert.match(preview.body.error, /app\.system-alert/);
});

// ------------------------------------------------------------------ 启动清理（m7）

test('启动清理：删掉 <data>/tmp/import/*，不碰 tmp 下的其它东西（m7）', async () => {
  const tmp = transferTmpDir();
  fs.mkdirSync(path.join(tmp, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'a.zip'), 'zip', 'utf-8');
  fs.writeFileSync(path.join(tmp, 'sub', 'b.zip'), 'zip', 'utf-8');
  fs.mkdirSync(path.join(data, 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(data, 'tmp', 'keep.txt'), '别删我', 'utf-8');
  // 前面的用例可能留下没提交的临时包：一起算进去（它们本来就是该清的垃圾）。
  const before = fs.readdirSync(tmp).length;

  const removed = sweepTransferTmpOnStartup();
  assert.equal(removed, before, `删掉的条目数不对：${removed} / 应有 ${before}`);
  assert.deepEqual(fs.readdirSync(tmp), [], 'tmp/import 没清干净');
  assert.ok(fs.existsSync(path.join(data, 'tmp', 'keep.txt')), 'tmp 下的其它文件被删了');
});

// ------------------------------------------------------------------ MJ-1：导出 / 导入的密钥对称

/**
 * 真实形状：`pi.tool-result` 记了 HTTP 头（`data.request.headers.authorization`）。
 *
 * 导出端不剔就是「自家包导不回去」：导入端扫**所有** JSON，命中即整包 400（MJ-1）。
 * 口径是「容器保留、内层密钥键删除」——`headers` 本身要留着，客户端渲染还要用。
 */
test('会话 entry 的密钥字段：导出剔除 + 计数 warning、源 entry 不动、自家包导得回来；手改包仍整包 400（MJ-1）', async () => {
  const leak = ['sk', 'live', 'TOOLHDR'].join('-');
  const holder = platform.store.createBot({ name: '工具头密钥', soul: '# 工具头\n' });
  const dm = await platform.ensureDmThread(holder.id);
  await appendEntry(dm.id, {
    kind: 'pi.tool-result',
    model: [
      { role: 'user', content: [{ type: 'text', text: '调一下接口' }] },
      { role: 'tool', content: [{ type: 'text', text: '200 OK' }] },
    ],
    data: {
      request: {
        url: 'https://api.example.com/v1/things',
        headers: { authorization: `Bearer ${leak}`, accept: 'application/json' },
      },
      response: { status: 200 },
    },
  });

  const zip = await exportZip([holder.id]);
  assert.equal(zip.includes(Buffer.from(leak, 'utf8')), false, '导出包的字节里出现了密钥值');

  const files = new Map(readBundleZip(zip).map((entry) => [entry.path, entry.data]));
  const conversationPath = `bots/${holder.id}/conversations/${String(dm.id)}.json`;
  assert.ok(files.has(conversationPath), [...files.keys()].join(', '));
  const conversation = JSON.parse(files.get(conversationPath)!.toString('utf8')) as {
    entries: { kind: string; data?: Record<string, any> }[];
  };
  const toolEntry = conversation.entries.find((entry) => entry.kind === 'pi.tool-result');
  assert.ok(toolEntry, 'pi.tool-result 没进包');
  assert.equal(toolEntry!.data!.request.headers.accept, 'application/json', 'env / headers 容器本身必须保留');
  assert.equal('authorization' in toolEntry!.data!.request.headers, false, 'authorization 没被剔掉');

  const bundle = JSON.parse(files.get('bundle.json')!.toString('utf8')) as { warnings?: string[] };
  const warnings = (bundle.warnings ?? []).join('\n');
  assert.match(
    warnings,
    new RegExp(`Bot ${holder.id} 的会话 ${String(dm.id)} 有 1 处密钥字段（如 authorization）已移除，不入包`),
    warnings,
  );

  // 源 DB 一个字节不动：导出是只读快照，深拷贝之后才删的键。
  const sourceEntries = await readEntries(String(dm.id));
  const sourceTool = sourceEntries.find((entry) => entry.kind === 'pi.tool-result');
  assert.ok(sourceTool);
  assert.equal(
    (sourceTool!.data as any).request.headers.authorization,
    `Bearer ${leak}`,
    '导出改到了源 entry',
  );

  // 自家包导得回来：preview 会重跑全包密钥扫描（有残留就 400），commit 之后历史里没有那个键。
  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.ok(
    preview.body.warnings.some((line: string) => /处密钥字段/.test(line)),
    preview.body.warnings.join(' / '),
  );
  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  const target = committed.body.created[0].targetId as string;
  const importedDm = await platform.ensureDmThread(target);
  const importedTool = (await readEntries(String(importedDm.id))).find((entry) => entry.kind === 'pi.tool-result');
  assert.ok(importedTool, '导入后的历史里没有 pi.tool-result');
  const importedData = importedTool!.data as any;
  assert.equal(importedData.request.headers.accept, 'application/json');
  assert.equal('authorization' in importedData.request.headers, false);

  // 手工改的包：会话文件里带 botToken 仍然整包 400（导入端扫描保持不变）。
  const handEdited = zipPackage(
    [
      simpleBot('hand-secret', {
        conversations: [
          {
            id: '77',
            title: '主对话',
            entries: 1,
            path: 'bots/hand-secret/conversations/77.json',
            dropped: { attachments: 0, head: 0, edits: 0 },
          },
        ],
      }),
    ],
    [
      { path: 'bots/hand-secret/SOUL.md', data: '# 手改的包\n' },
      {
        path: 'bots/hand-secret/conversations/77.json',
        data: JSON.stringify({ id: '77', entries: [{ kind: 'app.chat', data: { text: 'hi', botToken: 'leak' } }] }),
      },
    ],
  );
  const rejected = await previewZip(handEdited);
  assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
  assert.equal(rejected.body.code, 'bundle_contains_secret');
  assert.match(rejected.body.error, /botToken/);
});

// ------------------------------------------------------------------ MI-2：上传临时包权限

test('上传的临时包：目录 0700 / zip 0600，提交后删掉（MI-2）', async () => {
  const zip = zipPackage([simpleBot('perm-upload')], [{ path: 'bots/perm-upload/SOUL.md', data: '# 上传\n' }]);
  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));

  const dir = transferTmpDir();
  const file = path.join(dir, `${preview.body.token}.zip`);
  assert.ok(fs.existsSync(file), '预览没有把上传的包落到临时目录（提交时要用它）');
  if (process.platform !== 'win32') {
    // 包体就是整份会话历史的压缩包：不能跟着 umask 变成 0755 + 0644，让同机其它用户读。
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, `临时目录权限不对：${(fs.statSync(dir).mode & 0o777).toString(8)}`);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, `临时包权限不对：${(fs.statSync(file).mode & 0o777).toString(8)}`);
  }

  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.equal(fs.existsSync(file), false, '提交后临时包没删');
});

// ------------------------------------------------------------------ NI-3：备份保留只认严格名

test('备份保留只认本程序的严格名：用户自建的 backups/import-* 不被删（NI-3）', () => {
  const root = path.join(data, 'backups');
  const mine = path.join(root, 'import-mydata');
  const receipts = path.join(root, 'import-2025-receipts');
  fs.mkdirSync(mine, { recursive: true });
  fs.mkdirSync(receipts, { recursive: true });
  fs.writeFileSync(path.join(mine, 'receipt.txt'), '用户自己的东西', 'utf-8');
  try {
    // 保留 0 份：本程序生成的都该删，用户手放的一个都不该动。
    const removed = pruneImportBackups(0);
    assert.ok(!removed.includes('import-mydata'), `用户目录被当成旧备份删了：${removed.join(', ')}`);
    assert.ok(!removed.includes('import-2025-receipts'), `用户目录被当成旧备份删了：${removed.join(', ')}`);
    assert.equal(fs.readFileSync(path.join(mine, 'receipt.txt'), 'utf-8'), '用户自己的东西');

    // 本程序生成的名字仍然认得出（否则保留策略就变成「永不清理」）。
    fs.mkdirSync(path.join(root, 'import-2029-01-01T00-00-00-000Z'), { recursive: true });
    fs.mkdirSync(path.join(root, 'import-2030-01-01T00-00-00-000Z'), { recursive: true });
    const pruned = pruneImportBackups(1);
    assert.ok(pruned.includes('import-2029-01-01T00-00-00-000Z'), `旧备份没被剪掉：${pruned.join(', ') || '（一个都没删）'}`);
    assert.ok(fs.existsSync(path.join(root, 'import-2030-01-01T00-00-00-000Z')), '最新的备份被剪掉了');
  } finally {
    fs.rmSync(mine, { recursive: true, force: true });
    fs.rmSync(receipts, { recursive: true, force: true });
  }
});

test('isSafePackageRel：反斜杠 / NUL / 绝对路径 / `..` 段 / 空都拒绝（MI-1）', async () => {
  const { isSafePackageRel } = await import('../src/contracts/bot-transfer.js');
  for (const rel of ['a\\b.md', 'c\0d.md', '/etc/passwd', 'C:/boot.ini', '../x', 'a/../b', '']) {
    assert.equal(isSafePackageRel(rel), false, `${JSON.stringify(rel)} 应被拒绝`);
  }
  for (const rel of ['MEMORY.md', 'topics/x.md', 'skills/a/SKILL.md', '1234']) {
    assert.equal(isSafePackageRel(rel), true, `${JSON.stringify(rel)} 应被放行`);
  }
});

// ------------------------------------------------------------------ B1：导入端可点击 URL 白名单

/**
 * 包是外部输入，`data.attachments[].url` 与扩展卡片里的链接会被前端原样塞进 `<a href>`。
 * `javascript:` 是可执行脚本，`data:` / 外链是可外跳的诱饵：导入端只留本实例 upload 路径，其余丢弃并计数（B1）。
 */
test('恶意附件 / 扩展卡片 URL：javascript: / data: / 外链在进口丢弃并计数，本实例附件保留（B1）', async () => {
  const okUrl = '/api/bots/evil-src/uploads/0123456789abcdef.png';
  const zip = zipPackage(
    [
      simpleBot('link-guard', {
        conversations: [
          {
            id: '7',
            title: '主对话',
            entries: 2,
            path: 'bots/link-guard/conversations/7.json',
            dropped: { attachments: 0, head: 0, edits: 0 },
          },
        ],
      }),
    ],
    [
      { path: 'bots/link-guard/SOUL.md', data: '# 链接\n' },
      {
        path: 'bots/link-guard/conversations/7.json',
        data: JSON.stringify({
          id: '7',
          entries: [
            {
              kind: 'app.chat',
              model: [{ role: 'user', content: [{ type: 'text', text: '看附件' }] }],
              data: {
                text: '看附件',
                author: 'user',
                attachments: [
                  { name: 'ok.png', kind: 'image', url: okUrl },
                  { name: 'evil.svg', kind: 'file', url: 'javascript:alert(document.cookie)' },
                  { name: 'ext.png', kind: 'file', url: 'https://evil.example/x.png' },
                  { name: 'inline.txt', kind: 'file', url: 'data:text/html,<script>alert(1)</script>' },
                ],
              },
            },
            {
              kind: 'app.ext-card',
              data: {
                cardId: 'card-1',
                extId: 'demo',
                title: '扩展卡片',
                at: 1,
                url: 'javascript:alert(2)',
                blocks: [{ type: 'kv', items: [{ label: '站点', value: 'x', href: 'data:text/html,boom' }] }],
              },
            },
          ],
        }),
      },
    ],
  );

  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const warnings: string[] = preview.body.bots[0].warnings;
  // 3 个附件 + 扩展卡片的 url + 卡片块的 href = 5 处。
  assert.ok(
    warnings.some((line) => line.includes('5 处链接指向本实例之外')),
    `预览没说清丢了多少链接：${warnings.join(' / ')}`,
  );
  assert.equal(preview.body.bots[0].counts.entries, 2);

  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.ok(
    (committed.body.warnings as string[]).some((line) => line.includes('5 处链接指向本实例之外')),
    `提交报告没说清丢了多少链接：${JSON.stringify(committed.body.warnings)}`,
  );

  const imported = platform.store.getBot('link-guard');
  assert.ok(imported, '这一只没建出来');
  const dm = threadIndexRows(platform.db.db, { botId: 'link-guard', kind: 'dm', archived: false })[0];
  assert.ok(dm, '导入后没有 DM 会话');
  const entries = await readEntries(String(dm.conversationId));
  const dumped = JSON.stringify(entries);
  for (const bad of ['javascript:', 'data:text/html', 'evil.example']) {
    assert.ok(!dumped.includes(bad), `导入后的历史里还能读到可执行 / 外部链接 ${bad}：${dumped}`);
  }
  assert.deepEqual(
    (entries[0]!.data as Record<string, unknown>).attachments,
    [{ name: 'ok.png', kind: 'image', url: okUrl }],
    '本实例形状的附件不该被一起删掉',
  );
});

// ------------------------------------------------------------------ M2：ACP 直连配置迁移

test('ACP Bot：目标实例有这个智能体就一并迁移，没有就降级为普通 Bot 并明确 warning（M2）', async () => {
  // 目标实例的 acp.json：`demo-acp` 存在，`ghost-agent` 不存在。
  fs.writeFileSync(
    path.join(data, 'acp.json'),
    JSON.stringify({ acpAgents: { 'demo-acp': { command: 'agy acp', enabled: true } } }, null, 2),
    'utf-8',
  );

  const acpBot = platform.store.createBot({
    name: 'ACP 迁移源',
    soul: '# ACP\n\n交给外部智能体。\n',
    acpAgentId: 'demo-acp',
    acpModel: 'agy/flash',
    acpThinkingLevel: 'high',
  });
  assert.equal(platform.store.getBot(acpBot.id)!.acpAgentId, 'demo-acp', '前置条件：源 Bot 是 ACP Bot');

  const zip = await exportZip([acpBot.id]);
  const bundle = JSON.parse((readBundleZip(zip).find((item) => item.path === 'bundle.json')!.data).toString('utf8'));
  assert.equal(bundle.bots[0].acpAgentId, 'demo-acp', '包里的 meta 少了 acpAgentId');
  assert.equal(bundle.bots[0].acpModel, 'agy/flash');
  assert.equal(bundle.bots[0].acpThinkingLevel, 'high');

  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.ok(
    (preview.body.bots[0].warnings as string[]).some((line) => line.includes('ACP 配置已迁移')),
    `有该智能体时预览应说明已迁移：${JSON.stringify(preview.body.bots[0].warnings)}`,
  );
  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  const targetId = preview.body.bots[0].targetId as string;
  const imported = platform.store.getBot(targetId);
  assert.ok(imported);
  assert.equal(imported!.acpAgentId, 'demo-acp', 'ACP 配置没迁过去（静默降级）');
  assert.equal(imported!.acpModel, 'agy/flash');
  assert.equal(imported!.acpThinkingLevel, 'high');
  assert.equal(imported!.model, undefined, 'ACP Bot 不该带模型：路由只看 acpAgentId');

  // 目标实例没有这个智能体：宁可降级成普通 Bot，也不能写一个指向不存在智能体的 id。
  const ghostZip = zipPackage(
    [simpleBot('ghost-acp', { acpAgentId: 'ghost-agent', acpModel: 'agy/pro' })],
    [{ path: 'bots/ghost-acp/SOUL.md', data: '# 幽灵\n' }],
  );
  const ghostPreview = await previewZip(ghostZip);
  assert.equal(ghostPreview.status, 200, JSON.stringify(ghostPreview.body));
  assert.ok(
    (ghostPreview.body.bots[0].warnings as string[]).some((line) =>
      line.includes('ACP 配置未迁移') && line.includes('ghost-agent'),
    ),
    `降级没写清楚：${JSON.stringify(ghostPreview.body.bots[0].warnings)}`,
  );
  const ghostCommit = await commitToken(ghostPreview.body.token);
  assert.equal(ghostCommit.status, 200, JSON.stringify(ghostCommit.body));
  assert.ok(
    (ghostCommit.body.warnings as string[]).some((line) => line.includes('ACP 配置未迁移')),
    '提交报告里也该有这一句（不能只留在预览里）',
  );
  const ghost = platform.store.getBot('ghost-acp');
  assert.ok(ghost);
  assert.equal(ghost!.acpAgentId, undefined, '指向不存在的智能体也写进去了：这只 Bot 每次发消息都会失败');
});

test('edits.replace 的 messages 形状不合法：丢这一条并入 warnings，不把 null 落库（R3-S2）', async () => {
  // 手改包塞进来的 `messages: [null]`：一旦入库，pi-durable 的 `context()` 会抛 `reading 'role'`，
  // 这只 Bot 从此每次发消息都失败，而且报告里一句提示都没有。正确做法是丢这条 edits 并计数。
  const entries = [
    { kind: 'app.chat', ref: 'e1', data: { text: '第一句', author: 'user' } },
    { kind: 'app.chat', ref: 'e2', model: [{ role: 'assistant', content: [{ type: 'text', text: '回答' }] }] },
    {
      kind: 'pi.compaction',
      ref: 'e3',
      head: 'e2',
      edits: [
        { target: 'e1', action: 'omit' },
        { target: 'e2', action: 'replace', messages: [null] },
      ],
      model: [{ role: 'user', content: [{ type: 'text', text: '摘要' }] }],
      data: { reason: 'manual' },
    },
  ];
  const zip = zipPackage(
    [
      simpleBot('badmsg', {
        conversations: [
          {
            id: '9',
            title: '主对话',
            entries: entries.length,
            path: 'bots/badmsg/conversations/9.json',
            dropped: { attachments: 0, head: 1, edits: 2 },
          },
        ],
      }),
    ],
    [
      { path: 'bots/badmsg/SOUL.md', data: '# 坏消息\n' },
      { path: 'bots/badmsg/conversations/9.json', data: JSON.stringify({ id: '9', entries }) },
    ],
  );

  const preview = await previewZip(zip);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.ok(
    preview.body.bots[0].warnings.some((line: string) => /1 条编辑记录/.test(line)),
    `形状不合法的 edits 没进告警：${preview.body.bots[0].warnings.join(' / ')}`,
  );
  const committed = await commitToken(preview.body.token);
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.deepEqual(committed.body.failed, []);

  const imported = platform.store.getBot('badmsg');
  assert.ok(imported, '导入后的 Bot 不存在');
  const dm = await platform.ensureDmThread(imported!.id);
  const rows = await readEntries(String(dm.id));
  const compaction = rows.find((row) => row.kind === 'pi.compaction');
  assert.ok(compaction, '压缩 entry 没重建');
  const edits = compaction!.edits as { target: unknown; action: string; messages?: unknown[] }[];
  assert.equal(edits.length, 1, '形状不对的 replace 没被丢掉');
  assert.equal(edits[0]!.action, 'omit', '留下的是坏的那条 edits');
  assert.equal(edits[0]!.messages, undefined, 'null 被写进了 edits.messages');

  // 真正的判据：活动上下文算得出来（旧行为在这里抛 `Cannot read properties of null (reading 'role')`）。
  const handle = await platform.harnessInstance.conversation(
    conversationIdOf(String(dm.id)),
    BACKGROUND_CONTEXT,
  );
  const view = await handle!.context(BACKGROUND_CONTEXT);
  assert.ok(view.entries.length > 0, '活动上下文是空的');
});
