import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { SecretRequestCard, secretInjectionTarget, keepInjectionTarget } = await importWeb<{
  SecretRequestCard: any;
  secretInjectionTarget: (request: any) => { key: string; label: string };
  keepInjectionTarget: (resolved: any, card: any) => any;
}>('features/chat/SecretRequestCard');
const { ChatEntryRow } = await importWeb<{ ChatEntryRow: any }>('features/chat/ChatEntryRow');
const { BotSecretsSection } = await importWeb<{ BotSecretsSection: any }>('components/BotSecretsSection');

/** 用例里传的是部分字段 / 字面量对象：包一层 any，别让测试被产品类型的必填项卡住。 */
const targetOf = (request: any) => secretInjectionTarget(request);
const mergeTarget = (resolved: any, card: any) => keepInjectionTarget(resolved, card);


const BOT = { id: 'dev', name: 'DevBot' };

test('SecretRequestCard renders pending password input safely and never renders plaintext', async () => {
  const html = await renderUi(
    h(SecretRequestCard, {
      request: {
        id: '101',
        keyName: 'OPENAI_API_KEY',
        label: 'OpenAI API Key',
        reason: '需要调用模型接口生成测试报告',
        status: 'pending',
        createdAt: 1_700_000_000_000,
      },
      showId: true,
    }),
  );

  assert.match(html, /data-secret-request-card=""/);
  assert.match(html, /data-secret-request-status="pending"/);
  assert.match(html, /OpenAI API Key/);
  assert.match(html, /OPENAI_API_KEY/);
  assert.match(html, /需要调用模型接口生成测试报告/);
  assert.match(html, /#101/);
  // 凭据框走统一的 SecretInput：不是 password 框（否则浏览器会存/填密码），打码 + 三家忽略属性齐全
  const inputTag = html.match(/<input\b[^>]*data-secret-input[^>]*>/)?.[0] ?? '';
  assert.ok(inputTag, '凭据卡应渲染 SecretInput');
  assert.match(inputTag, /type="text"/);
  assert.doesNotMatch(inputTag, /type="password"/);
  assert.match(inputTag, /-webkit-text-security:\s*disc/i);
  assert.match(inputTag, /autocomplete="off"/i);
  assert.match(inputTag, /autocorrect="off"/i);
  assert.match(inputTag, /autocapitalize="off"/i);
  assert.match(inputTag, /spellcheck="false"/i);
  assert.match(inputTag, /data-1p-ignore="true"/);
  assert.match(inputTag, /data-lpignore="true"/);
  assert.match(inputTag, /data-bwignore="true"/);
  const revealTag = html.match(/<button[^>]*aria-label="显示凭据"[^>]*>/)?.[0] ?? '';
  assert.ok(revealTag, '凭据卡应有显隐按钮');
  assert.match(revealTag, /aria-pressed="false"/);
  assert.doesNotMatch(revealTag, /tabindex="-1"/i);
  assert.doesNotMatch(html, /type="password"/);
  assert.match(html, /安全提交/);
  assert.match(html, /拒绝/);
  assert.match(html, /显示凭据/);
  assert.match(html, /<h4[^>]*>OpenAI API Key<\/h4>/);
  assert.match(html, /<code[^>]*>.*OPENAI_API_KEY.*<\/code>/);
  // 兜底文案：存 Bot 隔离库 + 跟随会话执行环境注入（不再写「仅本机」）
  assert.match(html, /提交后存于 Bot 隔离凭据库，模型不可见原文；会在该对话的 bash（本机或远程机器）中注入，并自动清空输入/);
  assert.doesNotMatch(html, /仅存于本机隔离凭据库/);
  assert.doesNotMatch(html, /仅用于本地 bash/);
  assert.doesNotMatch(html, /加密保存/);
  // 没带 envId：目标就是本机 bash
  assert.match(html, /data-secret-request-target="local"/);
  assert.match(html, /注入目标：本机 bash/);
});

test('SecretRequestCard renders keyName as heading when label is omitted and handles absent reason', async () => {
  const html = await renderUi(
    h(SecretRequestCard, {
      request: {
        id: '101b',
        keyName: 'DEPLOY_SSH_PASSPHRASE',
        status: 'pending',
        createdAt: 1_700_000_000_000,
      },
    }),
  );
  assert.match(html, /<h4[^>]*>.*DEPLOY_SSH_PASSPHRASE.*<\/h4>/);
  assert.match(html, /待输入/);
  assert.match(html, /提交后存于 Bot 隔离凭据库/);
  // 没有 reason 也要说清注入目标
  assert.match(html, /注入目标：本机 bash/);
});

test('SecretRequestCard 远程会话：pending 卡在 reason 下方显示「注入目标：远程机器 <名字>」并带 data 属性', async () => {
  const html = await renderUi(
    h(SecretRequestCard, {
      request: {
        id: '104',
        keyName: 'REMOTE_DEPLOY_TOKEN',
        label: '远程部署令牌',
        reason: '在远程机器上拉取私有镜像',
        status: 'pending',
        createdAt: 1_700_000_000_000,
        envId: 'dev-vps',
        envName: 'Dev VPS',
      },
    }),
  );
  assert.match(html, /data-secret-request-status="pending"/);
  assert.match(html, /data-secret-request-target="dev-vps"/);
  assert.match(html, /注入目标：远程机器 Dev VPS/);
  assert.doesNotMatch(html, /注入目标：本机 bash/);
  // 目标行在 reason 之后（reason 先出现），且不抢在标题前面
  assert.ok(html.indexOf('在远程机器上拉取私有镜像') < html.indexOf('注入目标：远程机器 Dev VPS'), html);
  const targetTag = html.match(/<p\b[^>]*data-secret-request-target="dev-vps"[^>]*>/)?.[0] ?? '';
  assert.ok(targetTag, '目标行应带 data-secret-request-target');
  // 窄屏：长机器名能换行，不撑破卡片
  assert.match(targetTag, /min-w-0/);
  assert.match(targetTag, /flex-wrap/);
  assert.match(html, /<span class="min-w-0 \[overflow-wrap:anywhere\]">注入目标：远程机器 Dev VPS<\/span>/);
});

test('SecretRequestCard 注入目标判定：缺省 / local 算本机，远程缺显示名退回 id；空名不出现空白', () => {
  assert.deepEqual(targetOf({}), { key: 'local', label: '本机 bash' });
  assert.deepEqual(targetOf({ envId: 'local' }), { key: 'local', label: '本机 bash' });
  assert.deepEqual(targetOf({ envId: '   ', envName: 'x' }), { key: 'local', label: '本机 bash' });
  assert.deepEqual(targetOf({ envId: 'dev-vps', envName: 'Dev VPS' }), {
    key: 'dev-vps',
    label: '远程机器 Dev VPS',
  });
  assert.deepEqual(targetOf({ envId: 'dev-vps', envName: '  ' }), {
    key: 'dev-vps',
    label: '远程机器 dev-vps',
  });
});

test('提交回执是 DB 投影（不带 envId/envName）：合并卡片目标，provided 行不会掉回「本机 bash」', () => {
  const card = {
    id: '105',
    keyName: 'REMOTE_TOKEN',
    label: '远程令牌',
    reason: '',
    status: 'pending',
    createdAt: 1_700_000_000_000,
    envId: 'dev-vps',
    envName: 'Dev VPS',
  };
  const projection = {
    id: '105',
    keyName: 'REMOTE_TOKEN',
    label: '远程令牌',
    reason: '',
    status: 'provided',
    createdAt: 1_700_000_000_000,
    resolvedAt: 1_700_000_004_000,
  };
  const merged = mergeTarget(projection, card);
  assert.equal(merged.envId, 'dev-vps');
  assert.equal(merged.envName, 'Dev VPS');
  assert.equal(merged.status, 'provided');
  assert.equal(merged.resolvedAt, 1_700_000_004_000);

  // 本机卡不凭空造字段（避免渲染成「远程机器 undefined」）
  const localMerged = mergeTarget(projection, { ...card, envId: undefined, envName: undefined });
  assert.equal(localMerged.envId, undefined);
  assert.equal(localMerged.envName, undefined);
});

test('SecretRequestCard renders resolved provided and declined states without password input', async () => {
  const providedHtml = await renderUi(
    h(SecretRequestCard, {
      request: {
        id: '102',
        keyName: 'NPM_TOKEN',
        label: 'npm 发布令牌',
        reason: '发布包到私有仓库',
        status: 'provided',
        createdAt: 1_700_000_000_000,
        resolvedAt: 1_700_000_005_000,
      },
    }),
  );
  assert.match(providedHtml, /data-secret-request-status="provided"/);
  assert.match(providedHtml, /已安全保存凭据/);
  assert.match(providedHtml, /NPM_TOKEN/);
  assert.match(providedHtml, /data-secret-request-target="local"/);
  assert.match(providedHtml, /注入目标：本机 bash/);
  assert.doesNotMatch(providedHtml, /type="password"/);
  assert.doesNotMatch(providedHtml, /安全提交/);

  const declinedHtml = await renderUi(
    h(SecretRequestCard, {
      request: {
        id: '103',
        keyName: 'PROD_DB_PASS',
        label: '生产库密码',
        reason: '检查数据',
        status: 'declined',
        createdAt: 1_700_000_000_000,
        resolvedAt: 1_700_000_006_000,
      },
    }),
  );
  assert.match(declinedHtml, /data-secret-request-status="declined"/);
  assert.match(declinedHtml, /已拒绝提供凭据/);
  assert.match(declinedHtml, /PROD_DB_PASS/);
  assert.match(declinedHtml, /data-secret-request-target="local"/);
  assert.match(declinedHtml, /注入目标：本机 bash/);
  assert.doesNotMatch(declinedHtml, /type="password"/);
});

test('SecretRequestCard 已提供的远程卡也显示目标（历史卡片仍显示创建时的机器名）', async () => {
  const html = await renderUi(
    h(SecretRequestCard, {
      request: {
        id: '106',
        keyName: 'REMOTE_TOKEN',
        label: '远程令牌',
        reason: '',
        status: 'provided',
        createdAt: 1_700_000_000_000,
        resolvedAt: 1_700_000_007_000,
        envId: 'dev-vps',
        envName: 'Dev VPS',
      },
    }),
  );
  assert.match(html, /data-secret-request-status="provided"/);
  assert.match(html, /data-secret-request-target="dev-vps"/);
  assert.match(html, /注入目标：远程机器 Dev VPS/);
  assert.doesNotMatch(html, /注入目标：本机 bash/);
});

test('注入目标行：超长机器名能换行/截断，不撑破卡片', async () => {
  const longName = '办公室-研发专用-远程构建机-with-a-very-long-hostname-0123456789';
  const html = await renderUi(
    h(SecretRequestCard, {
      request: {
        id: '107',
        keyName: 'LONG_TOKEN',
        label: '',
        reason: '',
        status: 'pending',
        createdAt: 1_700_000_000_000,
        envId: 'build-box-long',
        envName: longName,
      },
    }),
  );
  assert.match(html, new RegExp(`注入目标：远程机器 ${longName}`));
  const tag = html.match(/<p\b[^>]*data-secret-request-target="build-box-long"[^>]*>/)?.[0] ?? '';
  assert.ok(tag, '目标行应带 data-secret-request-target');
  assert.match(tag, /min-w-0/);
  assert.match(tag, /flex-wrap/);
  assert.match(tag, /items-center/);
});

test('ChatEntryRow renders role=secret-request via SecretRequestCard', async () => {
  const html = await renderUi(
    h(ChatEntryRow, {
      entry: {
        id: '201',
        conversationId: 'conv-1',
        kind: 'app.secret-request',
        role: 'secret-request',
        text: '',
        ts: 1_700_000_000_000,
        seq: 1,
        secretRequest: {
          id: '201',
          keyName: 'GH_TOKEN',
          label: 'GitHub Token',
          reason: '读取仓库 PR 信息',
          status: 'pending',
          createdAt: 1_700_000_000_000,
        },
      },
      activeBot: BOT,
      allBots: [BOT],
      showTools: false,
      onSelectBot: () => {},
    }),
  );
  assert.match(html, /data-secret-request-card=""/);
  assert.match(html, /GitHub Token/);
  assert.match(html, /GH_TOKEN/);
  assert.match(html, /注入目标：本机 bash/);
});

test('BotSecretsSection renders safe vault form without nested <form> tag', async () => {
  const html = await renderUi(h(BotSecretsSection, { botId: 'dev', active: false }));
  assert.match(html, /隔离凭据库/);
  // 说明文案跟着执行环境走，不再说「只在本地 bash 注入」
  assert.match(html, /在当前 Bot 的 bash 执行时注入环境变量（本机或会话绑定的远程机器）/);
  assert.doesNotMatch(html, /仅在当前 Bot 的本地 bash 执行时注入/);
  const valueTag = html.match(/<input\b[^>]*aria-label="凭据值"[^>]*>/)?.[0] ?? '';
  assert.ok(valueTag, '凭据值输入框缺失');
  assert.match(valueTag, /type="text"/);
  assert.doesNotMatch(valueTag, /type="password"/);
  assert.match(valueTag, /-webkit-text-security:\s*disc/i);
  assert.match(valueTag, /autocomplete="off"/i);
  assert.match(valueTag, /spellcheck="false"/i);
  assert.match(valueTag, /data-1p-ignore="true"/);
  assert.match(valueTag, /data-lpignore="true"/);
  assert.match(valueTag, /data-bwignore="true"/);
  const revealTag = html.match(/<button[^>]*aria-label="显示凭据值"[^>]*>/)?.[0] ?? '';
  assert.ok(revealTag, '凭据值应有显隐按钮');
  assert.match(revealTag, /aria-pressed="false"/);
  assert.doesNotMatch(revealTag, /tabindex="-1"/i);
  assert.doesNotMatch(html, /type="password"/);
  assert.match(html, /保存凭据/);
  assert.doesNotMatch(html, /<form[\s>]/i);
});

test('凭据相关用户可见文案不再写「仅本机 / 本地 bash」', () => {
  for (const file of ['features/chat/SecretRequestCard.tsx', 'components/BotSecretsSection.tsx']) {
    const source = readWebSource(file);
    assert.doesNotMatch(source, /仅存于本机隔离凭据库/, file);
    assert.doesNotMatch(source, /本地 bash/, file);
    assert.doesNotMatch(source, /仅用于本地/, file);
  }
});

test('EditBotModal, ChatEntryRow, and useAppEvents are wired to secrets components and SSE', () => {
  const modalSource = readWebSource('components/EditBotModal.tsx') + '\n' + readWebSource('features/bot-editor/SecuritySkillsTab.tsx');
  assert.match(modalSource, /SecuritySkillsTab/);
  assert.match(modalSource, /BotSecretsSection/);

  const rowSource = readWebSource('features/chat/ChatEntryRow.tsx');
  assert.match(rowSource, /SecretRequestCard/);
  assert.match(rowSource, /secret-request/);

  const sseSource = readWebSource('app/useAppEvents.ts');
  assert.match(sseSource, /secret_request_resolved/);

  const cardSource = readWebSource('features/chat/SecretRequestCard.tsx');
  assert.match(cardSource, /conflictReq/);
  // 提交/拒绝两条路径都把卡片目标合并进 DB 投影，provided 行才不会掉回「本机 bash」
  assert.equal(cardSource.match(/keepInjectionTarget\(res\.request, effective\)/g)?.length, 2);
  assert.equal(cardSource.match(/keepInjectionTarget\(conflictReq, effective\)/g)?.length, 2);

  const sectionSource = readWebSource('components/BotSecretsSection.tsx');
  assert.match(sectionSource, /\}, \[botId, active\]\);/);
});
