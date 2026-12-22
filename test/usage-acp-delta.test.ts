/**
 * ACP 会话级累计用量差量入账、来源区分（prompt_response vs usage_update）与重启持久化回归测试。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-usage-acp-delta-'));
process.env.PI_BOT_DATA = path.join(root, 'data');

const { BotDb } = await import('../src/db.js');
const { ACP_USAGE_CURSOR_TABLE } = await import('../src/db/usage-ledger.js');
const { recordAcpTurnUsage } = await import('../src/runtime/usage-post.js');
const { AcpClientManager } = await import('../src/runtime/acp-manager.js');
const { saveAcpConfig } = await import('../src/domain/acp-config.js');

const FIXED_NOW = Date.UTC(2026, 11, 9, 10, 0, 0);

interface DailyRow {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  calls: number;
}

interface CursorRow {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

function readDailyRow(db: InstanceType<typeof BotDb>, botId: string, model: string): DailyRow | undefined {
  const row = db.db
    .prepare('SELECT input, output, cache_read, cache_write, calls FROM usage_daily WHERE bot_id = ? AND model = ?')
    .get(botId, model) as DailyRow | undefined;
  return row ? { ...row } : undefined;
}

function readAcpCursor(
  db: InstanceType<typeof BotDb>,
  agentId: string,
  conversationId: string,
  sessionId: string,
): CursorRow | undefined {
  const row = db.db
    .prepare(
      `SELECT input, output, cache_read, cache_write FROM ${ACP_USAGE_CURSOR_TABLE}
       WHERE agent_id = ? AND conversation_id = ? AND session_id = ?`,
    )
    .get(agentId, conversationId, sessionId) as CursorRow | undefined;
  return row ? { ...row } : undefined;
}

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('1. 同一 session 第一轮累计 10、第二轮累计 15：账上记 10 然后 5（共 15，非 25），calls 每轮 +1', () => {
  const db = new BotDb(path.join(root, 't1-bot.db'));
  try {
    const botId = 'bot-ag-1';
    const agentId = 'antigravity';
    const model = 'gemini-4-hydrogen';
    const modelKey = `acp:${agentId}/${model}`;

    recordAcpTurnUsage(
      { db, now: () => FIXED_NOW },
      {
        botId,
        conversationId: 'conv-1',
        agentId,
        sessionId: 'sess-a',
        model,
        tokenUsageSource: 'prompt_response',
        tokenUsage: {
          inputTokens: 10,
          outputTokens: 4,
          cachedReadTokens: 20,
          cachedWriteTokens: 2,
          totalTokens: 36,
        },
        stopReason: 'end_turn',
      },
    );

    assert.deepEqual(readDailyRow(db, botId, modelKey), {
      input: 10,
      output: 4,
      cache_read: 20,
      cache_write: 2,
      calls: 1,
    });
    assert.deepEqual(readAcpCursor(db, agentId, 'conv-1', 'sess-a'), {
      input: 10,
      output: 4,
      cache_read: 20,
      cache_write: 2,
    });

    recordAcpTurnUsage(
      { db, now: () => FIXED_NOW + 1000 },
      {
        botId,
        conversationId: 'conv-1',
        agentId,
        sessionId: 'sess-a',
        model,
        tokenUsageSource: 'prompt_response',
        tokenUsage: {
          inputTokens: 15,
          outputTokens: 7,
          cachedReadTokens: 28,
          cachedWriteTokens: 2,
          totalTokens: 52,
        },
        stopReason: 'end_turn',
      },
    );

    assert.deepEqual(readDailyRow(db, botId, modelKey), {
      input: 15,
      output: 7,
      cache_read: 28,
      cache_write: 2,
      calls: 2,
    });
    assert.deepEqual(readAcpCursor(db, agentId, 'conv-1', 'sess-a'), {
      input: 15,
      output: 7,
      cache_read: 28,
      cache_write: 2,
    });

    const piCursorCount = (db.db.prepare('SELECT COUNT(*) AS cnt FROM usage_cursor').get() as { cnt: number }).cnt;
    assert.equal(piCursorCount, 0, '不得占用 pi.usage 的 usage_cursor 表');
  } finally {
    db.close();
  }
});

test('2. 同一 conversationId 换了 sessionId：新会话的全量记上', () => {
  const db = new BotDb(path.join(root, 't2-bot.db'));
  try {
    const botId = 'bot-ag-2';
    const agentId = 'antigravity';
    const model = 'gemini-4-hydrogen';
    const modelKey = `acp:${agentId}/${model}`;

    recordAcpTurnUsage(
      { db, now: () => FIXED_NOW },
      {
        botId,
        conversationId: 'conv-shared',
        agentId,
        sessionId: 'sess-1',
        model,
        tokenUsageSource: 'prompt_response',
        tokenUsage: {
          inputTokens: 10,
          outputTokens: 3,
          cachedReadTokens: 5,
          cachedWriteTokens: 1,
          totalTokens: 19,
        },
      },
    );

    // 同一 conversationId 换成了新 sessionId（如 /reset），即使新值更大或更小都记全量
    recordAcpTurnUsage(
      { db, now: () => FIXED_NOW + 1000 },
      {
        botId,
        conversationId: 'conv-shared',
        agentId,
        sessionId: 'sess-2',
        model,
        tokenUsageSource: 'prompt_response',
        tokenUsage: {
          inputTokens: 8,
          outputTokens: 2,
          cachedReadTokens: 4,
          cachedWriteTokens: 0,
          totalTokens: 14,
        },
      },
    );

    assert.deepEqual(readDailyRow(db, botId, modelKey), {
      input: 18,
      output: 5,
      cache_read: 9,
      cache_write: 1,
      calls: 2,
    });
  } finally {
    db.close();
  }
});

test('3. 同一 session 某个字段变小：该字段本轮记 0、不减成负数，且基线不往下降', () => {
  const db = new BotDb(path.join(root, 't3-bot.db'));
  try {
    const botId = 'bot-ag-3';
    const agentId = 'antigravity';
    const model = 'gemini-4-hydrogen';
    const modelKey = `acp:${agentId}/${model}`;

    // 第 1 轮：基线 (100, 20, 300, 10)
    recordAcpTurnUsage(
      { db, now: () => FIXED_NOW },
      {
        botId,
        conversationId: 'conv-shrink',
        agentId,
        sessionId: 'sess-shrink',
        model,
        tokenUsageSource: 'prompt_response',
        tokenUsage: {
          inputTokens: 100,
          outputTokens: 20,
          cachedReadTokens: 300,
          cachedWriteTokens: 10,
          totalTokens: 430,
        },
      },
    );

    // 第 2 轮：output 掉到 10 (< 20)，其余上升；output 记 0，基线维持 20
    recordAcpTurnUsage(
      { db, now: () => FIXED_NOW + 1000 },
      {
        botId,
        conversationId: 'conv-shrink',
        agentId,
        sessionId: 'sess-shrink',
        model,
        tokenUsageSource: 'prompt_response',
        tokenUsage: {
          inputTokens: 120,
          outputTokens: 10,
          cachedReadTokens: 350,
          cachedWriteTokens: 10,
          totalTokens: 490,
        },
      },
    );

    assert.deepEqual(readDailyRow(db, botId, modelKey), {
      input: 120,
      output: 20,
      cache_read: 350,
      cache_write: 10,
      calls: 2,
    });
    assert.deepEqual(readAcpCursor(db, agentId, 'conv-shrink', 'sess-shrink'), {
      input: 120,
      output: 20,
      cache_read: 350,
      cache_write: 10,
    });

    // 第 3 轮：output 涨到 15（仍 < 20）—— 因为基线没下降，不会把 15-10=5 再加上
    recordAcpTurnUsage(
      { db, now: () => FIXED_NOW + 2000 },
      {
        botId,
        conversationId: 'conv-shrink',
        agentId,
        sessionId: 'sess-shrink',
        model,
        tokenUsageSource: 'prompt_response',
        tokenUsage: {
          inputTokens: 120,
          outputTokens: 15,
          cachedReadTokens: 350,
          cachedWriteTokens: 10,
          totalTokens: 495,
        },
      },
    );

    assert.deepEqual(readDailyRow(db, botId, modelKey), {
      input: 120,
      output: 20,
      cache_read: 350,
      cache_write: 10,
      calls: 3,
    });

    // 第 4 轮：output 超过旧基线来到 26 -> 只记 26 - 20 = 6
    recordAcpTurnUsage(
      { db, now: () => FIXED_NOW + 3000 },
      {
        botId,
        conversationId: 'conv-shrink',
        agentId,
        sessionId: 'sess-shrink',
        model,
        tokenUsageSource: 'prompt_response',
        tokenUsage: {
          inputTokens: 130,
          outputTokens: 26,
          cachedReadTokens: 350,
          cachedWriteTokens: 10,
          totalTokens: 516,
        },
      },
    );

    assert.deepEqual(readDailyRow(db, botId, modelKey), {
      input: 130,
      output: 26,
      cache_read: 350,
      cache_write: 10,
      calls: 4,
    });
  } finally {
    db.close();
  }
});

test('4. usage_update 按 message 汇总的一轮（CodeBuddy）：即使比上一轮大，也整段入账，calls=每轮 1', () => {
  const db = new BotDb(path.join(root, 't4-bot.db'));
  try {
    const botId = 'bot-cb-1';
    const agentId = 'codebuddy';
    const model = 'hy4flash-free';
    const modelKey = `acp:${agentId}/${model}`;

    recordAcpTurnUsage(
      { db, now: () => FIXED_NOW },
      {
        botId,
        conversationId: 'conv-cb',
        agentId,
        sessionId: 'cb-sess-1',
        model,
        tokenUsageSource: 'usage_update',
        tokenUsage: {
          inputTokens: 10,
          outputTokens: 5,
          cachedReadTokens: 20,
          cachedWriteTokens: 0,
          totalTokens: 35,
        },
      },
    );

    // 第 2 轮数值比第 1 轮大（15 > 10），仍整段入账，总数应为 10 + 15 = 25
    recordAcpTurnUsage(
      { db, now: () => FIXED_NOW + 1000 },
      {
        botId,
        conversationId: 'conv-cb',
        agentId,
        sessionId: 'cb-sess-1',
        model,
        tokenUsageSource: 'usage_update',
        tokenUsage: {
          inputTokens: 15,
          outputTokens: 8,
          cachedReadTokens: 30,
          cachedWriteTokens: 1,
          totalTokens: 54,
        },
      },
    );

    assert.deepEqual(readDailyRow(db, botId, modelKey), {
      input: 25,
      output: 13,
      cache_read: 50,
      cache_write: 1,
      calls: 2,
    });
    assert.equal(readAcpCursor(db, agentId, 'conv-cb', 'cb-sess-1'), undefined);
  } finally {
    db.close();
  }
});

test('5. 进程重启（重新打开 bot.db）后基线仍在：同 session 不重复加累计值', () => {
  const dbFile = path.join(root, 't5-restart.db');
  const botId = 'bot-ag-restart';
  const agentId = 'antigravity';
  const model = 'gemini-4-hydrogen';
  const modelKey = `acp:${agentId}/${model}`;

  const db1 = new BotDb(dbFile);
  try {
    recordAcpTurnUsage(
      { db: db1, now: () => FIXED_NOW },
      {
        botId,
        conversationId: 'conv-restart',
        agentId,
        sessionId: 'sess-restart-1',
        model,
        tokenUsageSource: 'prompt_response',
        tokenUsage: {
          inputTokens: 10,
          outputTokens: 2,
          cachedReadTokens: 30,
          cachedWriteTokens: 4,
          totalTokens: 46,
        },
      },
    );
  } finally {
    db1.close();
  }

  // 模拟进程重启：全新 BotDb 实例重新打开同一文件
  const db2 = new BotDb(dbFile);
  try {
    recordAcpTurnUsage(
      { db: db2, now: () => FIXED_NOW + 5000 },
      {
        botId,
        conversationId: 'conv-restart',
        agentId,
        sessionId: 'sess-restart-1',
        model,
        tokenUsageSource: 'prompt_response',
        tokenUsage: {
          inputTokens: 15,
          outputTokens: 5,
          cachedReadTokens: 40,
          cachedWriteTokens: 4,
          totalTokens: 64,
        },
      },
    );

    assert.deepEqual(readDailyRow(db2, botId, modelKey), {
      input: 15,
      output: 5,
      cache_read: 40,
      cache_write: 4,
      calls: 2,
    });
  } finally {
    db2.close();
  }
});

test('6. 老库原地补齐 acp_usage_cursor，且缺失 sessionId 的 prompt_response 只记 calls 不爆账', () => {
  const dbFile = path.join(root, 't6-legacy.db');
  const first = new BotDb(dbFile);
  first.db.exec(`DROP TABLE ${ACP_USAGE_CURSOR_TABLE}`);
  first.close();

  const reopened = new BotDb(dbFile);
  try {
    const exists = reopened.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(ACP_USAGE_CURSOR_TABLE) as { name: string } | undefined;
    assert.equal(exists?.name, ACP_USAGE_CURSOR_TABLE);

    recordAcpTurnUsage(
      { db: reopened, now: () => FIXED_NOW },
      {
        botId: 'bot-missing-sid',
        conversationId: 'conv-missing-sid',
        agentId: 'antigravity',
        sessionId: '',
        model: 'gemini-4-hydrogen',
        tokenUsageSource: 'prompt_response',
        tokenUsage: {
          inputTokens: 999,
          outputTokens: 888,
          cachedReadTokens: 777,
          cachedWriteTokens: 666,
          totalTokens: 3330,
        },
      },
    );

    assert.deepEqual(readDailyRow(reopened, 'bot-missing-sid', 'acp:antigravity/gemini-4-hydrogen'), {
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      calls: 1,
    });
  } finally {
    reopened.close();
  }
});

test('7. AcpClientManager.runPrompt 正确标出 tokenUsageSource（prompt_response vs usage_update）', async () => {
  const workDir = path.join(root, 'acp-source-work');
  const acpCfgPath = path.join(root, 'acp-source.json');
  fs.mkdirSync(workDir, { recursive: true });
  const fixturePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-acp-agent.mjs');

  saveAcpConfig(
    {
      acpAgents: {
        'mock-source': {
          name: 'Mock Source',
          command: process.execPath,
          args: [fixturePath],
          cwd: workDir,
        },
      },
    },
    acpCfgPath,
  );

  const manager = new AcpClientManager({ probeTimeoutMs: 5000, sessionCreateTimeoutMs: 5000 });
  try {
    const rPrompt = await manager.runPrompt({
      agentId: 'mock-source',
      prompt: 'TOKEN_USAGE:{"inputTokens":10,"outputTokens":5,"cachedReadTokens":2,"cachedWriteTokens":1,"totalTokens":18}',
      cwd: workDir,
      customPath: acpCfgPath,
    });
    assert.equal(rPrompt.tokenUsageSource, 'prompt_response');
    assert.equal(rPrompt.tokenUsage?.inputTokens, 10);

    const rStream = await manager.runPrompt({
      agentId: 'mock-source',
      prompt: 'STREAM_USAGE:[{"messageId":"m1","usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}}]',
      cwd: workDir,
      sessionId: rPrompt.sessionId,
      customPath: acpCfgPath,
    });
    assert.equal(rStream.tokenUsageSource, 'usage_update');
    assert.equal(rStream.tokenUsage?.inputTokens, 100);

    const rNone = await manager.runPrompt({
      agentId: 'mock-source',
      prompt: 'PLAIN_TURN',
      cwd: workDir,
      sessionId: rPrompt.sessionId,
      customPath: acpCfgPath,
    });
    assert.equal(rNone.tokenUsage, undefined);
    assert.equal(rNone.tokenUsageSource, undefined);
  } finally {
    await manager.closeAll();
  }
});

test('8. 混合累计与单轮增量：usage_update 推进已有游标，下一轮累计只补差量（内存库）', () => {
  const botId = 'bot-mix';
  const agentId = 'codebuddy';
  const model = 'mix-model';
  const modelKey = `acp:${agentId}/${model}`;

  const turn = (
    db: InstanceType<typeof BotDb>,
    conversationId: string,
    sessionId: string,
    source: 'prompt_response' | 'usage_update',
    inputTokens: number,
    at: number,
  ): void => {
    recordAcpTurnUsage(
      { db, now: () => at },
      {
        botId,
        conversationId,
        agentId,
        sessionId,
        model,
        tokenUsageSource: source,
        tokenUsage: {
          inputTokens,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          totalTokens: inputTokens,
        },
      },
    );
  };

  // 1) 累计 10 → usage_update 5 → 累计 20：日账 20（不是 25），calls 仍是每轮 1（共 3）。
  const mixed = new BotDb(':memory:');
  try {
    turn(mixed, 'conv-mix', 'sess-mix', 'prompt_response', 10, FIXED_NOW);
    turn(mixed, 'conv-mix', 'sess-mix', 'usage_update', 5, FIXED_NOW + 1000);
    turn(mixed, 'conv-mix', 'sess-mix', 'prompt_response', 20, FIXED_NOW + 2000);

    assert.deepEqual(readDailyRow(mixed, botId, modelKey), {
      input: 20,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      calls: 3,
    });
    assert.deepEqual(readAcpCursor(mixed, agentId, 'conv-mix', 'sess-mix'), {
      input: 20,
      output: 0,
      cache_read: 0,
      cache_write: 0,
    });
  } finally {
    mixed.close();
  }

  // 2) 连续三轮只有 usage_update（从未有过累计游标）：每轮整段入账，日账 21，且不写出游标。
  const pure = new BotDb(':memory:');
  try {
    turn(pure, 'conv-pure', 'sess-pure', 'usage_update', 5, FIXED_NOW);
    turn(pure, 'conv-pure', 'sess-pure', 'usage_update', 7, FIXED_NOW + 1000);
    turn(pure, 'conv-pure', 'sess-pure', 'usage_update', 9, FIXED_NOW + 2000);

    assert.deepEqual(readDailyRow(pure, botId, modelKey), {
      input: 21,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      calls: 3,
    });
    assert.equal(readAcpCursor(pure, agentId, 'conv-pure', 'sess-pure'), undefined);
  } finally {
    pure.close();
  }

  // 3) 纯累计路径不变：累计 10 再累计 15 只加 5。
  const cumulative = new BotDb(':memory:');
  try {
    turn(cumulative, 'conv-cum', 'sess-cum', 'prompt_response', 10, FIXED_NOW);
    turn(cumulative, 'conv-cum', 'sess-cum', 'prompt_response', 15, FIXED_NOW + 1000);

    assert.deepEqual(readDailyRow(cumulative, botId, modelKey), {
      input: 15,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      calls: 2,
    });
  } finally {
    cumulative.close();
  }
});

test('Fix 5: prompt_response_turn 按单轮直接入账（轮次变小不清零、不写 acp_usage_cursor）', () => {
  const db = new BotDb(':memory:');
  try {
    const botId = 'bot-cc-remote';
    const agentId = 'cc-remote';
    const model = 'opus';
    const modelKey = `acp:${agentId}/${model}`;

    recordAcpTurnUsage(
      { db, now: () => FIXED_NOW },
      {
        botId,
        conversationId: 'conv-pt',
        agentId,
        sessionId: 'sess-pt',
        model,
        tokenUsageSource: 'prompt_response_turn',
        tokenUsage: {
          inputTokens: 1000,
          outputTokens: 200,
          cachedReadTokens: 5000,
          cachedWriteTokens: 0,
          totalTokens: 6200,
        },
      },
    );
    recordAcpTurnUsage(
      { db, now: () => FIXED_NOW + 1000 },
      {
        botId,
        conversationId: 'conv-pt',
        agentId,
        sessionId: 'sess-pt',
        model,
        tokenUsageSource: 'prompt_response_turn',
        tokenUsage: {
          inputTokens: 300,
          outputTokens: 150,
          cachedReadTokens: 1000,
          cachedWriteTokens: 0,
          totalTokens: 1450,
        },
      },
    );

    assert.deepEqual(readDailyRow(db, botId, modelKey), {
      input: 1300,
      output: 350,
      cache_read: 6000,
      cache_write: 0,
      calls: 2,
    });
    assert.equal(readAcpCursor(db, agentId, 'conv-pt', 'sess-pt'), undefined);
  } finally {
    db.close();
  }
});
