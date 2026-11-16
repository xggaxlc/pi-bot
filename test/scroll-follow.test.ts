import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

const { shouldScrollInstant } = await importWeb('features/chat/area/useChatScrollFollow');

test('shouldScrollInstant: 场景 1 - 切 Bot 必须瞬时贴底', () => {
  const result = shouldScrollInstant({
    botChanged: true,
    firstMount: false,
    pendingInstant: false,
    markdownJustReady: false,
    following: true,
  });
  assert.equal(result, true);
});

test('shouldScrollInstant: 场景 2 - 首次挂载必须瞬时贴底', () => {
  const result = shouldScrollInstant({
    firstMount: true,
    botChanged: false,
    pendingInstant: false,
    markdownJustReady: false,
    following: true,
  });
  assert.equal(result, true);
});

test('shouldScrollInstant: 场景 3 - markdown 运行时刚就绪且跟随中必须瞬时贴底', () => {
  const result = shouldScrollInstant({
    firstMount: false,
    botChanged: false,
    pendingInstant: false,
    markdownJustReady: true,
    following: true,
  });
  assert.equal(result, true);
});

test('shouldScrollInstant: 场景 4 - 切 Bot 后慢加载场景（首批消息异步渲染到达）必须瞬时贴底', () => {
  const result = shouldScrollInstant({
    firstMount: false,
    botChanged: false,
    pendingInstant: true,
    markdownJustReady: false,
    following: true,
  });
  assert.equal(result, true);
});

test('shouldScrollInstant: 场景 5 - 正常聊天过程中新消息到达保持平滑跟随（非瞬时）', () => {
  const result = shouldScrollInstant({
    firstMount: false,
    botChanged: false,
    pendingInstant: false,
    markdownJustReady: false,
    following: true,
  });
  assert.equal(result, false);
});

test('shouldScrollInstant: 用户上滑脱离跟随状态时，常规消息与就绪均不触发瞬时贴底', () => {
  assert.equal(
    shouldScrollInstant({
      firstMount: false,
      botChanged: false,
      pendingInstant: true,
      markdownJustReady: false,
      following: false,
    }),
    false,
  );

  assert.equal(
    shouldScrollInstant({
      firstMount: false,
      botChanged: false,
      pendingInstant: false,
      markdownJustReady: true,
      following: false,
    }),
    false,
  );
});
