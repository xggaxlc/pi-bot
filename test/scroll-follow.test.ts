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

test('行为断言：用户上滑脱离跟随状态后，新消息到达不滚动、禁止自动已读并补挂未读锚点', () => {
  const source = readWebSource('features/chat/area/useChatScrollFollow.ts');

  // 1. 上滑检测：distance > prevDistance 时脱离跟随、显示回到底部按钮并关闭自动已读门控
  assert.match(
    source,
    /if\s*\(\s*distance\s*>\s*prevDistance\s*\)\s*\{[\s\S]*?followingRef\.current\s*=\s*false;[\s\S]*?setShowScrollToBottom\(true\);[\s\S]*?setActiveBotAutoReadAllowed\(false\);/,
    '上滑时必须标记 followingRef 为 false、显示回到底部按钮并关闭自动已读门控',
  );

  // 2. 脱离跟随态下的消息处理：不触发 scrollToBottom，保留锚点并返回
  assert.match(
    source,
    /if\s*\(\s*!followingRef\.current\s*\)\s*\{[\s\S]*?setActiveBotAutoReadAllowed\(false\);[\s\S]*?return;?\s*\}/,
    '脱离跟随状态下新消息到达绝不滚动且不自动标已读',
  );

  // 3. 退后台 / 挂机闲置期间冻结自动贴底与自动已读
  assert.match(
    source,
    /shouldFreezeAutoScroll\([\s\S]*?setActiveBotAutoReadAllowed\(false\);[\s\S]*?return;/,
    '退后台或挂机期间必须冻结贴底与自动已读',
  );
});

test('行为断言：点回到底部后恢复跟随、瞬时贴底并显式确认已读', () => {
  const source = readWebSource('features/chat/area/useChatScrollFollow.ts');

  assert.match(
    source,
    /const handleScrollToBottomClick\s*=\s*useCallback\(\(\)\s*=>\s*\{[\s\S]*?scrollToBottom\(\);[\s\S]*?confirmReadIfAllowed\(true\);[\s\S]*?\},/s,
    '点击回到底部必须调用 scrollToBottom 并显式确认已读',
  );

  assert.match(
    source,
    /const scrollToBottom\s*=\s*useCallback\(\(\)\s*=>\s*\{\s*followingRef\.current\s*=\s*true;\s*setShowScrollToBottom\(false\);/,
    'scrollToBottom 必须恢复跟随（followingRef=true）并隐藏回底按钮',
  );
});

test('行为断言：发消息时贴底（snapToBottomForSend）清除未读分割线、瞬时贴底并显式确认已读', () => {
  const source = readWebSource('features/chat/area/useChatScrollFollow.ts');

  assert.match(
    source,
    /const snapToBottomForSend\s*=\s*useCallback\(\(\)\s*=>\s*\{[\s\S]*?setAnchor\(null\);[\s\S]*?scrollToBottom\(\);[\s\S]*?confirmReadIfAllowed\(true\);[\s\S]*?\},/s,
    '发消息时调用 snapToBottomForSend 必须清除未读锚点、瞬时贴底并确认已读',
  );
});
