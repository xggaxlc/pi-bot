import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { renderPrompt } from '../src/prompts/render.js';
import { PROMPT_NAMES } from '../src/prompts/manifest.js';

/**
 * 提示词抽离收尾：DM 记忆提炼器的 system 提示、以及其余插件内联的工具描述搬进 `prompts/`。
 *
 * 纯搬家，渲染结果必须与搬迁前的 TS 字面量逐字相同。进请求体的那部分由 `npm run prompt:snapshot` 守着；
 * DM 提炼器的 system 提示与延迟工具（`routine_*` / `web_*` / `remote_bash` …）不进快照，等式只能写在这里。
 */

// `src/config.ts` 在 import 时解析数据目录（`skills-index` 会间接带进来），所以先给临时目录再动态 import。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-prompt-extract-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-prompt-extract-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

// browser_eval 受 browser.allowEval 开关控制（关时不注册）：本用例要验注册表与 prompts/tools 的双向对应，先在临时数据目录里把开关打开。
fs.writeFileSync(path.join(data, 'settings.yaml'), "keys:\n  'browser.allowEval': true\n");

const { platform } = await import('../src/server.js');
const { SKILL_SAVE_HINT } = await import('../src/domain/skills-index.js');
const { TODO_MAX_ITEMS } = await import('../src/plugins/todo.js');

// 搬迁前 `src/memory/distill.ts` 里的字面量，逐字抄来。改这里就是改行为（D228：「私聊」按术语表改成「主对话」）。
const EXPECTED_DM_DISTILL = [
  '你是「会话记忆提炼器」：一个 Bot 与用户的主对话即将被压缩或重置，你只在这条主对话的正文里找出**以后还用得上**的东西。',
  '',
  '## 输出（严格一个 JSON 对象，不要代码块、不要解释）',
  '{"journal":"一行结论（<=150字，写清现象/根因/做法）","profile":{"action":"none"}}',
  '',
  '- `journal`：这次对话里值得留在时间线上的一件事。没有就给空字符串。',
  '- `profile`：**默认 `none`**。只有这两种情况才动 Bot 自己的长期记忆：',
  '  1. `{"action":"replace","index":k,"content":"..."}`：条目 [k] 与新结论是同一件事，合并后更准确；',
  '  2. `{"action":"add","content":"..."}`：仅在**用户明确要求记住**时才允许，系统会复核用户原话。',
  '- 禁止：删除条目、归档到主题文件、写用户个人偏好到 `user` 作用域、任何密钥/Token、任务号/交付流水账。',
  '- 宁缺毋滥：没有跨会话可复用的结论就返回 `{"journal":"","profile":{"action":"none"}}`。',
].join('\n');

test('memory/distill-dm-system：与搬迁前的字面量逐字相同', () => {
  assert.equal(renderPrompt('memory/distill-dm-system'), EXPECTED_DM_DISTILL);
});

test('skill_save 的描述：句尾那句仍来自 SKILL_SAVE_HINT（技能段与描述共用一份）', () => {
  const text = renderPrompt('tools/skill_save', { hint: SKILL_SAVE_HINT });
  assert.equal(text, `保存一个技能到本 Bot 的私有技能目录，可带同目录文件。只写私有根，不动共享技能。${SKILL_SAVE_HINT}`);
  assert.throws(() => renderPrompt('tools/skill_save'), /hint/);
});


after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

/** 描述还内联在 TS 里的工具：P1 搬完 `platform` 之后一个都不剩。MCP 的描述由外部服务器给，不归本仓库。 */
const STILL_INLINE = new Set<string>();

test('注册表里本仓库自己的工具，描述都来自 prompts/tools/<name>.md', () => {
  const extensions = (platform as unknown as {
    extensions: Map<string, { name: string; tools?: { name: string; description?: string }[] }>;
  }).extensions;
  const seen: string[] = [];
  for (const extension of extensions.values()) {
    // MCP 描述来自外部服务器；codemode 描述由上游提供；用户扩展 ext:* 描述来自外部 manifest，都不归本仓库 prompts/tools/。
    if (
      extension.name === 'mcp' ||
      extension.name === 'codemode' ||
      extension.name === 'user-extensions-reminders' ||
      extension.name.startsWith('ext:')
    ) {
      continue;
    }
    for (const tool of extension.tools ?? []) {
      seen.push(tool.name);
      const promptName = `tools/${tool.name}`;
      if (STILL_INLINE.has(tool.name)) {
        assert.ok(!PROMPT_NAMES.includes(promptName), `${tool.name} 已经搬了，从 STILL_INLINE 里删掉它`);
        continue;
      }
      assert.ok(PROMPT_NAMES.includes(promptName), `${tool.name} 的描述还内联在 TS 里：搬进 prompts/${promptName}.md`);
      const expected =
        tool.name === 'skill_save'
          ? renderPrompt(promptName, { hint: SKILL_SAVE_HINT })
          : tool.name === 'todo_write'
            ? renderPrompt(promptName, { todo: { maxItems: TODO_MAX_ITEMS } })
            : tool.name === 'bash'
              ? // The one tool description with a platform branch (`cmd //c mklink` on Windows only).
                renderPrompt(promptName, { win32: process.platform === 'win32' })
              : renderPrompt(promptName);
      assert.equal(tool.description, expected, `${tool.name} 的描述与 md 不一致`);
    }
  }
  for (const name of STILL_INLINE) assert.ok(seen.includes(name), `${name} 不在注册表里了，更新 STILL_INLINE`);
  // 反向：manifest 里的每个 tools/* 都对应一个真实工具，不留没人读的文件。
  for (const name of PROMPT_NAMES.filter((n) => n.startsWith('tools/'))) {
    assert.ok(seen.includes(name.slice('tools/'.length)), `prompts/${name}.md 没有对应的工具`);
  }
});
