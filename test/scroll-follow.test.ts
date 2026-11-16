import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { importWeb, readWebSource } from './helpers/web.js';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const scrollFollowSourcePath = path.resolve(
  currentDir,
  '../web/src/features/chat/area/useChatScrollFollow.ts',
);

test('防回归断言：useChatScrollFollow 源码中绝不出现 smooth 滚动动画', () => {
  // 必须真实读取文件，禁止 mock
  const source = fs.readFileSync(scrollFollowSourcePath, 'utf8');

  assert.equal(
    /smooth/i.test(source),
    false,
    'useChatScrollFollow 源码中绝不许出现 smooth 字样（彻底去除平滑滚动动画）',
  );
  assert.match(
    source,
    /container\.scrollTo\(\{\s*top:\s*container\.scrollHeight,\s*behavior:\s*['"]auto['"]\s*\}\)/,
    '容器滚动必须明确使用 behavior: "auto"',
  );
  assert.match(
    source,
    /messagesEndRef\.current\?\.scrollIntoView\(\{\s*behavior:\s*['"]auto['"]\s*\}\)/,
    '兜底滚动必须明确使用 behavior: "auto"',
  );
  assert.equal(
    /shouldScrollInstant/.test(source),
    false,
    '不应再有时机判断函数 shouldScrollInstant',
  );
  assert.equal(
    /pendingInstant/.test(source),
    false,
    '不应再有 pendingInstant 标记',
  );
});

test('常量阈值保留：FOLLOW_THRESHOLD 为 60px', async () => {
  const { FOLLOW_THRESHOLD } = await importWeb<{ FOLLOW_THRESHOLD: number }>(
    'features/chat/area/useChatScrollFollow',
  );
  assert.equal(FOLLOW_THRESHOLD, 60, '保留上滑脱离跟随的 60px 距离阈值');
});

test('行为断言：用户上滑脱离跟随状态后，新消息到达不滚动且只累加未读数', () => {
  const source = readWebSource('features/chat/area/useChatScrollFollow.ts');

  // 1. 上滑检测：distance > prevDistance 时脱离跟随并显示回到底部按钮
  assert.match(
    source,
    /if\s*\(\s*distance\s*>\s*prevDistance\s*\)\s*\{\s*followingRef\.current\s*=\s*false;\s*setShowScrollToBottom\(true\);?\s*\}/,
    '上滑时必须标记 followingRef 为 false 并显示回到底部按钮',
  );

  // 2. 脱离跟随态下的消息处理：不触发 scrollToBottom，仅在 entries 变化时增加未读计数并 return
  assert.match(
    source,
    /if\s*\(\s*!followingRef\.current\s*\)\s*\{\s*if\s*\(\s*entriesChanged\s*\)\s*setUnreadCount\(\s*\(n\)\s*=>\s*n\s*\+\s*1\s*\);?\s*return;?\s*\}/,
    '脱离跟随状态下新消息到达绝不滚动，只累加未读数并返回',
  );
});

test('行为断言：点回到底部后恢复跟随、清除未读计数并瞬时贴底', () => {
  const source = readWebSource('features/chat/area/useChatScrollFollow.ts');

  // handleScrollToBottomClick 调用 scrollToBottom
  assert.match(
    source,
    /const handleScrollToBottomClick\s*=\s*useCallback\(\(\)\s*=>\s*\{\s*scrollToBottom\(\);?\s*\},/s,
    '点击回到底部必须调用 scrollToBottom',
  );

  // scrollToBottom 内部恢复跟随、清空按钮与未读计数，并以 auto 贴底
  assert.match(
    source,
    /const scrollToBottom\s*=\s*useCallback\(\(\)\s*=>\s*\{\s*followingRef\.current\s*=\s*true;\s*setShowScrollToBottom\(false\);\s*setUnreadCount\(0\);/,
    'scrollToBottom 必须恢复跟随（followingRef=true）并清零未读与隐藏按钮',
  );
});

test('行为断言：发消息时贴底（snapToBottomForSend）恢复跟随并瞬时贴底', () => {
  const source = readWebSource('features/chat/area/useChatScrollFollow.ts');

  assert.match(
    source,
    /const snapToBottomForSend\s*=\s*useCallback\(\(\)\s*=>\s*\{\s*scrollToBottom\(\);?\s*\},/s,
    '发消息时调用 snapToBottomForSend 必须触发 scrollToBottom 瞬时贴底并恢复跟随',
  );
});
